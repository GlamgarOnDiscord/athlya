import { beforeEach, describe, expect, it, vi } from 'vitest';

const integrity = vi.hoisted(() => ({
  prepareIntegrityTokenProviderAsync: vi.fn<(cloudProjectNumber: string) => Promise<void>>(),
  requestIntegrityCheckAsync: vi.fn<(requestHash: string) => Promise<string>>(),
}));

const expo = vi.hoisted(() => ({
  requireOptionalNativeModule: vi.fn<(name: string) => unknown>(),
}));

vi.mock('@expo/app-integrity', () => integrity);
vi.mock('expo', () => expo);

const {
  APP_ATTEST_KEY_ID_ITEM,
  AppAttestApiError,
  createAppAttestApi,
  createAppAttestProvider,
  createDeviceCheckProvider,
  createNativeAttestationProvider,
  createPlayIntegrityProvider,
} = await import('../../infrastructure/attestation/native-attestation');

const PROJECT_NUMBER = '123456789012';
const REQUEST_HASH = 'D1PSGm8sQpi4NV48vAmQ17aiAKxQFzjXWdBemeWmyaA';

beforeEach(() => {
  vi.clearAllMocks();
  integrity.prepareIntegrityTokenProviderAsync.mockResolvedValue(undefined);
  integrity.requestIntegrityCheckAsync.mockResolvedValue('integrity-0000');
  expo.requireOptionalNativeModule.mockReturnValue(null);
});

describe('createPlayIntegrityProvider', () => {
  it('is null without a valid Cloud project number', () => {
    expect(createPlayIntegrityProvider(undefined)).toBeNull();
    expect(createPlayIntegrityProvider('')).toBeNull();
    expect(createPlayIntegrityProvider('my-project')).toBeNull();
  });

  it('prepares the token provider once, then requests a token per call', async () => {
    const provider = createPlayIntegrityProvider(` ${PROJECT_NUMBER} `);
    expect(provider?.platform).toBe('android');

    provider?.warmUp();
    await expect(provider?.requestToken(REQUEST_HASH)).resolves.toEqual({
      token: 'integrity-0000',
    });
    await expect(provider?.requestToken('other-hash')).resolves.toEqual({
      token: 'integrity-0000',
    });

    expect(integrity.prepareIntegrityTokenProviderAsync).toHaveBeenCalledTimes(1);
    expect(integrity.prepareIntegrityTokenProviderAsync).toHaveBeenCalledWith(PROJECT_NUMBER);
    expect(integrity.requestIntegrityCheckAsync.mock.calls).toEqual([
      [REQUEST_HASH],
      ['other-hash'],
    ]);
  });

  it('prepares again after a failed preparation', async () => {
    integrity.prepareIntegrityTokenProviderAsync.mockRejectedValueOnce(new Error('no play'));
    const provider = createPlayIntegrityProvider(PROJECT_NUMBER);

    await expect(provider?.requestToken(REQUEST_HASH)).rejects.toThrow('no play');
    await expect(provider?.requestToken(REQUEST_HASH)).resolves.toEqual({
      token: 'integrity-0000',
    });
    expect(integrity.prepareIntegrityTokenProviderAsync).toHaveBeenCalledTimes(2);
  });

  it('prepares again after a failed request (expired provider)', async () => {
    integrity.requestIntegrityCheckAsync.mockRejectedValueOnce(new Error('provider invalid'));
    const provider = createPlayIntegrityProvider(PROJECT_NUMBER);

    await expect(provider?.requestToken(REQUEST_HASH)).rejects.toThrow('provider invalid');
    await expect(provider?.requestToken(REQUEST_HASH)).resolves.toEqual({
      token: 'integrity-0000',
    });
    expect(integrity.prepareIntegrityTokenProviderAsync).toHaveBeenCalledTimes(2);
  });

  it('swallows a failed warm-up', async () => {
    integrity.prepareIntegrityTokenProviderAsync.mockRejectedValueOnce(new Error('no play'));
    const provider = createPlayIntegrityProvider(PROJECT_NUMBER);
    expect(() => provider?.warmUp()).not.toThrow();
    await vi.waitFor(() => {
      expect(integrity.prepareIntegrityTokenProviderAsync).toHaveBeenCalledTimes(1);
    });
    await expect(provider?.requestToken(REQUEST_HASH)).resolves.toEqual({
      token: 'integrity-0000',
    });
  });
});

describe('createDeviceCheckProvider', () => {
  it('is null when the native module is missing, unsupported or fails to load', () => {
    expect(createDeviceCheckProvider()).toBeNull();

    expo.requireOptionalNativeModule.mockReturnValue({ isSupported: false });
    expect(createDeviceCheckProvider()).toBeNull();

    expo.requireOptionalNativeModule.mockImplementation(() => {
      throw new Error('not linked');
    });
    expect(createDeviceCheckProvider()).toBeNull();
  });

  it('returns the DeviceCheck token and ignores the request hash', async () => {
    const generateTokenAsync = vi.fn(() => Promise.resolve('devicecheck-0000'));
    expo.requireOptionalNativeModule.mockReturnValue({ isSupported: true, generateTokenAsync });

    const provider = createDeviceCheckProvider();
    expect(expo.requireOptionalNativeModule).toHaveBeenCalledWith('AthlyaDeviceCheck');
    expect(provider?.platform).toBe('ios');
    provider?.warmUp();
    await expect(provider?.requestToken(REQUEST_HASH)).resolves.toEqual({
      token: 'devicecheck-0000',
    });
    expect(generateTokenAsync).toHaveBeenCalledTimes(1);
  });
});

describe('createNativeAttestationProvider', () => {
  it('picks the adapter for the platform', () => {
    expo.requireOptionalNativeModule.mockReturnValue({
      isSupported: true,
      generateTokenAsync: vi.fn(),
    });
    expect(
      createNativeAttestationProvider({ os: 'android', cloudProjectNumber: PROJECT_NUMBER })
        ?.platform,
    ).toBe('android');
    expect(
      createNativeAttestationProvider({ os: 'ios', cloudProjectNumber: undefined })?.platform,
    ).toBe('ios');
    expect(
      createNativeAttestationProvider({ os: 'android', cloudProjectNumber: undefined }),
    ).toBeNull();
    expect(
      createNativeAttestationProvider({ os: 'web', cloudProjectNumber: PROJECT_NUMBER }),
    ).toBeNull();
  });
});

function memoryStorage(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  return {
    items,
    getItem: vi.fn((key: string) => Promise.resolve(items.get(key) ?? null)),
    setItem: vi.fn((key: string, value: string) => {
      items.set(key, value);
      return Promise.resolve();
    }),
    deleteItem: vi.fn((key: string) => {
      items.delete(key);
      return Promise.resolve();
    }),
  };
}

function appIntegrity(overrides: Record<string, unknown> = {}) {
  return {
    isSupported: true,
    generateKeyAsync: vi.fn(() => Promise.resolve('key-0001')),
    attestKeyAsync: vi.fn(() => Promise.resolve('attestation-0001')),
    generateAssertionAsync: vi.fn(() => Promise.resolve('assertion-0001')),
    ...overrides,
  };
}

function appAttestApi() {
  return {
    fetchChallenge: vi.fn(() => Promise.resolve('challenge-0001')),
    registerKey: vi.fn(() => Promise.resolve()),
  };
}

function deviceCheckFallback() {
  return {
    platform: 'ios' as const,
    warmUp: vi.fn(),
    requestToken: vi.fn(() => Promise.resolve({ token: 'devicecheck-0000' })),
  };
}

describe('createAppAttestProvider', () => {
  it('attests a key in the background, keeps its id and signs each request hash', async () => {
    const native = appIntegrity();
    const api = appAttestApi();
    const storage = memoryStorage();
    const fallback = deviceCheckFallback();
    const provider = createAppAttestProvider({
      api,
      storage,
      fallback,
      loadIntegrity: () => Promise.resolve(native as never),
    });

    provider.warmUp();
    await vi.waitFor(() => {
      expect(storage.items.get(APP_ATTEST_KEY_ID_ITEM)).toBe('key-0001');
    });
    await expect(provider.requestToken(REQUEST_HASH)).resolves.toEqual({
      token: 'assertion-0001',
      keyId: 'key-0001',
    });
    await provider.requestToken('other-hash');

    expect(native.generateKeyAsync).toHaveBeenCalledTimes(1);
    expect(native.attestKeyAsync).toHaveBeenCalledWith('key-0001', 'challenge-0001');
    expect(api.registerKey).toHaveBeenCalledWith({
      keyId: 'key-0001',
      attestation: 'attestation-0001',
      challenge: 'challenge-0001',
    });
    expect(native.generateAssertionAsync.mock.calls).toEqual([
      ['key-0001', REQUEST_HASH],
      ['key-0001', 'other-hash'],
    ]);
    expect(fallback.requestToken).not.toHaveBeenCalled();
  });

  it('sends DeviceCheck instead of waiting while the key is being attested', async () => {
    const native = appIntegrity();
    const api = appAttestApi();
    api.fetchChallenge.mockReturnValueOnce(new Promise<string>(() => undefined));
    const fallback = deviceCheckFallback();
    const provider = createAppAttestProvider({
      api,
      storage: memoryStorage(),
      fallback,
      loadIntegrity: () => Promise.resolve(native as never),
    });

    provider.warmUp();
    await expect(provider.requestToken(REQUEST_HASH)).resolves.toEqual({
      token: 'devicecheck-0000',
    });
    expect(native.generateAssertionAsync).not.toHaveBeenCalled();
  });

  it('reuses a key id kept in the Keychain', async () => {
    const native = appIntegrity();
    const api = appAttestApi();
    const provider = createAppAttestProvider({
      api,
      storage: memoryStorage({ [APP_ATTEST_KEY_ID_ITEM]: 'key-kept' }),
      fallback: null,
      loadIntegrity: () => Promise.resolve(native as never),
    });
    await expect(provider.requestToken(REQUEST_HASH)).resolves.toEqual({
      token: 'assertion-0001',
      keyId: 'key-kept',
    });
    expect(api.fetchChallenge).not.toHaveBeenCalled();
    expect(native.generateKeyAsync).not.toHaveBeenCalled();
  });

  it('attests the same key again after a transient registration failure', async () => {
    const native = appIntegrity();
    const api = appAttestApi();
    api.registerKey.mockRejectedValueOnce(new AppAttestApiError('keys: 503', 503));
    const storage = memoryStorage();
    const provider = createAppAttestProvider({
      api,
      storage,
      fallback: deviceCheckFallback(),
      loadIntegrity: () => Promise.resolve(native as never),
    });

    provider.warmUp();
    await vi.waitFor(() => {
      expect(api.registerKey).toHaveBeenCalledTimes(1);
    });
    await vi.waitFor(() => {
      provider.warmUp();
      expect(storage.items.get(APP_ATTEST_KEY_ID_ITEM)).toBe('key-0001');
    });
    expect(native.generateKeyAsync).toHaveBeenCalledTimes(1);
    expect(native.attestKeyAsync).toHaveBeenCalledTimes(2);
  });

  it('generates a new key once the API refused the previous one for good', async () => {
    const native = appIntegrity({
      generateKeyAsync: vi.fn().mockResolvedValueOnce('key-0001').mockResolvedValueOnce('key-0002'),
    });
    const api = appAttestApi();
    api.registerKey.mockRejectedValueOnce(new AppAttestApiError('keys: 422', 422));
    const storage = memoryStorage();
    const provider = createAppAttestProvider({
      api,
      storage,
      fallback: deviceCheckFallback(),
      loadIntegrity: () => Promise.resolve(native as never),
    });

    provider.warmUp();
    await vi.waitFor(() => {
      expect(api.registerKey).toHaveBeenCalledTimes(1);
    });
    await vi.waitFor(() => {
      provider.warmUp();
      expect(storage.items.get(APP_ATTEST_KEY_ID_ITEM)).toBe('key-0002');
    });
  });

  it('forgets a kept key the device can no longer sign with, then attests a new one', async () => {
    const native = appIntegrity({
      generateAssertionAsync: vi
        .fn()
        .mockRejectedValueOnce(new Error('invalid key'))
        .mockResolvedValue('assertion-0002'),
    });
    const storage = memoryStorage({ [APP_ATTEST_KEY_ID_ITEM]: 'key-from-old-install' });
    const fallback = deviceCheckFallback();
    const provider = createAppAttestProvider({
      api: appAttestApi(),
      storage,
      fallback,
      loadIntegrity: () => Promise.resolve(native as never),
    });

    await expect(provider.requestToken(REQUEST_HASH)).resolves.toEqual({
      token: 'devicecheck-0000',
    });
    expect(storage.items.has(APP_ATTEST_KEY_ID_ITEM)).toBe(false);
    provider.warmUp();
    await vi.waitFor(() => {
      expect(storage.items.get(APP_ATTEST_KEY_ID_ITEM)).toBe('key-0001');
    });
    await expect(provider.requestToken(REQUEST_HASH)).resolves.toEqual({
      token: 'assertion-0002',
      keyId: 'key-0001',
    });
  });

  it('keeps a replacement attestation running when a second assertion fails late', async () => {
    let failLateAssertion: (error: Error) => void = () => undefined;
    const lateAssertion = new Promise<string>((_resolve, reject) => {
      failLateAssertion = reject;
    });
    const native = appIntegrity({
      generateAssertionAsync: vi
        .fn()
        .mockRejectedValueOnce(new Error('invalid key'))
        .mockReturnValueOnce(lateAssertion),
    });
    let finishRegistration: () => void = () => undefined;
    const api = appAttestApi();
    api.registerKey.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishRegistration = resolve;
      }),
    );
    const storage = memoryStorage({ [APP_ATTEST_KEY_ID_ITEM]: 'key-from-old-install' });
    const provider = createAppAttestProvider({
      api,
      storage,
      fallback: deviceCheckFallback(),
      loadIntegrity: () => Promise.resolve(native as never),
    });

    const first = provider.requestToken(REQUEST_HASH);
    const second = provider.requestToken(REQUEST_HASH);
    await expect(first).resolves.toEqual({ token: 'devicecheck-0000' });
    provider.warmUp();
    await vi.waitFor(() => {
      expect(api.registerKey).toHaveBeenCalledTimes(1);
    });

    failLateAssertion(new Error('invalid key'));
    await expect(second).resolves.toEqual({ token: 'devicecheck-0000' });
    provider.warmUp();
    finishRegistration();

    await vi.waitFor(() => {
      expect(storage.items.get(APP_ATTEST_KEY_ID_ITEM)).toBe('key-0001');
    });
    expect(native.generateKeyAsync).toHaveBeenCalledTimes(1);
    expect(api.registerKey).toHaveBeenCalledTimes(1);
  });

  it('uses DeviceCheck for good on a device without App Attest', async () => {
    const native = appIntegrity({ isSupported: false });
    const fallback = deviceCheckFallback();
    const provider = createAppAttestProvider({
      api: appAttestApi(),
      storage: memoryStorage(),
      fallback,
      loadIntegrity: () => Promise.resolve(native as never),
    });
    provider.warmUp();
    await expect(provider.requestToken(REQUEST_HASH)).resolves.toEqual({
      token: 'devicecheck-0000',
    });
    await provider.requestToken(REQUEST_HASH);
    expect(native.generateKeyAsync).not.toHaveBeenCalled();
    expect(fallback.requestToken).toHaveBeenCalledTimes(2);
  });

  it('rejects when App Attest fails and there is no fallback', async () => {
    const native = appIntegrity({
      generateAssertionAsync: vi.fn(() => Promise.reject(new Error('secure enclave'))),
    });
    const provider = createAppAttestProvider({
      api: appAttestApi(),
      storage: memoryStorage({ [APP_ATTEST_KEY_ID_ITEM]: 'key-kept' }),
      fallback: null,
      loadIntegrity: () => Promise.resolve(native as never),
    });
    await expect(provider.requestToken(REQUEST_HASH)).rejects.toThrow('secure enclave');
  });
});

describe('createAppAttestApi', () => {
  it('posts to the App Attest routes and surfaces API errors', async () => {
    const fetchImpl = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>((input) =>
      Promise.resolve(
        input.endsWith('/challenge')
          ? Response.json({ challenge: 'challenge-0001', expiresInSec: 300 })
          : new Response(null, { status: 204 }),
      ),
    );
    const api = createAppAttestApi('https://api.athlya.test', fetchImpl as typeof fetch);

    await expect(api.fetchChallenge()).resolves.toBe('challenge-0001');
    await api.registerKey({ keyId: 'k', attestation: 'a', challenge: 'c' });
    expect(fetchImpl.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ['https://api.athlya.test/v1/auth/app-attest/challenge', 'POST'],
      ['https://api.athlya.test/v1/auth/app-attest/keys', 'POST'],
    ]);
    const registration = fetchImpl.mock.calls[1]?.[1];
    expect(registration?.headers).toEqual({ 'content-type': 'application/json' });
    expect(registration?.body).toBe(
      JSON.stringify({ keyId: 'k', attestation: 'a', challenge: 'c' }),
    );

    fetchImpl.mockResolvedValue(new Response(null, { status: 503 }));
    const unavailable = await api.fetchChallenge().catch((error: unknown) => error);
    expect(unavailable).toBeInstanceOf(AppAttestApiError);
    expect((unavailable as InstanceType<typeof AppAttestApiError>).permanent).toBe(false);
    fetchImpl.mockResolvedValue(new Response(null, { status: 422 }));
    const refused = await api
      .registerKey({ keyId: 'k', attestation: 'a', challenge: 'c' })
      .catch((error: unknown) => error);
    expect((refused as InstanceType<typeof AppAttestApiError>).permanent).toBe(true);
  });

  it('aborts a call that outlives its deadline', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(
        (_input: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new Error('aborted'));
            });
          }),
      );
      const api = createAppAttestApi('https://api.athlya.test', fetchImpl as typeof fetch, 1_000);
      const pending = api.fetchChallenge();
      const assertion = expect(pending).rejects.toThrow('aborted');
      await vi.advanceTimersByTimeAsync(1_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('createNativeAttestationProvider — App Attest', () => {
  it('uses App Attest on iOS only when the build turns it on', () => {
    expo.requireOptionalNativeModule.mockReturnValue(null);
    const appAttest = { api: appAttestApi(), storage: memoryStorage() };
    expect(
      createNativeAttestationProvider({ os: 'ios', cloudProjectNumber: undefined, appAttest }),
    ).toBeNull();
    const provider = createNativeAttestationProvider({
      os: 'ios',
      cloudProjectNumber: undefined,
      appAttestEnvironment: 'production',
      appAttest,
    });
    expect(provider?.platform).toBe('ios');
  });
});
