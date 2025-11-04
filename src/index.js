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
    const { fromToken, toToken, amountWei, chainId, fromAddress } = req.body;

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
    if (chainId !== 999) {
      return res.status(400).json({
        error: 'Only HyperEVM (chainId: 999) is supported',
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
    const slippage = parseFloat(process.env.SLIPPAGE_TOLERANCE || '0.01'); // 1% default

    const routesRequest = {
      fromChainId: chainId,
      toChainId: chainId,
      fromTokenAddress: fromToken,
      toTokenAddress: toToken,
      fromAddress: fromAddress,
      toAddress: fromAddress, // Swap to same address
      fromAmount: amountWei,
      options: {
        slippage,
        allowSwitchChain: false,
        maxPriceImpact: parseFloat(process.env.MAX_PRICE_IMPACT || '0.05'), // 5% default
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
    const bestRoute = routesResponse.routes[0];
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
      slippage,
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
});
