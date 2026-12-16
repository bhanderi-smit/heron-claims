import crypto from 'node:crypto';

export const API_KEY_PREFIX = 'hc_live_';
export const WEBHOOK_SECRET_PREFIX = 'whsec_';

export interface GeneratedApiKey {
  rawKey: string;
  keyPrefix: string;
  keyHash: string;
}

export function hashApiKey(rawKey: string): string {
  return crypto.createHash('sha256').update(rawKey, 'utf8').digest('hex');
}

/**
 * Generates a partner API key (`hc_live_<32hex>`) with 128 bits of entropy.
 * `keyPrefix` is the first 16 chars (`hc_live_` + 8 hex chars) for display;
 * `keyHash` is SHA-256 hex stored in `api_keys.key_hash`.
 */
export function generateApiKey(): GeneratedApiKey {
  const tokenHex = crypto.randomBytes(16).toString('hex');
  const rawKey = `${API_KEY_PREFIX}${tokenHex}`;
  return {
    rawKey,
    keyPrefix: rawKey.slice(0, 16),
    keyHash: hashApiKey(rawKey),
  };
}

export function generateWebhookSecret(): string {
  return `${WEBHOOK_SECRET_PREFIX}${crypto.randomBytes(24).toString('hex')}`;
}

export function computeWebhookSignature(secret: string, rawBody: string): string {
  const digest = crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
  return `sha256=${digest}`;
}
