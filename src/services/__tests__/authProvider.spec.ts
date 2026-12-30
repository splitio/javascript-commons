import { authProviderFactory } from '../authProvider';
import { Backoff } from '../../utils/Backoff';
import { loggerMock } from '../../logger/__tests__/sdkLogger.mock';
import { makeJwtCredential } from '../../__tests__/testUtils/jwt';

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
    function credentialResponse(expInSeconds: number, claims: Record<string, unknown> = {}) {
      return {
        ok: true,
        status: 200,
        json: () => Promise.resolve(makeJwtCredential(expInSeconds, claims)),
        text: () => Promise.resolve('')
      };
    }

    test('returns undefined before any credential, without fetching', () => {
      const splitHttpClient = mockSplitHttpClient();
      const provider = authProviderFactory(mockSettings, splitHttpClient, mockTelemetryTracker);

      expect(provider.currentCredentialScope()).toBeUndefined();
      expect(splitHttpClient).not.toHaveBeenCalled();
    });

    test('maps organization/project to orgId/projId without exposing token or other claims, and without fetching', async () => {
      const splitHttpClient = jest.fn(() => Promise.resolve(credentialResponse(3600, { organization: 'org-123', project: 'proj-456' })));
      const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

      const cred = await provider.credential();
      expect(splitHttpClient).toHaveBeenCalledTimes(1);

      const scope = provider.currentCredentialScope();
      expect(scope).toEqual({ orgId: 'org-123', projId: 'proj-456' });
      expect(Object.keys(scope!)).toEqual(['orgId', 'projId']);
      expect((scope as any).token).toBeUndefined();
      expect((scope as any).exp).toBeUndefined();
      expect((scope as any).iat).toBeUndefined();
      expect((scope as any)['x-ably-capability']).toBeUndefined();

      const serialized = JSON.stringify(scope);
      expect(serialized).not.toContain(cred.token);
      expect(serialized).not.toContain('token');
      expect(serialized).not.toContain('exp');
      expect(serialized).not.toContain('iat');
      expect(serialized).not.toContain('x-ably-capability');
      expect(splitHttpClient).toHaveBeenCalledTimes(1);
    });

    test('ignores non-allowlisted claims and never infers identity from another source', async () => {
      const splitHttpClient = jest.fn(() => Promise.resolve(credentialResponse(3600, {
        orgId: 'org-123',
        org_id: 'org-123',
        projectId: 'proj-456',
        proj_id: 'proj-456',
        envId: 'env-789',
        organizationId: 'org-123',
        projectName: 'project-name'
      })));
      const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

      await provider.credential();
      const scope = provider.currentCredentialScope();

      expect(scope).toEqual({});
      expect('orgId' in scope!).toBe(false);
      expect('projId' in scope!).toBe(false);
    });

    test('returns an object without scope keys when claims are absent', async () => {
      const splitHttpClient = jest.fn(() => Promise.resolve(credentialResponse(3600)));
      const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

      await provider.credential();
      const scope = provider.currentCredentialScope();

      expect(scope).toEqual({});
      expect('orgId' in scope!).toBe(false);
      expect('projId' in scope!).toBe(false);
    });

    test('keeps null claims as null with both keys present', async () => {
      const splitHttpClient = jest.fn(() => Promise.resolve(credentialResponse(3600, { organization: null, project: null })));
      const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

      await provider.credential();
      const scope = provider.currentCredentialScope();

      expect(scope).toEqual({ orgId: null, projId: null });
      expect(Object.keys(scope!)).toEqual(['orgId', 'projId']);
      expect(scope!.orgId).toBeNull();
      expect(scope!.projId).toBeNull();
    });

    const rawValues: Array<{ label: string, value: unknown }> = [
      { label: 'empty string', value: '' },
      { label: 'padded string', value: '  padded  ' },
      { label: 'zero', value: 0 },
      { label: 'number', value: 42 },
      { label: 'false', value: false },
      { label: 'empty object', value: {} },
      { label: 'empty array', value: [] },
      { label: 'nested object', value: { nested: 'x' } },
      { label: 'string', value: 'org-123' }
    ];

    test.each(rawValues)('preserves raw organization value: $label', async ({ value }) => {
      const splitHttpClient = jest.fn(() => Promise.resolve(credentialResponse(3600, { organization: value, project: 'proj-456' })));
      const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

      const cred = await provider.credential();
      const scope = provider.currentCredentialScope();

      expect(scope!.orgId).toBe((cred.decodedToken as any).organization);
      expect(scope!.orgId).toEqual(value);
      expect(scope!.projId).toBe('proj-456');
    });

    test.each(rawValues)('preserves raw project value: $label', async ({ value }) => {
      const splitHttpClient = jest.fn(() => Promise.resolve(credentialResponse(3600, { organization: 'org-123', project: value })));
      const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

      const cred = await provider.credential();
      const scope = provider.currentCredentialScope();

      expect(scope!.projId).toBe((cred.decodedToken as any).project);
      expect(scope!.projId).toEqual(value);
      expect(scope!.orgId).toBe('org-123');
    });

    test('keeps an invalid organization/project pair raw', async () => {
      const splitHttpClient = jest.fn(() => Promise.resolve(credentialResponse(3600, { organization: 'org-123', project: '' })));
      const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

      await provider.credential();
      const scope = provider.currentCredentialScope();

      expect(scope).toEqual({ orgId: 'org-123', projId: '' });
      expect(scope!.projId).toBe('');
    });

    test('returns undefined after invalidate(), and the new values after fetching again', async () => {
      let callCount = 0;
      const splitHttpClient = jest.fn(() => {
        callCount++;
        return Promise.resolve(credentialResponse(3600, callCount === 1
          ? { organization: 'org-A', project: 'proj-A' }
          : { organization: 'org-B', project: 'proj-B' }));
      });
      const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

      await provider.credential();
      expect(provider.currentCredentialScope()).toEqual({ orgId: 'org-A', projId: 'proj-A' });

      provider.invalidate();
      expect(provider.currentCredentialScope()).toBeUndefined();
      expect(splitHttpClient).toHaveBeenCalledTimes(1);

      await provider.credential();
      expect(splitHttpClient).toHaveBeenCalledTimes(2);
      expect(provider.currentCredentialScope()).toEqual({ orgId: 'org-B', projId: 'proj-B' });
    });

    test('uses the retained prior credential while a refresh is in flight', async () => {
      let resolveFetch: (res: any) => void;
      const splitHttpClient = jest.fn()
        .mockResolvedValueOnce(credentialResponse(-1, { organization: 'org-A', project: 'proj-A' }))
        .mockImplementationOnce(() => new Promise(resolve => { resolveFetch = resolve; }));
      const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

      await provider.credential(); // caches expired credential A
      const promise = provider.credential(); // triggers pending refetch

      expect(provider.currentCredentialScope()).toEqual({ orgId: 'org-A', projId: 'proj-A' });

      resolveFetch!(credentialResponse(3600, { organization: 'org-B', project: 'proj-B' }));
      await promise;

      expect(provider.currentCredentialScope()).toEqual({ orgId: 'org-B', projId: 'proj-B' });
    });

    test('returns undefined while a refresh is in flight after invalidate()', async () => {
      let resolveFetch: (res: any) => void;
      const splitHttpClient = jest.fn()
        .mockResolvedValueOnce(credentialResponse(3600, { organization: 'org-A', project: 'proj-A' }))
        .mockImplementationOnce(() => new Promise(resolve => { resolveFetch = resolve; }));
      const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

      await provider.credential();
      provider.invalidate();
      const promise = provider.credential();

      expect(provider.currentCredentialScope()).toBeUndefined();

      resolveFetch!(credentialResponse(3600, { organization: 'org-B', project: 'proj-B' }));
      await promise;

      expect(provider.currentCredentialScope()).toEqual({ orgId: 'org-B', projId: 'proj-B' });
    });

    test('uses the retained prior credential when a refresh fails, and undefined without a prior credential', async () => {
      const splitHttpClient = jest.fn()
        .mockResolvedValueOnce(credentialResponse(-1, { organization: 'org-A', project: 'proj-A' }))
        .mockRejectedValueOnce(networkError(401));
      const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

      await provider.credential(); // caches expired credential A
      await expect(provider.credential()).rejects.toThrow('fetch failed');
      expect(provider.currentCredentialScope()).toEqual({ orgId: 'org-A', projId: 'proj-A' });

      const failingSplitHttpClient = jest.fn(() => Promise.reject(networkError(401)));
      const providerWithoutCredential = authProviderFactory(mockSettings, failingSplitHttpClient as any, mockTelemetryTracker);
      await expect(providerWithoutCredential.credential()).rejects.toThrow('fetch failed');
      expect(providerWithoutCredential.currentCredentialScope()).toBeUndefined();
    });

    test('returns the replacing valid pair B and never the replaced pair A', async () => {
      const splitHttpClient = jest.fn()
        .mockResolvedValueOnce(credentialResponse(3600, { organization: 'org-A', project: 'proj-A' }))
        .mockResolvedValueOnce(credentialResponse(3600, { organization: 'org-B', project: 'proj-B' }));
      const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

      await provider.credential();
      expect(provider.currentCredentialScope()).toEqual({ orgId: 'org-A', projId: 'proj-A' });

      provider.invalidate();
      await provider.credential();

      const scope = provider.currentCredentialScope();
      expect(scope).toEqual({ orgId: 'org-B', projId: 'proj-B' });
      expect(scope).not.toEqual({ orgId: 'org-A', projId: 'proj-A' });
      expect(provider.currentCredentialScope()).toEqual({ orgId: 'org-B', projId: 'proj-B' });
    });

    test('returns the same values after a same-scope refresh', async () => {
      const splitHttpClient = jest.fn(() => Promise.resolve(credentialResponse(3600, { organization: 'org-A', project: 'proj-A' })));
      const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

      await provider.credential();
      expect(provider.currentCredentialScope()).toEqual({ orgId: 'org-A', projId: 'proj-A' });

      provider.invalidate();
      expect(provider.currentCredentialScope()).toBeUndefined();

      await provider.credential();
      expect(splitHttpClient).toHaveBeenCalledTimes(2);
      expect(provider.currentCredentialScope()).toEqual({ orgId: 'org-A', projId: 'proj-A' });
    });

    test('stop() retains the scope of a cached credential', async () => {
      const splitHttpClient = jest.fn(() => Promise.resolve(credentialResponse(3600, { organization: 'org-A', project: 'proj-A' })));
      const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

      await provider.credential();
      provider.stop();

      expect(provider.currentCredentialScope()).toEqual({ orgId: 'org-A', projId: 'proj-A' });
    });

    test('stop() does not restore an invalidated credential scope', async () => {
      const splitHttpClient = jest.fn(() => Promise.resolve(credentialResponse(3600, { organization: 'org-A', project: 'proj-A' })));
      const provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);

      await provider.credential();
      provider.invalidate();
      provider.stop();

      expect(provider.currentCredentialScope()).toBeUndefined();
    });

    test('stop() without a cached credential leaves scope undefined', () => {
      const splitHttpClient = mockSplitHttpClient();
      const provider = authProviderFactory(mockSettings, splitHttpClient, mockTelemetryTracker);

      provider.stop();

      expect(provider.currentCredentialScope()).toBeUndefined();
      expect(splitHttpClient).not.toHaveBeenCalled();
    });

    test('multiple clients retain independent credential scopes', async () => {
      let callsClient1 = 0;
      const client1 = jest.fn(() => {
        callsClient1++;
        return Promise.resolve(credentialResponse(3600, callsClient1 === 1
          ? { organization: 'org-A', project: 'proj-A' }
          : { organization: 'org-C', project: 'proj-C' }));
      });
      const client2 = jest.fn(() => Promise.resolve(credentialResponse(3600, { organization: 'org-B', project: 'proj-B' })));
      const provider1 = authProviderFactory(mockSettings, client1 as any, mockTelemetryTracker);
      const provider2 = authProviderFactory(mockSettings, client2 as any, mockTelemetryTracker);

      await Promise.all([provider1.credential(), provider2.credential()]);
      expect(provider1.currentCredentialScope()).toEqual({ orgId: 'org-A', projId: 'proj-A' });
      expect(provider2.currentCredentialScope()).toEqual({ orgId: 'org-B', projId: 'proj-B' });

      provider1.invalidate();
      expect(provider1.currentCredentialScope()).toBeUndefined();
      expect(provider2.currentCredentialScope()).toEqual({ orgId: 'org-B', projId: 'proj-B' });

      await provider1.credential();
      expect(provider1.currentCredentialScope()).toEqual({ orgId: 'org-C', projId: 'proj-C' });
      expect(provider2.currentCredentialScope()).toEqual({ orgId: 'org-B', projId: 'proj-B' });
    });

    test('reads the cached credential reference once per call', async () => {
      const now = Math.floor(Date.now() / 1000);
      let reads = 0;
      let provider: ReturnType<typeof authProviderFactory>;
      const decodedToken = {
        iat: now,
        exp: now + 3600,
        'x-ably-capability': '{"ch":["subscribe"]}',
        get organization() {
          reads++;
          provider.invalidate();
          return 'org-A';
        },
        project: 'proj-B'
      };
      const jwtUtils = jest.requireActual('../../utils/jwt');
      const spy = jest.spyOn(jwtUtils, 'decodeJWTtoken').mockReturnValue(decodedToken as any);

      try {
        const splitHttpClient = jest.fn(() => Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ token: 'header.payload.sig' }),
          text: () => Promise.resolve('')
        }));
        provider = authProviderFactory(mockSettings, splitHttpClient as any, mockTelemetryTracker);
        await provider.credential();

        const scope = provider.currentCredentialScope();
        expect(scope).toEqual({ orgId: 'org-A', projId: 'proj-B' });
        expect(reads).toBe(1);

        // The getter invalidated the cache during the first call, so the next call sees no credential
        expect(provider.currentCredentialScope()).toBeUndefined();
      } finally {
        spy.mockRestore();
      }
    });
  });
});
