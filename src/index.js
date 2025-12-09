import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { getRoutes, getStepTransaction, config as lifiConfig } from '@lifi/sdk';
import { ChangellyClient } from './changelly/changelly-client.js';
import {
  validateWebhookSignature,
  extractPublicKeyFromPrivate,
  // generateWebhookSignature, // Not needed for webhook verification
} from './changelly/signature.js';

dotenv.config();

// Configure LI.FI SDK with API key
if (process.env.LIFI_API_KEY) {
  lifiConfig.set({
    apiKey: process.env.LIFI_API_KEY,
    integrator: 'swap-backend',
  });
  console.log('LI.FI API key configured');
} else {
  console.log('LI.FI API key not set');
}

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors());
app.use(express.json());

// Initialize Changelly client if API keys are provided
let changellyClient = null;
if (
  process.env.CHANGELLY_API_PUBLIC_KEY &&
  process.env.CHANGELLY_API_PRIVATE_KEY
) {
  changellyClient = new ChangellyClient({
    apiPublicKey: process.env.CHANGELLY_API_PUBLIC_KEY,
    apiPrivateKey: process.env.CHANGELLY_API_PRIVATE_KEY,
  });
  console.log('Changelly API client initialized');
} else {
  console.log('Changelly API keys not set');
}

// NOTE: *****************************
// Global configuration from environment variables.
// ToDo: Need to store this in a proper database.
// *****************************

// Global configuration from environment variables.
// Onramp configuration (for bridging tokens in)
const ONRAMP_FROM_TOKEN = process.env.ONRAMP_FROM_TOKEN;
const ONRAMP_TO_TOKEN = process.env.ONRAMP_TO_TOKEN;
const ONRAMP_FROM_CHAIN_ID = process.env.ONRAMP_FROM_CHAIN_ID
  ? parseInt(process.env.ONRAMP_FROM_CHAIN_ID, 10)
  : undefined;
const ONRAMP_TO_CHAIN_ID = process.env.ONRAMP_TO_CHAIN_ID
  ? parseInt(process.env.ONRAMP_TO_CHAIN_ID, 10)
  : undefined;
const ONRAMP_TO_ADDRESS = process.env.ONRAMP_TO_ADDRESS;

// Offramp configuration (for bridging tokens out)
const OFFRAMP_FROM_TOKEN = process.env.OFFRAMP_FROM_TOKEN;
const OFFRAMP_TO_TOKEN = process.env.OFFRAMP_TO_TOKEN;
const OFFRAMP_FROM_CHAIN_ID = process.env.OFFRAMP_FROM_CHAIN_ID
  ? parseInt(process.env.OFFRAMP_FROM_CHAIN_ID, 10)
  : undefined;
const OFFRAMP_TO_CHAIN_ID = process.env.OFFRAMP_TO_CHAIN_ID
  ? parseInt(process.env.OFFRAMP_TO_CHAIN_ID, 10)
  : undefined;
const OFFRAMP_TO_ADDRESS = process.env.OFFRAMP_TO_ADDRESS;

// NOTE: *****************************
// In-memory storage for Changelly orders (webhook updates)
// replace this with a proper database
// *****************************
const changellyOrders = new Map();

// Helper function to store/update order status
function updateOrderStatus(orderData) {
  const orderId = orderData.orderId;
  const existingOrder = changellyOrders.get(orderId);

  // Merge with existing order data if it exists, otherwise create new
  const updatedOrder = {
    ...existingOrder,
    ...orderData,
    // Ensure timestamps are preserved
    createdAt: orderData.createdAt || existingOrder?.createdAt,
    updatedAt: orderData.updatedAt || new Date().toISOString(),
  };

  changellyOrders.set(orderId, updatedOrder);

  console.log('[Changelly Order] Status updated:', {
    orderId,
    status: updatedOrder.status,
    externalOrderId: updatedOrder.externalOrderId,
  });

  return updatedOrder;
}

// Helper function to calculate auto slippage based on route characteristics
const calculateAutoSlippage = (route) => {
  if (!route) {
    return parseFloat(process.env.SLIPPAGE_TOLERANCE || '0.01'); // Default 1%
  }

  // Base slippage (0.5% for stable swaps, 1% for others)
  let baseSlippage = 0.005; // 0.5%

  // Get route complexity (number of steps)
  const stepsCount = route.steps?.length || 1;

  // Add slippage based on route complexity
  // More steps = higher slippage needed
  const complexitySlippage = Math.min((stepsCount - 1) * 0.002, 0.01); // Max 1% for complexity

  // Calculate price impact from route
  // Price impact = (fromAmount - toAmount) / fromAmount (simplified)
  let priceImpactSlippage = 0;
  if (route.fromAmount && route.toAmount) {
    try {
      const fromAmount = BigInt(route.fromAmount);
      const toAmount = BigInt(route.toAmount);
      if (fromAmount > 0n) {
        // Calculate price impact percentage
        const impact = Number(fromAmount - toAmount) / Number(fromAmount);
        // Add buffer: 1.5x price impact + 0.5% safety margin
        priceImpactSlippage = Math.min(impact * 1.5 + 0.005, 0.05); // Cap at 5%
      }
    } catch (e) {
      // If calculation fails, use default buffer
      priceImpactSlippage = 0.005;
    }
  }

  // For bridges, add extra slippage (bridges are more volatile)
  const isBridge = route.steps?.some(
    (step) => step.type === 'bridge' || step.type === 'cross'
  );
  const bridgeSlippage = isBridge ? 0.005 : 0; // Add 0.5% for bridges

  // Calculate total auto slippage
  const autoSlippage =
    baseSlippage + complexitySlippage + priceImpactSlippage + bridgeSlippage;

  // Clamp between min (0.5%) and max (5% for auto, configurable via env)
  const minSlippage = parseFloat(process.env.AUTO_SLIPPAGE_MIN || '0.005'); // 0.5%
  const maxSlippage = parseFloat(process.env.AUTO_SLIPPAGE_MAX || '0.05'); // 5%

  const finalSlippage = Math.max(
    minSlippage,
    Math.min(autoSlippage, maxSlippage)
  );

  console.log('[Auto Slippage] Calculated:', {
    baseSlippage,
    complexitySlippage,
    priceImpactSlippage,
    bridgeSlippage,
    stepsCount,
    isBridge,
    finalSlippage,
    percentage: `${(finalSlippage * 100).toFixed(2)}%`,
  });

  return finalSlippage;
};

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', message: 'Swap backend is running' });
});

// Core bridge route handler function
// Uses Intent-Based architecture with Solvers/Relayers (similar to Across):
// - All transactions have value="0" to prevent native token transfers
// - Solvers/Relayers handle execution without requiring native tokens from users
// - Privy paymaster will sponsor gas fees
// - Users don't need native tokens to execute bridge transactions
// - Supports any Intent-based bridge
async function handleBridgeRoute(req, res, config) {
  const { fromToken, toToken, fromChainId, toChainId, toAddress, type } =
    config;

  try {
    const {
      amountWei,
      walletAddress,
      slippage: userSlippage, // Optional: user-provided slippage (0.01 = 1%)
      maxPriceImpact: userMaxPriceImpact, // Optional: user-provided max price impact (0.05 = 5%)
    } = req.body;

    const sourceChainId = fromChainId;

    // Validate required fields
    if (!amountWei || !walletAddress) {
      const errorResponse = {
        error: 'Missing required fields',
        required: ['amountWei', 'walletAddress'],
      };
      console.warn(
        `[API Validation Error] Missing required fields (${type}):`,
        {
          statusCode: 400,
          error: errorResponse.error,
          received: {
            amountWei: !!amountWei,
            walletAddress: !!walletAddress,
          },
          body: req.body,
        }
      );
      return res.status(400).json(errorResponse);
    }

    // For bridge, destination chain is required (default to HyperEVM if not provided)
    const destinationChainId = toChainId || 999; // HyperEVM

    // Use toAddress from config if available, otherwise use walletAddress
    const destinationAddress = toAddress || walletAddress;

    // Validate addresses
    if (
      !/^0x[a-fA-F0-9]{40}$/.test(fromToken) ||
      !/^0x[a-fA-F0-9]{40}$/.test(toToken)
    ) {
      return res.status(400).json({
        error: 'Invalid token address format',
      });
    }

    if (walletAddress && !/^0x[a-fA-F0-9]{40}$/.test(walletAddress)) {
      return res.status(400).json({
        error: 'Invalid user wallet address format',
      });
    }

    // Ensure this is actually a bridge (different chains)
    if (sourceChainId === destinationChainId) {
      return res.status(400).json({
        error:
          'Use /api/swap/route for same-chain swaps. Bridge requires different source and destination chains.',
      });
    }

    // Validate amount
    const amount = BigInt(amountWei);
    if (amount <= 0n) {
      return res.status(400).json({
        error: 'Amount must be greater than 0',
      });
    }

    console.log(
      `[Bridge Request ${type}] ${fromToken} → ${toToken}, Amount: ${amountWei} wei, From Chain: ${sourceChainId}, To Chain: ${destinationChainId}`
    );

    // Get routes from LI.FI
    // Slippage: User-provided > Auto-calculated > Environment variable > Default (1%)
    // Max Price Impact: User-provided > Environment variable > Default (5%)
    const maxPriceImpact =
      userMaxPriceImpact !== undefined
        ? parseFloat(userMaxPriceImpact)
        : parseFloat(process.env.MAX_PRICE_IMPACT || '0.05'); // 5% default

    // Validate max price impact (0% to 100%)
    if (maxPriceImpact < 0 || maxPriceImpact > 1) {
      return res.status(400).json({
        error: 'Max price impact must be between 0 and 1 (0% to 100%)',
      });
    }

    // Initial slippage: use user-provided, or conservative default for initial route fetch
    let initialSlippage =
      userSlippage !== undefined
        ? parseFloat(userSlippage)
        : parseFloat(process.env.SLIPPAGE_TOLERANCE || '0.01'); // 1% default

    // Validate initial slippage (0% to 50%)
    if (initialSlippage < 0 || initialSlippage > 0.5) {
      return res.status(400).json({
        error: 'Slippage must be between 0 and 0.5 (0% to 50%)',
      });
    }

    const routesRequest = {
      fromChainId: sourceChainId,
      toChainId: destinationChainId,
      fromTokenAddress: fromToken,
      toTokenAddress: toToken,
      fromAddress: walletAddress,
      toAddress: destinationAddress,
      fromAmount: amountWei,
      options: {
        slippage: initialSlippage,
        maxPriceImpact,
        allowSwitchChain: false,
      },
    };

    let routesResponse;
    try {
      routesResponse = await getRoutes(routesRequest);
    } catch (error) {
      console.error(`[LI.FI Error] Failed to fetch bridge routes (${type}):`, {
        error: error.message,
        name: error.name,
        stack: error.stack,
        request: {
          fromToken,
          toToken,
          amountWei,
          fromChainId: sourceChainId,
          walletAddress,
          toChainId: destinationChainId,
        },
        routesRequest,
      });
      return res.status(500).json({
        error: 'Failed to fetch bridge routes from LI.FI',
        message: error.message,
      });
    }

    if (!routesResponse.routes || routesResponse.routes.length === 0) {
      const errorResponse = {
        error: 'No bridge routes found',
        message: 'LI.FI could not find a valid route for this bridge',
      };
      console.warn(`[API Response] No bridge routes found (${type}):`, {
        statusCode: 404,
        request: {
          fromToken,
          toToken,
          amountWei,
          fromChainId: sourceChainId,
          toChainId: destinationChainId,
        },
        error: errorResponse.error,
      });
      return res.status(404).json(errorResponse);
    }

    // Log all routes with their estimated durations
    console.log('[Routes Response] All routes with estimated durations:');
    routesResponse.routes.forEach((route, index) => {
      const totalDuration =
        route.steps?.reduce(
          (sum, step) => sum + (step.estimatedDuration || 0),
          0
        ) || 0;
      console.log(
        `  Route ${index + 1}: ID=${route.id}, Duration=${(
          totalDuration / 1000
        ).toFixed(2)}s (${totalDuration}ms), Tool=${
          route.steps
            ?.map((s) => s.tool)
            .filter(Boolean)
            .join(', ') || 'unknown'
        }`
      );
    });

    // Filter routes by estimated duration (< 15 seconds)
    // Calculate total estimatedDuration for each route from its steps
    const MAX_BRIDGE_TIME_MS = 15 * 1000; // 15 seconds in milliseconds
    const filteredRoutes = routesResponse.routes.filter((route) => {
      const totalDuration =
        route.steps?.reduce(
          (sum, step) => sum + (step.estimatedDuration || 0),
          0
        ) || 0;
      return totalDuration < MAX_BRIDGE_TIME_MS;
    });

    if (filteredRoutes.length === 0) {
      const errorResponse = {
        error: 'No bridge routes found with time < 15s',
        message:
          'All available bridge routes have estimated duration >= 15 seconds',
      };
      console.warn(`[API Response] No fast bridge routes found (${type}):`, {
        statusCode: 404,
        request: {
          fromToken,
          toToken,
          amountWei,
          fromChainId: sourceChainId,
          toChainId: destinationChainId,
        },
        totalRoutes: routesResponse.routes.length,
        error: errorResponse.error,
        routeDurations: routesResponse.routes.map((route) => {
          const totalDuration =
            route.steps?.reduce(
              (sum, step) => sum + (step.estimatedDuration || 0),
              0
            ) || 0;
          return {
            routeId: route.id,
            estimatedDuration: totalDuration,
            estimatedDurationSeconds: (totalDuration / 1000).toFixed(2),
          };
        }),
      });
      return res.status(404).json(errorResponse);
    }

    // Sort filtered routes to prioritize "relay" or "across" bridges
    // Routes with these tools will be sorted first, then by original order
    const prioritizedRoutes = filteredRoutes.sort((routeA, routeB) => {
      // Get tools for each route (case-insensitive)
      const toolsA =
        routeA.steps?.map((s) => s.tool?.toLowerCase()).filter(Boolean) || [];
      const toolsB =
        routeB.steps?.map((s) => s.tool?.toLowerCase()).filter(Boolean) || [];

      // Check if route uses relay or across
      const hasRelayOrAcrossA = toolsA.some(
        (tool) => tool === 'relay' || tool === 'across'
      );
      const hasRelayOrAcrossB = toolsB.some(
        (tool) => tool === 'relay' || tool === 'across'
      );

      // Prioritize routes with relay/across
      if (hasRelayOrAcrossA && !hasRelayOrAcrossB) return -1;
      if (!hasRelayOrAcrossA && hasRelayOrAcrossB) return 1;
      // If both or neither have relay/across, maintain original order
      return 0;
    });

    // Select best route from prioritized filtered routes
    // Using Intent-based architecture: Solvers/Relayers handle execution
    // Prioritizing bridges with "relay" or "across" tools, duration < 15 seconds
    let bestRoute = prioritizedRoutes[0];

    const bestRouteDuration =
      bestRoute.steps?.reduce(
        (sum, step) => sum + (step.estimatedDuration || 0),
        0
      ) || 0;

    const bestRouteTools =
      bestRoute.steps?.map((s) => s.tool).filter(Boolean) || [];
    const isPrioritized = bestRouteTools.some(
      (tool) =>
        tool?.toLowerCase() === 'relay' || tool?.toLowerCase() === 'across'
    );

    console.log(
      `[Bridge Route ${type}] Found ${
        routesResponse.routes.length
      } route(s), filtered to ${
        filteredRoutes.length
      } route(s) with time < 15s, prioritized relay/across: ${isPrioritized}, selected best route with tool: ${
        bestRouteTools.join(', ') || 'unknown'
      }, estimated duration: ${(bestRouteDuration / 1000).toFixed(2)}s`
    );

    // Calculate auto slippage if user didn't provide one
    let finalSlippage = initialSlippage;
    if (userSlippage === undefined) {
      const autoSlippage = calculateAutoSlippage(bestRoute);

      // If auto slippage differs significantly from initial (>20% difference), re-fetch routes
      const slippageDiff = Math.abs(autoSlippage - initialSlippage);
      const significantDiff = slippageDiff > initialSlippage * 0.2; // 20% threshold

      if (significantDiff && autoSlippage > initialSlippage) {
        console.log(
          `[Auto Slippage ${type}] Re-fetching bridge routes with optimized slippage:`,
          {
            initialSlippage: `${(initialSlippage * 100).toFixed(2)}%`,
            autoSlippage: `${(autoSlippage * 100).toFixed(2)}%`,
            difference: `${(slippageDiff * 100).toFixed(2)}%`,
          }
        );

        // Re-fetch routes with auto-calculated slippage
        routesRequest.options.slippage = autoSlippage;
        try {
          const optimizedRoutesResponse = await getRoutes(routesRequest);
          if (
            optimizedRoutesResponse.routes &&
            optimizedRoutesResponse.routes.length > 0
          ) {
            // Filter optimized routes by estimated duration (< 15 seconds)
            const optimizedFilteredRoutes =
              optimizedRoutesResponse.routes.filter((route) => {
                const totalDuration =
                  route.steps?.reduce(
                    (sum, step) => sum + (step.estimatedDuration || 0),
                    0
                  ) || 0;
                return totalDuration < MAX_BRIDGE_TIME_MS;
              });

            if (optimizedFilteredRoutes.length > 0) {
              // Sort optimized routes to prioritize "relay" or "across" bridges because it gives best rate and time
              const optimizedPrioritizedRoutes = optimizedFilteredRoutes.sort(
                (routeA, routeB) => {
                  const toolsA =
                    routeA.steps
                      ?.map((s) => s.tool?.toLowerCase())
                      .filter(Boolean) || [];
                  const toolsB =
                    routeB.steps
                      ?.map((s) => s.tool?.toLowerCase())
                      .filter(Boolean) || [];

                  const hasRelayOrAcrossA = toolsA.some(
                    (tool) => tool === 'relay' || tool === 'across'
                  );
                  const hasRelayOrAcrossB = toolsB.some(
                    (tool) => tool === 'relay' || tool === 'across'
                  );

                  if (hasRelayOrAcrossA && !hasRelayOrAcrossB) return -1;
                  if (!hasRelayOrAcrossA && hasRelayOrAcrossB) return 1;
                  return 0;
                }
              );

              // Select best route from prioritized filtered optimized results
              bestRoute = optimizedPrioritizedRoutes[0];
              routesResponse = optimizedRoutesResponse;
              finalSlippage = autoSlippage;
              const optimizedDuration =
                bestRoute.steps?.reduce(
                  (sum, step) => sum + (step.estimatedDuration || 0),
                  0
                ) || 0;
              const optimizedTools =
                bestRoute.steps?.map((s) => s.tool).filter(Boolean) || [];
              const isOptimizedPrioritized = optimizedTools.some(
                (tool) =>
                  tool?.toLowerCase() === 'relay' ||
                  tool?.toLowerCase() === 'across'
              );
              console.log(
                `[Auto Slippage ${type}] Successfully re-fetched bridge routes with optimized slippage, prioritized relay/across: ${isOptimizedPrioritized}, selected route with duration: ${(
                  optimizedDuration / 1000
                ).toFixed(2)}s, tool: ${optimizedTools.join(', ') || 'unknown'}`
              );
            } else {
              console.warn(
                `[Auto Slippage ${type}] Re-fetched routes but none meet time < 15s requirement, using initial route`
              );
              // Continue with initial route
            }
          }
        } catch (refetchError) {
          console.warn(
            `[Auto Slippage ${type}] Failed to re-fetch bridge routes with optimized slippage, using initial route:`,
            {
              error: refetchError.message,
            }
          );
          // Continue with initial route
        }
      } else {
        finalSlippage = autoSlippage;
      }
    }
    const steps = bestRoute.steps || [];

    // Extract transactions from route steps with step information
    // According to LI.FI docs, steps must be executed sequentially
    const stepsWithTransactions = [];

    for (let stepIndex = 0; stepIndex < steps.length; stepIndex++) {
      const step = steps[stepIndex];
      const stepTransactions = [];

      try {
        // Get transaction request for this step
        const stepWithTransaction = await getStepTransaction(step);

        // Check if step has transactionRequest
        if (stepWithTransaction.transactionRequest) {
          const tx = stepWithTransaction.transactionRequest;
          // Fee Abstraction: Remove native transfers (value) to enable Privy paymaster
          // The paymaster will handle gas fees, so we set value to "0"
          stepTransactions.push({
            to: tx.to,
            data: tx.data || '0x',
            value: '0', // Always set to "0" for fee abstraction/paymaster support
            chainId: step.action.fromChainId, // Include chain ID for each transaction
          });
        } else if (step.includedSteps && step.includedSteps.length > 0) {
          // Handle steps with includedSteps (LI.FI wraps multiple steps)
          for (const includedStep of step.includedSteps) {
            try {
              const includedStepWithTx = await getStepTransaction(includedStep);
              if (includedStepWithTx.transactionRequest) {
                const tx = includedStepWithTx.transactionRequest;
                // Fee Abstraction: Remove native transfers (value) to enable Privy paymaster
                stepTransactions.push({
                  to: tx.to,
                  data: tx.data || '0x',
                  value: '0', // Always set to "0" for fee abstraction/paymaster support
                  chainId: includedStep.action.fromChainId,
                });
              }
            } catch (includedError) {
              console.warn(
                '[Step Transaction] Failed to get transaction for included step:',
                {
                  stepId: includedStep.id,
                  error: includedError.message,
                }
              );
            }
          }
        }

        // Add step information with its transactions
        if (stepTransactions.length > 0) {
          stepsWithTransactions.push({
            stepIndex: stepIndex + 1, // 1-based index for frontend
            stepId: step.id,
            type: step.type, // e.g., 'swap', 'bridge', 'cross'
            tool: step.tool, // Bridge/DEX name
            fromChainId: step.action?.fromChainId,
            toChainId: step.action?.toChainId,
            fromToken: step.action?.fromToken?.address,
            toToken: step.action?.toToken?.address,
            estimatedDuration: step.estimatedDuration,
            transactions: stepTransactions,
          });
        }
      } catch (stepError) {
        console.error('[Step Transaction] Failed to get transaction:', {
          stepId: step.id,
          stepIndex: stepIndex + 1,
          error: stepError.message,
          stepType: step.type,
        });
      }
    }

    // Flatten all transactions for backward compatibility
    const transactions = stepsWithTransactions.flatMap(
      (step) => step.transactions
    );

    if (transactions.length === 0) {
      console.error(
        `[Bridge Route Error ${type}] No executable transactions found:`,
        {
          routeId: bestRoute.id,
          stepsCount: steps.length,
          stepDetails: steps.map((s) => ({
            id: s.id,
            type: s.type,
            tool: s.tool,
            hasIncludedSteps: !!s.includedSteps,
            includedStepsCount: s.includedSteps?.length || 0,
          })),
        }
      );
      return res.status(500).json({
        error: 'No executable transactions in bridge route',
        message:
          'LI.FI bridge route does not contain valid transaction data. This may happen if the bridge requires additional steps or the route cannot be executed.',
      });
    }

    // Calculate quote info
    const quote = {
      fromAmount: bestRoute.fromAmount,
      toAmount: bestRoute.toAmount,
      toAmountMin: bestRoute.toAmountMin,
      gasCosts: bestRoute.gasCosts,
      estimatedDuration: bestRoute.steps.reduce(
        (sum, step) => sum + (step.estimatedDuration || 0),
        0
      ),
    };

    console.log(
      `[Bridge Route ${type}] Found route with ${stepsWithTransactions.length} step(s) and ${transactions.length} transaction(s), Quote: ${quote.toAmount} expected output, From Chain: ${sourceChainId}, To Chain: ${destinationChainId}`
    );
    console.log(
      `[Intent-Based Architecture ${type}] Bridge route configured with Solvers/Relayers: all transactions have value="0" to enable fee abstraction and Privy paymaster gas sponsorship`
    );

    const response = {
      transactions, // Flattened for backward compatibility
      steps: stepsWithTransactions, // Step-by-step execution info (execute sequentially)
      quote,
      routeId: bestRoute.id,
      slippage: finalSlippage,
      autoSlippage: userSlippage === undefined,
      isBridge: true,
      fromChainId: sourceChainId,
      toChainId: destinationChainId,
      feeAbstraction: true, // Indicate that fee abstraction is enabled
      paymasterCompatible: true, // Indicate that transactions are paymaster-compatible
      bridgeType: type, // 'onramp' or 'offramp'
    };

    // Log successful response
    console.log(`[API Response] Bridge route response (${type}):`, {
      statusCode: 200,
      routeId: bestRoute.id,
      transactionsCount: transactions.length,
      quote: {
        fromAmount: quote.fromAmount,
        toAmount: quote.toAmount,
        toAmountMin: quote.toAmountMin,
      },
      timestamp: new Date().toISOString(),
    });

    // Return transactions for frontend to execute
    res.json(response);
  } catch (error) {
    console.error(`[Bridge Route Error ${type}] Unexpected error:`, {
      error: error.message,
      name: error.name,
      stack: error.stack,
      request: {
        body: req.body,
        method: req.method,
        path: req.path,
        ip: req.ip,
      },
    });
    res.status(500).json({
      error: 'Internal server error',
      message: error.message,
    });
  }
}

// Swap route endpoint
app.post('/api/swap/route', async (req, res) => {
  // Log incoming request
  console.log('[API Request] Incoming swap route request:', {
    method: req.method,
    path: req.path,
    ip: req.ip,
    headers: {
      'user-agent': req.get('user-agent'),
      'content-type': req.get('content-type'),
      origin: req.get('origin'),
    },
    body: req.body,
    timestamp: new Date().toISOString(),
  });

  try {
    const {
      amountWei,
      fromAddress,
      slippage: userSlippage, // Optional: user-provided slippage (0.01 = 1%)
      maxPriceImpact: userMaxPriceImpact, // Optional: user-provided max price impact (0.05 = 5%)
    } = req.body;

    // Use values from environment variables (Offramp configuration)
    const fromToken = OFFRAMP_FROM_TOKEN;
    const toToken = OFFRAMP_TO_TOKEN;
    const chainId = OFFRAMP_FROM_CHAIN_ID;

    // Validate required fields
    if (!fromToken || !toToken || !amountWei || !chainId || !fromAddress) {
      const errorResponse = {
        error: 'Missing required fields',
        required: [
          'fromToken',
          'toToken',
          'amountWei',
          'chainId',
          'fromAddress',
        ],
      };
      console.warn('[API Validation Error] Missing required fields:', {
        statusCode: 400,
        error: errorResponse.error,
        received: {
          fromToken: !!fromToken,
          toToken: !!toToken,
          amountWei: !!amountWei,
          chainId: !!chainId,
          fromAddress: !!fromAddress,
        },
        body: req.body,
      });
      return res.status(400).json(errorResponse);
    }

    // Validate addresses
    if (
      !/^0x[a-fA-F0-9]{40}$/.test(fromToken) ||
      !/^0x[a-fA-F0-9]{40}$/.test(toToken)
    ) {
      return res.status(400).json({
        error: 'Invalid token address format',
      });
    }

    if (!/^0x[a-fA-F0-9]{40}$/.test(fromAddress)) {
      return res.status(400).json({
        error: 'Invalid wallet address format',
      });
    }

    // Validate amount
    const amount = BigInt(amountWei);
    if (amount <= 0n) {
      return res.status(400).json({
        error: 'Amount must be greater than 0',
      });
    }

    // Optional: Token allowlist (configure in .env)
    const allowedFromTokens = process.env.ALLOWED_FROM_TOKENS?.split(',') || [];
    const allowedToTokens = process.env.ALLOWED_TO_TOKENS?.split(',') || [];

    if (
      allowedFromTokens.length > 0 &&
      !allowedFromTokens.includes(fromToken)
    ) {
      return res.status(403).json({
        error: 'From token not in allowlist',
      });
    }

    if (allowedToTokens.length > 0 && !allowedToTokens.includes(toToken)) {
      return res.status(403).json({
        error: 'To token not in allowlist',
      });
    }

    console.log(
      `[Swap Request] ${fromToken} → ${toToken}, Amount: ${amountWei} wei, Chain: ${chainId}`
    );

    // Get routes from LI.FI
    // Slippage: User-provided > Auto-calculated > Environment variable > Default (1%)
    // Max Price Impact: User-provided > Environment variable > Default (5%)
    const maxPriceImpact =
      userMaxPriceImpact !== undefined
        ? parseFloat(userMaxPriceImpact)
        : parseFloat(process.env.MAX_PRICE_IMPACT || '0.05'); // 5% default

    // Validate max price impact (0% to 100%)
    if (maxPriceImpact < 0 || maxPriceImpact > 1) {
      return res.status(400).json({
        error: 'Max price impact must be between 0 and 1 (0% to 100%)',
      });
    }

    // Initial slippage: use user-provided, or conservative default for initial route fetch
    let initialSlippage =
      userSlippage !== undefined
        ? parseFloat(userSlippage)
        : parseFloat(process.env.SLIPPAGE_TOLERANCE || '0.01'); // 1% default

    // Validate initial slippage (0% to 50%)
    if (initialSlippage < 0 || initialSlippage > 0.5) {
      return res.status(400).json({
        error: 'Slippage must be between 0 and 0.5 (0% to 50%)',
      });
    }

    const routesRequest = {
      fromChainId: chainId,
      toChainId: chainId,
      fromTokenAddress: fromToken,
      toTokenAddress: toToken,
      fromAddress: fromAddress,
      toAddress: fromAddress, // Swap to same address
      fromAmount: amountWei,
      options: {
        slippage: initialSlippage,
        maxPriceImpact,
      },
    };

    let routesResponse;
    try {
      routesResponse = await getRoutes(routesRequest);
    } catch (error) {
      console.error('[LI.FI Error] Failed to fetch routes:', {
        error: error.message,
        name: error.name,
        stack: error.stack,
        request: {
          fromToken,
          toToken,
          amountWei,
          chainId,
          fromAddress,
        },
        routesRequest,
      });
      return res.status(500).json({
        error: 'Failed to fetch routes from LI.FI',
        message: error.message,
      });
    }

    if (!routesResponse.routes || routesResponse.routes.length === 0) {
      const errorResponse = {
        error: 'No swap routes found',
        message: 'LI.FI could not find a valid route for this swap',
      };
      console.warn('[API Response] No routes found:', {
        statusCode: 404,
        request: {
          fromToken,
          toToken,
          amountWei,
          chainId,
        },
        error: errorResponse.error,
      });
      return res.status(404).json(errorResponse);
    }

    // Select best route (first route is typically best)
    let bestRoute = routesResponse.routes[0];

    // Calculate auto slippage if user didn't provide one
    let finalSlippage = initialSlippage;
    if (userSlippage === undefined) {
      const autoSlippage = calculateAutoSlippage(bestRoute);

      // If auto slippage differs significantly from initial (>20% difference), re-fetch routes
      const slippageDiff = Math.abs(autoSlippage - initialSlippage);
      const significantDiff = slippageDiff > initialSlippage * 0.2; // 20% threshold

      if (significantDiff && autoSlippage > initialSlippage) {
        console.log(
          '[Auto Slippage] Re-fetching routes with optimized slippage:',
          {
            initialSlippage: `${(initialSlippage * 100).toFixed(2)}%`,
            autoSlippage: `${(autoSlippage * 100).toFixed(2)}%`,
            difference: `${(slippageDiff * 100).toFixed(2)}%`,
          }
        );

        // Re-fetch routes with auto-calculated slippage
        routesRequest.options.slippage = autoSlippage;
        try {
          const optimizedRoutesResponse = await getRoutes(routesRequest);
          if (
            optimizedRoutesResponse.routes &&
            optimizedRoutesResponse.routes.length > 0
          ) {
            bestRoute = optimizedRoutesResponse.routes[0];
            routesResponse = optimizedRoutesResponse;
            finalSlippage = autoSlippage;
            console.log(
              '[Auto Slippage] Successfully re-fetched routes with optimized slippage'
            );
          }
        } catch (refetchError) {
          console.warn(
            '[Auto Slippage] Failed to re-fetch with optimized slippage, using initial route:',
            {
              error: refetchError.message,
            }
          );
          // Continue with initial route
        }
      } else {
        finalSlippage = autoSlippage;
      }
    }
    const steps = bestRoute.steps || [];

    // Extract transactions from route steps
    // Note: getRoutes() returns route estimates. We need to call getStepTransaction()
    // to get the actual transaction requests for each step
    // Look into https://docs.li.fi/api-reference/advanced/populate-a-step-with-transaction-data for step transaction
    const transactions = [];

    for (const step of steps) {
      try {
        // Get transaction request for this step
        // This prepares the actual transaction data from the step estimate
        const stepWithTransaction = await getStepTransaction(step);

        // Check if step has transactionRequest
        if (stepWithTransaction.transactionRequest) {
          const tx = stepWithTransaction.transactionRequest;
          transactions.push({
            to: tx.to,
            data: tx.data || '0x',
            value: tx.value ? String(tx.value) : undefined,
          });
        } else if (step.includedSteps && step.includedSteps.length > 0) {
          // Handle steps with includedSteps (LI.FI wraps multiple steps)
          for (const includedStep of step.includedSteps) {
            try {
              const includedStepWithTx = await getStepTransaction(includedStep);
              if (includedStepWithTx.transactionRequest) {
                const tx = includedStepWithTx.transactionRequest;
                transactions.push({
                  to: tx.to,
                  data: tx.data || '0x',
                  value: tx.value ? String(tx.value) : undefined,
                });
              }
            } catch (includedError) {
              console.warn(
                '[Step Transaction] Failed to get transaction for included step:',
                {
                  stepId: includedStep.id,
                  error: includedError.message,
                }
              );
            }
          }
        }
      } catch (stepError) {
        console.error('[Step Transaction] Failed to get transaction:', {
          stepId: step.id,
          error: stepError.message,
          stepType: step.type,
        });
      }
    }

    if (transactions.length === 0) {
      console.error('[Route Error] No executable transactions found:', {
        routeId: bestRoute.id,
        stepsCount: steps.length,
        stepDetails: steps.map((s) => ({
          id: s.id,
          type: s.type,
          tool: s.tool,
          hasIncludedSteps: !!s.includedSteps,
          includedStepsCount: s.includedSteps?.length || 0,
        })),
      });
      return res.status(500).json({
        error: 'No executable transactions in route',
        message:
          'LI.FI route does not contain valid transaction data. This may happen if the swap requires additional steps or the route cannot be executed.',
      });
    }

    // Calculate quote info
    const quote = {
      fromAmount: bestRoute.fromAmount,
      toAmount: bestRoute.toAmount,
      toAmountMin: bestRoute.toAmountMin,
      gasCosts: bestRoute.gasCosts,
      estimatedDuration: bestRoute.steps.reduce(
        (sum, step) => sum + (step.estimatedDuration || 0),
        0
      ),
    };

    console.log(
      `[Swap Route] Found route with ${transactions.length} transaction(s), Quote: ${quote.toAmount} expected output`
    );

    const response = {
      transactions,
      quote,
      routeId: bestRoute.id,
      slippage: finalSlippage,
      autoSlippage: userSlippage === undefined,
    };

    // Log successful response
    console.log('[API Response] Swap route response:', {
      statusCode: 200,
      routeId: bestRoute.id,
      transactionsCount: transactions.length,
      quote: {
        fromAmount: quote.fromAmount,
        toAmount: quote.toAmount,
        toAmountMin: quote.toAmountMin,
      },
      timestamp: new Date().toISOString(),
    });

    // Return transactions for frontend to execute
    res.json(response);
  } catch (error) {
    console.error('[Swap Route Error] Unexpected error:', {
      error: error.message,
      name: error.name,
      stack: error.stack,
      request: {
        body: req.body,
        method: req.method,
        path: req.path,
        ip: req.ip,
      },
    });
    res.status(500).json({
      error: 'Internal server error',
      message: error.message,
    });
  }
});

// Bridge route endpoint
// Uses Intent-Based architecture with Solvers/Relayers (similar to Across):
// - All transactions have value="0" to prevent native token transfers
// - Solvers/Relayers handle execution without requiring native tokens from users
// - Privy paymaster will sponsor gas fees
// - Users don't need native tokens to execute bridge transactions
// - Supports any Intent-based bridge
app.post('/api/bridge/route', async (req, res) => {
  // Log incoming request
  console.log('[API Request] Incoming bridge route request:', {
    method: req.method,
    path: req.path,
    ip: req.ip,
    headers: {
      'user-agent': req.get('user-agent'),
      'content-type': req.get('content-type'),
      origin: req.get('origin'),
    },
    body: req.body,
    timestamp: new Date().toISOString(),
  });

  try {
    const { type } = req.body;

    // Validate type parameter
    if (!type || (type !== 'onramp' && type !== 'offramp')) {
      return res.status(400).json({
        error: 'Invalid or missing type parameter',
        message: 'type must be either "onramp" or "offramp"',
        received: type,
      });
    }

    // Select configuration based on type
    let config;
    if (type === 'onramp') {
      config = {
        fromToken: ONRAMP_FROM_TOKEN,
        toToken: ONRAMP_TO_TOKEN,
        fromChainId: ONRAMP_FROM_CHAIN_ID,
        toChainId: ONRAMP_TO_CHAIN_ID,
        toAddress: ONRAMP_TO_ADDRESS,
        type: 'onramp',
      };
    } else {
      config = {
        fromToken: OFFRAMP_FROM_TOKEN,
        toToken: OFFRAMP_TO_TOKEN,
        fromChainId: OFFRAMP_FROM_CHAIN_ID,
        toChainId: OFFRAMP_TO_CHAIN_ID,
        toAddress: OFFRAMP_TO_ADDRESS,
        type: 'offramp',
      };
    }

    await handleBridgeRoute(req, res, config);
  } catch (error) {
    console.error('[Bridge Route Error] Unexpected error:', {
      error: error.message,
      name: error.name,
      stack: error.stack,
      request: {
        body: req.body,
        method: req.method,
        path: req.path,
        ip: req.ip,
      },
    });
    res.status(500).json({
      error: 'Internal server error',
      message: error.message,
    });
  }
});

// Changelly API endpoints
// Get list of supported currencies
app.get('/api/changelly/currencies', async (req, res) => {
  if (!changellyClient) {
    return res.status(503).json({
      error: 'Changelly API not configured',
      message: 'Changelly API keys are not set in environment variables',
    });
  }

  try {
    const { type, providerCode, supportedFlow } = req.query;
    const params = {};
    if (type) params.type = type;
    if (providerCode) params.providerCode = providerCode;
    if (supportedFlow) params.supportedFlow = supportedFlow;

    const currencies = await changellyClient.getCurrencies(params);
    res.json(currencies);
  } catch (error) {
    console.error('[Changelly Error] Failed to fetch currencies:', {
      error: error.message,
      stack: error.stack,
      query: req.query,
    });
    res.status(500).json({
      error: 'Failed to fetch currencies from Changelly',
      message: error.message,
    });
  }
});

// Get list of available countries
app.get('/api/changelly/countries', async (req, res) => {
  if (!changellyClient) {
    return res.status(503).json({
      error: 'Changelly API not configured',
      message: 'Changelly API keys are not set in environment variables',
    });
  }

  try {
    const { providerCode, supportedFlow } = req.query;
    const params = {};
    if (providerCode) params.providerCode = providerCode;
    if (supportedFlow) {
      // Validate supportedFlow value
      if (supportedFlow !== 'buy' && supportedFlow !== 'sell') {
        return res.status(400).json({
          error: 'Invalid supportedFlow',
          message: 'supportedFlow must be either "buy" or "sell"',
        });
      }
      params.supportedFlow = supportedFlow;
    }

    const countries = await changellyClient.getAvailableCountries(params);
    res.json(countries);
  } catch (error) {
    console.error('[Changelly Error] Failed to fetch available countries:', {
      error: error.message,
      errorType: error.errorType,
      errorDetails: error.errorDetails,
      statusCode: error.statusCode,
      stack: error.stack,
      query: req.query,
    });

    // Return appropriate status code based on error
    const statusCode = error.statusCode || 500;

    // Build error response with details
    const errorResponse = {
      error: 'Failed to fetch available countries from Changelly',
      message: error.message,
    };

    // Add error details if available (helpful for validation errors)
    if (error.errorType) {
      errorResponse.errorType = error.errorType;
    }
    if (error.errorDetails) {
      errorResponse.errorDetails = error.errorDetails;
    }

    res.status(statusCode).json(errorResponse);
  }
});

// Get a specific currency by ticker
app.get('/api/changelly/currencies/:ticker', async (req, res) => {
  if (!changellyClient) {
    return res.status(503).json({
      error: 'Changelly API not configured',
      message: 'Changelly API keys are not set in environment variables',
    });
  }

  try {
    const { ticker } = req.params;
    const { type, providerCode, supportedFlow } = req.query;
    const params = {};
    if (type) params.type = type;
    if (providerCode) params.providerCode = providerCode;
    if (supportedFlow) params.supportedFlow = supportedFlow;

    const currency = await changellyClient.getCurrency(ticker, params);
    if (!currency) {
      return res.status(404).json({
        error: 'Currency not found',
        message: `Currency with ticker '${ticker}' not found`,
      });
    }
    res.json(currency);
  } catch (error) {
    console.error('[Changelly Error] Failed to fetch currency:', {
      error: error.message,
      stack: error.stack,
      ticker: req.params.ticker,
      query: req.query,
    });
    res.status(500).json({
      error: 'Failed to fetch currency from Changelly',
      message: error.message,
    });
  }
});

// Get on-ramp offers (buying crypto with fiat)
// Example: EUR -> USDC (buying USDC with Euros)
app.get('/api/changelly/onramp/offers', async (req, res) => {
  if (!changellyClient) {
    return res.status(503).json({
      error: 'Changelly API not configured',
      message: 'Changelly API keys are not set in environment variables',
    });
  }

  try {
    const {
      currencyFrom,
      currencyTo,
      amountFrom,
      country,
      providerCode,
      externalUserID,
      state,
      ip,
    } = req.query;

    // Validate required fields
    if (!currencyFrom || !currencyTo || !amountFrom || !country) {
      return res.status(400).json({
        error: 'Missing required fields',
        required: ['currencyFrom', 'currencyTo', 'amountFrom', 'country'],
        received: {
          currencyFrom: !!currencyFrom,
          currencyTo: !!currencyTo,
          amountFrom: !!amountFrom,
          country: !!country,
        },
      });
    }

    // Validate amountFrom is a valid number
    if (isNaN(parseFloat(amountFrom)) || parseFloat(amountFrom) <= 0) {
      return res.status(400).json({
        error: 'Invalid amountFrom',
        message: 'amountFrom must be a valid positive number',
      });
    }

    // Validate country is ISO 3166-1 Alpha-2 format (2 uppercase letters)
    if (!/^[A-Z]{2}$/.test(country)) {
      return res.status(400).json({
        error: 'Invalid country code',
        message:
          'country must be a valid ISO 3166-1 Alpha-2 code (e.g., FR, US)',
      });
    }

    // Validate IP address format if provided
    if (ip && !/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) {
      return res.status(400).json({
        error: 'Invalid IP address',
        message: 'ip must be a valid IP address format',
      });
    }

    const params = {
      currencyFrom,
      currencyTo,
      amountFrom,
      country,
    };
    if (providerCode) params.providerCode = providerCode;
    if (externalUserID) params.externalUserID = externalUserID;
    if (state) params.state = state;
    if (ip) params.ip = ip;

    const offers = await changellyClient.getOnRampOffers(params);
    res.json(offers);
  } catch (error) {
    console.error('[Changelly Error] Failed to fetch offers:', {
      error: error.message,
      errorType: error.errorType,
      errorDetails: error.errorDetails,
      statusCode: error.statusCode,
      stack: error.stack,
      query: req.query,
    });

    // Return appropriate status code based on error
    const statusCode = error.statusCode || 500;

    // Build error response with details
    const errorResponse = {
      error: 'Failed to fetch offers from Changelly',
      message: error.message,
    };

    // Add error details if available (helpful for validation errors)
    if (error.errorType) {
      errorResponse.errorType = error.errorType;
    }
    if (error.errorDetails) {
      errorResponse.errorDetails = error.errorDetails;
    }

    res.status(statusCode).json(errorResponse);
  }
});

// Get off-ramp offers (selling crypto for fiat)
// Example: USDC -> EUR (selling USDC for Euros)
app.get('/api/changelly/offramp/offers', async (req, res) => {
  if (!changellyClient) {
    return res.status(503).json({
      error: 'Changelly API not configured',
      message: 'Changelly API keys are not set in environment variables',
    });
  }

  try {
    const {
      currencyFrom,
      currencyTo,
      amountFrom,
      country,
      providerCode,
      externalUserID,
      state,
      ip,
    } = req.query;

    // Validate required fields
    if (!currencyFrom || !currencyTo || !amountFrom || !country) {
      return res.status(400).json({
        error: 'Missing required fields',
        required: ['currencyFrom', 'currencyTo', 'amountFrom', 'country'],
        received: {
          currencyFrom: !!currencyFrom,
          currencyTo: !!currencyTo,
          amountFrom: !!amountFrom,
          country: !!country,
        },
      });
    }

    // Validate amountFrom is a valid number
    if (isNaN(parseFloat(amountFrom)) || parseFloat(amountFrom) <= 0) {
      return res.status(400).json({
        error: 'Invalid amountFrom',
        message: 'amountFrom must be a valid positive number',
      });
    }

    // Validate country is ISO 3166-1 Alpha-2 format (2 uppercase letters)
    if (!/^[A-Z]{2}$/.test(country)) {
      return res.status(400).json({
        error: 'Invalid country code',
        message:
          'country must be a valid ISO 3166-1 Alpha-2 code (e.g., FR, US)',
      });
    }

    // Validate currencyTo is ISO4217 (fiat) for off-ramp
    // Common fiat currencies: EUR, USD, GBP, etc.
    const fiatCurrencies = [
      'EUR',
      'USD',
      'GBP',
      'JPY',
      'AUD',
      'CAD',
      'CHF',
      'CNY',
      'SEK',
      'NZD',
      'MXN',
      'SGD',
      'HKD',
      'NOK',
      'TRY',
      'RUB',
      'INR',
      'BRL',
      'ZAR',
      'KRW',
    ];
    if (!fiatCurrencies.includes(currencyTo.toUpperCase())) {
      return res.status(400).json({
        error: 'Invalid currencyTo for off-ramp',
        message:
          'currencyTo must be a valid ISO4217 fiat currency code (e.g., EUR, USD) for off-ramp. Use on-ramp endpoint for buying crypto.',
        examples: fiatCurrencies.slice(0, 10),
      });
    }

    // Validate IP address format if provided
    if (ip && !/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) {
      return res.status(400).json({
        error: 'Invalid IP address',
        message: 'ip must be a valid IP address format',
      });
    }

    const params = {
      currencyFrom,
      currencyTo,
      amountFrom,
      country,
    };
    if (providerCode) params.providerCode = providerCode;
    if (externalUserID) params.externalUserID = externalUserID;
    if (state) params.state = state;
    if (ip) params.ip = ip;

    const offers = await changellyClient.getOffRampOffers(params);
    res.json(offers);
  } catch (error) {
    console.error('[Changelly Error] Failed to fetch off-ramp offers:', {
      error: error.message,
      errorType: error.errorType,
      errorDetails: error.errorDetails,
      statusCode: error.statusCode,
      stack: error.stack,
      query: req.query,
    });

    // Return appropriate status code based on error
    const statusCode = error.statusCode || 500;

    // Build error response with details
    const errorResponse = {
      error: 'Failed to fetch off-ramp offers from Changelly',
      message: error.message,
    };

    if (error.errorType) {
      errorResponse.errorType = error.errorType;
    }
    if (error.errorDetails) {
      errorResponse.errorDetails = error.errorDetails;
    }

    res.status(statusCode).json(errorResponse);
  }
});

// app.get('/api/changelly/offers', async (req, res) => {
//   if (!changellyClient) {
//     return res.status(503).json({
//       error: 'Changelly API not configured',
//       message: 'Changelly API keys are not set in environment variables',
//     });
//   }

//   try {
//     const { currencyFrom, currencyTo } = req.query;

//     if (!currencyFrom || !currencyTo) {
//       return res.status(400).json({
//         error: 'Missing currency parameters',
//         message: 'currencyFrom and currencyTo are required',
//         hint: 'Use /api/changelly/onramp/offers for fiat->crypto or /api/changelly/offramp/offers for crypto->fiat',
//       });
//     }

//     // Detect flow type based on currency types
//     // Common fiat currencies (ISO4217)
//     const fiatCurrencies = [
//       'EUR',
//       'USD',
//       'GBP',
//       'JPY',
//       'AUD',
//       'CAD',
//       'CHF',
//       'CNY',
//       'SEK',
//       'NZD',
//       'MXN',
//       'SGD',
//       'HKD',
//       'NOK',
//       'TRY',
//       'RUB',
//       'INR',
//       'BRL',
//       'ZAR',
//       'KRW',
//     ];
//     const isFromFiat = fiatCurrencies.includes(currencyFrom.toUpperCase());
//     const isToFiat = fiatCurrencies.includes(currencyTo.toUpperCase());

//     if (isFromFiat && !isToFiat) {
//       // On-ramp: fiat -> crypto
//       // Redirect to on-ramp endpoint by calling the handler logic
//       const onRampParams = { ...req.query };
//       const offers = await changellyClient.getOnRampOffers(onRampParams);
//       return res.json(offers);
//     } else if (!isFromFiat && isToFiat) {
//       // Off-ramp: crypto -> fiat
//       // Redirect to off-ramp endpoint by calling the handler logic
//       const offRampParams = { ...req.query };
//       const offers = await changellyClient.getOffRampOffers(offRampParams);
//       return res.json(offers);
//     } else {
//       return res.status(400).json({
//         error: 'Invalid currency pair',
//         message:
//           'Cannot determine flow type. Use /api/changelly/onramp/offers for fiat->crypto or /api/changelly/offramp/offers for crypto->fiat',
//         hint: 'currencyFrom should be fiat (EUR, USD, etc.) and currencyTo should be crypto (ETH, BTC, etc.) for on-ramp, or vice versa for off-ramp',
//         received: {
//           currencyFrom,
//           currencyTo,
//           detectedFromFiat: isFromFiat,
//           detectedToFiat: isToFiat,
//         },
//       });
//     }
//   } catch (error) {
//     console.error('[Changelly Error] Failed to route offers request:', {
//       error: error.message,
//       errorType: error.errorType,
//       errorDetails: error.errorDetails,
//       statusCode: error.statusCode,
//       stack: error.stack,
//       query: req.query,
//     });

//     const statusCode = error.statusCode || 500;
//     const errorResponse = {
//       error: 'Failed to process offers request',
//       message: error.message,
//     };

//     if (error.errorType) {
//       errorResponse.errorType = error.errorType;
//     }
//     if (error.errorDetails) {
//       errorResponse.errorDetails = error.errorDetails;
//     }

//     res.status(statusCode).json(errorResponse);
//   }
// });

// Get orders by a partner key (with optional filters)
// app.get('/api/changelly/orders', async (req, res) => {
//   if (!changellyClient) {
//     return res.status(503).json({
//       error: 'Changelly API not configured',
//       message: 'Changelly API keys are not set in environment variables',
//     });
//   }

//   try {
//     const {
//       startDate,
//       endDate,
//       orderId,
//       externalUserId,
//       externalOrderId,
//       status,
//       offset,
//       limit,
//     } = req.query;

//     // Build params object
//     const params = {};

//     // Handle date parameters
//     if (startDate) {
//       // Validate ISO date format
//       if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(startDate)) {
//         return res.status(400).json({
//           error: 'Invalid startDate format',
//           message:
//             'startDate must be in ISO 8601 format in UTC time zone (e.g., 2025-09-18T11:00:00.000Z)',
//         });
//       }
//       params.startDate = startDate;
//     }

//     if (endDate) {
//       // Validate ISO date format
//       if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(endDate)) {
//         return res.status(400).json({
//           error: 'Invalid endDate format',
//           message:
//             'endDate must be in ISO 8601 format in UTC time zone (e.g., 2025-09-18T11:00:00.000Z)',
//         });
//       }
//       params.endDate = endDate;
//     }

//     // Handle array parameters (can be comma-separated strings or arrays)
//     if (orderId) {
//       params.orderId = Array.isArray(orderId) ? orderId : orderId.split(',');
//     }

//     if (externalUserId) {
//       params.externalUserId = Array.isArray(externalUserId)
//         ? externalUserId
//         : externalUserId.split(',');
//     }

//     if (externalOrderId) {
//       params.externalOrderId = Array.isArray(externalOrderId)
//         ? externalOrderId
//         : externalOrderId.split(',');
//     }

//     // Validate status values
//     const validStatuses = [
//       'created',
//       'pending',
//       'hold',
//       'refunded',
//       'expired',
//       'failed',
//       'complete',
//     ];
//     if (status) {
//       const statusArray = Array.isArray(status) ? status : status.split(',');
//       const invalidStatuses = statusArray.filter(
//         (s) => !validStatuses.includes(s.toLowerCase())
//       );
//       if (invalidStatuses.length > 0) {
//         return res.status(400).json({
//           error: 'Invalid status values',
//           message: `Invalid status values: ${invalidStatuses.join(', ')}`,
//           validStatuses,
//         });
//       }
//       params.status = statusArray.map((s) => s.toLowerCase());
//     }

//     // Validate offset
//     if (offset !== undefined) {
//       const offsetNum = parseInt(offset);
//       if (isNaN(offsetNum) || offsetNum < 0) {
//         return res.status(400).json({
//           error: 'Invalid offset',
//           message: 'offset must be a non-negative integer (minimum: 0)',
//         });
//       }
//       params.offset = offsetNum;
//     }

//     // Validate limit
//     if (limit !== undefined) {
//       const limitNum = parseInt(limit);
//       if (isNaN(limitNum) || limitNum < 1 || limitNum > 100) {
//         return res.status(400).json({
//           error: 'Invalid limit',
//           message: 'limit must be an integer between 1 and 100',
//         });
//       }
//       params.limit = limitNum;
//     }

//     const ordersResponse = await changellyClient.getOrders(params);
//     res.json(ordersResponse);
//   } catch (error) {
//     console.error('[Changelly Error] Failed to fetch orders:', {
//       error: error.message,
//       errorType: error.errorType,
//       errorDetails: error.errorDetails,
//       statusCode: error.statusCode,
//       stack: error.stack,
//       query: req.query,
//     });

//     // Return appropriate status code based on error
//     const statusCode = error.statusCode || 500;

//     // Build error response with details
//     const errorResponse = {
//       error: 'Failed to fetch orders from Changelly',
//       message: error.message,
//     };

//     // Add error details if available (helpful for validation errors)
//     if (error.errorType) {
//       errorResponse.errorType = error.errorType;
//     }
//     if (error.errorDetails) {
//       errorResponse.errorDetails = error.errorDetails;
//     }

//     res.status(statusCode).json(errorResponse);
//   }
// });

// Get a specific order by order ID
app.get('/api/changelly/orders/:orderId', async (req, res) => {
  if (!changellyClient) {
    return res.status(503).json({
      error: 'Changelly API not configured',
      message: 'Changelly API keys are not set in environment variables',
    });
  }

  try {
    const { orderId } = req.params;

    // Validate orderId format (UUID format)
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        orderId
      )
    ) {
      return res.status(400).json({
        error: 'Invalid order ID format',
        message:
          'orderId must be a valid UUID format (e.g., 9fcbff98-7388-4b7d-b854-df9288ef35f1)',
      });
    }

    // Fetch orders filtered by orderId
    const params = {
      orderId: [orderId],
    };

    const ordersResponse = await changellyClient.getOrders(params);

    // Check if order was found
    if (!ordersResponse.orders || ordersResponse.orders.length === 0) {
      return res.status(404).json({
        error: 'Order not found',
        message: `Order with ID '${orderId}' was not found`,
        orderId,
      });
    }

    // Return the first (and should be only) order
    res.json({
      order: ordersResponse.orders[0],
      total: ordersResponse.total,
    });
  } catch (error) {
    console.error('[Changelly Error] Failed to fetch order:', {
      error: error.message,
      errorType: error.errorType,
      errorDetails: error.errorDetails,
      statusCode: error.statusCode,
      stack: error.stack,
      orderId: req.params.orderId,
    });

    // Return appropriate status code based on error
    const statusCode = error.statusCode || 500;

    // Build error response with details
    const errorResponse = {
      error: 'Failed to fetch order from Changelly',
      message: error.message,
      orderId: req.params.orderId,
    };

    // Add error details if available
    if (error.errorType) {
      errorResponse.errorType = error.errorType;
    }
    if (error.errorDetails) {
      errorResponse.errorDetails = error.errorDetails;
    }

    res.status(statusCode).json(errorResponse);
  }
});

// Create a crypto purchase order (on-ramp)
app.post('/api/changelly/orders', async (req, res) => {
  if (!changellyClient) {
    return res.status(503).json({
      error: 'Changelly API not configured',
      message: 'Changelly API keys are not set in environment variables',
    });
  }

  try {
    const {
      externalOrderId,
      externalUserId,
      providerCode,
      currencyFrom,
      currencyTo,
      amountFrom,
      country,
      walletAddress,
      state,
      ip,
      walletExtraId,
      paymentMethod,
      userAgent,
      metadata,
      returnSuccessUrl,
      returnFailedUrl,
    } = req.body;

    // Validate required fields
    const requiredFields = {
      externalOrderId,
      externalUserId,
      providerCode,
      currencyFrom,
      currencyTo,
      amountFrom,
      country,
      walletAddress,
    };

    const missingFields = Object.entries(requiredFields)
      .filter(([_, value]) => !value)
      .map(([key]) => key);

    if (missingFields.length > 0) {
      return res.status(400).json({
        error: 'Missing required fields',
        required: Object.keys(requiredFields),
        missing: missingFields,
        received: Object.fromEntries(
          Object.entries(requiredFields).map(([key, value]) => [key, !!value])
        ),
      });
    }

    // Validate amountFrom is a valid number
    if (isNaN(parseFloat(amountFrom)) || parseFloat(amountFrom) <= 0) {
      return res.status(400).json({
        error: 'Invalid amountFrom',
        message: 'amountFrom must be a valid positive number',
      });
    }

    // Validate country is ISO 3166-1 Alpha-2 format (2 uppercase letters)
    if (!/^[A-Z]{2}$/.test(country)) {
      return res.status(400).json({
        error: 'Invalid country code',
        message:
          'country must be a valid ISO 3166-1 Alpha-2 code (e.g., FR, US)',
      });
    }

    // Validate state is required if country is US
    if (country === 'US' && !state) {
      return res.status(400).json({
        error: 'State required for US',
        message:
          'state parameter is required when country is US (ISO 3166-2 code)',
      });
    }

    // Validate IP address format if provided
    if (ip && !/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) {
      return res.status(400).json({
        error: 'Invalid IP address',
        message: 'ip must be a valid IP address format',
      });
    }

    // Validate return URLs if provided
    if (returnSuccessUrl && !isValidUrl(returnSuccessUrl)) {
      return res.status(400).json({
        error: 'Invalid returnSuccessUrl',
        message: 'returnSuccessUrl must be a valid URL',
      });
    }

    if (returnFailedUrl && !isValidUrl(returnFailedUrl)) {
      return res.status(400).json({
        error: 'Invalid returnFailedUrl',
        message: 'returnFailedUrl must be a valid URL',
      });
    }

    // Validate wallet address format (basic check)
    if (
      !/^0x[a-fA-F0-9]{40}$/.test(walletAddress) &&
      !walletAddress.match(/^[a-zA-Z0-9]{25,}$/)
    ) {
      // Allow non-0x addresses for non-EVM chains
      console.warn(
        '[Changelly Warning] Wallet address format may be invalid:',
        walletAddress
      );
    }

    const params = {
      externalOrderId,
      externalUserId,
      providerCode,
      currencyFrom: currencyFrom.toUpperCase(),
      currencyTo: currencyTo.toUpperCase(),
      amountFrom,
      country: country.toUpperCase(),
      walletAddress,
    };

    // Add optional parameters if provided
    if (state) params.state = state;
    if (ip) params.ip = ip;
    if (walletExtraId) params.walletExtraId = walletExtraId;
    if (paymentMethod) params.paymentMethod = paymentMethod;
    if (userAgent) params.userAgent = userAgent;
    if (metadata) params.metadata = metadata;
    if (returnSuccessUrl) params.returnSuccessUrl = returnSuccessUrl;
    if (returnFailedUrl) params.returnFailedUrl = returnFailedUrl;

    const order = await changellyClient.createOrder(params);
    res.json(order);
  } catch (error) {
    console.error('[Changelly Error] Failed to create order:', {
      error: error.message,
      stack: error.stack,
      body: req.body,
    });

    // Try to extract error details from Changelly API response
    let statusCode = 500;
    let errorMessage = error.message;

    // Check if error message contains status code
    const statusMatch = error.message.match(/\((\d+)\)/);
    if (statusMatch) {
      statusCode = parseInt(statusMatch[1]);
    }

    res.status(statusCode).json({
      error: 'Failed to create order with Changelly',
      message: errorMessage,
    });
  }
});

// Create a crypto sell order (off-ramp)
app.post('/api/changelly/offramp/orders', async (req, res) => {
  if (!changellyClient) {
    return res.status(503).json({
      error: 'Changelly API not configured',
      message: 'Changelly API keys are not set in environment variables',
    });
  }

  try {
    const {
      externalOrderId,
      externalUserId,
      providerCode,
      currencyFrom,
      currencyTo,
      amountFrom,
      country,
      refundAddress,
      state,
      ip,
      paymentMethod,
      userAgent,
      metadata,
    } = req.body;

    // Validate required fields
    const requiredFields = {
      externalOrderId,
      externalUserId,
      providerCode,
      currencyFrom,
      currencyTo,
      amountFrom,
      country,
      refundAddress,
    };

    const missingFields = Object.entries(requiredFields)
      .filter(([_, value]) => !value)
      .map(([key]) => key);

    if (missingFields.length > 0) {
      return res.status(400).json({
        error: 'Missing required fields',
        required: Object.keys(requiredFields),
        missing: missingFields,
        received: Object.fromEntries(
          Object.entries(requiredFields).map(([key, value]) => [key, !!value])
        ),
      });
    }

    // Validate amountFrom is a valid number
    if (isNaN(parseFloat(amountFrom)) || parseFloat(amountFrom) <= 0) {
      return res.status(400).json({
        error: 'Invalid amountFrom',
        message: 'amountFrom must be a valid positive number',
      });
    }

    // Validate country is ISO 3166-1 Alpha-2 format (2 uppercase letters)
    if (!/^[A-Z]{2}$/.test(country)) {
      return res.status(400).json({
        error: 'Invalid country code',
        message:
          'country must be a valid ISO 3166-1 Alpha-2 code (e.g., FR, US)',
      });
    }

    // Validate state is required if country is US
    if (country === 'US' && !state) {
      return res.status(400).json({
        error: 'State required for US',
        message:
          'state parameter is required when country is US (ISO 3166-2 code)',
      });
    }

    // Validate IP address format if provided
    if (ip && !/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) {
      return res.status(400).json({
        error: 'Invalid IP address',
        message: 'ip must be a valid IP address format',
      });
    }

    // Validate refund address format (basic check)
    if (
      !/^0x[a-fA-F0-9]{40}$/.test(refundAddress) &&
      !refundAddress.match(/^[a-zA-Z0-9]{25,}$/)
    ) {
      // Allow non-0x addresses for non-EVM chains
      console.warn(
        '[Changelly Warning] Refund address format may be invalid:',
        refundAddress
      );
    }

    const params = {
      externalOrderId,
      externalUserId,
      providerCode,
      currencyFrom: currencyFrom.toUpperCase(),
      currencyTo: currencyTo.toUpperCase(),
      amountFrom: parseFloat(amountFrom), // Convert to number as per API docs
      country: country.toUpperCase(),
      refundAddress,
    };

    // Add optional parameters if provided
    if (state) params.state = state;
    if (ip) params.ip = ip;
    if (paymentMethod) params.paymentMethod = paymentMethod;
    if (userAgent) params.userAgent = userAgent;
    if (metadata) params.metadata = metadata;

    const order = await changellyClient.createOffRampOrder(params);
    res.json(order);
  } catch (error) {
    console.error('[Changelly Error] Failed to create off-ramp order:', {
      error: error.message,
      errorType: error.errorType,
      errorDetails: error.errorDetails,
      statusCode: error.statusCode,
      stack: error.stack,
      body: req.body,
    });

    // Try to extract error details from Changelly API response
    let statusCode = error.statusCode || 500;
    let errorMessage = error.message;

    // Build error response with details
    const errorResponse = {
      error: 'Failed to create off-ramp order with Changelly',
      message: errorMessage,
    };

    if (error.errorType) {
      errorResponse.errorType = error.errorType;
    }
    if (error.errorDetails) {
      errorResponse.errorDetails = error.errorDetails;
    }

    res.status(statusCode).json(errorResponse);
  }
});

// Changelly webhook endpoint for receiving order status updates
// Based on https://fiat-api.changelly.com/docs/Webhooks-guide/Callbacks-receiving
app.post(
  '/api/v1/production/callback/changelly-fiat-api-callback',
  async (req, res) => {
    try {
      const apiKey = req.headers['x-callback-api-key'];
      const signature = req.headers['x-callback-signature'];
      const payload = req.body;

      // Log incoming webhook (for debugging)
      console.log('[Changelly Webhook] Received webhook:', {
        hasApiKey: !!apiKey,
        hasSignature: !!signature,
        orderId: payload?.orderId,
        status: payload?.status,
        externalOrderId: payload?.externalOrderId,
        timestamp: new Date().toISOString(),
      });

      // Step 1: Verify API key first
      const expectedApiKey = process.env.CHANGELLY_API_PUBLIC_KEY;
      if (!expectedApiKey) {
        console.error(
          '[Changelly Webhook] CHANGELLY_API_PUBLIC_KEY not configured'
        );
        return res.status(503).json({
          status: 'error',
          message: 'Webhook API key not configured',
        });
      }

      if (apiKey !== expectedApiKey) {
        console.warn('[Changelly Webhook] Invalid API key:', {
          received: apiKey,
          expected: expectedApiKey,
          ip: req.ip,
        });
        return res.status(400).json({
          status: 'error',
          message: 'Invalid API key',
        });
      }

      // Step 2: Verify signature
      let publicKey =
        process.env.CHANGELLY_CALLBACK_PUBLIC_KEY ||
        process.env.CHANGELLY_API_PUBLIC_KEY;

      // If public key not found in env vars, try to derive from private key
      if (!publicKey && process.env.CHANGELLY_API_PRIVATE_KEY) {
        try {
          const publicKeyObject = extractPublicKeyFromPrivate(
            process.env.CHANGELLY_API_PRIVATE_KEY
          );
          // Export public key as PEM string
          publicKey = publicKeyObject.export({
            type: 'pkcs1',
            format: 'pem',
          });
          console.log(
            '[Changelly Webhook] Derived public key from CHANGELLY_API_PRIVATE_KEY for signature verification'
          );
        } catch (error) {
          console.error(
            '[Changelly Webhook] Failed to derive public key from private key:',
            error.message
          );
        }
      }

      if (!publicKey) {
        console.error('[Changelly Webhook] Public key not found.');
        return res.status(503).json({
          status: 'error',
          message: 'Webhook public key not configured.',
        });
      }

      // Validate payload has orderId (required for signature verification)
      if (!payload || !payload.orderId) {
        console.warn('[Changelly Webhook] Invalid payload - missing orderId');
        return res.status(400).json({
          status: 'error',
          message: 'Invalid payload - orderId is required',
        });
      }

      // Verify signature using RSA-SHA256
      // Signature is of JSON.stringify({orderId: payload.orderId})
      // As per Changelly sample code: _validateSignature(signature, signaturePayload)
      const signaturePayload = JSON.stringify({ orderId: payload.orderId });

      // Debug: Log signature details in development
      console.log('[Changelly Webhook] Signature verification:', {
        orderId: payload.orderId,
        signaturePayload,
        signatureLength: signature?.length,
        publicKeySource: process.env.CHANGELLY_CALLBACK_PUBLIC_KEY
          ? 'CALLBACK_PUBLIC_KEY'
          : process.env.CHANGELLY_API_PUBLIC_KEY
          ? 'API_PUBLIC_KEY'
          : 'derived from PRIVATE_KEY',
      });

      const isValidSignature = validateWebhookSignature(
        signature,
        payload,
        publicKey
      );

      if (!isValidSignature) {
        console.warn('[Changelly Webhook] Invalid signature:', {
          orderId: payload.orderId,
          ip: req.ip,
          signatureLength: signature?.length,
          publicKeyAvailable: !!publicKey,
        });
        return res.status(400).json({
          status: 'error',
          message: 'Invalid signature',
        });
      }

      console.log('[Changelly Webhook] Signature verification PASSED');

      // Store/update order status
      const updatedOrder = updateOrderStatus(payload);

      console.log('[Changelly Webhook] Order status updated successfully:', {
        orderId: updatedOrder.orderId,
        status: updatedOrder.status,
        externalOrderId: updatedOrder.externalOrderId,
      });

      // Return success response
      res.status(200).json({
        status: 'success',
      });
    } catch (error) {
      console.error('[Changelly Webhook] Error processing webhook:', {
        error: error.message,
        stack: error.stack,
        body: req.body,
        headers: {
          'x-callback-api-key': req.headers['x-callback-api-key'],
          'x-callback-signature': req.headers['x-callback-signature']
            ? 'present'
            : 'missing',
        },
      });

      // Return error response
      res.status(500).json({
        status: 'error',
        message: 'Internal server error processing webhook',
      });
    }
  }
);

// Changelly webhook endpoint for testing (without signature verification)
// Based on https://fiat-api.changelly.com/docs/Webhooks-guide/Callbacks-receiving
app.post(
  '/api/v1/test/callback/changelly-fiat-api-callback',
  async (req, res) => {
    try {
      const apiKey = req.headers['x-callback-api-key'];
      const payload = req.body;

      // Log incoming webhook (for debugging)
      console.log('[Changelly Webhook Test] Received webhook:', {
        hasApiKey: !!apiKey,
        orderId: payload?.orderId,
        status: payload?.status,
        externalOrderId: payload?.externalOrderId,
        timestamp: new Date().toISOString(),
      });

      // Step 1: Verify API key first
      const expectedApiKey = process.env.CHANGELLY_API_PUBLIC_KEY;
      if (!expectedApiKey) {
        console.error(
          '[Changelly Webhook Test] CHANGELLY_API_PUBLIC_KEY not configured'
        );
        return res.status(503).json({
          status: 'error',
          message: 'Webhook API key not configured',
        });
      }

      if (apiKey !== expectedApiKey) {
        console.warn('[Changelly Webhook Test] Invalid API key:', {
          received: apiKey,
          expected: expectedApiKey,
          ip: req.ip,
        });
        return res.status(400).json({
          status: 'error',
          message: 'Invalid API key',
        });
      }

      // Step 2: Validate payload has orderId (signature verification skipped for testing)
      if (!payload || !payload.orderId) {
        console.warn(
          '[Changelly Webhook Test] Invalid payload - missing orderId'
        );
        return res.status(400).json({
          status: 'error',
          message: 'Invalid payload - orderId is required',
        });
      }

      console.log(
        '[Changelly Webhook Test] Signature verification SKIPPED (test endpoint)'
      );

      // Store/update order status
      const updatedOrder = updateOrderStatus(payload);

      console.log(
        '[Changelly Webhook Test] Order status updated successfully:',
        {
          orderId: updatedOrder.orderId,
          status: updatedOrder.status,
          externalOrderId: updatedOrder.externalOrderId,
        }
      );

      // Return success response
      res.status(200).json({
        status: 'success',
      });
    } catch (error) {
      console.error('[Changelly Webhook Test] Error processing webhook:', {
        error: error.message,
        stack: error.stack,
        body: req.body,
        headers: {
          'x-callback-api-key': req.headers['x-callback-api-key'],
        },
      });

      // Return error response
      res.status(500).json({
        status: 'error',
        message: 'Internal server error processing webhook',
      });
    }
  }
);

// Test endpoint for simulating webhooks (development/staging only)
// SECURITY: Only enabled in non-production environments
// if (process.env.NODE_ENV !== 'production') {

//   // Test endpoint to generate sample webhook signatures
//   // app.post('/api/changelly/webhook/generate-signature', async (req, res) => {
//   //   try {
//   //     const { orderId } = req.body;

//   //     if (!orderId) {
//   //       return res.status(400).json({
//   //         status: 'error',
//   //         message: 'orderId is required',
//   //       });
//   //     }

//   //     // Get private key for signing
//   //     const privateKey = process.env.CHANGELLY_API_PRIVATE_KEY;
//   //     if (!privateKey) {
//   //       return res.status(503).json({
//   //         status: 'error',
//   //         message:
//   //           'CHANGELLY_API_PRIVATE_KEY not configured. Cannot generate signature.',
//   //       });
//   //     }

//   //     // Generate signature
//   //     const signature = generateWebhookSignature(orderId, privateKey);

//   //     // Get API key for the header
//   //     const apiKey = process.env.CHANGELLY_API_PUBLIC_KEY;

//   //     res.json({
//   //       status: 'success',
//   //       orderId,
//   //       signature,
//   //       headers: {
//   //         'x-callback-api-key': apiKey || 'CHANGELLY_API_PUBLIC_KEY',
//   //         'x-callback-signature': signature,
//   //       },
//   //       curlExample: `curl -X POST http://localhost:${PORT}/api/v1/production/callback/changelly-fiat-api-callback \\
//   // -H "Content-Type: application/json" \\
//   // -H "x-callback-api-key: ${apiKey || 'YOUR_API_KEY'}" \\
//   // -H "x-callback-signature: ${signature}" \\
//   // -d '{
//   //   "orderId": "${orderId}",
//   //   "status": "complete",
//   //   "externalOrderId": "test_${orderId}",
//   //   "providerCode": "wert",
//   //   "currencyFrom": "USD",
//   //   "currencyTo": "ETH",
//   //   "amountFrom": "100"
//   // }'`,
//   //     });
//   //   } catch (error) {
//   //     console.error('[Generate Signature] Error:', {
//   //       error: error.message,
//   //       stack: error.stack,
//   //     });

//   //     res.status(500).json({
//   //       status: 'error',
//   //       message: 'Failed to generate signature',
//   //       error: error.message,
//   //     });
//   //   }
//   // });

//   console.log(
//     `[Test Mode] Signature generator endpoint enabled: POST http://localhost:${PORT}/api/changelly/webhook/generate-signature`
//   );

//   // Test endpoint to verify signature generation and validation work together
//   app.post('/api/changelly/webhook/test-signature', async (req, res) => {
//     try {
//       const { orderId } = req.body;

//       if (!orderId) {
//         return res.status(400).json({
//           status: 'error',
//           message: 'orderId is required',
//         });
//       }

//       // Get keys
//       const privateKey = process.env.CHANGELLY_API_PRIVATE_KEY;
//       const publicKey =
//         process.env.CHANGELLY_CALLBACK_PUBLIC_KEY ||
//         process.env.CHANGELLY_API_PUBLIC_KEY;

//       if (!privateKey) {
//         return res.status(503).json({
//           status: 'error',
//           message: 'CHANGELLY_API_PRIVATE_KEY not configured',
//         });
//       }

//       // IMPORTANT: Always derive public key from private key to ensure they match
//       // This is the most reliable way to ensure key pair matching
//       // If your configured public key doesn't match, this will still work
//       let publicKeyForVerification;
//       let publicKeySource = 'derived from private key';

//       try {
//         const publicKeyObject = extractPublicKeyFromPrivate(privateKey);
//         publicKeyForVerification = publicKeyObject.export({
//           type: 'pkcs1',
//           format: 'pem',
//         });
//       } catch (error) {
//         return res.status(503).json({
//           status: 'error',
//           message: 'Failed to derive public key from private key',
//           error: error.message,
//         });
//       }

//       // Generate signature
//       const signature = generateWebhookSignature(orderId, privateKey);

//       // Create test payload
//       const testPayload = {
//         orderId,
//         status: 'complete',
//         externalOrderId: `test_${orderId}`,
//       };

//       // Verify signature
//       const isValid = validateWebhookSignature(
//         signature,
//         testPayload,
//         publicKeyForVerification
//       );

//       res.json({
//         status: isValid ? 'success' : 'error',
//         message: isValid
//           ? 'Signature generation and validation work correctly!'
//           : 'Signature validation failed - keys may not match',
//         orderId,
//         signature,
//         signatureLength: signature.length,
//         isValid,
//         keys: {
//           privateKeyConfigured: !!privateKey,
//           publicKeyConfigured: !!publicKey,
//           publicKeySource,
//           note:
//             publicKeySource === 'derived from private key'
//               ? 'Using derived public key to ensure matching key pair. If validation fails, your configured public key may not match your private key.'
//               : 'Using configured public key',
//         },
//         testPayload,
//       });
//     } catch (error) {
//       console.error('[Test Signature] Error:', {
//         error: error.message,
//         stack: error.stack,
//       });

//       res.status(500).json({
//         status: 'error',
//         message: 'Failed to test signature',
//         error: error.message,
//       });
//     }
//   });

//   console.log(
//     `[Test Mode] Signature test endpoint enabled: POST http://localhost:${PORT}/api/changelly/webhook/test-signature`
//   );
// }

// Get order status by order ID
// Need to use web socket for real-time updates
app.get('/api/changelly/orders/:orderId/status', async (req, res) => {
  try {
    const { orderId } = req.params;

    // Validate orderId format (UUID format)
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        orderId
      )
    ) {
      return res.status(400).json({
        error: 'Invalid order ID format',
        message:
          'orderId must be a valid UUID format (e.g., 9fcbff98-7388-4b7d-b854-df9288ef35f1)',
      });
    }

    // Check in-memory storage first
    const order = changellyOrders.get(orderId);

    if (order) {
      // Return order status from local storage
      return res.json({
        orderId: order.orderId,
        externalOrderId: order.externalOrderId,
        externalUserId: order.externalUserId,
        status: order.status,
        providerCode: order.providerCode,
        currencyFrom: order.currencyFrom,
        currencyTo: order.currencyTo,
        amountFrom: order.amountFrom,
        walletAddress: order.walletAddress,
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
        payinAmount: order.payinAmount,
        payoutAmount: order.payoutAmount,
        payinCurrency: order.payinCurrency,
        payoutCurrency: order.payoutCurrency,
      });
    }

    // If not found in local storage, try fetching from Changelly API
    if (changellyClient) {
      try {
        const ordersResponse = await changellyClient.getOrders({
          orderId: [orderId],
        });

        if (ordersResponse.orders && ordersResponse.orders.length > 0) {
          const apiOrder = ordersResponse.orders[0];

          // Store in local storage for future lookups
          updateOrderStatus(apiOrder);

          return res.json({
            orderId: apiOrder.orderId,
            externalOrderId: apiOrder.externalOrderId,
            externalUserId: apiOrder.externalUserId,
            status: apiOrder.status,
            providerCode: apiOrder.providerCode,
            currencyFrom: apiOrder.currencyFrom,
            currencyTo: apiOrder.currencyTo,
            amountFrom: apiOrder.amountFrom,
            walletAddress: apiOrder.walletAddress,
            createdAt: apiOrder.createdAt,
            updatedAt: apiOrder.updatedAt,
            payinAmount: apiOrder.payinAmount,
            payoutAmount: apiOrder.payoutAmount,
            payinCurrency: apiOrder.payinCurrency,
            payoutCurrency: apiOrder.payoutCurrency,
          });
        }
      } catch (apiError) {
        console.error(
          '[Changelly Order Status] Failed to fetch from API:',
          apiError.message
        );
        // Continue to return 404 if API call fails
      }
    }

    // Order not found
    return res.status(404).json({
      error: 'Order not found',
      message: `Order with ID '${orderId}' was not found`,
      orderId,
      hint: 'Order may not exist or webhook has not been received yet',
    });
  } catch (error) {
    console.error('[Changelly Order Status] Error:', {
      error: error.message,
      stack: error.stack,
      orderId: req.params.orderId,
    });

    res.status(500).json({
      error: 'Internal server error',
      message: error.message,
    });
  }
});

// Helper function to validate URLs
function isValidUrl(string) {
  try {
    const url = new URL(string);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch (_) {
    return false;
  }
}

// Error handling middleware
app.use((err, req, res, next) => {
  console.error('[Server Error] Unhandled error:', {
    error: err.message,
    name: err.name,
    stack: err.stack,
    request: {
      method: req.method,
      path: req.path,
      body: req.body,
      query: req.query,
      params: req.params,
      ip: req.ip,
      headers: req.headers,
    },
  });
  res.status(500).json({
    error: 'Internal server error',
    message: err.message,
  });
});

// Start server
app.listen(PORT, () => {
  console.log(`Swap Backend Server running on http://localhost:${PORT}`);
  console.log(`Health check: http://localhost:${PORT}/health`);
  console.log(`Swap endpoint: POST http://localhost:${PORT}/api/swap/route`);
  console.log(
    `Bridge endpoint: POST http://localhost:${PORT}/api/bridge/route (requires 'type' param: 'onramp' or 'offramp')`
  );
  if (changellyClient) {
    console.log(
      `Changelly currencies: GET http://localhost:${PORT}/api/changelly/currencies`
    );
    console.log(
      `Changelly currency: GET http://localhost:${PORT}/api/changelly/currencies/:ticker`
    );
    console.log(
      `Changelly available countries: GET http://localhost:${PORT}/api/changelly/countries`
    );
    console.log(
      `Changelly on-ramp offers: GET http://localhost:${PORT}/api/changelly/onramp/offers`
    );
    console.log(
      `Changelly off-ramp offers: GET http://localhost:${PORT}/api/changelly/offramp/offers`
    );
    console.log(
      `Changelly offers (auto-detect): GET http://localhost:${PORT}/api/changelly/offers`
    );
    console.log(
      `Changelly get orders: GET http://localhost:${PORT}/api/changelly/orders`
    );
    console.log(
      `Changelly get order by ID: GET http://localhost:${PORT}/api/changelly/orders/:orderId`
    );
    console.log(
      `Changelly create order (on-ramp): POST http://localhost:${PORT}/api/changelly/orders`
    );
    console.log(
      `Changelly create order (off-ramp): POST http://localhost:${PORT}/api/changelly/offramp/orders`
    );
    console.log(
      `Changelly webhook: POST http://localhost:${PORT}/api/v1/production/callback/changelly-fiat-api-callback`
    );
    console.log(
      `Changelly webhook (test, no signature): POST http://localhost:${PORT}/api/v1/test/callback/changelly-fiat-api-callback`
    );
    console.log(
      `Changelly order status: GET http://localhost:${PORT}/api/changelly/orders/:orderId/status`
    );
  }
});
