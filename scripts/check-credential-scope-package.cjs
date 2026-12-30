'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { spawnSync } = require('node:child_process');

const PACKAGE_NAME = '@splitsoftware/splitio-commons';
const D03 = 'D03';
const CONTROLS = new Set([
  'missing',
  'noncallable',
  'throwing-accessor-getter',
  'throw',
  'async',
  'promise',
  'thenable',
  'throwing-then',
  'unexpected-value'
]);
const ROOT_ENTRY_DIGESTS = {
  'cjs/index.js': '824d4ec770389834959bb2e59f6d90392fcad6989f8c8255a70e4fc442d1c411',
  'esm/index.js': 'e601db130d9325fa54f286260b206abdfcc479eab1310389da4c6c60a0227d87',
  'src/index.ts': '24fe882b2cd114f91d412b9a588b1f0cc4823c764e9f263e82717d69615aa582',
  'types/index.d.ts': '92ae90183150e2ec23a22262abe37a323846ef008a22f9498e18ec64c53f22e4',
  'types/splitio.d.ts': '928933e032a94945525aca9ac10a270d14d1cfd139daab3444e68f34cc5587b9'
};

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function digest(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function response(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve('')
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeToken(payload) {
  const encode = value => Buffer.from(value).toString('base64url');
  return `${encode(JSON.stringify({ alg: 'HS256' }))}.${encode(JSON.stringify(payload))}.sig`;
}

function authBody(organization, project, expInSeconds = 3600) {
  if (arguments.length === 0) {
    organization = 'org-a';
    project = 'proj-a';
  }
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iat: now,
    exp: now + expInSeconds,
    'x-ably-capability': JSON.stringify({ decoded_channel: ['subscribe'] })
  };
  if (organization !== undefined) payload.organization = organization;
  if (project !== undefined) payload.project = project;
  return {
    token: makeToken(payload),
    decodedToken: { ...payload, organization: 'body-org', project: 'body-project', canary: 'body-canary' },
    channels: { body_channel: ['subscribe'] },
    organization: 'response-org',
    project: 'response-project',
    canary: 'response-canary',
    config: { streaming: { enabled: true, delay: 60 } }
  };
}

function tracker(counter) {
  const count = () => { if (counter) counter.value++; };
  return {
    trackHttp: () => { count(); return () => {}; },
    trackEval: () => { count(); return () => {}; },
    sessionLength: count,
    streamingEvent: count,
    addTag: count,
    trackUpdatesFromSSE: count
  };
}

function settings(log, urls = {}) {
  return {
    core: { authorizationKey: '' },
    runtime: { ip: '', hostname: '' },
    version: 'offline-scope-probe',
    sync: { impressionsMode: 'DEBUG' },
    urls: {
      auth: 'https://auth.invalid',
      configs: 'https://configs.invalid',
      sdk: 'https://sdk.invalid',
      events: 'https://events.invalid',
      telemetry: 'https://telemetry.invalid',
      ...urls
    },
    log
  };
}

function logger(counter) {
  const count = () => { counter.value++; };
  return { debug: count, info: count, warn: count, error: count, setLogger: count };
}

function inspectPackage(consumerRoot, tarball, expectedSha) {
  check(/^[a-f0-9]{64}$/.test(expectedSha), 'invalid digest argument');
  check(digest(tarball) === expectedSha, 'tarball digest mismatch');
  const consumerManifest = path.join(consumerRoot, 'package.json');
  check(fs.statSync(consumerManifest).isFile(), 'consumer manifest missing');
  const consumerRequire = createRequire(consumerManifest);
  const manifestPath = consumerRequire.resolve(`${PACKAGE_NAME}/package.json`);
  const packageRoot = path.dirname(manifestPath);
  const realConsumer = fs.realpathSync(consumerRoot);
  const realPackage = fs.realpathSync(packageRoot);
  check(realPackage.startsWith(path.join(realConsumer, 'node_modules') + path.sep), 'package escaped consumer installation');

  const manifest = consumerRequire(manifestPath);
  check(manifest.main === 'cjs/index.js', 'main entry changed');
  check(manifest.module === 'esm/index.js', 'module entry changed');
  check(manifest.types === 'types', 'types entry changed');
  check(manifest.sideEffects === false, 'sideEffects changed');
  check(!Object.prototype.hasOwnProperty.call(manifest, 'exports'), 'exports map added');
  assert.deepEqual([...manifest.files].sort(), ['CHANGES.txt', 'CONTRIBUTORS-GUIDE.md', 'LICENSE', 'README.md', 'cjs', 'esm', 'src', 'types'].sort(), 'package files changed');
  assert.deepEqual(manifest.dependencies, { '@types/node': '>=14.0.0', tslib: '^2.3.1' }, 'runtime dependencies changed');
  assert.deepEqual(manifest.peerDependencies, { 'bloom-filters': '^3.0.0', ioredis: '^4.28.0 || ^5.0.0 || ^6.0.0', 'node-fetch': '^2.7.0' }, 'peer dependencies changed');
  check(!Object.prototype.hasOwnProperty.call(manifest, 'optionalDependencies'), 'optional dependencies added');
  return { consumerRequire, packageRoot, manifest };
}

function inspectTarball(tarball) {
  const listed = spawnSync('tar', ['-tf', tarball], { encoding: 'utf8' });
  check(listed.status === 0, 'tarball inventory failed');
  const files = new Set(listed.stdout.split(/\r?\n/).filter(Boolean));
  [
    'package/cjs/services/serviceApi.js',
    'package/esm/services/serviceApi.js',
    'package/src/services/serviceApi.ts',
    'package/src/services/types.ts'
  ].forEach(entry => check(files.has(entry), `packed file missing: ${entry}`));
  check(!files.has('package/scripts/check-credential-scope-package.cjs'), 'test checker was packaged');
  const declarations = [...files].filter(entry => entry.startsWith('package/types/') && entry.endsWith('.d.ts'));
  assert.deepEqual(declarations.sort(), ['package/types/index.d.ts', 'package/types/splitio.d.ts'], 'root declarations changed');
}

function installControl(serviceModule, mode, counters) {
  if (!mode) return;
  check(CONTROLS.has(mode), 'unknown control mode');
  const originalFactory = serviceModule.serviceApiFactory;
  serviceModule.serviceApiFactory = function controlledFactory(...args) {
    const service = originalFactory.apply(this, args);
    switch (mode) {
      case 'missing':
        delete service.currentCredentialScope;
        break;
      case 'noncallable':
        service.currentCredentialScope = null;
        break;
      case 'throwing-accessor-getter':
        Object.defineProperty(service, 'currentCredentialScope', {
          configurable: true,
          get() {
            counters.propertyReads++;
            throw new Error('synthetic-canary');
          }
        });
        break;
      case 'throw':
        service.currentCredentialScope = function throwingAccessor() {
          counters.calls++;
          throw new Error('synthetic-canary');
        };
        break;
      case 'async':
        service.currentCredentialScope = async function asyncAccessor() { counters.calls++; };
        break;
      case 'promise':
        service.currentCredentialScope = function promiseAccessor() {
          counters.calls++;
          return Promise.resolve(undefined);
        };
        break;
      case 'thenable':
        service.currentCredentialScope = function thenableAccessor() {
          counters.calls++;
          return { then() { counters.thenCalls++; } };
        };
        break;
      case 'throwing-then':
        service.currentCredentialScope = function throwingThenAccessor() {
          counters.calls++;
          return Object.defineProperty({}, 'then', {
            get() {
              counters.thenReads++;
              throw new Error('synthetic-canary');
            }
          });
        };
        break;
      case 'unexpected-value':
        service.currentCredentialScope = function valueAccessor() {
          counters.calls++;
          return { canary: 'synthetic-canary' };
        };
        break;
    }
    return service;
  };
}

function probeCapability(service) {
  let accessor;
  try { accessor = service.currentCredentialScope; } catch { return D03; }
  if (typeof accessor !== 'function') return D03;
  let result;
  try { result = accessor.call(service); } catch { return D03; }
  if (result === undefined) return undefined;
  if ((typeof result === 'object' && result !== null) || typeof result === 'function') {
    let then;
    try { then = result.then; } catch { return D03; }
    if (typeof then === 'function') return D03;
  }
  return D03;
}

function offlineCheck(serviceModule, control) {
  const counters = { propertyReads: 0, calls: 0, thenReads: 0, thenCalls: 0 };
  installControl(serviceModule, control, counters);
  const sideEffects = { fetch: 0, globalFetch: 0, timers: 0, logs: 0, telemetry: 0, getFetch: 0 };
  const fetch = () => { sideEffects.fetch++; throw new Error('denied-fetch-sentinel'); };
  const originalSetTimeout = global.setTimeout;
  const originalFetch = global.fetch;
  global.setTimeout = function deniedTimer() { sideEffects.timers++; throw new Error('denied-timer-sentinel'); };
  global.fetch = function deniedGlobalFetch() { sideEffects.globalFetch++; throw new Error('denied-global-fetch-sentinel'); };
  try {
    const log = logger({ get value() { return sideEffects.logs; }, set value(value) { sideEffects.logs = value; } });
    const telemetryCounter = { get value() { return sideEffects.telemetry; }, set value(value) { sideEffects.telemetry = value; } };
    const service = serviceModule.serviceApiFactory(settings(log), {
      getFetch: () => { sideEffects.getFetch++; return fetch; }
    }, tracker(telemetryCounter));
    const result = probeCapability(service);
    if (control) check(result === D03, 'fault was not classified as D03');
    else check(result === undefined, 'feature capability is not synchronous undefined');
    check(sideEffects.getFetch === 1, 'getFetch call count mismatch');
    check(sideEffects.fetch === 0 && sideEffects.globalFetch === 0, 'offline transport side effect');
    check(sideEffects.timers === 0 && sideEffects.logs === 0 && sideEffects.telemetry === 0, 'offline local side effect');
    if (control === 'throwing-accessor-getter') check(counters.propertyReads === 1 && counters.calls === 0 && counters.thenReads === 0, 'getter control invocation mismatch');
    if (control === 'throw') check(counters.calls === 1, 'call-throw control invocation mismatch');
    if (control === 'thenable') check(counters.thenCalls === 0, 'thenable was invoked');
    if (control === 'throwing-then') check(counters.thenReads === 1, 'throwing then read mismatch');
    if (!control) {
      let denied = false;
      try { fetch(); } catch { denied = true; }
      check(denied && sideEffects.fetch === 1, 'deny-fetch positive control failed');
      sideEffects.fetch = 0;
    }
  } finally {
    global.setTimeout = originalSetTimeout;
    if (originalFetch === undefined) delete global.fetch;
    else global.fetch = originalFetch;
  }
}

function nativeImportCheck(servicePath) {
  const moduleUrl = JSON.stringify(pathToFileURL(servicePath).href);
  const source = `
    import assert from 'node:assert/strict';
    const namespace = await import(${moduleUrl});
    const factory = namespace.default && namespace.default.serviceApiFactory;
    assert.equal(typeof factory, 'function');
    let fetchCalls = 0;
    let getFetchCalls = 0;
    const fetch = () => { fetchCalls++; throw new Error('denied'); };
    const log = { debug() {}, info() {}, warn() {}, error() {}, setLogger() {} };
    const tracker = { trackHttp: () => () => {}, trackEval: () => () => {}, sessionLength() {}, streamingEvent() {}, addTag() {}, trackUpdatesFromSSE() {} };
    const settings = { core: { authorizationKey: '' }, runtime: { ip: '', hostname: '' }, version: 'offline-scope-probe', sync: { impressionsMode: 'DEBUG' }, urls: { auth: 'https://auth.invalid', configs: 'https://configs.invalid', sdk: 'https://sdk.invalid', events: 'https://events.invalid', telemetry: 'https://telemetry.invalid' }, log };
    const service = factory(settings, { getFetch: () => { getFetchCalls++; return fetch; } }, tracker);
    const accessor = service.currentCredentialScope;
    assert.equal(typeof accessor, 'function');
    assert.equal(accessor.length, 0);
    assert.equal(accessor.call(service), undefined);
    assert.equal(getFetchCalls, 1);
    assert.equal(fetchCalls, 0);
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', source], { env: { PATH: process.env.PATH } });
  check(child.status === 0, 'native CJS import probe failed');
}

function serviceWithFetch(serviceModule, fetch) {
  const log = { debug() {}, info() {}, warn() {}, error() {}, setLogger() {} };
  return serviceModule.serviceApiFactory(settings(log), { getFetch: () => fetch }, tracker());
}

async function flushPromises() {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

async function runtimeChecks(serviceModule) {
  let authCalls = 0;
  const bodyA = authBody('org-a', 'proj-a', -1);
  const bodyB = authBody('org-b', 'proj-b');
  const fetch = url => {
    if (url === 'https://auth.invalid/api/v3/auth?capabilities=config,aiconfig') {
      authCalls++;
      return Promise.resolve(response(authCalls === 1 ? bodyA : bodyB));
    }
    if (url === 'https://configs.invalid/api/v1/configs?since=-1') return Promise.resolve(response({}));
    throw new Error('unexpected URL');
  };
  const first = serviceWithFetch(serviceModule, fetch);
  await first.fetchAuth();
  const snapshotA = first.currentCredentialScope();
  assert.deepEqual(snapshotA, { orgId: 'org-a', projId: 'proj-a' });
  await first.fetchConfigs(-1);
  assert.deepEqual(first.currentCredentialScope(), { orgId: 'org-b', projId: 'proj-b' });
  assert.deepEqual(snapshotA, { orgId: 'org-a', projId: 'proj-a' });
  assert.equal(Object.isFrozen(snapshotA), true);
  assert.equal(authCalls, 2);

  const second = serviceWithFetch(serviceModule, () => Promise.resolve(response(authBody('org-other', 'proj-other'))));
  await second.fetchAuth();
  assert.deepEqual(second.currentCredentialScope(), { orgId: 'org-other', projId: 'proj-other' });
  assert.deepEqual(first.currentCredentialScope(), { orgId: 'org-b', projId: 'proj-b' });

  const variants = [
    [null, 'proj-null', { orgId: null, projId: 'proj-null' }],
    [undefined, 'proj-missing', { projId: 'proj-missing' }],
    [['nested-canary'], 'proj-array', { orgId: [], projId: 'proj-array' }],
    [{ nested: 'object-canary' }, 'proj-object', { orgId: {}, projId: 'proj-object' }]
  ];
  for (const [organization, project, expected] of variants) {
    const service = serviceWithFetch(serviceModule, () => Promise.resolve(response(authBody(organization, project))));
    await service.fetchAuth();
    const scope = service.currentCredentialScope();
    assert.deepEqual(scope, expected);
    assert.equal(JSON.stringify(scope).includes('canary'), false);
    service.stop();
  }

  const delayed = deferred();
  let staleAuthCalls = 0;
  const staleFetch = url => {
    if (url === 'https://auth.invalid/api/v3/auth?capabilities=config,aiconfig') {
      staleAuthCalls++;
      if (staleAuthCalls === 1) return Promise.resolve(response(authBody('org-a', 'proj-a')));
      if (staleAuthCalls === 2) return delayed.promise;
      return Promise.resolve(response(authBody('org-c', 'proj-c')));
    }
    if (url === 'https://configs.invalid/api/v1/configs?since=-1') return Promise.resolve(response({}));
    throw new Error('unexpected URL');
  };
  const stale = serviceWithFetch(serviceModule, staleFetch);
  await stale.fetchAuth();
  const oldWaiter = stale.fetchAuth();
  const invalidatedWaiter = stale.fetchAuth();
  delayed.resolve(response(authBody('stale-org', 'stale-project')));
  await Promise.all([oldWaiter, invalidatedWaiter]);
  assert.equal(stale.currentCredentialScope(), undefined);
  await stale.fetchConfigs(-1);
  assert.deepEqual(stale.currentCredentialScope(), { orgId: 'org-c', projId: 'proj-c' });
  assert.equal(staleAuthCalls, 3);

  const retryDeferred = deferred();
  let retryAuthCalls = 0;
  let retryConfigCalls = 0;
  const retryFetch = url => {
    if (url === 'https://auth.invalid/api/v3/auth?capabilities=config,aiconfig') {
      retryAuthCalls++;
      return retryAuthCalls === 1 ? Promise.resolve(response(authBody('org-a', 'proj-a'))) : retryDeferred.promise;
    }
    if (url === 'https://configs.invalid/api/v1/configs?since=-1') {
      retryConfigCalls++;
      return Promise.resolve(response({}, retryConfigCalls === 2 ? 401 : 200));
    }
    throw new Error('unexpected URL');
  };
  const retry = serviceWithFetch(serviceModule, retryFetch);
  await retry.fetchConfigs(-1);
  const retryWaiter = retry.fetchConfigs(-1);
  await flushPromises();
  assert.equal(retry.currentCredentialScope(), undefined);
  retryDeferred.resolve(response(authBody('org-b', 'proj-b')));
  await retryWaiter;
  assert.deepEqual(retry.currentCredentialScope(), { orgId: 'org-b', projId: 'proj-b' });
  assert.equal(retryConfigCalls, 3);

  const stopped = serviceWithFetch(serviceModule, () => Promise.resolve(response(authBody('org-stop', 'proj-stop'))));
  await stopped.fetchAuth();
  stopped.stop();
  assert.deepEqual(stopped.currentCredentialScope(), { orgId: 'org-stop', projId: 'proj-stop' });
  let emptyCalls = 0;
  const empty = serviceWithFetch(serviceModule, () => { emptyCalls++; return Promise.resolve(response(authBody())); });
  empty.stop();
  assert.equal(empty.currentCredentialScope(), undefined);
  assert.equal(emptyCalls, 0);

  first.stop();
  second.stop();
  stale.stop();
  retry.stop();
}

async function main() {
  const args = process.argv.slice(2);
  const controlArg = args.find(arg => arg.startsWith('--control='));
  const control = controlArg ? controlArg.slice('--control='.length) : undefined;
  const positional = args.filter(arg => !arg.startsWith('--control='));
  check(positional.length === 3, 'usage: checker <consumer-root> <tgz> <sha256> [--control=mode]');
  const consumerRoot = path.resolve(positional[0]);
  const tarball = path.resolve(positional[1]);
  const expectedSha = positional[2];
  inspectTarball(tarball);
  const { consumerRequire, packageRoot } = inspectPackage(consumerRoot, tarball, expectedSha);
  const servicePath = consumerRequire.resolve(`${PACKAGE_NAME}/cjs/services/serviceApi`);
  ['esm/services/serviceApi.js', 'src/services/serviceApi.ts', 'src/services/types.ts'].forEach(entry => {
    check(fs.statSync(path.join(packageRoot, entry)).isFile(), `installed file missing: ${entry}`);
  });
  Object.entries(ROOT_ENTRY_DIGESTS).forEach(([entry, expectedDigest]) => {
    const entryPath = path.join(packageRoot, entry);
    check(fs.statSync(entryPath).isFile(), `installed root entry missing: ${entry}`);
    check(digest(entryPath) === expectedDigest, `root entry changed: ${entry}`);
  });
  const serviceModule = consumerRequire(servicePath);
  check(typeof serviceModule.serviceApiFactory === 'function', 'service factory missing');
  offlineCheck(serviceModule, control);
  if (!control) {
    nativeImportCheck(servicePath);
    await runtimeChecks(serviceModule);
  }
  console.log(control ? `PASS ${D03} ${control}` : 'PASS credential scope package checks');
}

main().catch(() => {
  console.error('FAIL credential scope package checks');
  process.exitCode = 1;
});
