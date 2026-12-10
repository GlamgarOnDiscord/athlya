/**
 * Upstash Redis `AppAttestStore` (issue #659).
 *
 *   • `auth:app-attest:challenge:{challenge}` — one-time attestation
 *     challenge, 5 minutes, consumed by a compare-and-delete in one Lua
 *     call so it cannot attest two keys.
 *   • `auth:app-attest:key:{keyId}` — the attested public key and Apple's
 *     receipt, as JSON.
 *   • `auth:app-attest:counter:{keyId}` — the last assertion counter,
 *     advanced only upward in one Lua call, so two racing sign-ins with
 *     the same counter cannot both pass.
 *
 * Key and counter expire after 400 days without a sign-in (refreshed on
 * every accepted assertion); the app attests a new key when it can no
 * longer sign with its old one. Nothing here identifies a person: a key id is a hash of a
 * device key, and no user id is stored next to it.
 */

import type { AppAttestKey } from '../middleware/app-attest.js';
import type { AppAttestStore } from '../middleware/device-attestation.js';

const PREFIX = 'auth:app-attest';
export const APP_ATTEST_CHALLENGE_TTL_SEC = 300;
export const APP_ATTEST_KEY_TTL_SEC = 400 * 24 * 60 * 60;

/** Delete KEYS[1] and answer 1 only if it existed. */
export const CONSUME_SCRIPT =
  "if redis.call('GET', KEYS[1]) then redis.call('DEL', KEYS[1]) return 1 else return 0 end";

/**
 * Store ARGV[1] in KEYS[1] (TTL ARGV[2]) only when it is above the stored
 * counter, and keep KEYS[2] (the key record) alive for the same TTL.
 */
export const ADVANCE_COUNTER_SCRIPT = [
  "local current = tonumber(redis.call('GET', KEYS[1]) or '-1')",
  'local next = tonumber(ARGV[1])',
  'if next > current then',
  "  redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])",
  "  redis.call('EXPIRE', KEYS[2], ARGV[2])",
  '  return 1',
  'end',
  'return 0',
].join('\n');

/** The subset of the Upstash Redis client used here. */
export interface AppAttestRedis {
  set(key: string, value: string, opts: { ex: number }): Promise<unknown>;
  get(key: string): Promise<unknown>;
  eval(script: string, keys: string[], args: string[]): Promise<unknown>;
}

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

/** Upstash deserializes JSON values on read; accept both shapes. */
function parseRecord(raw: unknown): { publicKey: string; receipt: string } | null {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (value === null || typeof value !== 'object') return null;
  const { publicKey, receipt } = value as { publicKey?: unknown; receipt?: unknown };
  if (typeof publicKey !== 'string') return null;
  return { publicKey, receipt: typeof receipt === 'string' ? receipt : '' };
}

export function createRedisAppAttestStore(
  redis: AppAttestRedis,
  randomBytes: (length: number) => Uint8Array = (length) =>
    crypto.getRandomValues(new Uint8Array(length)),
): AppAttestStore {
  const challengeKey = (challenge: string) => `${PREFIX}:challenge:${challenge}`;
  const recordKey = (keyId: string) => `${PREFIX}:key:${keyId}`;
  const counterKey = (keyId: string) => `${PREFIX}:counter:${keyId}`;

  return {
    async issueChallenge() {
      const challenge = base64Url(randomBytes(32));
      await redis.set(challengeKey(challenge), '1', { ex: APP_ATTEST_CHALLENGE_TTL_SEC });
      return { challenge, expiresInSec: APP_ATTEST_CHALLENGE_TTL_SEC };
    },

    async consumeChallenge(challenge) {
      const result = await redis.eval(CONSUME_SCRIPT, [challengeKey(challenge)], []);
      return Number(result) === 1;
    },

    async saveKey(keyId, key: AppAttestKey) {
      const record = JSON.stringify({ publicKey: key.publicKey, receipt: key.receipt });
      await redis.set(recordKey(keyId), record, { ex: APP_ATTEST_KEY_TTL_SEC });
      await redis.set(counterKey(keyId), String(key.counter), { ex: APP_ATTEST_KEY_TTL_SEC });
    },

    async readKey(keyId) {
      const [record, counter] = await Promise.all([
        redis.get(recordKey(keyId)),
        redis.get(counterKey(keyId)),
      ]);
      const parsed = parseRecord(record);
      const value = Number(counter);
      if (parsed === null || counter === null || !Number.isInteger(value)) return null;
      return { ...parsed, counter: value };
    },

    async advanceCounter(keyId, counter) {
      const result = await redis.eval(
        ADVANCE_COUNTER_SCRIPT,
        [counterKey(keyId), recordKey(keyId)],
        [String(counter), String(APP_ATTEST_KEY_TTL_SEC)],
      );
      return Number(result) === 1;
    },
  };
}
