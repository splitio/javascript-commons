/* eslint-disable */
/**
 * FME-22845 benchmark: size and warm-load cost of the InLocalStorage `wrapper` cache.
 *
 * Requires a CJS build (`npm run build:cjs`) and a fixture (`node scripts/bench-cache/gen-fixture.js > fixture.json`).
 * Usage: node scripts/bench-cache/bench.js <fixture.json> [runs=30]
 *
 * Baseline uses the real SDK code path (InLocalStorage + storageAdapter + DefinitionsCacheInLocal).
 * The other variants are prototypes applied to the persisted blob, to estimate gains before changing src:
 *   - single:  definitions stored as nested JSON objects instead of escaped JSON strings
 *   - compact: definitions without null/default fields (restored by `expand` on read)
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

// ---------- prototype compact/expand (bench only) ----------
const MATCHER_DATA = ['userDefinedSegmentMatcherData', 'whitelistMatcherData', 'unaryNumericMatcherData', 'betweenMatcherData', 'dependencyMatcherData', 'booleanMatcherData', 'stringMatcherData'];

function compact(def) {
  const d = Object.assign({}, def);
  if (d.trafficAllocation === 100) { delete d.trafficAllocation; delete d.trafficAllocationSeed; }
  if (d.status === 'ACTIVE') delete d.status;
  if (d.killed === false) delete d.killed;
  if (d.impressionsDisabled === false) delete d.impressionsDisabled;
  if (d.prerequisites == null) delete d.prerequisites;
  if (d.configurations && Object.keys(d.configurations).length === 0) delete d.configurations;
  if (Array.isArray(d.sets) && d.sets.length === 0) delete d.sets;
  delete d.algo; // not read by the evaluator
  d.conditions = d.conditions.map(c => {
    const nc = Object.assign({}, c);
    nc.partitions = c.partitions.filter(p => p.size !== 0);
    nc.matcherGroup = Object.assign({}, c.matcherGroup, {
      matchers: c.matcherGroup.matchers.map(m => {
        const nm = Object.assign({}, m);
        MATCHER_DATA.forEach(k => { if (nm[k] == null) delete nm[k]; });
        if (nm.negate === false) delete nm.negate;
        if (nm.keySelector == null) delete nm.keySelector;
        else if (nm.keySelector.attribute == null) nm.keySelector = { trafficType: nm.keySelector.trafficType };
        return nm;
      })
    });
    return nc;
  });
  return d;
}

function expand(d) {
  const def = Object.assign({ status: 'ACTIVE', killed: false, impressionsDisabled: false, trafficAllocation: 100, algo: 2, configurations: {}, sets: [], prerequisites: null }, d);
  def.conditions = d.conditions.map(c => Object.assign({}, c, {
    matcherGroup: Object.assign({}, c.matcherGroup, {
      matchers: c.matcherGroup.matchers.map(m => {
        const nm = Object.assign({ keySelector: null, negate: false }, m);
        MATCHER_DATA.forEach(k => { if (!(k in nm)) nm[k] = null; });
        if (nm.keySelector && !('attribute' in nm.keySelector)) nm.keySelector = Object.assign({ attribute: null }, nm.keySelector);
        return nm;
      })
    })
  }));
  return def;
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
  const baselineBlob = wrapper.cache[PREFIX];

  // Sanity: a no-op update must not write again (FME-22814)
  let writes = 0;
  const origSet = wrapper.setItem; wrapper.setItem = (k, v) => { writes++; return origSet(k, v); };
  storage.definitions.update([], [], fixture.ff.t);
  await storage.save();
  wrapper.setItem = origSet;

  // 2. Build prototype blobs from the baseline one
  const parsed = JSON.parse(baselineBlob);
  const isDefKey = (k) => k.startsWith(PREFIX + '.split.') || k.startsWith(PREFIX + '.rbsegment.');
  const mapDefs = (fn) => { const o = {}; for (const k in parsed) o[k] = isDefKey(k) ? fn(parsed[k]) : parsed[k]; return o; };

  const variants = {
    'baseline (double-encoded)': { blob: baselineBlob, single: false, compact: false },
    'single-encoded': { blob: JSON.stringify(mapDefs(v => JSON.parse(v))), single: true, compact: false },
    'compact, double-encoded': { blob: JSON.stringify(mapDefs(v => JSON.stringify(compact(JSON.parse(v))))), single: false, compact: true },
    'compact + single-encoded': { blob: JSON.stringify(mapDefs(v => compact(JSON.parse(v)))), single: true, compact: true },
  };

  // Correctness of the prototype: expand(compact(def)) must equal the stored def, except for the
  // only two intentionally lossy drops, which cannot change an evaluation result:
  // - partitions with size 0 (never selected by the bucketing)
  // - trafficAllocationSeed when trafficAllocation is 100 (only used when allocation < 100)
  const assert = require('assert');
  const normalize = (def) => {
    const d = Object.assign({ algo: 2 }, def, {
      conditions: def.conditions.map(c => Object.assign({}, c, { partitions: c.partitions.filter(p => p.size !== 0) }))
    });
    if (d.trafficAllocation === 100) delete d.trafficAllocationSeed;
    return d;
  };
  for (const k in parsed) if (isDefKey(k)) {
    const orig = JSON.parse(parsed[k]);
    assert.deepStrictEqual(expand(compact(orig)), normalize(orig), 'round-trip failed for ' + k);
  }

  // 3. Measure
  const rows = [];
  for (const [label, v] of Object.entries(variants)) {
    const parseMs = timeSync(() => JSON.parse(v.blob));

    // Warm load through the real SDK path only applies to the current format
    const loadMs = v === variants['baseline (double-encoded)'] ? await timeAsync(async () => {
      const s = createStorage(memoryWrapper({ [PREFIX]: v.blob }));
      await s.validateCache();
    }) : undefined;

    // Cost of reading every definition once after load (what evaluations and SDK_READY_FROM_CACHE pay)
    const loaded = JSON.parse(v.blob);
    const readAllMs = timeSync(() => {
      for (let i = 0; i < names.length; i++) {
        let def = loaded[PREFIX + '.split.' + names[i]];
        if (!v.single) def = JSON.parse(def);
        if (v.compact) def = expand(def);
      }
    });

    // Typical page load: only the flags the page evaluates are read (assumed 50 here)
    const firstNames = names.slice(0, 50);
    const pageLoadMs = timeSync(() => {
      const l = JSON.parse(v.blob);
      for (let i = 0; i < firstNames.length; i++) {
        let def = l[PREFIX + '.split.' + firstNames[i]];
        if (!v.single) def = JSON.parse(def);
        if (v.compact) def = expand(def);
      }
    });

    rows.push({ variant: label, 'parse + read 50 (ms)': +pageLoadMs.toFixed(1), 'size (MB)': +(v.blob.length / 1e6).toFixed(2), 'vs base': Math.round(100 * v.blob.length / baselineBlob.length) + '%', 'JSON.parse (ms)': +parseMs.toFixed(1), 'SDK load (ms)': loadMs === undefined ? '-' : +loadMs.toFixed(1), 'read all defs (ms)': +readAllMs.toFixed(1), 'parse + read all (ms)': +(parseMs + readAllMs).toFixed(1) });
  }

  console.log(`Node ${process.version} | flags: ${definitions.length} | segments in memberships: ${fixture.memberships.ms.k.length} | runs: ${RUNS} (median)`);
  console.log(`No-op update writes (expect 0): ${writes}`);
  console.log(`Escape chars (\\") in baseline blob: ${(baselineBlob.match(/\\"/g) || []).length.toLocaleString()}`);
  console.table(rows);
})().catch(e => { console.error(e); process.exit(1); });
