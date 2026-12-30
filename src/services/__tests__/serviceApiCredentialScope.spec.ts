import { serviceApiFactory } from '../serviceApi';
import { splitApiFactory } from '../splitApi';
import { IServiceApi } from '../types';
import { ISettings } from '../../types';
import { ITelemetryTracker } from '../../trackers/types';
import { sdkLifecycleFactory } from '../../sdkClient/sdkLifecycle';
import { SSEClient } from '../../sync/streaming/SSEClient';

function makeToken(decodedToken: Record<string, unknown>): string {
  const encode = (value: string) => Buffer.from(value).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
  return `${encode(JSON.stringify({ alg: 'HS256' }))}.${encode(JSON.stringify(decodedToken))}.sig`;
}

function scopedAuth(scope: Record<string, unknown> = { organization: 'org-a', project: 'proj-a' }, expInSeconds = 3600) {
  const now = Math.floor(Date.now() / 1000);
  const decodedToken = {
    iat: now,
    exp: now + expInSeconds,
    'x-ably-capability': JSON.stringify({ decoded_channel: ['subscribe'], control_primary: ['subscribe'] }),
    ...scope
  };
  return {
    token: makeToken(decodedToken),
    decodedToken: { ...decodedToken, organization: 'body-org', project: 'body-project', unrelated: 'body-canary' },
    channels: { body_channel: ['subscribe'], control_primary: ['subscribe'] },
    organization: 'response-org',
    project: 'response-project',
    unrelated: 'response-canary',
    pushEnabled: false,
    connDelay: 5,
    config: { streaming: { enabled: true, delay: 60 } }
  } as any;
}

function response(body: any = {}, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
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
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

function serviceFixture(fetch: jest.Mock) {
  const getFetch = jest.fn(() => fetch);
  const log = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    setLogger: jest.fn()
  };
  const tracker: ITelemetryTracker = {
    trackHttp: jest.fn(() => jest.fn()),
    trackEval: jest.fn(() => jest.fn()),
    sessionLength: jest.fn(),
    streamingEvent: jest.fn(),
    addTag: jest.fn(),
    trackUpdatesFromSSE: jest.fn()
  };
  const settings = {
    core: { authorizationKey: '' },
    runtime: { ip: '', hostname: '' },
    version: 'offline-scope-probe',
    sync: { impressionsMode: 'DEBUG' },
    urls: {
      auth: 'https://auth.invalid',
      configs: 'https://configs.invalid',
      sdk: 'https://sdk.invalid',
      events: 'https://events.invalid',
      telemetry: 'https://telemetry.invalid'
    },
    log
  };
  const service = serviceApiFactory(settings as unknown as ISettings, { getFetch }, tracker) as IServiceApi & {
    currentCredentialScope: NonNullable<IServiceApi['currentCredentialScope']>;
  };
  return { service, settings, fetch, getFetch, log, tracker };
}

function offlineServiceFixture() {
  return serviceFixture(jest.fn(() => {
    throw new Error('unexpected fetch');
  }));
}

function captureSseUrl(settings: any, credential: any): string {
  const urls: string[] = [];
  class EventSourceStub {
    constructor(url: string) { urls.push(url); }
    addEventListener() { }
    close() { }
  }
  const sseSettings = { ...settings, urls: { ...settings.urls, streaming: 'https://streaming.invalid' } };
  const client = new SSEClient(sseSettings as unknown as ISettings, { getEventSource: () => EventSourceStub } as any);
  client.open(credential);
  return urls[0];
}

async function verifyDestroyScope(authSucceeds: boolean) {
  const now = jest.spyOn(Date, 'now').mockReturnValue(1700000000000);
  const refreshed = deferred<any>();
  const bodyA = scopedAuth({ organization: 'org-a', project: 'proj-a' }, 60);
  let authCalls = 0;
  let configCalls = 0;
  let eventCalls = 0;
  const fetch = jest.fn((url: string) => {
    if (url === 'https://auth.invalid/api/v3/auth?capabilities=config,aiconfig') {
      authCalls++;
      if (authCalls === 1) return Promise.resolve(response(bodyA));
      return authSucceeds ? refreshed.promise : Promise.reject(new Error('final auth failed'));
    }
    if (url === 'https://configs.invalid/api/v1/configs?since=-1') {
      configCalls++;
      return Promise.resolve(response({}));
    }
    if (url === 'https://events.invalid/api/events/bulk') {
      eventCalls++;
      return Promise.resolve(response({}));
    }
    throw new Error('unexpected URL');
  });
  const fixture = serviceFixture(fetch);
  await fixture.service.fetchConfigs(-1);
  const snapshotA = fixture.service.currentCredentialScope();
  now.mockReturnValue(1700000031000);

  const order: string[] = [];
  const originalStop = fixture.service.stop;
  fixture.service.stop = jest.fn(() => {
    order.push('service-stop');
    originalStop.call(fixture.service);
  });
  const context = {
    settings: fixture.settings,
    serviceApi: fixture.service,
    sdkReadinessManager: { readinessManager: { destroy: () => order.push('readiness-destroy') } },
    syncManager: {
      stop: () => order.push('sync-stop'),
      flush: () => {
        order.push('flush-start');
        return fixture.service.postEventsBulk('[]').then(() => { order.push('flush-complete'); });
      }
    },
    storage: { destroy: () => { order.push('storage-destroy'); return Promise.resolve(); } },
    telemetryTracker: fixture.tracker,
    impressionsTracker: { stop: jest.fn() },
    platform: {}
  };

  const destroying = sdkLifecycleFactory(context as any).destroy();
  await flushPromises();
  expect(order.slice(0, 4)).toEqual(['readiness-destroy', 'sync-stop', 'service-stop', 'flush-start']);
  expect(authCalls).toBe(2);
  expect(fixture.service.currentCredentialScope()).toEqual(snapshotA);

  if (authSucceeds) {
    refreshed.resolve(response(scopedAuth({ organization: 'org-b', project: 'proj-b' })));
  }
  await destroying;
  expect(order).toEqual(['readiness-destroy', 'sync-stop', 'service-stop', 'flush-start', 'flush-complete', 'storage-destroy']);
  expect(eventCalls).toBe(1);
  expect(authCalls).toBe(2);

  if (authSucceeds) {
    expect(fixture.service.currentCredentialScope()).toBeUndefined();
    await fixture.service.fetchConfigs(-1);
    expect(configCalls).toBe(2);
    expect(authCalls).toBe(2);
  } else {
    expect(fixture.service.currentCredentialScope()).toEqual(snapshotA);
  }
}

describe('serviceApiFactory currentCredentialScope', () => {
  let globalFetchMock: jest.Mock;
  let globalFetchDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    globalFetchDescriptor = Object.getOwnPropertyDescriptor(global, 'fetch');
    globalFetchMock = jest.fn(() => { throw new Error('unexpected global fetch'); });
    Object.defineProperty(global, 'fetch', { configurable: true, writable: true, value: globalFetchMock });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (globalFetchDescriptor) Object.defineProperty(global, 'fetch', globalFetchDescriptor);
    else delete (global as any).fetch;
  });
  test('exposes a synchronous, side-effect-free accessor before authentication', async () => {
    const timer = jest.spyOn(global, 'setTimeout');
    const globalFetch = globalFetchMock;
    const { service, fetch, getFetch, log, tracker } = offlineServiceFixture();
    const accessor = (service as any).currentCredentialScope;

    expect(typeof accessor).toBe('function');
    expect(accessor.length).toBe(0);
    expect(accessor.call(service)).toBeUndefined();
    expect(getFetch).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(tracker.trackHttp).not.toHaveBeenCalled();
    expect(tracker.trackEval).not.toHaveBeenCalled();
    expect(tracker.sessionLength).not.toHaveBeenCalled();
    expect(tracker.streamingEvent).not.toHaveBeenCalled();
    expect(tracker.addTag).not.toHaveBeenCalled();
    expect(tracker.trackUpdatesFromSSE).not.toHaveBeenCalled();
    expect(timer).not.toHaveBeenCalled();
    expect(globalFetch).not.toHaveBeenCalled();
    Object.keys(log).forEach(key => expect(log[key as keyof typeof log]).not.toHaveBeenCalled());

    await Promise.resolve();
    expect(fetch).not.toHaveBeenCalled();
    expect(timer).not.toHaveBeenCalled();
    expect(globalFetch).not.toHaveBeenCalled();
    expect(() => fetch()).toThrow('unexpected fetch');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test('has the exact optional zero-argument readonly TypeScript contract', () => {
    type ScopeAccessor = NonNullable<IServiceApi['currentCredentialScope']>;
    type ExpectedScope = Readonly<{ orgId?: unknown; projId?: unknown }>;
    type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
    type Assert<T extends true> = T;
    const returnType: Assert<Equal<ReturnType<ScopeAccessor>, ExpectedScope | undefined>> = true;
    const parameterType: Assert<Equal<Parameters<ScopeAccessor>, []>> = true;
    const parameters: Parameters<ScopeAccessor> = [];
    const validGuard = (service: IServiceApi) => service.currentCredentialScope ? service.currentCredentialScope() : undefined;
    const invalidUsage = (service: IServiceApi, scope: ExpectedScope) => {
      const accessor = service.currentCredentialScope!;
      // @ts-expect-error The capability takes no arguments.
      accessor('unexpected');
      // @ts-expect-error Returned scope snapshots are readonly.
      scope.orgId = 'mutation';
    };

    const { service } = offlineServiceFixture();
    expect(returnType).toBe(true);
    expect(parameterType).toBe(true);
    expect(parameters).toHaveLength(0);
    expect(validGuard(service)).toBeUndefined();
    expect(typeof invalidUsage).toBe('function');
  });

  test.each([
    [{ organization: 'org-a', project: 'proj-a' }, { orgId: 'org-a', projId: 'proj-a' }],
    [{ organization: 'org-a' }, { orgId: 'org-a' }],
    [{ project: 'proj-a' }, { projId: 'proj-a' }],
    [{}, {}],
    [{ organization: null, project: 'proj-a' }, { orgId: null, projId: 'proj-a' }],
    [{ organization: 'org-a', project: null }, { orgId: 'org-a', projId: null }]
  ])('uses only locally decoded claims for %p', async (claims, expected) => {
    const body = scopedAuth(claims as Record<string, unknown>);
    const fetch = jest.fn(() => Promise.resolve(response(body)));
    const { service, log, tracker } = serviceFixture(fetch);

    const transport = await service.fetchAuth();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(transport.decodedToken.organization).toBe('body-org');
    expect(transport.channels).toEqual({ body_channel: ['subscribe'], control_primary: ['subscribe'] });
    expect(transport.pushEnabled).toBe(true);
    expect(transport.connDelay).toBe(60);

    Object.keys(log).forEach(key => log[key as keyof typeof log].mockClear());
    (tracker.trackHttp as jest.Mock).mockClear();
    const scope = service.currentCredentialScope()!;
    expect(scope).toEqual(expected);
    expect(Object.keys(scope).sort()).toEqual(Object.keys(expected).sort());
    expect(Object.isFrozen(scope)).toBe(true);
    expect(scope).not.toHaveProperty('token');
    expect(scope).not.toHaveProperty('unrelated');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(tracker.trackHttp).not.toHaveBeenCalled();
    Object.keys(log).forEach(key => expect(log[key as keyof typeof log]).not.toHaveBeenCalled());
  });

  test.each([
    ['empty string', '', ''],
    ['padded string', '  padded  ', '  padded  '],
    ['Unicode string', 'org-λ-😀', 'org-λ-😀'],
    ['control string', 'org-\u0001', 'org-\u0001'],
    ['unpaired surrogate', '\ud800', '\ud800'],
    ['zero', 0, 0],
    ['negative non-integer', -1.5, -1.5],
    ['false', false, false],
    ['true', true, true],
    ['null', null, null],
    ['array', [{ nested: 'array-canary' }], []],
    ['object', { nested: 'object-canary' }, {}]
  ])('preserves raw claim shape for %s', async (_name, value, expected) => {
    const body = scopedAuth({ organization: value, project: 'proj-a' });
    const fetch = jest.fn(() => Promise.resolve(response(body)));
    const { service } = serviceFixture(fetch);
    await service.fetchAuth();

    const first = service.currentCredentialScope()! as any;
    const second = service.currentCredentialScope()! as any;
    expect(first.orgId).toEqual(expected);
    expect(first.projId).toBe('proj-a');
    expect(Object.isFrozen(first)).toBe(true);
    expect(first).not.toBe(second);
    if (value !== null && typeof value === 'object') {
      expect(Object.isFrozen(first.orgId)).toBe(true);
      expect(JSON.stringify(first)).not.toContain('canary');
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test('recovers from tokenless auth only through explicit invalidation and a new attempt', async () => {
    const refreshed = deferred<any>();
    let authCalls = 0;
    const fetch = jest.fn(() => {
      authCalls++;
      if (authCalls === 1) return Promise.resolve(response({ token: '', organization: 'body-org', project: 'body-project' }));
      return refreshed.promise;
    });
    const { service } = serviceFixture(fetch);

    await service.fetchAuth();
    expect(service.currentCredentialScope()).toBeUndefined();
    const pending = service.fetchAuth();
    expect(service.currentCredentialScope()).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(2);

    refreshed.resolve(response(scopedAuth({ organization: 'org-b', project: 'proj-b' })));
    await pending;
    expect(service.currentCredentialScope()).toEqual({ orgId: 'org-b', projId: 'proj-b' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test('shares one provider across secure and streaming auth invalidation', async () => {
    const refreshed = deferred<any>();
    const bodyA = scopedAuth({ organization: 'org-a', project: 'proj-a' });
    const bodyB = scopedAuth({ organization: 'org-b', project: 'proj-b' });
    let authCalls = 0;
    let configCalls = 0;
    const fetch = jest.fn((url: string) => {
      if (url === 'https://auth.invalid/api/v3/auth?capabilities=config,aiconfig') {
        authCalls++;
        return authCalls === 1 ? Promise.resolve(response(bodyA)) : refreshed.promise;
      }
      if (url === 'https://configs.invalid/api/v1/configs?since=-1') {
        configCalls++;
        return Promise.resolve(response({}));
      }
      throw new Error('unexpected URL');
    });
    const { service } = serviceFixture(fetch);

    await service.fetchConfigs(-1);
    expect(service.currentCredentialScope()).toEqual({ orgId: 'org-a', projId: 'proj-a' });
    await service.fetchAuth();
    expect(authCalls).toBe(1);

    const pending = service.fetchAuth();
    expect(service.currentCredentialScope()).toBeUndefined();
    expect(authCalls).toBe(2);
    refreshed.resolve(response(bodyB));
    await pending;
    expect(service.currentCredentialScope()).toEqual({ orgId: 'org-b', projId: 'proj-b' });
    expect(configCalls).toBe(1);
    expect(authCalls).toBe(2);
  });

  test('clears scope during a secure 401 retry and exposes only the replacement', async () => {
    const refreshed = deferred<any>();
    const bodyA = scopedAuth({ organization: 'org-a', project: 'proj-a' });
    const bodyB = scopedAuth({ organization: 'org-b', project: 'proj-b' });
    let authCalls = 0;
    let configCalls = 0;
    const fetch = jest.fn((url: string) => {
      if (url === 'https://auth.invalid/api/v3/auth?capabilities=config,aiconfig') {
        authCalls++;
        return authCalls === 1 ? Promise.resolve(response(bodyA)) : refreshed.promise;
      }
      if (url === 'https://configs.invalid/api/v1/configs?since=-1') {
        configCalls++;
        return Promise.resolve(response({}, configCalls === 2 ? 401 : 200));
      }
      throw new Error('unexpected URL');
    });
    const { service } = serviceFixture(fetch);

    await service.fetchConfigs(-1);
    const pending = service.fetchConfigs(-1);
    await flushPromises();
    expect(authCalls).toBe(2);
    expect(service.currentCredentialScope()).toBeUndefined();
    refreshed.resolve(response(bodyB));
    await pending;

    expect(service.currentCredentialScope()).toEqual({ orgId: 'org-b', projId: 'proj-b' });
    expect(configCalls).toBe(3);
    expect(authCalls).toBe(2);
    const retry: any = fetch.mock.calls.filter(call => call[0] === 'https://configs.invalid/api/v1/configs?since=-1')[2];
    expect(retry[1].headers.Authorization).toBe(`Bearer ${bodyB.token}`);
  });

  test('keeps factories and snapshots independent and leaves v2 without the accessor', async () => {
    const fetchA = jest.fn(() => Promise.resolve(response(scopedAuth({ organization: 'org-a', project: 'proj-a' }))));
    const fetchB = jest.fn(() => Promise.resolve(response(scopedAuth({ organization: 'org-b', project: 'proj-b' }))));
    const first = serviceFixture(fetchA);
    const second = serviceFixture(fetchB);

    await first.service.fetchAuth();
    await second.service.fetchAuth();
    const snapshotA = first.service.currentCredentialScope()!;
    const snapshotB = second.service.currentCredentialScope()!;
    expect(snapshotA).toEqual({ orgId: 'org-a', projId: 'proj-a' });
    expect(snapshotB).toEqual({ orgId: 'org-b', projId: 'proj-b' });
    expect(snapshotA).not.toBe(snapshotB);
    expect(() => { (snapshotA as any).orgId = 'mutation'; }).toThrow(TypeError);

    first.service.stop();
    expect(second.service.currentCredentialScope()).toEqual(snapshotB);
    expect(first.service).not.toHaveProperty('authProvider');
    expect(first.service).not.toHaveProperty('cachedCredential');
    expect(Object.keys(first.service)).not.toContain('provider');

    const v2 = splitApiFactory(second.settings as unknown as ISettings, { getFetch: () => fetchB }, second.tracker);
    expect(Object.prototype.hasOwnProperty.call(v2, 'currentCredentialScope')).toBe(false);
  });

  test('preserves v3 and v2 transport precedence and SSE channel subscriptions', async () => {
    const v3Body = scopedAuth({ organization: 'org-a', project: 'proj-a' });
    const v3Fetch = jest.fn(() => Promise.resolve(response(v3Body)));
    const v3Fixture = serviceFixture(v3Fetch);
    const v3Transport = await v3Fixture.service.fetchAuth();
    expect(v3Transport.channels).toEqual({ body_channel: ['subscribe'], control_primary: ['subscribe'] });
    expect(v3Transport.pushEnabled).toBe(true);
    expect(v3Transport.connDelay).toBe(60);
    expect(v3Fixture.service.currentCredentialScope()).toEqual({ orgId: 'org-a', projId: 'proj-a' });
    expect(captureSseUrl(v3Fixture.settings, v3Transport)).toContain('channels=body_channel,%5B%3Foccupancy%3Dmetrics.publishers%5Dcontrol_primary');

    const v3FallbackBody = scopedAuth();
    delete v3FallbackBody.channels;
    const v3FallbackFixture = serviceFixture(jest.fn(() => Promise.resolve(response(v3FallbackBody))));
    const v3Fallback = await v3FallbackFixture.service.fetchAuth();
    expect(v3Fallback.channels).toEqual({ decoded_channel: ['subscribe'], control_primary: ['subscribe'] });
    expect(captureSseUrl(v3FallbackFixture.settings, v3Fallback)).toContain('channels=decoded_channel,%5B%3Foccupancy%3Dmetrics.publishers%5Dcontrol_primary');

    const v2Body = scopedAuth();
    v2Body.config = null;
    const v2Fetch = jest.fn(() => Promise.resolve(response(v2Body)));
    const v2Settings = { ...v3Fixture.settings, sync: { ...v3Fixture.settings.sync, flagSpecVersion: '1.1' } };
    const v2 = splitApiFactory(v2Settings as unknown as ISettings, { getFetch: () => v2Fetch }, v3Fixture.tracker);
    const v2Transport = await v2.fetchAuth();
    expect(v2Fetch).toHaveBeenCalledWith('https://auth.invalid/v2/auth?s=1.1', expect.anything());
    expect(v2Transport.channels).toEqual({ body_channel: ['subscribe'], control_primary: ['subscribe'] });
    expect(v2Transport.pushEnabled).toBe(false);
    expect(v2Transport.connDelay).toBe(5);
    expect(Object.prototype.hasOwnProperty.call(v2, 'currentCredentialScope')).toBe(false);
    expect(captureSseUrl(v2Settings, v2Transport)).toContain('channels=body_channel,%5B%3Foccupancy%3Dmetrics.publishers%5Dcontrol_primary');

    const v2FallbackBody = scopedAuth();
    v2FallbackBody.config = null;
    delete v2FallbackBody.channels;
    const v2FallbackFetch = jest.fn(() => Promise.resolve(response(v2FallbackBody)));
    const v2FallbackService = splitApiFactory(v2Settings as unknown as ISettings, { getFetch: () => v2FallbackFetch }, v3Fixture.tracker);
    const v2Fallback = await v2FallbackService.fetchAuth();
    expect(v2Fallback.channels).toEqual({ decoded_channel: ['subscribe'], control_primary: ['subscribe'] });
    expect(captureSseUrl(v2Settings, v2Fallback)).toContain('channels=decoded_channel,%5B%3Foccupancy%3Dmetrics.publishers%5Dcontrol_primary');
  });

  test('runs real service stop before final flush and makes successful post-stop B transport-only', async () => {
    await verifyDestroyScope(true);
  });

  test('keeps retained A when final-flush auth fails after real service stop', async () => {
    await verifyDestroyScope(false);
  });
});
