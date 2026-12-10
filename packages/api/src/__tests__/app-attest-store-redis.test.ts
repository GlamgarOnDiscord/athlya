/**
 * Upstash Redis App Attest store (issue #659).
 *
 * The fake runs the two Lua scripts by identity, with the semantics
 * they have on Redis: compare-and-delete for challenges, upward-only
 * counter for assertions. Values come back JSON-decoded, as Upstash
 * returns them.
 */
import { describe, expect, it } from 'vitest';

import {
  ADVANCE_COUNTER_SCRIPT,
  APP_ATTEST_CHALLENGE_TTL_SEC,
  APP_ATTEST_KEY_TTL_SEC,
  CONSUME_SCRIPT,
  createRedisAppAttestStore,
  type AppAttestRedis,
} from '../adapters/app-attest-store-redis.js';

class FakeRedis implements AppAttestRedis {
  readonly values = new Map<string, { value: string; ttl: number }>();

  set(key: string, value: string, opts: { ex: number }) {
    this.values.set(key, { value, ttl: opts.ex });
    return Promise.resolve('OK');
  }

  get(key: string) {
    const entry = this.values.get(key);
    if (entry === undefined) return Promise.resolve(null);
    try {
      return Promise.resolve(JSON.parse(entry.value) as unknown);
    } catch {
      return Promise.resolve(entry.value);
    }
  }

  eval(script: string, keys: string[], args: string[]) {
    const [first = '', second = ''] = keys;
    if (script === CONSUME_SCRIPT) {
      return Promise.resolve(this.values.delete(first) ? 1 : 0);
    }
    if (script === ADVANCE_COUNTER_SCRIPT) {
      const current = Number(this.values.get(first)?.value ?? '-1');
      const next = Number(args[0]);
      const ttl = Number(args[1]);
      if (next <= current) return Promise.resolve(0);
      this.values.set(first, { value: String(next), ttl });
      const record = this.values.get(second);
      if (record !== undefined) record.ttl = ttl;
      return Promise.resolve(1);
    }
    return Promise.reject(new Error('unexpected script'));
  }
}

const KEY_ID = 'k'.repeat(44);

describe('createRedisAppAttestStore', () => {
  it('issues a base64url challenge that can be consumed exactly once', async () => {
    const redis = new FakeRedis();
    const store = createRedisAppAttestStore(redis, (n) => new Uint8Array(n).fill(0xfb));
    const { challenge, expiresInSec } = await store.issueChallenge();

    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(expiresInSec).toBe(APP_ATTEST_CHALLENGE_TTL_SEC);
    expect(redis.values.get(`auth:app-attest:challenge:${challenge}`)?.ttl).toBe(300);
    await expect(store.consumeChallenge(challenge)).resolves.toBe(true);
    await expect(store.consumeChallenge(challenge)).resolves.toBe(false);
    await expect(store.consumeChallenge('never-issued')).resolves.toBe(false);
  });

  it('saves a key with its counter and reads it back', async () => {
    const redis = new FakeRedis();
    const store = createRedisAppAttestStore(redis);
    await store.saveKey(KEY_ID, { publicKey: 'BPUB', counter: 0, receipt: 'RCPT' });

    await expect(store.readKey(KEY_ID)).resolves.toEqual({
      publicKey: 'BPUB',
      counter: 0,
      receipt: 'RCPT',
    });
    expect(redis.values.get(`auth:app-attest:key:${KEY_ID}`)?.ttl).toBe(APP_ATTEST_KEY_TTL_SEC);
    await expect(store.readKey('unknown')).resolves.toBeNull();
  });

  it('advances the counter only upward', async () => {
    const redis = new FakeRedis();
    const store = createRedisAppAttestStore(redis);
    await store.saveKey(KEY_ID, { publicKey: 'BPUB', counter: 0, receipt: '' });

    await expect(store.advanceCounter(KEY_ID, 1)).resolves.toBe(true);
    await expect(store.advanceCounter(KEY_ID, 1)).resolves.toBe(false);
    await expect(store.advanceCounter(KEY_ID, 3)).resolves.toBe(true);
    await expect(store.readKey(KEY_ID)).resolves.toMatchObject({ counter: 3 });
  });

  it('lets only one of two racing assertions with the same counter through', async () => {
    const redis = new FakeRedis();
    const store = createRedisAppAttestStore(redis);
    await store.saveKey(KEY_ID, { publicKey: 'BPUB', counter: 0, receipt: '' });

    const results = await Promise.all([
      store.advanceCounter(KEY_ID, 1),
      store.advanceCounter(KEY_ID, 1),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('treats a record without a public key as unknown', async () => {
    const redis = new FakeRedis();
    const store = createRedisAppAttestStore(redis);
    await redis.set(`auth:app-attest:key:${KEY_ID}`, '{"receipt":"x"}', { ex: 60 });
    await redis.set(`auth:app-attest:counter:${KEY_ID}`, '0', { ex: 60 });
    await expect(store.readKey(KEY_ID)).resolves.toBeNull();
  });
});
