/* eslint-disable */
/**
 * Generates a deterministic synthetic `/splitChanges` payload sized like the one reported in FME-22845
 * (~1,600 flags, ~25 segments, ~4-5MB once persisted by the InLocalStorage wrapper adapter).
 *
 * The definition shape mirrors the Split API v1.3 response (see src/__tests__/mocks/splitchanges.since.-1.json),
 * including the null/default fields the ticket proposes to omit.
 *
 * Usage: node scripts/bench-cache/gen-fixture.js [flagCount=1600] [segmentCount=25] > fixture.json
 */

const FLAGS = parseInt(process.argv[2] || '1600', 10);
const SEGMENTS = parseInt(process.argv[3] || '25', 10);

// Mulberry32 PRNG, so the fixture is reproducible
let s = 0x22845;
function rnd() {
  s |= 0; s = s + 0x6D2B79F5 | 0;
  let t = Math.imul(s ^ s >>> 15, 1 | s);
  t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
  return ((t ^ t >>> 14) >>> 0) / 4294967296;
}
const int = (min, max) => min + Math.floor(rnd() * (max - min + 1));
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const chance = (p) => rnd() < p;

const segmentNames = Array.from({ length: SEGMENTS }, (_, i) => `segment_${String(i).padStart(2, '0')}_${pick(['beta_users', 'enterprise_accounts', 'internal_employees', 'eu_customers', 'mobile_power_users'])}`);
const attributes = ['plan', 'country', 'enterprise_id', 'app_version', 'account_age_days', 'role', 'platform'];
const flagSets = ['frontend', 'web_app', 'preview', 'admin_console', 'collab', 'search'];
const words = ['enable', 'new', 'web', 'preview', 'upload', 'sharing', 'sidebar', 'search', 'collab', 'notes', 'metadata', 'admin', 'console', 'v2', 'redesign', 'experiment', 'rollout', 'perf', 'cache'];

function baseMatcher() {
  // Real API v1.3 matcher shape: every matcher-data field is present, null unless used
  return {
    keySelector: { trafficType: 'user', attribute: null },
    matcherType: 'ALL_KEYS',
    negate: false,
    userDefinedSegmentMatcherData: null,
    whitelistMatcherData: null,
    unaryNumericMatcherData: null,
    betweenMatcherData: null,
    dependencyMatcherData: null,
    booleanMatcherData: null,
    stringMatcherData: null
  };
}

function targetingMatcher() {
  const m = baseMatcher();
  const r = rnd();
  if (r < 0.45) {
    m.matcherType = 'IN_SEGMENT';
    m.userDefinedSegmentMatcherData = { segmentName: pick(segmentNames) };
  } else if (r < 0.65) {
    m.matcherType = 'WHITELIST';
    m.keySelector = null;
    m.whitelistMatcherData = { whitelist: Array.from({ length: int(1, 12) }, () => `user_${int(100000, 999999)}`) };
  } else if (r < 0.9) {
    m.matcherType = 'EQUAL_TO_SET';
    m.keySelector.attribute = pick(attributes);
    m.whitelistMatcherData = { whitelist: Array.from({ length: int(1, 6) }, () => `${pick(['free', 'business', 'enterprise', 'US', 'GB', 'DE', 'JP', 'ios', 'android', 'web'])}${int(0, 99)}`) };
  } else {
    m.matcherType = 'GREATER_THAN_OR_EQUAL_TO';
    m.keySelector.attribute = pick(attributes);
    m.unaryNumericMatcherData = { dataType: 'NUMBER', value: int(1, 5000) };
  }
  if (chance(0.05)) m.negate = true;
  return m;
}

function partitions(treatments, winner) {
  // Mostly 100/0 splits, like the "{treatment: 'off', size: 0}" pattern the ticket reports
  if (chance(0.8)) return treatments.map(t => ({ treatment: t, size: t === winner ? 100 : 0 }));
  const a = int(1, 99);
  return treatments.map((t, i) => ({ treatment: t, size: i === 0 ? a : i === 1 ? 100 - a : 0 }));
}

function flag(i) {
  const name = `${pick(words)}_${pick(words)}_${pick(words)}_${i}`;
  const multivariate = chance(0.15);
  const treatments = multivariate ? ['control_a', 'variant_b', 'variant_c'] : ['on', 'off'];
  const defaultTreatment = multivariate ? 'control_a' : 'off';
  const killed = chance(0.05);
  const trafficAllocation = chance(0.9) ? 100 : int(1, 99);

  const conditions = [];
  const targetingRules = int(0, 4); // ~2 targeting rules on average (calibrated to a ~4.5MB persisted cache)
  for (let r = 0; r < targetingRules; r++) {
    const winner = pick(treatments);
    const matchers = Array.from({ length: int(1, 3) }, targetingMatcher);
    conditions.push({
      conditionType: matchers.every(m => m.matcherType === 'WHITELIST') ? 'WHITELIST' : 'ROLLOUT',
      matcherGroup: { combiner: 'AND', matchers },
      partitions: partitions(treatments, winner),
      label: `rule ${r + 1} for ${name}`
    });
  }
  // Default rule
  conditions.push({
    conditionType: 'ROLLOUT',
    matcherGroup: { combiner: 'AND', matchers: [baseMatcher()] },
    partitions: partitions(treatments, chance(0.6) ? treatments[0] : defaultTreatment),
    label: 'default rule'
  });

  const configurations = {};
  if (chance(0.25)) treatments.forEach(t => { configurations[t] = JSON.stringify({ color: pick(['blue', 'red', 'green']), size: int(1, 40), copy: `Variant ${t} copy text` }); });

  return {
    trafficTypeName: 'user',
    name,
    trafficAllocation,
    trafficAllocationSeed: int(-2147483648, 2147483647),
    seed: int(-2147483648, 2147483647),
    status: 'ACTIVE',
    killed,
    defaultTreatment,
    changeNumber: 1765000000000 + i,
    algo: 2,
    configurations,
    sets: chance(0.6) ? [pick(flagSets)] : [],
    impressionsDisabled: false,
    prerequisites: null,
    conditions
  };
}

const d = Array.from({ length: FLAGS }, (_, i) => flag(i));
const memberships = { ms: { k: segmentNames.filter(() => chance(0.5)).map(n => ({ n })), cn: 1765000000000 }, ls: { k: [], cn: 1765000000000 } };

process.stdout.write(JSON.stringify({ ff: { d, s: -1, t: 1765000000000 + FLAGS }, rbs: { d: [], s: -1, t: -1 }, memberships }));
