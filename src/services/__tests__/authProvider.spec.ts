import { authProviderFactory } from '../authProvider';
import { Backoff } from '../../utils/Backoff';
import { loggerMock } from '../../logger/__tests__/sdkLogger.mock';
import { makeJwtCredential } from '../../__tests__/testUtils/jwt';

const mockInternalAuthResults: any[] = [];

jest.mock('../fetchAuth', () => {
  const actual = jest.requireActual('../fetchAuth');
  return {
    ...actual,
    fetchAuthFactory(fetchAuth: any, paired?: boolean) {
      const authenticate = actual.fetchAuthFactory(fetchAuth, paired);
      return (userKeys?: string[]) => authenticate(userKeys).then((result: any) => {
        if (paired) mockInternalAuthResults.push(result);
        return result;
      });
    }
  };
});

// Speed up backoff for tests
Backoff.__TEST__BASE_MILLIS = 10;
Backoff.__TEST__MAX_MILLIS = 50;

function mockSplitHttpClient() {
  return jest.fn(() => Promise.resolve({
    ok: true,
    status: 200,
    json: () => Promise.resolve(makeJwtCredential()),
    text: () => Promise.resolve('')
  }));
}

function networkError(statusCode?: number) {
  const err: any = new Error('fetch failed');
  err.statusCode = statusCode;
  return err;
}

const mockSettings = {
  urls: { auth: 'https://auth.split.io/api' },
  log: loggerMock,
} as any;

const mockTelemetryTracker = { trackHttp: jest.fn(() => jest.fn()) } as any;

function makeToken(decodedToken: Record<string, unknown>): string {
  const encode = (value: string) => Buffer.from(value).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
  return `${encode(JSON.stringify({ alg: 'HS256' }))}.${encode(JSON.stringify(decodedToken))}.sig`;
}

function scopedAuth(scope: Record<string, unknown> = { organization: 'org-a', project: 'proj-a' }, expInSeconds = 3600) {
  const credential = makeJwtCredential(expInSeconds) as any;
  const decodedToken = { ...credential.decodedToken, ...scope };
  return { ...credential, decodedToken, token: makeToken(decodedToken) };
}

function authResponse(body: any) {
  return {
    ok: true,
    status: 200,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve('')
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: any) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flushPromises() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

describe('authProviderFactory', () => {

  test('credential() fetches and caches token', async () => {
    const splitHttpClient = mockSplitHttpClient();
    const provider = authProviderFactory(mockSettings, splitHttpClient, mockTelemetryTracker);

    const cred = await provider.credential();
    expect(cred.token).toContain('.');
    expect(splitHttpClient).toHaveBeenCalledTimes(1);

    // Second call returns cached
    const cred2 = await provider.credential();
    expect(cred2).toBe(cred);
    expect(splitHttpClient).toHaveBeenCalledTimes(1);
  });

  test('credential() deduplicates concurrent calls', async () => {
    const splitHttpClient = mockSplitHttpClient();
    const provider = authProviderFactory(mockSettings, splitHttpClient, mockTelemetryTracker);

    const [cred1, cred2] = await Promise.all([provider.credential(), provider.credential()]);
    expect(cred1).toBe(cred2);
    expect(splitHttpClient).toHaveBeenCalledTimes(1);
  });

  test('invalidate() clears cache, next call fetches fresh', async () => {
    const splitHttpClient = mockSplitHttpClient();
    const provider = authProviderFactory(mockSettings, splitHttpClient, mockTelemetryTracker);

    await provider.credential();
    provider.invalidate();

    await provider.credential();
    expect(splitHttpClient).toHaveBeenCalledTimes(2);
  });

  test('credential() refetches when token is expired', async () => {
    const splitHttpClient = mockSplitHttpClient();
    const provider = authProviderFactory(mockSettings, splitHttpClient, mockTelemetryTracker);

    await provider.credential();
    expect(splitHttpClient).toHaveBeenCalledTimes(1);

    provider.invalidate();
    await provider.credential();
    expect(splitHttpClient).toHaveBeenCalledTimes(2);
  });

  test('4xx errors reject immediately without retry', async () => {
    const splitHttpClient = jest.fn(() => Promise.reject(networkError(401)));
    const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

    await expect(provider.credential()).rejects.toThrow('fetch failed');
    expect(splitHttpClient).toHaveBeenCalledTimes(1);
  });

  test('retries on non-4xx errors with backoff', async () => {
    let callCount = 0;
    const splitHttpClient = jest.fn(() => {
      callCount++;
      if (callCount < 3) return Promise.reject(networkError());
      return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve(makeJwtCredential()),
        text: () => Promise.resolve('')
      });
    });

    const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);
    const cred = await provider.credential();

    expect(cred.token).toContain('.');
    expect(splitHttpClient).toHaveBeenCalledTimes(3);
  });

  test('stop() does not throw in any state', async () => {
    // Before any credential() call
    const providerBeforeAnyCall = authProviderFactory(mockSettings, mockSplitHttpClient(), mockTelemetryTracker);
    expect(() => providerBeforeAnyCall.stop()).not.toThrow();

    // After credential is cached
    const provider = authProviderFactory(mockSettings, mockSplitHttpClient(), mockTelemetryTracker);
    await provider.credential();
    expect(() => provider.stop()).not.toThrow();

    // After invalidate
    provider.invalidate();
    expect(() => provider.stop()).not.toThrow();

    // While fetch is in-flight
    const splitHttpClient2 = jest.fn(() => new Promise(() => {})); // never resolves
    const provider2 = authProviderFactory(mockSettings, splitHttpClient2 as any, mockTelemetryTracker);
    provider2.credential();
    expect(() => provider2.stop()).not.toThrow();
  });

  test('credential() rejects after stop() when there is no cached credential, without making a request', async () => {
    const splitHttpClient = jest.fn(() => Promise.reject(networkError()));
    const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

    provider.stop();

    await expect(provider.credential()).rejects.toThrow();
    expect(splitHttpClient).not.toHaveBeenCalled();
  });

  test('stop() prevents in-flight request from rescheduling, and rejects it if there is no cached credential', async () => {
    let rejectFetch: (err: any) => void;
    const splitHttpClient = jest.fn(() => new Promise((_, reject) => { rejectFetch = reject; }));
    const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

    const promise = provider.credential();
    provider.stop();

    // Simulate the in-flight fetch failing after stop
    rejectFetch!(networkError());

    // Should reject (no cached credential to fall back to) and not reschedule a retry
    await expect(promise).rejects.toThrow();
    expect(splitHttpClient).toHaveBeenCalledTimes(1);
  });

  test('stop() prevents in-flight request from rescheduling, and falls back to the cached credential if there is one', async () => {
    let callCount = 0;
    let rejectFetch: (err: any) => void;
    const splitHttpClient = jest.fn(() => {
      callCount++;
      if (callCount === 1) return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve(makeJwtCredential(-1)), // already-expired token
        text: () => Promise.resolve('')
      });
      return new Promise((_, reject) => { rejectFetch = reject; });
    });
    const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

    const staleCred = await provider.credential();
    const promise = provider.credential(); // expired: triggers a refetch
    provider.stop();

    // Simulate the refetch failing after stop
    rejectFetch!(networkError());

    const result = await promise;
    expect(result).toEqual(staleCred);
    expect(splitHttpClient).toHaveBeenCalledTimes(2);
  });

  test('credential() reuses an in-flight fetch started before stop(), instead of firing a redundant one', async () => {
    let resolveFetch: (res: any) => void;
    const splitHttpClient = jest.fn(() => new Promise(resolve => { resolveFetch = resolve; }));
    const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

    const promiseBeforeStop = provider.credential();
    provider.stop();
    const promiseAfterStop = provider.credential(); // no cached credential yet, but a fetch is already in flight

    resolveFetch!({
      ok: true, status: 200,
      json: () => Promise.resolve(makeJwtCredential()),
      text: () => Promise.resolve('')
    });

    const [credBeforeStop, credAfterStop] = await Promise.all([promiseBeforeStop, promiseAfterStop]);
    expect(credAfterStop).toBe(credBeforeStop);
    expect(splitHttpClient).toHaveBeenCalledTimes(1);
  });

  test('credential() refetches once after stop() when cached credential is expired', async () => {
    let callCount = 0;
    const splitHttpClient = jest.fn(() => {
      callCount++;
      return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve(makeJwtCredential(callCount === 1 ? -1 : 3600)),
        text: () => Promise.resolve('')
      });
    });
    const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

    const staleCred = await provider.credential(); // caches an already-expired token
    expect(splitHttpClient).toHaveBeenCalledTimes(1);

    provider.stop();

    const cred = await provider.credential();
    expect(cred).not.toEqual(staleCred);
    expect(splitHttpClient).toHaveBeenCalledTimes(2);
  });

  test('credential() falls back to stale cached credential if the last refetch after stop() fails', async () => {
    let callCount = 0;
    const splitHttpClient = jest.fn(() => {
      callCount++;
      if (callCount === 1) return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve(makeJwtCredential(-1)), // already-expired token
        text: () => Promise.resolve('')
      });
      return Promise.reject(networkError());
    });
    const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

    const staleCred = await provider.credential();
    provider.stop();

    const cred = await provider.credential();
    expect(cred).toEqual(staleCred);
    expect(splitHttpClient).toHaveBeenCalledTimes(2);
  });

  test('stop() cancels pending retries', async () => {
    const splitHttpClient = jest.fn(() => Promise.reject(networkError()));
    const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

    const promise = provider.credential();
    // Let first fetch fail and backoff schedule
    await new Promise(r => setTimeout(r, 5));

    provider.stop();

    // Promise should settle immediately after stop (rejected: no cached credential), instead of hanging on the cleared timeout
    const result = await Promise.race([
      promise.then(() => 'resolved').catch(() => 'rejected'),
      new Promise(r => setTimeout(() => r('timeout'), 100))
    ]);
    expect(result).toBe('rejected');
  });

  test('stop() settles a pending (not yet in-flight) retry with the cached credential, if there is one', async () => {
    let callCount = 0;
    const splitHttpClient = jest.fn(() => {
      callCount++;
      if (callCount === 1) return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve(makeJwtCredential(-1)), // already-expired token
        text: () => Promise.resolve('')
      });
      return Promise.reject(networkError());
    });
    const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

    const staleCred = await provider.credential();
    const promise = provider.credential(); // expired: triggers a refetch, which fails and schedules a retry
    await new Promise(r => setTimeout(r, 5)); // let the refetch fail and the retry get scheduled (not yet fired)

    provider.stop();

    const result = await promise;
    expect(result).toEqual(staleCred);
  });

  describe('user keys (`key` query params)', () => {
    const BASE_URL = 'https://auth.split.io/api/api/v3/auth?capabilities=config,aiconfig';
    const urlOfCall = (splitHttpClient: jest.Mock, i: number) => (splitHttpClient.mock.calls[i] as any[])[0];

    test('no `key` params when user keys are not provided (server-side)', async () => {
      const splitHttpClient = mockSplitHttpClient();
      const provider = authProviderFactory(mockSettings, splitHttpClient, mockTelemetryTracker);

      await provider.credential();
      expect(urlOfCall(splitHttpClient, 0)).toBe(BASE_URL);
    });

    test('sends one `key` param per unique user key, sorted and URI-encoded', async () => {
      const splitHttpClient = mockSplitHttpClient();
      const provider = authProviderFactory(mockSettings, splitHttpClient, mockTelemetryTracker);

      await provider.credential(['user/2', 'user%1', 'user/2']);
      expect(urlOfCall(splitHttpClient, 0)).toBe(BASE_URL + '&key=user%251&key=user%2F2');
    });

    test('reuses the cached credential for the same set of keys (in any order) and for calls without keys', async () => {
      const splitHttpClient = mockSplitHttpClient();
      const provider = authProviderFactory(mockSettings, splitHttpClient, mockTelemetryTracker);

      const cred = await provider.credential(['a', 'b']);
      expect(await provider.credential(['b', 'a'])).toBe(cred);
      expect(await provider.credential()).toBe(cred);
      expect(splitHttpClient).toHaveBeenCalledTimes(1);
    });

    test('refetches when the set of keys changes, and later calls without keys use the latest keys', async () => {
      const splitHttpClient = mockSplitHttpClient();
      const provider = authProviderFactory(mockSettings, splitHttpClient, mockTelemetryTracker);

      await provider.credential(); // e.g., a secure HTTP request before the first SSE authentication
      await provider.credential(['a']);
      await provider.credential(['a', 'b']);
      expect(splitHttpClient).toHaveBeenCalledTimes(3);
      expect(urlOfCall(splitHttpClient, 1)).toBe(BASE_URL + '&key=a');
      expect(urlOfCall(splitHttpClient, 2)).toBe(BASE_URL + '&key=a&key=b');

      provider.invalidate();
      await provider.credential();
      expect(urlOfCall(splitHttpClient, 3)).toBe(BASE_URL + '&key=a&key=b');
    });

    test('if keys change while a fetch is in flight, refetches for the latest keys', async () => {
      const splitHttpClient = mockSplitHttpClient();
      const provider = authProviderFactory(mockSettings, splitHttpClient, mockTelemetryTracker);

      const promiseA = provider.credential(['a']);
      const promiseAB = provider.credential(['a', 'b']); // reuses the in-flight fetch
      const [credA, credAB] = await Promise.all([promiseA, promiseAB]);

      expect(credA).toBe(credAB);
      expect(splitHttpClient).toHaveBeenCalledTimes(2);
      expect(urlOfCall(splitHttpClient, 0)).toBe(BASE_URL + '&key=a');
      expect(urlOfCall(splitHttpClient, 1)).toBe(BASE_URL + '&key=a&key=b');
      expect(await provider.credential()).toBe(credAB); // cached for the latest keys
    });

    test('callers for different keys settle when the in-flight fetch fails after stop()', async () => {
      let rejectFetch: (err: any) => void;
      const splitHttpClient = jest.fn(() => new Promise((_, reject) => { rejectFetch = reject; }));
      const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

      const promiseA = provider.credential(['a']);
      const promiseAB = provider.credential(['a', 'b']); // reuses the in-flight fetch
      provider.stop();
      rejectFetch!(networkError());

      await expect(promiseA).rejects.toThrow();
      await expect(promiseAB).rejects.toThrow();
      expect(splitHttpClient).toHaveBeenCalledTimes(1);
    });

    test('keys changing drops the cached credential, so stop() rejects instead of falling back to it', async () => {
      const splitHttpClient = jest.fn()
        .mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve(makeJwtCredential()), text: () => Promise.resolve('') })
        .mockRejectedValue(networkError());
      const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

      await provider.credential(['a']);
      const promiseAB = provider.credential(['a', 'b']); // fails and schedules a retry
      await new Promise(r => setTimeout(r, 5));
      provider.stop();

      await expect(promiseAB).rejects.toThrow();
      expect(splitHttpClient).toHaveBeenCalledTimes(2);
    });
  });

  describe('currentCredentialScope()', () => {
    beforeEach(() => {
      mockInternalAuthResults.length = 0;
      loggerMock.mockClear();
    });

    test('returns undefined without authenticating when no credential is cached', () => {
      const splitHttpClient = mockSplitHttpClient();
      const provider = authProviderFactory(mockSettings, splitHttpClient, mockTelemetryTracker);

      expect((provider as any).currentCredentialScope()).toBeUndefined();
      expect(splitHttpClient).not.toHaveBeenCalled();
      expect(loggerMock.info).not.toHaveBeenCalled();
      expect(loggerMock.warn).not.toHaveBeenCalled();
      expect(loggerMock.error).not.toHaveBeenCalled();
    });

    test('projects only own data claims from the current decoded container', async () => {
      const unusableContainers: any[] = [null, 'scope', 7, false, Object.assign([], { organization: 'array-org', project: 'array-project' })];

      for (let i = 0; i < unusableContainers.length; i++) {
        const splitHttpClient = jest.fn(() => Promise.resolve(authResponse(scopedAuth())));
        const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);
        const transportCredential = await provider.credential();
        expect(provider.currentCredentialScope()).toEqual({ orgId: 'org-a', projId: 'proj-a' });

        const internal = mockInternalAuthResults[mockInternalAuthResults.length - 1];
        expect(internal.credential).toBe(transportCredential);
        internal.scope = unusableContainers[i];
        expect(provider.currentCredentialScope()).toBeUndefined();
        expect(splitHttpClient).toHaveBeenCalledTimes(1);
      }

      const splitHttpClient = jest.fn(() => Promise.resolve(authResponse(scopedAuth())));
      const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);
      await provider.credential();
      const internal = mockInternalAuthResults[mockInternalAuthResults.length - 1];
      delete internal.scope;
      expect(provider.currentCredentialScope()).toBeUndefined();
    });

    test('ignores accessors and inherited claims while preserving independent data descriptors', async () => {
      const getter = jest.fn(() => { throw new Error('getter must not run'); });
      const setter = jest.fn();
      const cases: Array<{ container: any; expected: Record<string, unknown> }> = [];

      const throwingGetter = { project: 'proj-a' };
      Object.defineProperty(throwingGetter, 'organization', { get: getter });
      cases.push({ container: throwingGetter, expected: { projId: 'proj-a' } });

      const setterOnly = { project: 'proj-a' };
      Object.defineProperty(setterOnly, 'organization', { set: setter });
      cases.push({ container: setterOnly, expected: { projId: 'proj-a' } });

      const mixedAccessor = { project: 'proj-a' };
      Object.defineProperty(mixedAccessor, 'organization', { get: getter, set: setter });
      cases.push({ container: mixedAccessor, expected: { projId: 'proj-a' } });

      const nonEnumerable = { project: 'proj-a' };
      Object.defineProperty(nonEnumerable, 'organization', { value: 'org-a', enumerable: false });
      cases.push({ container: nonEnumerable, expected: { orgId: 'org-a', projId: 'proj-a' } });

      const ownUndefined = { organization: undefined, project: 'proj-a' };
      cases.push({ container: ownUndefined, expected: { orgId: undefined, projId: 'proj-a' } });

      const inheritedData = Object.create({ organization: 'inherited-org', project: 'inherited-project' });
      cases.push({ container: inheritedData, expected: {} });

      const inheritedGetterPrototype = {};
      Object.defineProperty(inheritedGetterPrototype, 'organization', { get: getter });
      const inheritedGetter = Object.create(inheritedGetterPrototype);
      inheritedGetter.project = 'proj-a';
      cases.push({ container: inheritedGetter, expected: { projId: 'proj-a' } });

      cases.push({ container: { unrelated: 'canary' }, expected: {} });
      cases.push({ container: { organization: 'org-a', project: 'proj-a' }, expected: { orgId: 'org-a', projId: 'proj-a' } });

      for (let i = 0; i < cases.length; i++) {
        const splitHttpClient = jest.fn(() => Promise.resolve(authResponse(scopedAuth())));
        const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);
        await provider.credential();
        const internal = mockInternalAuthResults[mockInternalAuthResults.length - 1];
        internal.scope = cases[i].container;

        const scope = provider.currentCredentialScope()!;
        expect(scope).toEqual(cases[i].expected);
        if (cases[i].container === ownUndefined) {
          expect(Object.prototype.hasOwnProperty.call(scope, 'orgId')).toBe(true);
          const descriptor = Object.getOwnPropertyDescriptor(scope, 'orgId');
          expect(descriptor).toBeDefined();
          expect(Object.prototype.hasOwnProperty.call(descriptor!, 'value')).toBe(true);
          expect(descriptor!.value).toBeUndefined();
          expect(scope.orgId).toBeUndefined();
        }
        expect(Object.isFrozen(scope)).toBe(true);
        expect(splitHttpClient).toHaveBeenCalledTimes(1);
      }
      expect(getter).not.toHaveBeenCalled();
      expect(setter).not.toHaveBeenCalled();
    });

    test('keeps retained scope during refresh and switches directly to the replacement', async () => {
      const now = jest.spyOn(Date, 'now').mockReturnValue(1700000000000);
      const refreshB = deferred<any>();
      const refreshC = deferred<any>();
      const splitHttpClient = jest.fn()
        .mockResolvedValueOnce(authResponse(scopedAuth({ organization: 'org-a', project: 'proj-a' }, 60)))
        .mockImplementationOnce(() => refreshB.promise)
        .mockImplementationOnce(() => refreshC.promise);
      const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

      await provider.credential();
      const snapshotA = provider.currentCredentialScope()!;
      now.mockReturnValue(1700000031000);
      const pendingB = provider.credential();
      expect(splitHttpClient).toHaveBeenCalledTimes(2);
      expect(provider.currentCredentialScope()).toEqual({ orgId: 'org-a', projId: 'proj-a' });

      refreshB.resolve(authResponse(scopedAuth({ organization: 'org-b', project: 'proj-b' }, 120)));
      const credentialB = await pendingB;
      const snapshotB = provider.currentCredentialScope()!;
      expect(snapshotB).toEqual({ orgId: 'org-b', projId: 'proj-b' });
      expect(snapshotA).toEqual({ orgId: 'org-a', projId: 'proj-a' });
      expect(Object.isFrozen(snapshotA)).toBe(true);
      expect(() => { (snapshotA as any).orgId = 'mutated'; }).toThrow(TypeError);
      expect(snapshotA.orgId).toBe('org-a');
      expect(await provider.credential()).toBe(credentialB);

      now.mockReturnValue(1700000122000);
      const pendingC = provider.credential();
      expect(provider.currentCredentialScope()).toEqual(snapshotB);
      refreshC.resolve(authResponse(scopedAuth({ organization: 'org-c', project: 'proj-c' }, 180)));
      const credentialC = await pendingC;
      expect(provider.currentCredentialScope()).toEqual({ orgId: 'org-c', projId: 'proj-c' });
      expect(snapshotB).toEqual({ orgId: 'org-b', projId: 'proj-b' });
      expect(await provider.credential()).toBe(credentialC);
      expect(splitHttpClient).toHaveBeenCalledTimes(3);
    });

    test('retains scope on auth failure, clears it on invalidate, and recovers with a fresh credential', async () => {
      const splitHttpClient = jest.fn()
        .mockResolvedValueOnce(authResponse(scopedAuth({ organization: 'org-a', project: 'proj-a' }, -1)))
        .mockRejectedValueOnce(networkError(401))
        .mockResolvedValueOnce(authResponse(scopedAuth({ organization: 'org-b', project: 'proj-b' })));
      const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

      await provider.credential();
      await expect(provider.credential()).rejects.toThrow('fetch failed');
      expect(provider.currentCredentialScope()).toEqual({ orgId: 'org-a', projId: 'proj-a' });
      provider.invalidate();
      expect(provider.currentCredentialScope()).toBeUndefined();

      await provider.credential();
      expect(provider.currentCredentialScope()).toEqual({ orgId: 'org-b', projId: 'proj-b' });
      expect(splitHttpClient).toHaveBeenCalledTimes(3);
    });

    test('does not republish a successful response from before invalidation', async () => {
      const staleResponse = deferred<any>();
      const splitHttpClient = jest.fn()
        .mockResolvedValueOnce(authResponse(scopedAuth({ organization: 'org-a', project: 'proj-a' }, -1)))
        .mockImplementationOnce(() => staleResponse.promise)
        .mockResolvedValueOnce(authResponse(scopedAuth({ organization: 'org-c', project: 'proj-c' })));
      const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

      await provider.credential();
      const pending = provider.credential();
      provider.invalidate();
      expect(provider.currentCredentialScope()).toBeUndefined();
      staleResponse.resolve(authResponse(scopedAuth({ organization: 'stale-org', project: 'stale-project' })));
      await pending;
      expect(provider.currentCredentialScope()).toBeUndefined();

      await provider.credential();
      expect(provider.currentCredentialScope()).toEqual({ orgId: 'org-c', projId: 'proj-c' });
      expect(splitHttpClient).toHaveBeenCalledTimes(3);
    });

    test('fences stale completions across key changes and an ABA query cycle', async () => {
      const oldResponse = deferred<any>();
      const splitHttpClient = jest.fn()
        .mockImplementationOnce(() => oldResponse.promise)
        .mockResolvedValueOnce(authResponse(scopedAuth({ organization: 'new-org', project: 'new-project' })));
      const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

      const pending = provider.credential(['a']);
      const pendingB = provider.credential(['b']);
      expect(provider.currentCredentialScope()).toBeUndefined();
      const pendingA = provider.credential(['a']);
      oldResponse.resolve(authResponse(scopedAuth({ organization: 'old-org', project: 'old-project' })));
      const oldCredential = await pending;
      expect(await pendingB).toBe(oldCredential);
      expect(await pendingA).toBe(oldCredential);
      expect(provider.currentCredentialScope()).toBeUndefined();

      await provider.credential(['a']);
      expect(provider.currentCredentialScope()).toEqual({ orgId: 'new-org', projId: 'new-project' });
      expect(splitHttpClient).toHaveBeenCalledTimes(2);
    });

    test('allows the latest-key recursive attempt to publish scope', async () => {
      const oldResponse = deferred<any>();
      const splitHttpClient = jest.fn()
        .mockImplementationOnce(() => oldResponse.promise)
        .mockResolvedValueOnce(authResponse(scopedAuth({ organization: 'org-b', project: 'proj-b' })));
      const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

      const pending = provider.credential(['a']);
      const latest = provider.credential(['b']);
      oldResponse.resolve(authResponse(scopedAuth({ organization: 'org-a', project: 'proj-a' })));
      await pending;
      await latest;
      expect(provider.currentCredentialScope()).toEqual({ orgId: 'org-b', projId: 'proj-b' });
      expect(splitHttpClient).toHaveBeenCalledTimes(2);
    });

    test('keeps A while stopped refresh is pending, then stores B for transport only', async () => {
      const now = jest.spyOn(Date, 'now').mockReturnValue(1700000000000);
      const refresh = deferred<any>();
      const splitHttpClient = jest.fn()
        .mockResolvedValueOnce(authResponse(scopedAuth({ organization: 'org-a', project: 'proj-a' }, 60)))
        .mockImplementationOnce(() => refresh.promise);
      const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

      await provider.credential();
      const snapshotA = provider.currentCredentialScope();
      now.mockReturnValue(1700000031000);
      const pending = provider.credential();
      provider.stop();
      expect(provider.currentCredentialScope()).toEqual(snapshotA);

      refresh.resolve(authResponse(scopedAuth({ organization: 'org-b', project: 'proj-b' }, 3600)));
      const credentialB = await pending;
      expect(provider.currentCredentialScope()).toBeUndefined();
      expect(await provider.credential()).toBe(credentialB);
      expect(splitHttpClient).toHaveBeenCalledTimes(2);
      expect(snapshotA).toEqual({ orgId: 'org-a', projId: 'proj-a' });
    });

    test('does not expose a success when stop re-enters from the success logger', async () => {
      const splitHttpClient = jest.fn(() => Promise.resolve(authResponse(scopedAuth())));
      const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);
      loggerMock.info.mockImplementationOnce(() => provider.stop());

      const credential = await provider.credential();
      expect(provider.currentCredentialScope()).toBeUndefined();
      expect(await provider.credential()).toBe(credential);
      expect(splitHttpClient).toHaveBeenCalledTimes(1);
    });

    test('keeps late success after stop from an empty cache transport-only', async () => {
      const response = deferred<any>();
      const splitHttpClient = jest.fn(() => response.promise);
      const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

      const pending = provider.credential();
      provider.stop();
      expect(provider.currentCredentialScope()).toBeUndefined();
      response.resolve(authResponse(scopedAuth()));
      const credential = await pending;
      expect(provider.currentCredentialScope()).toBeUndefined();
      expect(await provider.credential()).toBe(credential);
      expect(splitHttpClient).toHaveBeenCalledTimes(1);
    });

    test('retains A when the final stopped refresh fails', async () => {
      const splitHttpClient = jest.fn()
        .mockResolvedValueOnce(authResponse(scopedAuth({ organization: 'org-a', project: 'proj-a' }, -1)))
        .mockRejectedValueOnce(networkError());
      const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

      await provider.credential();
      const pending = provider.credential();
      provider.stop();
      expect(await pending).toBeDefined();
      expect(provider.currentCredentialScope()).toEqual({ orgId: 'org-a', projId: 'proj-a' });
      expect(splitHttpClient).toHaveBeenCalledTimes(2);
    });

    test('uses payload-free v3 decode and capability errors', async () => {
      const malformed = scopedAuth();
      malformed.token = 'header.invalid-payload.signature-privacy-canary';
      const splitHttpClient = jest.fn(() => Promise.resolve(authResponse(malformed)));
      const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);
      const pending = provider.credential();
      await flushPromises();

      expect(loggerMock.warn).toHaveBeenCalled();
      const warning = String(loggerMock.warn.mock.calls[0][0]);
      expect(warning).toContain('Failed to decode authentication token');
      expect(warning).not.toContain('privacy-canary');
      provider.stop();
      await expect(pending).rejects.toThrow('stopped');

      loggerMock.mockClear();
      const badCapability = scopedAuth();
      badCapability.decodedToken['x-ably-capability'] = 'invalid-capability-privacy-canary';
      badCapability.token = makeToken(badCapability.decodedToken);
      const capabilityClient = jest.fn(() => Promise.resolve(authResponse(badCapability)));
      const capabilityProvider = authProviderFactory(mockSettings, capabilityClient as any, mockTelemetryTracker);
      const capabilityPending = capabilityProvider.credential();
      await flushPromises();

      const capabilityWarning = String(loggerMock.warn.mock.calls[0][0]);
      expect(capabilityWarning).toContain('Failed to parse authentication token capabilities');
      expect(capabilityWarning).not.toContain('privacy-canary');
      capabilityProvider.stop();
      await expect(capabilityPending).rejects.toThrow('stopped');
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });
  });
});
