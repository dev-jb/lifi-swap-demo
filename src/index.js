import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { getRoutes, getStepTransaction, config as lifiConfig } from '@lifi/sdk';

dotenv.config();

// Configure LI.FI SDK with API key if provided (optional but recommended for higher rate limits)
if (process.env.LIFI_API_KEY) {
  lifiConfig.set({
    apiKey: process.env.LIFI_API_KEY,
    integrator: 'swap-backend',
  });
  console.log('LI.FI API key configured (higher rate limits enabled)');
} else {
  console.log('LI.FI API key not set - using free tier rate limits');
  console.log(
    '   For production, set LIFI_API_KEY in .env (request at: https://portal.li.fi)'
  );
}

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors());
app.use(express.json());

// Helper function to check if a route uses AcrossV4 bridge
const isAcrossV4Route = (route) => {
  if (!route || !route.steps) {
    return false;
  }

  // Check if any step uses Across bridge
  // AcrossV4 tool name in LI.FI is typically "across" or "acrossv4"
  return route.steps.some((step) => {
    const tool = step.tool?.toLowerCase() || '';
    return tool.includes('across');
  });
};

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
      fromToken,
      toToken,
      amountWei,
      chainId,
      fromAddress,
      slippage: userSlippage, // Optional: user-provided slippage (0.01 = 1%)
      maxPriceImpact: userMaxPriceImpact, // Optional: user-provided max price impact (0.05 = 5%)
    } = req.body;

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
    // Note: Native tokens (like HYPE) use 0x0000...0000, which is valid
    if (
      !/^0x[a-fA-F0-9]{40}$/.test(fromToken) ||
      !/^0x[a-fA-F0-9]{40}$/.test(toToken)
    ) {
      return res.status(400).json({
        error: 'Invalid token address format',
      });
    }

    // If swapping native token (zero address), validate it's allowed
    // For HYPE -> USDT0: HYPE (fromToken) can be zero address (native), USDT0 (toToken) cannot be
    const isFromNative =
      fromToken === '0x0000000000000000000000000000000000000000';
    const isToNative = toToken === '0x0000000000000000000000000000000000000000';

    if (isToNative && !isFromNative) {
      return res.status(400).json({
        error: 'Cannot swap to native token (toToken cannot be zero address)',
      });
    }

    if (!/^0x[a-fA-F0-9]{40}$/.test(fromAddress)) {
      return res.status(400).json({
        error: 'Invalid wallet address format',
      });
    }

    // Validate chainId (HyperEVM = 999)
    // if (chainId !== 999) {
    //   return res.status(400).json({
    //     error: 'Only HyperEVM (chainId: 999) is supported',
    //   });
    // }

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
    const {
      fromToken,
      toToken,
      amountWei,
      fromChainId,
      fromAddress,
      toChainId,
      toAddress,
      slippage: userSlippage, // Optional: user-provided slippage (0.01 = 1%)
      maxPriceImpact: userMaxPriceImpact, // Optional: user-provided max price impact (0.05 = 5%)
    } = req.body;

    const sourceChainId = fromChainId;

    // Validate required fields
    if (
      !fromToken ||
      !toToken ||
      !amountWei ||
      !sourceChainId ||
      !fromAddress
    ) {
      const errorResponse = {
        error: 'Missing required fields',
        required: [
          'fromToken',
          'toToken',
          'amountWei',
          'fromChainId',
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
          fromChainId: !!fromChainId,
          sourceChainId: !!sourceChainId,
          fromAddress: !!fromAddress,
        },
        body: req.body,
      });
      return res.status(400).json(errorResponse);
    }

    // For bridge, destination chain is required (default to Arbitrum if not provided)
    const destinationChainId = toChainId || 42161; // Arbitrum
    const destinationAddress = toAddress || fromAddress;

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

    if (destinationAddress && !/^0x[a-fA-F0-9]{40}$/.test(destinationAddress)) {
      return res.status(400).json({
        error: 'Invalid destination wallet address format',
      });
    }

    // Validate chainId (HyperEVM = 999 for source chain)
    // if (sourceChainId !== 999) {
    //   return res.status(400).json({
    //     error: 'Only HyperEVM (chainId: 999) is supported as source chain',
    //   });
    // }

    // Validate destination chainId (Arbitrum = 42161)
    // if (destinationChainId !== 42161) {
    //   return res.status(400).json({
    //     error:
    //       'Only Arbitrum (chainId: 42161) is supported as destination chain',
    //   });
    // }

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
      `[Bridge Request] ${fromToken} → ${toToken}, Amount: ${amountWei} wei, From Chain: ${sourceChainId}, To Chain: ${destinationChainId}`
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
      fromAddress: fromAddress,
      toAddress: destinationAddress,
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
      console.error('[LI.FI Error] Failed to fetch bridge routes:', {
        error: error.message,
        name: error.name,
        stack: error.stack,
        request: {
          fromToken,
          toToken,
          amountWei,
          fromChainId: sourceChainId,
          fromAddress,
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
      console.warn('[API Response] No bridge routes found:', {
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

    // Filter routes to only include AcrossV4 bridges
    const acrossV4Routes = routesResponse.routes.filter(isAcrossV4Route);

    if (acrossV4Routes.length === 0) {
      const errorResponse = {
        error: 'No AcrossV4 bridge routes found',
        message:
          'LI.FI could not find a valid AcrossV4 route for this bridge. Available bridges: ' +
          routesResponse.routes
            .map((route) => {
              const tools =
                route.steps
                  ?.map((step) => step.tool)
                  .filter(Boolean)
                  .join(', ') || 'unknown';
              return tools;
            })
            .join('; '),
      };
      console.warn('[API Response] No AcrossV4 bridge routes found:', {
        statusCode: 404,
        request: {
          fromToken,
          toToken,
          amountWei,
          fromChainId: sourceChainId,
          toChainId: destinationChainId,
        },
        totalRoutes: routesResponse.routes.length,
        availableBridges: routesResponse.routes.map((route) => ({
          routeId: route.id,
          tools: route.steps?.map((step) => step.tool).filter(Boolean) || [],
        })),
        error: errorResponse.error,
      });
      return res.status(404).json(errorResponse);
    }

    console.log(
      `[Bridge Route] Filtered to ${acrossV4Routes.length} AcrossV4 route(s) out of ${routesResponse.routes.length} total route(s)`
    );

    // Select best AcrossV4 route (first route is typically best)
    let bestRoute = acrossV4Routes[0];

    // Calculate auto slippage if user didn't provide one
    let finalSlippage = initialSlippage;
    if (userSlippage === undefined) {
      const autoSlippage = calculateAutoSlippage(bestRoute);

      // If auto slippage differs significantly from initial (>20% difference), re-fetch routes
      const slippageDiff = Math.abs(autoSlippage - initialSlippage);
      const significantDiff = slippageDiff > initialSlippage * 0.2; // 20% threshold

      if (significantDiff && autoSlippage > initialSlippage) {
        console.log(
          '[Auto Slippage] Re-fetching bridge routes with optimized slippage:',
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
            // Filter to only AcrossV4 routes
            const optimizedAcrossV4Routes =
              optimizedRoutesResponse.routes.filter(isAcrossV4Route);
            if (optimizedAcrossV4Routes.length > 0) {
              bestRoute = optimizedAcrossV4Routes[0];
              routesResponse = optimizedRoutesResponse;
              finalSlippage = autoSlippage;
              console.log(
                '[Auto Slippage] Successfully re-fetched AcrossV4 bridge routes with optimized slippage'
              );
            } else {
              console.warn(
                '[Auto Slippage] Re-fetched routes but no AcrossV4 routes found, using initial route'
              );
            }
          }
        } catch (refetchError) {
          console.warn(
            '[Auto Slippage] Failed to re-fetch bridge routes with optimized slippage, using initial route:',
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
          stepTransactions.push({
            to: tx.to,
            data: tx.data || '0x',
            value: tx.value ? String(tx.value) : undefined,
            chainId: step.action.fromChainId, // Include chain ID for each transaction
          });
        } else if (step.includedSteps && step.includedSteps.length > 0) {
          // Handle steps with includedSteps (LI.FI wraps multiple steps)
          for (const includedStep of step.includedSteps) {
            try {
              const includedStepWithTx = await getStepTransaction(includedStep);
              if (includedStepWithTx.transactionRequest) {
                const tx = includedStepWithTx.transactionRequest;
                stepTransactions.push({
                  to: tx.to,
                  data: tx.data || '0x',
                  value: tx.value ? String(tx.value) : undefined,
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
      console.error('[Bridge Route Error] No executable transactions found:', {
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
      `[Bridge Route] Found route with ${stepsWithTransactions.length} step(s) and ${transactions.length} transaction(s), Quote: ${quote.toAmount} expected output, From Chain: ${sourceChainId}, To Chain: ${destinationChainId}`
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
    };

    // Log successful response
    console.log('[API Response] Bridge route response:', {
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
    `Bridge endpoint: POST http://localhost:${PORT}/api/bridge/route`
  );
});
