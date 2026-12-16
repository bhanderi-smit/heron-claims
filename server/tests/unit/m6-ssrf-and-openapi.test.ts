import { describe, expect, it } from 'vitest';
import { getOpenApiDocument } from '../../src/api/openapi.js';
import {
  computeWebhookSignature,
  generateApiKey,
  generateWebhookSecret,
  hashApiKey,
} from '../../src/domain/apiKeyUtils.js';
import {
  isBlockedIpAddress,
  SsrfValidationError,
  validateWebhookUrl,
} from '../../src/domain/ssrf.js';

describe('M6.1/M6.2 API Key & Webhook Crypto Helpers', () => {
  it('generates hc_live_<32hex> keys with matching prefix and SHA-256 hash', () => {
    const k1 = generateApiKey();
    const k2 = generateApiKey();
    expect(k1.rawKey).toMatch(/^hc_live_[0-9a-f]{32}$/);
    expect(k1.keyPrefix).toBe(k1.rawKey.slice(0, 16));
    expect(k1.keyHash).toMatch(/^[0-9a-f]{64}$/);
    expect(k1.keyHash).toBe(hashApiKey(k1.rawKey));
    expect(k1.rawKey).not.toBe(k2.rawKey);
  });

  it('generates whsec_ secrets and deterministic sha256= HMAC signatures', () => {
    const secret = generateWebhookSecret();
    expect(secret).toMatch(/^whsec_[0-9a-f]{48}$/);
    const body = JSON.stringify({ event: 'claim.approved', id: 'test-1' });
    const sig1 = computeWebhookSignature(secret, body);
    const sig2 = computeWebhookSignature(secret, body);
    expect(sig1).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(sig1).toBe(sig2);
    expect(computeWebhookSignature(secret, `${body} `)).not.toBe(sig1);
  });
});

describe('M6.2 SSRF IP & URL Protection (E12)', () => {
  it('blocks loopback, link-local, RFC1918, CGNAT, multicast, ULA, and IPv4-mapped IPv6 addresses', () => {
    const blockedIps = [
      '0.0.0.0',
      '10.0.0.1',
      '10.255.255.254',
      '100.64.0.1',
      '127.0.0.1',
      '127.12.34.56',
      '169.254.169.254',
      '172.16.0.1',
      '172.17.0.1',
      '172.31.255.254',
      '192.168.0.1',
      '192.168.1.50',
      '224.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      'fc00::1',
      'fd12:3456:789a::1',
      'fe80::1',
      'ff02::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:169.254.169.254',
      '::ffff:a9fe:a9fe',
      '::ffff:10.0.0.5',
      '::ffff:192.168.1.1',
    ];

    for (const ip of blockedIps) {
      expect(isBlockedIpAddress(ip), `Expected ${ip} to be blocked`).toBe(true);
    }

    const publicIps = ['93.184.216.34', '8.8.8.8', '1.1.1.1', '2606:2800:220:1:248:1893:25c8:1946'];
    for (const ip of publicIps) {
      expect(isBlockedIpAddress(ip), `Expected ${ip} to be allowed`).toBe(false);
    }
  });

  it('rejects non-http(s), credentials, localhost, Docker hostnames, private literals, and DNS rebinding', async () => {
    const blockedUrls = [
      'ftp://93.184.216.34/hook',
      'file:///etc/passwd',
      'https://user:pass@93.184.216.34/hook',
      'http://localhost:8080/hook',
      'http://sub.localhost/hook',
      'http://service.internal/hook',
      'http://api-1:3000/health/live',
      'http://127.0.0.1:9000/hook',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.5/hook',
      'http://172.17.0.2/hook',
      'http://192.168.1.10/hook',
      'http://[::1]:9000/hook',
      'http://[::ffff:127.0.0.1]/hook',
    ];

    for (const url of blockedUrls) {
      await expect(
        validateWebhookUrl(url, { allowPrivateNetworks: false }),
        `Expected ${url} to throw SsrfValidationError`,
      ).rejects.toBeInstanceOf(SsrfValidationError);
    }

    // DNS rebinding simulation: domain resolves to loopback
    await expect(
      validateWebhookUrl('https://rebind.partner.example/hook', {
        allowPrivateNetworks: false,
        requireDnsResolution: true,
        lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
      }),
    ).rejects.toThrow(/blocked IP 127\.0\.0\.1/);

    // Public IP literal and public DNS resolution pass
    const literalRes = await validateWebhookUrl('https://93.184.216.34/hook', {
      allowPrivateNetworks: false,
    });
    expect(literalRes.resolvedAddresses).toEqual(['93.184.216.34']);

    const dnsRes = await validateWebhookUrl('https://hooks.partner.example/claims', {
      allowPrivateNetworks: false,
      requireDnsResolution: true,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    expect(dnsRes.resolvedAddresses).toEqual(['93.184.216.34']);

    // Opt-in private network mode permits local Docker test receivers while still enforcing http/https
    const optIn = await validateWebhookUrl('http://127.0.0.1:9999/hook', {
      allowPrivateNetworks: true,
    });
    expect(optIn.parsedUrl.hostname).toBe('127.0.0.1');

    await expect(
      validateWebhookUrl('ftp://127.0.0.1:9999/hook', { allowPrivateNetworks: true }),
    ).rejects.toBeInstanceOf(SsrfValidationError);
  });
});

describe('M6.1 OpenAPI 3.1 Specification Generator', () => {
  it('generates a valid OpenAPI 3.1.0 document covering /public/v1/* with zero broken refs and no DOB field', () => {
    const doc = getOpenApiDocument() as {
      openapi: string;
      info: { title: string; version: string };
      paths: Record<string, Record<string, unknown>>;
      components: {
        securitySchemes: Record<string, unknown>;
        schemas: Record<string, Record<string, unknown>>;
      };
    };

    expect(doc.openapi).toBe('3.1.0');
    expect(doc.info.title).toContain('Heron Claims');
    expect(doc.components.securitySchemes).toHaveProperty('ApiKeyBearerAuth');

    expect(doc.paths['/public/v1/claims']).toHaveProperty('get');
    expect(doc.paths['/public/v1/claims']).toHaveProperty('post');
    expect(doc.paths['/public/v1/claims/{id}']).toHaveProperty('get');
    expect(doc.paths['/public/v1/claims/{id}/payments']).toHaveProperty('post');

    // Verify all internal $refs resolve and no OpenAPI 3.0-only `nullable: true` exists
    const serialized = JSON.stringify(doc);
    expect(serialized).not.toContain('"nullable":true');
    expect(serialized).not.toContain('policyholderDob');

    const refMatches = serialized.matchAll(/"\$ref":"#\/components\/schemas\/([^"]+)"/g);
    for (const match of refMatches) {
      const schemaName = match[1]!;
      expect(doc.components.schemas).toHaveProperty(schemaName);
    }
  });
});
