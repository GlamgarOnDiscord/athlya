/**
 * Native adapters for the {@link DeviceAttestationProvider} port.
 *
 * Android uses Play Integrity standard requests through
 * `@expo/app-integrity`. The token provider is prepared once per process
 * with the Cloud project number linked in Play Console
 * (`EXPO_PUBLIC_PLAY_INTEGRITY_CLOUD_PROJECT_NUMBER`); a failed preparation
 * or request drops it, so the next attempt prepares a new one.
 *
 * iOS uses App Attest through `@expo/app-integrity` when the build turns
 * it on (`EXPO_PUBLIC_APP_ATTEST_ENVIRONMENT`, issue #659): a Secure
 * Enclave key is generated and attested once, its id kept in the Keychain,
 * and every sign-in sends an assertion over the request hash. Until a key
 * is attested, or when App Attest fails, it falls back to DeviceCheck
 * (`DCDevice.generateToken`) through the local `AthlyaDeviceCheck` module
 * (`modules/device-check`).
 *
 * `@expo/app-integrity` is loaded lazily and the iOS module is optional, so
 * a build without them, or a device that cannot attest, has no provider and
 * signs in without attestation.
 */
import { requireOptionalNativeModule } from 'expo';

import type { AttestationToken, DeviceAttestationProvider } from './ports';
import type { SecureStorage } from '../auth/ports';
import type * as AppIntegrity from '@expo/app-integrity';

interface DeviceCheckModule {
  readonly isSupported: boolean;
  /** Base64 of the `DCDevice` token. */
  generateTokenAsync(): Promise<string>;
}

const CLOUD_PROJECT_NUMBER = /^\d{1,20}$/u;

export function createPlayIntegrityProvider(
  cloudProjectNumber: string | undefined,
): DeviceAttestationProvider | null {
  const projectNumber = cloudProjectNumber?.trim() ?? '';
  if (!CLOUD_PROJECT_NUMBER.test(projectNumber)) return null;

  let prepared: Promise<typeof AppIntegrity> | null = null;
  const prepare = (): Promise<typeof AppIntegrity> => {
    if (prepared === null) {
      const attempt = import('@expo/app-integrity').then(async (integrity) => {
        await integrity.prepareIntegrityTokenProviderAsync(projectNumber);
        return integrity;
      });
      prepared = attempt;
      void attempt.catch(() => {
        if (prepared === attempt) prepared = null;
      });
    }
    return prepared;
  };

  return {
    platform: 'android',
    warmUp: () => {
      void prepare().catch(() => undefined);
    },
    requestToken: async (requestHash) => {
      const attempt = prepare();
      try {
        const integrity = await attempt;
        return { token: await integrity.requestIntegrityCheckAsync(requestHash) };
      } catch (error) {
        // The provider can expire or be invalidated by Play: start over next time.
        if (prepared === attempt) prepared = null;
        throw error;
      }
    },
  };
}

export function createDeviceCheckProvider(): DeviceAttestationProvider | null {
  let native: DeviceCheckModule | null;
  try {
    native = requireOptionalNativeModule<DeviceCheckModule>('AthlyaDeviceCheck');
  } catch {
    return null;
  }
  if (native?.isSupported !== true) return null;
  const deviceCheck = native;
  return {
    platform: 'ios',
    warmUp: () => undefined,
    requestToken: async () => ({ token: await deviceCheck.generateTokenAsync() }),
  };
}

/** Keychain item holding the attested App Attest key id. */
export const APP_ATTEST_KEY_ID_ITEM = 'athlya.app-attest.key-id';

/** Deadline of each App Attest API call, so a stalled request cannot block the next attempt. */
export const APP_ATTEST_API_TIMEOUT_MS = 10_000;

/** A refusal from `/v1/auth/app-attest/*`; `permanent` for a 4xx other than 408 and 429. */
export class AppAttestApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'AppAttestApiError';
  }

  get permanent(): boolean {
    return this.status >= 400 && this.status < 500 && this.status !== 408 && this.status !== 429;
  }
}

/** The two API calls that attest a key (`/v1/auth/app-attest/*`). */
export interface AppAttestApi {
  /** A one-time challenge; rejects when the API has App Attest off. */
  fetchChallenge(): Promise<string>;
  registerKey(input: { keyId: string; attestation: string; challenge: string }): Promise<void>;
}

export interface AppAttestProviderDeps {
  readonly api: AppAttestApi;
  readonly storage: SecureStorage;
  /** Used until a key is attested, and whenever App Attest fails. */
  readonly fallback: DeviceAttestationProvider | null;
  readonly loadIntegrity?: () => Promise<typeof AppIntegrity>;
}

/**
 * App Attest provider. A sign-in never waits for a key to be attested: it
 * sends a DeviceCheck token while the attestation runs in the background.
 * A key generated but not yet registered is reused by the next attempt
 * (Apple allows attesting the same key again) unless the API refused it
 * for good. A stored key the device can no longer sign with (the app was
 * reinstalled and the Keychain kept its id) is forgotten, so the next
 * attempt attests a new one.
 */
export function createAppAttestProvider(deps: AppAttestProviderDeps): DeviceAttestationProvider {
  const load = deps.loadIntegrity ?? (() => import('@expo/app-integrity'));
  let pending: { readonly promise: Promise<string>; keyId: string | null } | null = null;
  const forgotten = new Set<string>();
  let unregisteredKeyId: string | null = null;
  let unsupported = false;

  const readStoredKey = async (): Promise<string | null> => {
    const stored = await deps.storage.getItem(APP_ATTEST_KEY_ID_ITEM);
    return stored !== null && stored !== '' && !forgotten.has(stored) ? stored : null;
  };

  const attestNewKey = async (): Promise<string> => {
    const integrity = await load();
    if (!integrity.isSupported) {
      unsupported = true;
      throw new Error('App Attest is not supported on this device');
    }
    const challenge = await deps.api.fetchChallenge();
    const keyId = unregisteredKeyId ?? (await integrity.generateKeyAsync());
    unregisteredKeyId = keyId;
    const attestation = await integrity.attestKeyAsync(keyId, challenge);
    try {
      await deps.api.registerKey({ keyId, attestation, challenge });
    } catch (error) {
      if (error instanceof AppAttestApiError && error.permanent) unregisteredKeyId = null;
      throw error;
    }
    unregisteredKeyId = null;
    await deps.storage.setItem(APP_ATTEST_KEY_ID_ITEM, keyId);
    return keyId;
  };

  const ensureKey = (): Promise<string> => {
    if (pending?.keyId != null && forgotten.has(pending.keyId)) pending = null;
    if (pending === null) {
      const attempt = {
        promise: readStoredKey().then((stored) => stored ?? attestNewKey()),
        keyId: null as string | null,
      };
      pending = attempt;
      attempt.promise.then(
        (keyId) => {
          attempt.keyId = keyId;
        },
        () => {
          if (pending === attempt) pending = null;
        },
      );
    }
    return pending.promise;
  };

  // Only the attempt that produced this key is dropped: a replacement already
  // under way, started by a concurrent sign-in, keeps running.
  const forgetKey = async (keyId: string): Promise<void> => {
    forgotten.add(keyId);
    const stored = await deps.storage.getItem(APP_ATTEST_KEY_ID_ITEM);
    if (stored === keyId) await deps.storage.deleteItem(APP_ATTEST_KEY_ID_ITEM);
  };

  const fallback = async (requestHash: string, error: unknown): Promise<AttestationToken> => {
    if (deps.fallback === null) throw error;
    return deps.fallback.requestToken(requestHash);
  };

  return {
    platform: 'ios',
    warmUp: () => {
      if (!unsupported) void ensureKey().catch(() => undefined);
    },
    requestToken: async (requestHash) => {
      if (unsupported) return fallback(requestHash, new Error('App Attest unsupported'));
      let keyId: string | null;
      try {
        keyId = await readStoredKey();
      } catch (error) {
        return fallback(requestHash, error);
      }
      if (keyId === null) {
        void ensureKey().catch(() => undefined);
        return fallback(requestHash, new Error('App Attest key not attested yet'));
      }
      try {
        const integrity = await load();
        const token = await integrity.generateAssertionAsync(keyId, requestHash);
        return { token, keyId };
      } catch (error) {
        await forgetKey(keyId).catch(() => undefined);
        return fallback(requestHash, error);
      }
    },
  };
}

/** `fetch` adapter for {@link AppAttestApi}; the routes are public, like sign-in. */
export function createAppAttestApi(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = APP_ATTEST_API_TIMEOUT_MS,
): AppAttestApi {
  const call = async <T>(
    path: string,
    init: RequestInit,
    read: (res: Response) => Promise<T>,
  ): Promise<T> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(new URL(path, baseUrl).toString(), {
        ...init,
        signal: controller.signal,
      });
      if (!res.ok) throw new AppAttestApiError(`${path}: ${String(res.status)}`, res.status);
      return await read(res);
    } finally {
      clearTimeout(timer);
    }
  };
  return {
    fetchChallenge: () =>
      call('/v1/auth/app-attest/challenge', { method: 'POST' }, async (res) => {
        const body = (await res.json()) as { challenge?: unknown };
        if (typeof body.challenge !== 'string') {
          throw new Error('app attest challenge: no challenge');
        }
        return body.challenge;
      }),
    registerKey: (input) =>
      call(
        '/v1/auth/app-attest/keys',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(input),
        },
        () => Promise.resolve(),
      ),
  };
}

export interface NativeAttestationOptions {
  /** `Platform.OS`. */
  readonly os: string;
  readonly cloudProjectNumber: string | undefined;
  /** `EXPO_PUBLIC_APP_ATTEST_ENVIRONMENT`; App Attest stays off when unset. */
  readonly appAttestEnvironment?: string | undefined;
  /** Needed for App Attest. */
  readonly appAttest?: Pick<AppAttestProviderDeps, 'api' | 'storage'>;
}

export function createNativeAttestationProvider(
  options: NativeAttestationOptions,
): DeviceAttestationProvider | null {
  switch (options.os) {
    case 'android':
      return createPlayIntegrityProvider(options.cloudProjectNumber);
    case 'ios': {
      const deviceCheck = createDeviceCheckProvider();
      const environment = options.appAttestEnvironment?.trim();
      if (
        options.appAttest === undefined ||
        (environment !== 'development' && environment !== 'production')
      ) {
        return deviceCheck;
      }
      return createAppAttestProvider({ ...options.appAttest, fallback: deviceCheck });
    }
    default:
      return null;
  }
}
