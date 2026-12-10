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

export function createAppAttestProvider(deps: AppAttestProviderDeps): DeviceAttestationProvider {
  const load = deps.loadIntegrity ?? (() => import('@expo/app-integrity'));
  let pendingKey: Promise<string> | null = null;
  let unsupported = false;

  const attestNewKey = async (): Promise<string> => {
    const integrity = await load();
    if (!integrity.isSupported) {
      unsupported = true;
      throw new Error('App Attest is not supported on this device');
    }
    const challenge = await deps.api.fetchChallenge();
    const keyId = await integrity.generateKeyAsync();
    const attestation = await integrity.attestKeyAsync(keyId, challenge);
    await deps.api.registerKey({ keyId, attestation, challenge });
    await deps.storage.setItem(APP_ATTEST_KEY_ID_ITEM, keyId);
    return keyId;
  };

  const ensureKey = (): Promise<string> => {
    if (pendingKey === null) {
      const attempt = deps.storage
        .getItem(APP_ATTEST_KEY_ID_ITEM)
        .then((stored) => (stored !== null && stored !== '' ? stored : attestNewKey()));
      pendingKey = attempt;
      void attempt.catch(() => {
        if (pendingKey === attempt) pendingKey = null;
      });
    }
    return pendingKey;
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
      try {
        const keyId = await ensureKey();
        const integrity = await load();
        const token = await integrity.generateAssertionAsync(keyId, requestHash);
        return { token, keyId };
      } catch (error) {
        return fallback(requestHash, error);
      }
    },
  };
}

/** `fetch` adapter for {@link AppAttestApi}; the routes are public, like sign-in. */
export function createAppAttestApi(baseUrl: string, fetchImpl: typeof fetch = fetch): AppAttestApi {
  const url = (path: string) => new URL(path, baseUrl).toString();
  return {
    async fetchChallenge() {
      const res = await fetchImpl(url('/v1/auth/app-attest/challenge'), { method: 'POST' });
      if (!res.ok) throw new Error(`app attest challenge: ${String(res.status)}`);
      const body = (await res.json()) as { challenge?: unknown };
      if (typeof body.challenge !== 'string') throw new Error('app attest challenge: no challenge');
      return body.challenge;
    },
    async registerKey(input) {
      const res = await fetchImpl(url('/v1/auth/app-attest/keys'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      });
      if (!res.ok) throw new Error(`app attest key: ${String(res.status)}`);
    },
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
