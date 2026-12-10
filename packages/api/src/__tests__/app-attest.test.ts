/**
 * Apple App Attest verification (issue #659).
 *
 * The attestation fixture (`fixtures/app-attest.json`) is built on a
 * throwaway chain by `fixtures/app-attest-fixture.sh`: same shapes as
 * Apple's (P-384 root and intermediate, P-256 leaf with the nonce
 * extension), so the tests inject its root. Assertions are signed here
 * with a WebCrypto key.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import {
  APPLE_APP_ATTEST_ROOT_CA_PEM,
  AppAttestError,
  base64ToBytes,
  bytesToBase64,
  decodeCbor,
  ecdsaDerToRaw,
  parseCertificate,
  verifyAppAssertion,
  verifyAppAttestation,
  type AppAttestConfig,
  type AppAttestKey,
} from '../middleware/app-attest.js';
import {
  DEVICE_ATTESTATION_KEY_ID_HEADER,
  DEVICE_ATTESTATION_PLATFORM_HEADER,
  DEVICE_ATTESTATION_TOKEN_HEADER,
  computeAttestationRequestHash,
  deviceAttestation,
  type AppAttestStore,
  type DeviceAttestationContext,
  type DeviceAttestationEnv,
} from '../middleware/device-attestation.js';

import { readJson } from './helpers/read-json.js';
import { buildStubDeps, buildTestApp, env as routeEnv } from './routes/route-test-helpers.js';

interface Fixture {
  readonly generatedAt: string;
  readonly appId: string;
  readonly environment: 'development';
  readonly challenge: string;
  readonly keyId: string;
  readonly rootCaPem: string;
  readonly attestation: string;
  readonly attestationNonCaIntermediate: string;
}

const here = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  readFileSync(resolve(here, 'fixtures/app-attest.json'), 'utf8'),
) as Fixture;

const NOW = Date.parse(fixture.generatedAt) + 24 * 60 * 60 * 1000;

const config: AppAttestConfig = {
  appId: fixture.appId,
  environment: fixture.environment,
  rootCaPem: fixture.rootCaPem,
};

const attestationInput = {
  keyId: fixture.keyId,
  attestation: fixture.attestation,
  challenge: fixture.challenge,
};

async function reason(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof AppAttestError) return err.reason;
    throw err;
  }
  return 'resolved';
}

/* ------------------------------------------------------------------ */
/*  Minimal CBOR and DER encoders for the assertion tests              */
/* ------------------------------------------------------------------ */

function head(major: number, length: number): number[] {
  if (length < 24) return [(major << 5) | length];
  if (length < 256) return [(major << 5) | 24, length];
  return [(major << 5) | 25, length >> 8, length & 0xff];
}

function cborBytes(value: Uint8Array): number[] {
  return [...head(2, value.length), ...value];
}

function cborText(value: string): number[] {
  const bytes = new TextEncoder().encode(value);
  return [...head(3, bytes.length), ...bytes];
}

function assertionObject(signature: Uint8Array, authenticatorData: Uint8Array): string {
  const bytes = [
    ...head(5, 2),
    ...cborText('signature'),
    ...cborBytes(signature),
    ...cborText('authenticatorData'),
    ...cborBytes(authenticatorData),
  ];
  return bytesToBase64(new Uint8Array(bytes));
}

function derInteger(raw: Uint8Array): number[] {
  let start = 0;
  while (start < raw.length - 1 && raw[start] === 0) start += 1;
  const body = [...raw.subarray(start)];
  if ((body[0] ?? 0) & 0x80) body.unshift(0);
  return [0x02, body.length, ...body];
}

function rawToDer(raw: Uint8Array): Uint8Array {
  const r = derInteger(raw.subarray(0, 32));
  const s = derInteger(raw.subarray(32));
  return new Uint8Array([0x30, r.length + s.length, ...r, ...s]);
}

async function sha256(...parts: Uint8Array[]): Promise<Uint8Array<ArrayBuffer>> {
  const total = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    total.set(part, offset);
    offset += part.length;
  }
  return new Uint8Array(await crypto.subtle.digest('SHA-256', total));
}

async function assertionKey() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);
  const point = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return { pair, publicKey: bytesToBase64(point) };
}

async function signAssertion(
  key: CryptoKey,
  input: { appId: string; counter: number; clientData: string },
): Promise<string> {
  const authData = new Uint8Array(37);
  authData.set(await sha256(new TextEncoder().encode(input.appId)), 0);
  authData[32] = 0x40;
  new DataView(authData.buffer).setUint32(33, input.counter);
  const nonce = await sha256(authData, await sha256(new TextEncoder().encode(input.clientData)));
  const raw = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, nonce),
  );
  return assertionObject(rawToDer(raw), authData);
}

/* ------------------------------------------------------------------ */
/*  Tests                                                              */
/* ------------------------------------------------------------------ */

describe('Apple App Attestation Root CA', () => {
  it('embeds the published root (SHA-256 fingerprint)', async () => {
    const der = base64ToBytes(
      APPLE_APP_ATTEST_ROOT_CA_PEM.replace(/-----[A-Z ]+-----/gu, '').replace(/\s+/gu, ''),
    );
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', der));
    expect([...digest].map((b) => b.toString(16).padStart(2, '0')).join('')).toBe(
      '1cb9823ba28ba6ad2d33a006941de2ae4f513ef1d4e831b9f7e0fa7b6242c932',
    );
    const cert = parseCertificate(der);
    expect(new Date(cert.notAfter).toISOString()).toBe('2045-03-15T00:00:00.000Z');
  });
});

describe('verifyAppAttestation', () => {
  it('accepts the attestation and returns the key to keep', async () => {
    const key = await verifyAppAttestation(config, attestationInput, NOW);
    expect(key.counter).toBe(0);
    expect(key.receipt).toBe(bytesToBase64(new TextEncoder().encode('test-receipt')));
    const digest = await sha256(base64ToBytes(key.publicKey));
    expect(bytesToBase64(digest)).toBe(fixture.keyId);
  });

  it.each([
    ['another challenge', { challenge: 'replayed' }, 'nonce_mismatch'],
    ['another key id', { keyId: bytesToBase64(new Uint8Array(32)) }, 'key_id_mismatch'],
    ['a non-CBOR body', { attestation: bytesToBase64(new Uint8Array([0xff])) }, 'cbor_unsupported'],
    ['bad base64', { attestation: '***' }, 'base64_invalid'],
    ['an empty body', { attestation: '' }, 'attestation_size'],
  ])('refuses %s', async (_label, patch, expected) => {
    expect(await reason(verifyAppAttestation(config, { ...attestationInput, ...patch }, NOW))).toBe(
      expected,
    );
  });

  it('refuses another App ID and the production environment', async () => {
    expect(
      await reason(
        verifyAppAttestation({ ...config, appId: 'OTHER.app.id' }, attestationInput, NOW),
      ),
    ).toBe('app_id_mismatch');
    expect(
      await reason(
        verifyAppAttestation({ ...config, environment: 'production' }, attestationInput, NOW),
      ),
    ).toBe('environment_mismatch');
  });

  it('refuses a chain that does not reach the configured root', async () => {
    const { rootCaPem: _ignored, ...apple } = config;
    expect(await reason(verifyAppAttestation(apple, attestationInput, NOW))).toBe(
      'chain_untrusted',
    );
  });

  it('refuses an intermediate the root signed without CA rights', async () => {
    const input = { ...attestationInput, attestation: fixture.attestationNonCaIntermediate };
    expect(await reason(verifyAppAttestation(config, input, NOW))).toBe('chain_untrusted');
  });

  it('refuses an expired certificate', async () => {
    const later = Date.parse(fixture.generatedAt) + 40 * 365 * 24 * 60 * 60 * 1000;
    expect(await reason(verifyAppAttestation(config, attestationInput, later))).toBe(
      'cert_expired',
    );
  });

  it('refuses an attestation whose authenticator data was altered', async () => {
    const bytes = base64ToBytes(fixture.attestation);
    // The counter sits 33 bytes into authData, which ends the object.
    const altered = bytes.slice();
    const index = altered.length - (37 + 16 + 2 + 32 + 77) + 33 + 3;
    altered[index] = (altered[index] ?? 0) ^ 0x01;
    expect(
      await reason(
        verifyAppAttestation(
          config,
          { ...attestationInput, attestation: bytesToBase64(altered) },
          NOW,
        ),
      ),
    ).toBe('nonce_mismatch');
  });
});

describe('verifyAppAssertion', () => {
  const appId = fixture.appId;
  const clientData = 'athlya-request-hash';

  it('accepts a signed assertion and returns its counter', async () => {
    const { pair, publicKey } = await assertionKey();
    const assertion = await signAssertion(pair.privateKey, { appId, counter: 5, clientData });
    await expect(
      verifyAppAssertion({ appId }, { publicKey, counter: 4 }, { assertion, clientData }),
    ).resolves.toBe(5);
  });

  it('refuses a counter that did not move forward', async () => {
    const { pair, publicKey } = await assertionKey();
    const assertion = await signAssertion(pair.privateKey, { appId, counter: 5, clientData });
    expect(
      await reason(
        verifyAppAssertion({ appId }, { publicKey, counter: 5 }, { assertion, clientData }),
      ),
    ).toBe('counter_replayed');
  });

  it('refuses an assertion over other client data or from another key', async () => {
    const { pair, publicKey } = await assertionKey();
    const other = await assertionKey();
    const assertion = await signAssertion(pair.privateKey, { appId, counter: 1, clientData });
    expect(
      await reason(
        verifyAppAssertion({ appId }, { publicKey, counter: 0 }, { assertion, clientData: 'x' }),
      ),
    ).toBe('signature_mismatch');
    expect(
      await reason(
        verifyAppAssertion(
          { appId },
          { publicKey: other.publicKey, counter: 0 },
          { assertion, clientData },
        ),
      ),
    ).toBe('signature_mismatch');
  });

  it('refuses an assertion for another App ID', async () => {
    const { pair, publicKey } = await assertionKey();
    const assertion = await signAssertion(pair.privateKey, {
      appId: 'OTHER.app.id',
      counter: 1,
      clientData,
    });
    expect(
      await reason(
        verifyAppAssertion({ appId }, { publicKey, counter: 0 }, { assertion, clientData }),
      ),
    ).toBe('app_id_mismatch');
  });
});

describe('decoders', () => {
  it('rejects trailing CBOR bytes and deep nesting', () => {
    expect(() => decodeCbor(new Uint8Array([0x01, 0x02]))).toThrow(AppAttestError);
    expect(() => decodeCbor(new Uint8Array(Array(12).fill(0x81).concat([0x01])))).toThrow(
      AppAttestError,
    );
  });

  it('turns malformed UTF-8 in a CBOR text item into an AppAttestError', () => {
    expect(() => decodeCbor(new Uint8Array([0x61, 0xff]))).toThrow(
      expect.objectContaining({ reason: 'cbor_text_invalid' }),
    );
  });

  it('left-pads short ECDSA integers and drops sign bytes', () => {
    const der = new Uint8Array([0x30, 0x07, 0x02, 0x01, 0x05, 0x02, 0x02, 0x00, 0x90]);
    const raw = ecdsaDerToRaw(der, 32);
    expect(raw.length).toBe(64);
    expect(raw[31]).toBe(0x05);
    expect(raw[63]).toBe(0x90);
  });
});

/* ------------------------------------------------------------------ */
/*  Sign-in middleware and key routes                                  */
/* ------------------------------------------------------------------ */

class MemoryAppAttestStore implements AppAttestStore {
  readonly challenges = new Set<string>();
  readonly keys = new Map<string, AppAttestKey>();
  readonly counters = new Map<string, number>();

  issueChallenge() {
    const challenge = `challenge-${String(this.challenges.size + 1).padStart(8, '0')}`;
    this.challenges.add(challenge);
    return Promise.resolve({ challenge, expiresInSec: 300 });
  }

  consumeChallenge(challenge: string) {
    return Promise.resolve(this.challenges.delete(challenge));
  }

  saveKey(keyId: string, key: AppAttestKey) {
    this.keys.set(keyId, key);
    this.counters.set(keyId, key.counter);
    return Promise.resolve();
  }

  readKey(keyId: string): Promise<AppAttestKey | null> {
    const key = this.keys.get(keyId);
    if (key === undefined) return Promise.resolve(null);
    return Promise.resolve({ ...key, counter: this.counters.get(keyId) ?? key.counter });
  }

  advanceCounter(keyId: string, counter: number) {
    const current = this.counters.get(keyId);
    if (current === undefined || counter <= current) return Promise.resolve(false);
    this.counters.set(keyId, counter);
    return Promise.resolve(true);
  }
}

const TURNSTILE_TOKEN = 'turnstile-token-abc';
const KEY_ID = 'a'.repeat(44);

function middlewareEnv(overrides: Partial<Record<keyof DeviceAttestationEnv, string>> = {}) {
  return {
    ENVIRONMENT: 'staging',
    DEVICE_ATTESTATION_MODE: 'enforce',
    APPLE_APP_ATTEST_APP_ID: fixture.appId,
    ...overrides,
  } as DeviceAttestationEnv;
}

async function runMiddleware(
  envValue: DeviceAttestationEnv,
  headers: Record<string, string>,
  store: AppAttestStore | undefined,
) {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const c: DeviceAttestationContext = {
    env: envValue,
    req: { header: (name: string) => headers[name.toLowerCase()] },
    get: (key: string) => (key === 'logger' ? logger : 'trace-1'),
    body: (data, status, h) => new Response(data, { status, headers: h }),
  };
  const fetchImpl = vi.fn<typeof fetch>();
  const mw = deviceAttestation('login', { fetch: fetchImpl, appAttestStore: () => store });
  const next = vi.fn(() => Promise.resolve());
  const res = await mw(c, next);
  const calls = [...logger.info.mock.calls, ...logger.warn.mock.calls, ...logger.error.mock.calls];
  const verdict = calls.find(([msg]) => msg === 'device attestation verdict')?.[1] as
    Record<string, unknown> | undefined;
  return { res, next, verdict, fetchImpl };
}

async function signedHeaders(privateKey: CryptoKey, counter: number, action = 'login' as const) {
  const clientData = await computeAttestationRequestHash(action, TURNSTILE_TOKEN);
  return {
    'cf-turnstile-token': TURNSTILE_TOKEN,
    [DEVICE_ATTESTATION_PLATFORM_HEADER]: 'ios',
    [DEVICE_ATTESTATION_KEY_ID_HEADER]: KEY_ID,
    [DEVICE_ATTESTATION_TOKEN_HEADER]: await signAssertion(privateKey, {
      appId: fixture.appId,
      counter,
      clientData,
    }),
  };
}

describe('deviceAttestation middleware — iOS (App Attest)', () => {
  async function storeWithKey() {
    const store = new MemoryAppAttestStore();
    const { pair, publicKey } = await assertionKey();
    await store.saveKey(KEY_ID, { publicKey, counter: 0, receipt: '' });
    return { store, pair };
  }

  it('passes a request-bound assertion and never calls DeviceCheck', async () => {
    const { store, pair } = await storeWithKey();
    const { res, next, verdict, fetchImpl } = await runMiddleware(
      middlewareEnv(),
      await signedHeaders(pair.privateKey, 1),
      store,
    );
    expect(res).toBeUndefined();
    expect(next).toHaveBeenCalledOnce();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(verdict).toMatchObject({
      outcome: 'pass',
      platform: 'ios',
      method: 'app_attest',
      requestBound: true,
    });
    expect(store.counters.get(KEY_ID)).toBe(1);
  });

  it('enforce: refuses a replayed assertion (same counter)', async () => {
    const { store, pair } = await storeWithKey();
    const headers = await signedHeaders(pair.privateKey, 1);
    await runMiddleware(middlewareEnv(), headers, store);
    const { res, verdict } = await runMiddleware(middlewareEnv(), headers, store);
    expect(res?.status).toBe(403);
    expect(verdict).toMatchObject({ outcome: 'fail', reasons: ['counter_replayed'] });
  });

  it('enforce: refuses an assertion signed for another Turnstile token', async () => {
    const { store, pair } = await storeWithKey();
    const headers = {
      ...(await signedHeaders(pair.privateKey, 1)),
      'cf-turnstile-token': 'another-token',
    };
    const { res, verdict } = await runMiddleware(middlewareEnv(), headers, store);
    expect(res?.status).toBe(403);
    expect(verdict).toMatchObject({ outcome: 'fail' });
  });

  it('enforce: refuses a key id sent without a platform or a token', async () => {
    const { store } = await storeWithKey();
    const { res, next, verdict } = await runMiddleware(
      middlewareEnv(),
      { 'cf-turnstile-token': TURNSTILE_TOKEN, 'x-device-attestation-key-id': KEY_ID },
      store,
    );
    expect(res?.status).toBe(403);
    expect(next).not.toHaveBeenCalled();
    expect(verdict).toMatchObject({ outcome: 'fail', reasons: ['platform_invalid'] });
  });

  it('enforce: refuses an unknown key id', async () => {
    const { pair } = await storeWithKey();
    const { res, verdict } = await runMiddleware(
      middlewareEnv(),
      await signedHeaders(pair.privateKey, 1),
      new MemoryAppAttestStore(),
    );
    expect(res?.status).toBe(403);
    expect(verdict).toMatchObject({ reasons: ['app_attest_key_unknown'] });
  });

  it('report: an unconfigured App Attest is logged and never blocks', async () => {
    const { store, pair } = await storeWithKey();
    const { res, next, verdict } = await runMiddleware(
      middlewareEnv({ DEVICE_ATTESTATION_MODE: 'report', APPLE_APP_ATTEST_APP_ID: '' }),
      await signedHeaders(pair.privateKey, 1),
      store,
    );
    expect(res).toBeUndefined();
    expect(next).toHaveBeenCalledOnce();
    expect(verdict).toMatchObject({ outcome: 'unconfigured' });
  });

  it('report: a store outage is unavailable and fails open', async () => {
    const { store, pair } = await storeWithKey();
    store.readKey = () => Promise.reject(new Error('redis down'));
    const { res, next, verdict } = await runMiddleware(
      middlewareEnv({ DEVICE_ATTESTATION_MODE: 'report' }),
      await signedHeaders(pair.privateKey, 1),
      store,
    );
    expect(res).toBeUndefined();
    expect(next).toHaveBeenCalledOnce();
    expect(verdict).toMatchObject({ outcome: 'unavailable', reasons: ['app_attest_store_error'] });
  });
});

describe('POST /v1/auth/app-attest/*', () => {
  function app(store: AppAttestStore | undefined) {
    return buildTestApp(buildStubDeps({ auth: { appAttestStore: () => store } }));
  }

  const configured = () => routeEnv({ APPLE_APP_ATTEST_APP_ID: fixture.appId });

  it('answers 503 app_attest_not_configured without an App ID or a store', async () => {
    const store = new MemoryAppAttestStore();
    const noAppId = await app(store).request(
      '/v1/auth/app-attest/challenge',
      { method: 'POST' },
      routeEnv(),
    );
    expect(noAppId.status).toBe(503);
    expect((await readJson<{ code: string }>(noAppId)).code).toBe('app_attest_not_configured');

    const noStore = await app(undefined).request(
      '/v1/auth/app-attest/keys',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(attestationInput),
      },
      configured(),
    );
    expect(noStore.status).toBe(503);
  });

  it('issues a one-time challenge with no-store caching', async () => {
    const store = new MemoryAppAttestStore();
    const res = await app(store).request(
      '/v1/auth/app-attest/challenge',
      { method: 'POST' },
      configured(),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await readJson<{ challenge: string; expiresInSec: number }>(res);
    expect(store.challenges.has(body.challenge)).toBe(true);
    expect(body.expiresInSec).toBe(300);
  });

  it('answers 422 app_attest_challenge_invalid for a challenge it never issued', async () => {
    const store = new MemoryAppAttestStore();
    const res = await app(store).request(
      '/v1/auth/app-attest/keys',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(attestationInput),
      },
      configured(),
    );
    expect(res.status).toBe(422);
    expect((await readJson<{ code: string }>(res)).code).toBe('app_attest_challenge_invalid');
    expect(store.keys.size).toBe(0);
  });

  it('answers 422 app_attest_invalid for a chain Apple did not issue, and burns the challenge', async () => {
    const store = new MemoryAppAttestStore();
    store.challenges.add(fixture.challenge);
    const res = await app(store).request(
      '/v1/auth/app-attest/keys',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(attestationInput),
      },
      configured(),
    );
    expect(res.status).toBe(422);
    expect((await readJson<{ code: string }>(res)).code).toBe('app_attest_invalid');
    expect(store.keys.size).toBe(0);
    expect(store.challenges.has(fixture.challenge)).toBe(false);
  });

  it('rejects a malformed body with 422 validation_error', async () => {
    const res = await app(new MemoryAppAttestStore()).request(
      '/v1/auth/app-attest/keys',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ keyId: 'short', attestation: '', challenge: 'x' }),
      },
      configured(),
    );
    expect(res.status).toBe(422);
  });
});
