# Swap Backend Server

Backend server that orchestrates LI.FI swaps. The server fetches swap routes and returns prepared transactions that the frontend executes via Privy smart wallet signatures.

## Setup

1. **Install dependencies:**

   ```bash
   npm install
   ```

2. **Configure environment:**

   ```bash
   cp .env.example .env
   # Edit .env with your settings
   ```

3. **Start the server:**
   
   **Option A: Direct Node.js (Development)**
   ```bash
   npm start
   # Or for development with auto-reload:
   npm run dev
   ```
   
   **Option B: PM2 (Production)**
   
   Install PM2 globally (if not already installed):
   ```bash
   npm install -g pm2
   ```
   
   Start with PM2:
   ```bash
   # Production mode
   npm run pm2:start
   
   # Development mode (with auto-restart)
   npm run pm2:start:dev
   ```
   
   PM2 Management Commands:
   ```bash
   npm run pm2:status    # Check status
   npm run pm2:logs      # View logs
   npm run pm2:monit     # Monitor resources
   npm run pm2:restart   # Restart app
   npm run pm2:stop      # Stop app
   npm run pm2:delete    # Remove from PM2
   ```
   
   Or use PM2 directly:
   ```bash
   pm2 start ecosystem.config.js
   pm2 logs swap-backend
   pm2 restart swap-backend
   pm2 stop swap-backend
   pm2 delete swap-backend
   pm2 save  # Save process list for auto-start on reboot
   pm2 startup  # Generate startup script for system reboot
   ```

## API Endpoints

### `POST /api/swap/route`

Get swap route from LI.FI and return prepared transactions.

**Request Body:**

```json
{
  "fromToken": "0x...HYPE_TOKEN_ADDRESS",
  "toToken": "0x...USDT0_TOKEN_ADDRESS",
  "amountWei": "1000000000000000000",
  "chainId": 999,
  "fromAddress": "0x...SMART_WALLET_ADDRESS"
}
```

**Response:**

```json
{
  "transactions": [
    {
      "to": "0x...DEX_CONTRACT",
      "data": "0x...SWAP_CALLDATA",
      "value": "0"
    }
  ],
  "quote": {
    "fromAmount": "1000000000000000000",
    "toAmount": "9800000000000000000",
    "toAmountMin": "9702000000000000000",
    "gasCosts": [...],
    "estimatedDuration": 60
  },
  "routeId": "route-abc-123",
  "slippage": 0.01
}
```

**Error Responses:**

- `400` - Missing or invalid request parameters
- `403` - Token not in allowlist (if configured)
- `404` - No routes found
- `500` - Server or LI.FI API error

## Configuration

### Environment Variables

- `PORT` - Server port (default: 3000)
- `LIFI_API_KEY` - **Recommended**: LI.FI API key for higher rate limits (optional, but recommended for production)
  - Without API key: 200 requests per 2 hours (quote endpoints) / 20 requests per minute (other endpoints)
  - With API key: 200 requests per minute (all endpoints)
  - Request at: [https://portal.li.fi](https://portal.li.fi)
- `SLIPPAGE_TOLERANCE` - Max slippage allowed (default: 0.01 = 1%)
- `MAX_PRICE_IMPACT` - Max price impact (default: 0.05 = 5%)
- `ALLOWED_FROM_TOKENS` - Comma-separated list of allowed source tokens (optional)
- `ALLOWED_TO_TOKENS` - Comma-separated list of allowed destination tokens (optional)

## Security Features

- Input validation (addresses, amounts, chainId)
- Token allowlist (optional)
- Slippage protection
- Price impact limits
- ChainId validation (only HyperEVM supported)

## Flow

1. Frontend sends swap request to backend
2. Backend validates request
3. Backend calls LI.FI API to get routes
4. Backend selects best route
5. Backend extracts transactions from route
6. Backend returns transactions to frontend
7. Frontend executes transactions via Privy smart wallet (user signs)
8. Swap completes on-chain

## Notes

- Backend **never** holds user funds or private keys
- All transactions are executed by the frontend using Privy smart wallet
- Backend only orchestrates route finding and validation
