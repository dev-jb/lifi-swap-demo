/**
 * Changelly Fiat API Client
 * https://fiat-api.changelly.com/docs
 */

import fetch from 'node-fetch';
import { generateSignature } from './signature.js';

const BASE_URL = 'https://fiat-api.changelly.com';

export class ChangellyClient {
  constructor(config) {
    this.config = config;
  }

  /**
   * Makes an authenticated request to the Changelly API
   */
  async makeRequest(endpoint, method = 'GET', body = null) {
    const path = `${BASE_URL}${endpoint}`;
    const message = body || {};

    // Generate signature
    const signature = generateSignature(
      path,
      message,
      this.config.apiPrivateKey
    );

    // Prepare request options
    const options = {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-Api-Key': this.config.apiPublicKey,
        'X-Api-Signature': signature,
      },
    };

    // Add body for POST requests
    if (method === 'POST' && body) {
      options.body = JSON.stringify(body);
    }

    // Log request details in development (without sensitive data)
    if (process.env.NODE_ENV !== 'production') {
      console.log('[Changelly API] Making request:', {
        method,
        url: path,
        hasSignature: !!options.headers['X-Api-Signature'],
        hasApiKey: !!options.headers['X-Api-Key'],
        signatureLength: options.headers['X-Api-Signature']?.length,
      });
    }

    // Send request
    const response = await fetch(path, options);

    // Get content type to check if response is JSON
    const contentType = response.headers.get('content-type') || '';
    const isJson = contentType.includes('application/json');

    // Handle errors
    if (!response.ok) {
      let errorData = {};
      let errorMessage = `HTTP ${response.status} ${response.statusText}`;

      // Try to parse JSON error response
      if (isJson) {
        try {
          errorData = await response.json();
          errorMessage =
            errorData.errorMessage ||
            errorData.message ||
            errorData.error ||
            errorMessage;

          // Include error details if available (for validation errors, etc.)
          if (
            errorData.errorDetails &&
            Array.isArray(errorData.errorDetails) &&
            errorData.errorDetails.length > 0
          ) {
            const details = errorData.errorDetails
              .map((detail) => `${detail.cause}: ${detail.value}`)
              .join('; ');
            errorMessage += ` | Details: ${details}`;
          }
        } catch (parseError) {
          // If JSON parsing fails, try to get text response
          try {
            const textResponse = await response.text();
            console.error(
              '[Changelly API] Failed to parse error response as JSON:',
              {
                status: response.status,
                contentType,
                responsePreview: textResponse.substring(0, 200),
              }
            );
            errorMessage += ` | Response: ${textResponse.substring(0, 100)}`;
          } catch (textError) {
            // If text parsing also fails, use status message
            console.error('[Changelly API] Failed to read error response:', {
              status: response.status,
              contentType,
            });
          }
        }
      } else {
        // Response is not JSON (likely HTML error page)
        try {
          const textResponse = await response.text();
          console.error('[Changelly API] Received non-JSON error response:', {
            status: response.status,
            contentType,
            url: path,
            responsePreview: textResponse.substring(0, 500),
          });

          // Try to extract error message from HTML if possible
          const titleMatch = textResponse.match(/<title>(.*?)<\/title>/i);
          const h1Match = textResponse.match(/<h1[^>]*>(.*?)<\/h1>/i);
          if (titleMatch) {
            errorMessage += ` | ${titleMatch[1]}`;
          } else if (h1Match) {
            errorMessage += ` | ${h1Match[1]}`;
          } else {
            errorMessage += ` | Received HTML response instead of JSON`;
          }
        } catch (textError) {
          errorMessage += ` | Failed to read response body`;
        }
      }

      const error = new Error(
        `Changelly API Error (${response.status}): ${errorMessage}`
      );

      // Attach error data for better error handling upstream
      error.statusCode = response.status;
      error.errorType = errorData.errorType;
      error.errorDetails = errorData.errorDetails;
      error.errorMessage = errorMessage;
      error.url = path;

      throw error;
    }

    // Parse successful JSON response
    if (!isJson) {
      const textResponse = await response.text();
      console.warn('[Changelly API] Received non-JSON response:', {
        status: response.status,
        contentType,
        url: path,
        responsePreview: textResponse.substring(0, 200),
      });
      throw new Error(
        `Changelly API returned non-JSON response (${contentType}). Expected application/json.`
      );
    }

    try {
      return await response.json();
    } catch (parseError) {
      console.error('[Changelly API] Failed to parse JSON response:', {
        url: path,
        contentType,
        error: parseError.message,
      });
      throw new Error(
        `Failed to parse Changelly API response as JSON: ${parseError.message}`
      );
    }
  }

  /**
   * Get list of supported crypto and fiat currencies
   *
   * @param {Object} params - Query parameters to filter currencies
   * @param {string} params.type - Currency type: 'crypto' | 'fiat'
   * @param {string} params.providerCode - Provider code (e.g., 'moonpay')
   * @param {string} params.supportedFlow - Supported flow: 'buy' | 'sell'
   * @returns {Promise<Array>} Array of currency objects
   */
  async getCurrencies(params = {}) {
    // Build query string
    const queryParams = new URLSearchParams();
    if (params?.type) {
      queryParams.append('type', params.type.toString());
    }
    if (params?.providerCode) {
      queryParams.append('providerCode', params.providerCode);
    }
    if (params?.supportedFlow) {
      queryParams.append('supportedFlow', params.supportedFlow.toString());
    }

    const queryString = queryParams.toString();
    const endpoint = `/v1/currencies${queryString ? `?${queryString}` : ''}`;

    const response = await this.makeRequest(endpoint, 'GET');
    return response;
  }

  /**
   * Get a specific currency by ticker
   *
   * @param {string} ticker - Currency ticker (e.g., 'ETH', 'BTC', 'USD')
   * @param {Object} params - Optional query parameters
   * @returns {Promise<Object|null>} Currency object or null if not found
   */
  async getCurrency(ticker, params = {}) {
    const currencies = await this.getCurrencies(params);
    return (
      currencies.find((c) => c.ticker.toUpperCase() === ticker.toUpperCase()) ||
      null
    );
  }

  /**
   * Get on-ramp offers (buying crypto with fiat)
   * On-ramp: Fiat currency -> Cryptocurrency (e.g., EUR -> ETH)
   *
   * @param {Object} params - Query parameters for getting offers
   * @param {string} params.currencyFrom - Ticker of the pay-in fiat currency (e.g., 'EUR', 'USD')
   * @param {string} params.currencyTo - Ticker of the payout cryptocurrency (e.g., 'ETH', 'BTC')
   * @param {string} params.amountFrom - Amount of fiat currency the user is going to pay (e.g., '150')
   * @param {string} params.country - Country ISO 3166-1 Alpha-2 code (e.g., 'FR', 'US')
   * @param {string} [params.providerCode] - The On-Ramp provider code
   * @param {string} [params.externalUserID] - User ID provided by you
   * @param {string} [params.state] - State ISO 3166-2 code (required if country is US)
   * @param {string} [params.ip] - User's IP address
   * @returns {Promise<Array>} Array of offer objects
   */
  async getOnRampOffers(params) {
    // Build query string
    const queryParams = new URLSearchParams();

    if (params.providerCode) {
      queryParams.append('providerCode', params.providerCode);
    }
    if (params.externalUserID) {
      queryParams.append('externalUserID', params.externalUserID);
    }
    queryParams.append('currencyFrom', params.currencyFrom);
    queryParams.append('currencyTo', params.currencyTo);
    queryParams.append('amountFrom', params.amountFrom);
    queryParams.append('country', params.country);

    if (params.state) {
      queryParams.append('state', params.state);
    }
    if (params.ip) {
      queryParams.append('ip', params.ip);
    }

    const queryString = queryParams.toString();
    // On-ramp endpoint: buying crypto with fiat
    const endpoint = `/v1/offers?${queryString}`;

    const response = await this.makeRequest(endpoint, 'GET');
    return response;
  }

  /**
   * Get off-ramp offers (selling crypto for fiat)
   * Off-ramp: Cryptocurrency -> Fiat currency (e.g., ETH -> EUR)
   *
   * @param {Object} params - Query parameters for getting offers
   * @param {string} params.currencyFrom - Ticker of the pay-in cryptocurrency (e.g., 'ETH', 'BTC')
   * @param {string} params.currencyTo - Ticker of the payout fiat currency (e.g., 'EUR', 'USD') - must be ISO4217
   * @param {string} params.amountFrom - Amount of cryptocurrency the user is going to sell (e.g., '0.1')
   * @param {string} params.country - Country ISO 3166-1 Alpha-2 code (e.g., 'FR', 'US')
   * @param {string} [params.providerCode] - The Off-Ramp provider code
   * @param {string} [params.externalUserID] - User ID provided by you
   * @param {string} [params.state] - State ISO 3166-2 code (required if country is US)
   * @param {string} [params.ip] - User's IP address
   * @returns {Promise<Array>} Array of offer objects
   */
  async getOffRampOffers(params) {
    // Build query string
    const queryParams = new URLSearchParams();

    if (params.providerCode) {
      queryParams.append('providerCode', params.providerCode);
    }
    if (params.externalUserID) {
      queryParams.append('externalUserID', params.externalUserID);
    }
    queryParams.append('currencyFrom', params.currencyFrom);
    queryParams.append('currencyTo', params.currencyTo);
    queryParams.append('amountFrom', params.amountFrom);
    queryParams.append('country', params.country);

    if (params.state) {
      queryParams.append('state', params.state);
    }
    if (params.ip) {
      queryParams.append('ip', params.ip);
    }

    const queryString = queryParams.toString();
    // Off-ramp endpoint: selling crypto for fiat
    const endpoint = `/v1/sell/offers?${queryString}`;

    const response = await this.makeRequest(endpoint, 'GET');
    return response;
  }

  /**
   * @deprecated Use getOnRampOffers() or getOffRampOffers() instead
   * Legacy method kept for backward compatibility
   */
  async getOffers(params) {
    // Try on-ramp first (most common use case)
    // If it fails with ISO4217 error, it's likely off-ramp
    try {
      return await this.getOnRampOffers(params);
    } catch (error) {
      // If error mentions ISO4217, try off-ramp instead
      if (error.message && error.message.includes('ISO4217')) {
        return await this.getOffRampOffers(params);
      }
      throw error;
    }
  }

  /**
   * Get orders by a partner key
   * List of orders for a specific partner key with optional filters
   *
   * @param {Object} params - Query parameters for filtering orders
   * @param {string} [params.startDate] - Start date for filtering orders in ISO format in UTC time zone
   * @param {string} [params.endDate] - End date for filtering orders in ISO format in UTC time zone
   * @param {string[]} [params.orderId] - Array of order IDs that have been received in response POST /orders or /sell/orders
   * @param {string[]} [params.externalUserId] - Array of external user IDs that you have sent in request POST /orders or /sell/orders
   * @param {string[]} [params.externalOrderId] - Array of external order IDs that you have sent in request POST /orders or /sell/orders
   * @param {string[]} [params.status] - Array of order statuses. Enum: created/pending/hold/refunded/expired/failed/complete
   * @param {number} [params.offset] - Skip items to start. Minimum: 0
   * @param {number} [params.limit] - Set the maximum number of items. The limit is from 1 to 100
   * @returns {Promise<Object>} Response object with orders array, total, limit, and offset
   */
  async getOrders(params = {}) {
    // Build query string
    const queryParams = new URLSearchParams();

    if (params.startDate) {
      queryParams.append('startDate', params.startDate);
    }
    if (params.endDate) {
      queryParams.append('endDate', params.endDate);
    }
    if (params.orderId && Array.isArray(params.orderId)) {
      // Handle array parameters - append each value
      params.orderId.forEach((id) => queryParams.append('orderId', id));
    }
    if (params.externalUserId && Array.isArray(params.externalUserId)) {
      params.externalUserId.forEach((id) =>
        queryParams.append('externalUserId', id)
      );
    }
    if (params.externalOrderId && Array.isArray(params.externalOrderId)) {
      params.externalOrderId.forEach((id) =>
        queryParams.append('externalOrderId', id)
      );
    }
    if (params.status && Array.isArray(params.status)) {
      params.status.forEach((s) => queryParams.append('status', s));
    }
    if (params.offset !== undefined) {
      queryParams.append('offset', params.offset.toString());
    }
    if (params.limit !== undefined) {
      queryParams.append('limit', params.limit.toString());
    }

    const queryString = queryParams.toString();
    const endpoint = `/v1/orders${queryString ? `?${queryString}` : ''}`;

    const response = await this.makeRequest(endpoint, 'GET');
    return response;
  }

  /**
   * Create a crypto purchase order and get a redirect URL to the purchase page
   *
   * @param {Object} params - Order creation parameters
   * @param {string} params.externalOrderId - Order ID provided by you
   * @param {string} params.externalUserId - User ID provided by you
   * @param {string} params.providerCode - The On-Ramp provider code
   * @param {string} params.currencyFrom - Ticker of the pay-in currency in uppercase (e.g., 'USD', 'EUR')
   * @param {string} params.currencyTo - Ticker of the payout currency in uppercase (e.g., 'BTC', 'ETH')
   * @param {string} params.amountFrom - Amount of currency the user is going to pay
   * @param {string} params.country - Country ISO 3166-1 Alpha-2 code (e.g., 'US', 'FR')
   * @param {string} params.walletAddress - Recipient wallet address
   * @param {string} [params.state] - State ISO 3166-2 code (required if country is US)
   * @param {string} [params.ip] - User's IP address
   * @param {string} [params.walletExtraId] - Property required for wallet addresses of currencies that use an additional ID (XRP, XLM, EOS, BNB)
   * @param {string} [params.paymentMethod] - The payment method code
   * @param {string} [params.userAgent] - User Agent
   * @param {Object} [params.metadata] - Metadata object, which can contain any parameters you need
   * @param {string} [params.returnSuccessUrl] - Return URL after a successfully completed transaction
   * @param {string} [params.returnFailedUrl] - Return URL after a failed transaction
   * @returns {Promise<Object>} Order object with redirectUrl and order details
   */
  async createOrder(params) {
    const endpoint = '/v1/orders';

    // Build request body with only provided parameters
    const body = {
      externalOrderId: params.externalOrderId,
      externalUserId: params.externalUserId,
      providerCode: params.providerCode,
      currencyFrom: params.currencyFrom,
      currencyTo: params.currencyTo,
      amountFrom: params.amountFrom,
      country: params.country,
      walletAddress: params.walletAddress,
    };

    // Add optional parameters if provided
    if (params.state) body.state = params.state;
    if (params.ip) body.ip = params.ip;
    if (params.walletExtraId) body.walletExtraId = params.walletExtraId;
    if (params.paymentMethod) body.paymentMethod = params.paymentMethod;
    if (params.userAgent) body.userAgent = params.userAgent;
    if (params.metadata) body.metadata = params.metadata;
    if (params.returnSuccessUrl)
      body.returnSuccessUrl = params.returnSuccessUrl;
    if (params.returnFailedUrl) body.returnFailedUrl = params.returnFailedUrl;

    const response = await this.makeRequest(endpoint, 'POST', body);
    return response;
  }

  /**
   * Create a crypto sell order (off-ramp) and get a redirect URL to the selling page
   * Off-ramp: Cryptocurrency -> Fiat currency (e.g., ETH -> EUR)
   *
   * @param {Object} params - Order creation parameters
   * @param {string} params.externalOrderId - Order ID provided by you
   * @param {string} params.externalUserId - User ID provided by you
   * @param {string} params.providerCode - The Off-Ramp provider code
   * @param {string} params.currencyFrom - Ticker of the pay-in currency in uppercase (e.g., 'ETH', 'BTC')
   * @param {string} params.currencyTo - Ticker of the payout currency in uppercase (e.g., 'EUR', 'USD')
   * @param {number} params.amountFrom - Amount of currency the user is going to pay
   * @param {string} params.country - Country ISO 3166-1 Alpha-2 code (e.g., 'US', 'FR')
   * @param {string} params.refundAddress - Recipient refund address
   * @param {string} [params.state] - State ISO 3166-2 code (required if country is US)
   * @param {string} [params.ip] - User's IP address
   * @param {string} [params.paymentMethod] - The payment method code
   * @param {string} [params.userAgent] - User Agent
   * @param {Object} [params.metadata] - Metadata object, which can contain any parameters you need
   * @returns {Promise<Object>} Order object with redirectUrl and order details
   */
  async createOffRampOrder(params) {
    const endpoint = '/v1/sell/orders';

    // Build request body with only provided parameters
    const body = {
      externalOrderId: params.externalOrderId,
      externalUserId: params.externalUserId,
      providerCode: params.providerCode,
      currencyFrom: params.currencyFrom,
      currencyTo: params.currencyTo,
      amountFrom: params.amountFrom,
      country: params.country,
      refundAddress: params.refundAddress,
    };

    // Add optional parameters if provided
    if (params.state) body.state = params.state;
    if (params.ip) body.ip = params.ip;
    if (params.paymentMethod) body.paymentMethod = params.paymentMethod;
    if (params.userAgent) body.userAgent = params.userAgent;
    if (params.metadata) body.metadata = params.metadata;

    const response = await this.makeRequest(endpoint, 'POST', body);
    return response;
  }
}
