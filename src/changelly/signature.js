/**
 * Changelly API Signature Generation
 * Based on https://fiat-api.changelly.com/docs/Integration-guide/Manual-of-sending-a-request
 */

import * as crypto from 'crypto';

/**
 * Creates a private key object from the PEM-formatted private key
 * Handles both base64-encoded keys and direct PEM strings
 */
function createPrivateKeyObject(privateKey) {
  if (!privateKey || privateKey.trim().length === 0) {
    throw new Error('Private key is empty or not provided');
  }

  // Check if key is already in PEM format (starts with -----BEGIN)
  if (privateKey.includes('-----BEGIN')) {
    // Direct PEM format - use as-is
    try {
      return crypto.createPrivateKey({
        key: privateKey,
        format: 'pem',
      });
    } catch (error) {
      // Try with PKCS1 type
      return crypto.createPrivateKey({
        key: privateKey,
        type: 'pkcs1',
        format: 'pem',
      });
    }
  }

  // Key appears to be base64 encoded (per Changelly docs)
  // Decode from base64 first
  try {
    const decodedKey = Buffer.from(privateKey, 'base64').toString('utf8');

    // Try PKCS1 format (as per Changelly documentation)
    try {
      return crypto.createPrivateKey({
        key: decodedKey,
        type: 'pkcs1',
        format: 'pem',
      });
    } catch (error) {
      // Fallback: try without type specification
      return crypto.createPrivateKey({
        key: decodedKey,
        format: 'pem',
      });
    }
  } catch (error) {
    // If base64 decoding fails, try treating as direct PEM
    try {
      return crypto.createPrivateKey({
        key: privateKey,
        format: 'pem',
      });
    } catch (fallbackError) {
      throw new Error(
        `Failed to parse private key. Error: ${error.message || error}. ` +
          `Make sure your private key is either base64-encoded or in PEM format.`
      );
    }
  }
}

/**
 * Generates the X-Api-Signature header value for Changelly API requests
 *
 * @param {string} path - The full API endpoint URL
 * @param {Record<string, any>} message - The request body object (empty object {} for GET requests)
 * @param {string} privateKey - The RSA private key in PEM format
 * @returns {string} Base64-encoded signature string
 */
export function generateSignature(path, message, privateKey) {
  // Concatenate path and message into one string
  const payload = path + JSON.stringify(message);

  // Create private key object
  const privateKeyObject = createPrivateKeyObject(privateKey);

  // Create signature using SHA256 hashing algorithm
  const signature = crypto
    .sign('sha256', Buffer.from(payload), privateKeyObject)
    .toString('base64');

  return signature;
}

/**
 * Validates that the private key format is correct
 */
export function validatePrivateKey(privateKey) {
  try {
    createPrivateKeyObject(privateKey);
    return true;
  } catch (error) {
    return false;
  }
}
