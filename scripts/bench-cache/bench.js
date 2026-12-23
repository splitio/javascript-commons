/* eslint-disable */
/**
 * FME-22845 benchmark: size and warm-load cost of the InLocalStorage `wrapper` cache.
 *
 * Requires a CJS build (`npm run build:cjs`) and a fixture (`node scripts/bench-cache/gen-fixture.js > fixture.json`).
 * Usage: node scripts/bench-cache/bench.js <fixture.json> [runs=30]
 *
 * Populates a cache through the real SDK code path (InLocalStorage + storageAdapter + DefinitionsCacheInLocal), and
 * compares it with the legacy format (uncompacted definitions), built by replacing the persisted definitions with the
 * original ones. Both are loaded and read through the real SDK code path, which also reads legacy caches.
 */
const fs = require('fs');
const path = require('path');
const { InLocalStorage } = require(path.resolve(__dirname, '../../cjs/storages/inLocalStorage'));

const fixture = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const RUNS = parseInt(process.argv[3] || '30', 10);
const PREFIX = 'SPLITIO';

const noop = () => { };
const log = { debug: noop, info: noop, warn: noop, error: console.error };
const settings = {
  log,
  mode: 'standalone',
  core: { key: 'user_123456', authorizationKey: 'bench-sdk-key' },
  scheduler: { impressionsQueueSize: 30000, eventsQueueSize: 500 },
  sync: { __splitFiltersValidation: { groupedFilters: { bySet: [], byName: [], byPrefix: [] }, queryString: null }, flagSpecVersion: '1.3' },
  initialRolloutPlan: undefined
};

function memoryWrapper(initial) {
  const cache = Object.assign({}, initial);
  return {
    cache,
    getItem: (k) => Promise.resolve(k in cache ? cache[k] : null),
    setItem: (k, v) => { cache[k] = v; return Promise.resolve(); },
    removeItem: (k) => { delete cache[k]; return Promise.resolve(); }
  };
}

function createStorage(wrapper) {
  return InLocalStorage({ wrapper })({ settings }); // default prefix 'SPLITIO'
}

const median = (xs) => { const a = xs.slice().sort((x, y) => x - y); return a[a.length >> 1]; };
const ms = (t0) => Number(process.hrtime.bigint() - t0) / 1e6;

async function timeAsync(fn) {
  const samples = [];
  for (let i = 0; i < 5; i++) await fn(); // warmup
  for (let i = 0; i < RUNS; i++) { const t0 = process.hrtime.bigint(); await fn(); samples.push(ms(t0)); }
  return median(samples);
}

function timeSync(fn) {
  const samples = [];
  for (let i = 0; i < 5; i++) fn();
  for (let i = 0; i < RUNS; i++) { const t0 = process.hrtime.bigint(); fn(); samples.push(ms(t0)); }
  return median(samples);
}

// ---------- main ----------
(async () => {
  const definitions = fixture.ff.d;
  const names = definitions.map(d => d.name);

  // 1. Populate a cache through the real SDK code path
  const wrapper = memoryWrapper();
  const storage = createStorage(wrapper);
  await storage.validateCache();
  storage.definitions.update(definitions, [], fixture.ff.t);
  storage.rbSegments.update(fixture.rbs.d, [], fixture.rbs.t);
  storage.segments.resetSegments(fixture.memberships.ms);
  storage.largeSegments.resetSegments(fixture.memberships.ls);
  await storage.save();
  const sdkBlob = wrapper.cache[PREFIX];

  // Sanity: a no-op update must not write again (FME-22814)
  let writes = 0;
  const origSet = wrapper.setItem; wrapper.setItem = (k, v) => { writes++; return origSet(k, v); };
  storage.definitions.update([], [], fixture.ff.t);
  await storage.save();
  wrapper.setItem = origSet;

  // 2. Legacy format: same cache, with the original (uncompacted) definitions
  const byKey = {};
  definitions.forEach(d => { byKey[PREFIX + '.split.' + d.name] = d; });
  fixture.rbs.d.forEach(d => { byKey[PREFIX + '.rbsegment.' + d.name] = d; });
  const parsed = JSON.parse(sdkBlob);
  const legacy = {};
  Object.keys(parsed).forEach(k => { legacy[k] = byKey[k] ? JSON.stringify(byKey[k]) : parsed[k]; });
  const legacyBlob = JSON.stringify(legacy);

  const variants = { 'legacy (uncompacted)': legacyBlob, 'compacted (this branch)': sdkBlob };

  // 3. Measure, through the real SDK code path
  const firstNames = names.slice(0, 50); // typical page load: only the flags the page evaluates are read
  const rows = [];
  for (const [label, blob] of Object.entries(variants)) {
    const parseMs = timeSync(() => JSON.parse(blob));

    const loadMs = await timeAsync(async () => {
      const s = createStorage(memoryWrapper({ [PREFIX]: blob }));
      await s.validateCache();
    });

    const pageLoadMs = await timeAsync(async () => {
      const s = createStorage(memoryWrapper({ [PREFIX]: blob }));
      await s.validateCache();
      for (let i = 0; i < firstNames.length; i++) s.definitions.get(firstNames[i]);
    });

    const loaded = createStorage(memoryWrapper({ [PREFIX]: blob }));
    await loaded.validateCache();
    const readAllMs = timeSync(() => { for (let i = 0; i < names.length; i++) loaded.definitions.get(names[i]); });

    rows.push({
      variant: label,
      'size (MB)': +(blob.length / 1e6).toFixed(2),
      'vs legacy': Math.round(100 * blob.length / legacyBlob.length) + '%',
      'JSON.parse (ms)': +parseMs.toFixed(1),
      'SDK load (ms)': +loadMs.toFixed(1),
      'load + read 50 (ms)': +pageLoadMs.toFixed(1),
      'read all defs (ms)': +readAllMs.toFixed(1)
    });
  }

  console.log(`Node ${process.version} | flags: ${definitions.length} | segments in memberships: ${fixture.memberships.ms.k.length} | runs: ${RUNS} (median)`);
  console.log(`No-op update writes (expect 0): ${writes}`);
  console.table(rows);
})().catch(e => { console.error(e); process.exit(1); });
