import { serviceApiFactory } from '../serviceApi';
import { ISettings } from '../../types';
import { settingsServiceApi } from '../../utils/settingsValidation/__tests__/settings.mocks';
import { makeJwtCredential } from '../../__tests__/testUtils/jwt';

const telemetryTrackerMock = { trackHttp: jest.fn(() => () => { }) } as any;

function authResponse(claims: Record<string, unknown> = {}) {
  return {
    ok: true,
    status: 200,
    json: () => Promise.resolve(makeJwtCredential(3600, claims)),
    text: () => Promise.resolve('')
  };
}

function createServiceApi(fetchMock: jest.Mock = jest.fn(() => Promise.resolve(authResponse()))) {
  const serviceApi = serviceApiFactory(
    settingsServiceApi as unknown as ISettings,
    { getFetch: () => fetchMock as any },
    telemetryTrackerMock
  );
  return { serviceApi, fetchMock };
}

describe('serviceApi currentCredentialScope', () => {

  test('returns undefined before auth and does not fetch', () => {
    const { serviceApi, fetchMock } = createServiceApi();

    expect(serviceApi.currentCredentialScope()).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('returns the mapped scope after fetchAuth, without fetching again or exposing other fields', async () => {
    const { serviceApi, fetchMock } = createServiceApi(jest.fn(() => Promise.resolve(authResponse({ organization: 'org-123', project: 'proj-456' }))));

    await serviceApi.fetchAuth();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const scope = serviceApi.currentCredentialScope();
    expect(scope).toStrictEqual({ orgId: 'org-123', projId: 'proj-456' });
    expect(Object.keys(scope as Record<string, unknown>).sort()).toEqual(['orgId', 'projId']);

    // Calling scope again returns equal values and does not fetch
    expect(serviceApi.currentCredentialScope()).toStrictEqual({ orgId: 'org-123', projId: 'proj-456' });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // No token or other claims
    const keys = Object.keys(scope as Record<string, unknown>);
    expect(keys).not.toContain('token');
    expect(keys).not.toContain('exp');
    expect(keys).not.toContain('iat');
    expect(keys).not.toContain('x-ably-capability');
    expect(keys).not.toContain('organization');
    expect(keys).not.toContain('project');
  });

  test('passes raw claim values through: null, absent, wrong-type and invalid pairs', async () => {
    const cases: Array<{ claims: Record<string, unknown>; expected: Record<string, unknown>; keys: string[] }> = [
      { claims: {}, expected: {}, keys: [] },
      { claims: { organization: 'org-123' }, expected: { orgId: 'org-123' }, keys: ['orgId'] },
      { claims: { project: 'proj-456' }, expected: { projId: 'proj-456' }, keys: ['projId'] },
      { claims: { organization: null, project: 'proj-456' }, expected: { orgId: null, projId: 'proj-456' }, keys: ['orgId', 'projId'] },
      { claims: { organization: 'org-123', project: null }, expected: { orgId: 'org-123', projId: null }, keys: ['orgId', 'projId'] },
      { claims: { organization: 42, project: '' }, expected: { orgId: 42, projId: '' }, keys: ['orgId', 'projId'] },
      { claims: { organization: { nested: true }, project: ['a'] }, expected: { orgId: { nested: true }, projId: ['a'] }, keys: ['orgId', 'projId'] }
    ];

    for (const { claims, expected, keys } of cases) {
      const { serviceApi } = createServiceApi(jest.fn(() => Promise.resolve(authResponse(claims))));
      await serviceApi.fetchAuth();

      const scope = serviceApi.currentCredentialScope();
      expect(scope).toStrictEqual(expected);
      expect(Object.keys(scope as Record<string, unknown>).sort()).toEqual(keys.slice().sort());
    }
  });

  test('replacement: invalidates prior scope while refresh is pending and returns the new scope after', async () => {
    let resolveSecondFetch!: (value: any) => void;
    const secondFetchGate = new Promise(resolve => { resolveSecondFetch = resolve; });
    let callCount = 0;
    const fetchMock = jest.fn(() => {
      callCount++;
      if (callCount === 1) return Promise.resolve(authResponse({ organization: 'org-A', project: 'proj-A' }));
      return secondFetchGate.then(() => authResponse({ organization: 'org-B', project: 'proj-B' }));
    });
    const { serviceApi } = createServiceApi(fetchMock);

    await serviceApi.fetchAuth();
    expect(serviceApi.currentCredentialScope()).toStrictEqual({ orgId: 'org-A', projId: 'proj-A' });

    const pendingRefresh = serviceApi.fetchAuth();
    expect(serviceApi.currentCredentialScope()).toBeUndefined();

    resolveSecondFetch(undefined);
    await pendingRefresh;

    expect(serviceApi.currentCredentialScope()).toStrictEqual({ orgId: 'org-B', projId: 'proj-B' });
    expect(serviceApi.currentCredentialScope()).not.toStrictEqual({ orgId: 'org-A', projId: 'proj-A' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test('stop() with a cached credential retains its scope', async () => {
    const { serviceApi, fetchMock } = createServiceApi(jest.fn(() => Promise.resolve(authResponse({ organization: 'org-123', project: 'proj-456' }))));

    await serviceApi.fetchAuth();
    serviceApi.stop();

    expect(serviceApi.currentCredentialScope()).toStrictEqual({ orgId: 'org-123', projId: 'proj-456' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('stop() after invalidation with a pending refresh and no cached credential returns undefined', async () => {
    let resolveSecondFetch!: (value: any) => void;
    const secondFetchGate = new Promise(resolve => { resolveSecondFetch = resolve; });
    let callCount = 0;
    const fetchMock = jest.fn(() => {
      callCount++;
      if (callCount === 1) return Promise.resolve(authResponse({ organization: 'org-A', project: 'proj-A' }));
      return secondFetchGate.then(() => authResponse({ organization: 'org-B', project: 'proj-B' }));
    });
    const { serviceApi } = createServiceApi(fetchMock);

    await serviceApi.fetchAuth();
    const pendingRefresh = serviceApi.fetchAuth();
    expect(serviceApi.currentCredentialScope()).toBeUndefined();

    serviceApi.stop();
    expect(serviceApi.currentCredentialScope()).toBeUndefined();

    resolveSecondFetch(undefined);
    await pendingRefresh;
  });

  test('stop() before any auth returns undefined', () => {
    const { serviceApi, fetchMock } = createServiceApi();

    serviceApi.stop();

    expect(serviceApi.currentCredentialScope()).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('independent service API instances retain their own scopes', async () => {
    const first = createServiceApi(jest.fn(() => Promise.resolve(authResponse({ organization: 'org-1', project: 'proj-1' }))));
    const second = createServiceApi(jest.fn(() => Promise.resolve(authResponse({ organization: 'org-2', project: 'proj-2' }))));

    await first.serviceApi.fetchAuth();
    await second.serviceApi.fetchAuth();

    expect(first.serviceApi.currentCredentialScope()).toStrictEqual({ orgId: 'org-1', projId: 'proj-1' });
    expect(second.serviceApi.currentCredentialScope()).toStrictEqual({ orgId: 'org-2', projId: 'proj-2' });

    first.serviceApi.stop();
    expect(first.serviceApi.currentCredentialScope()).toStrictEqual({ orgId: 'org-1', projId: 'proj-1' });
    expect(second.serviceApi.currentCredentialScope()).toStrictEqual({ orgId: 'org-2', projId: 'proj-2' });
  });

});
