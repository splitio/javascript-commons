import { compactDefinition, compactRBSegment, expandDefinition } from '../compact';
import { IDefinition, IRBSegment } from '../../../dtos/types';
import { InLocalStorage } from '../index';
import { KeyBuilderCS } from '../../KeyBuilderCS';
import { validatePrefix } from '../../KeyBuilder';
import { InMemoryStorageCSFactory } from '../../inMemory/InMemoryStorageCS';
import { evaluateFeature } from '../../../evaluator';
import { IEvaluation } from '../../../evaluator/types';
import { sdkManagerFactory } from '../../../sdkManager';
import { fullSettings } from '../../../utils/settingsValidation/__tests__/settings.mocks';
import { loggerMock } from '../../../logger/__tests__/sdkLogger.mock';
import { createMemoryStorage } from './wrapper.mock';
import { IStorageFactoryParams, IStorageSync } from '../../types';
import { ISdkReadinessManager } from '../../../readiness/types';
import SplitIO from '../../../../types/splitio';
import splitChangesMock from '../../../__tests__/mocks/splitchanges.since.-1.json';

const matcher = (overrides: any = {}) => ({
  keySelector: { trafficType: 'user', attribute: null },
  matcherType: 'ALL_KEYS',
  negate: false,
  userDefinedSegmentMatcherData: null,
  whitelistMatcherData: null,
  unaryNumericMatcherData: null,
  betweenMatcherData: null,
  dependencyMatcherData: null,
  booleanMatcherData: null,
  stringMatcherData: null,
  ...overrides
});

const definition = (overrides: any = {}): IDefinition => ({
  trafficTypeName: 'user',
  name: 'flag',
  trafficAllocation: 100,
  trafficAllocationSeed: 123,
  seed: 456,
  status: 'ACTIVE',
  killed: false,
  defaultTreatment: 'off',
  changeNumber: 1,
  algo: 2, // sent by the API, but not part of IDefinition
  configurations: {},
  sets: [],
  impressionsDisabled: false,
  prerequisites: null,
  conditions: [{
    conditionType: 'ROLLOUT',
    matcherGroup: { combiner: 'AND', matchers: [matcher()] },
    partitions: [{ treatment: 'on', size: 100 }, { treatment: 'off', size: 0 }],
    label: 'default rule'
  }],
  ...overrides
});

describe('compactDefinition', () => {

  test('omits default and empty values', () => {
    const def = definition({
      conditions: [{
        conditionType: 'WHITELIST',
        matcherGroup: { combiner: 'AND', matchers: [matcher({ matcherType: 'WHITELIST', keySelector: null, whitelistMatcherData: { whitelist: ['a'] } })] },
        partitions: [{ treatment: 'on', size: 100 }, { treatment: 'off', size: 0 }],
        label: 'whitelisted'
      }, ...definition().conditions]
    });

    expect(compactDefinition(def)).toEqual({
      trafficTypeName: 'user',
      name: 'flag',
      seed: 456,
      defaultTreatment: 'off',
      changeNumber: 1,
      conditions: [{
        conditionType: 'WHITELIST',
        matcherGroup: { combiner: 'AND', matchers: [{ matcherType: 'WHITELIST', whitelistMatcherData: { whitelist: ['a'] } }] },
        partitions: [{ treatment: 'on', size: 100 }], // size 0 partition omitted
        label: 'whitelisted'
      }, {
        conditionType: 'ROLLOUT',
        matcherGroup: { combiner: 'AND', matchers: [{ keySelector: { trafficType: 'user' }, matcherType: 'ALL_KEYS' }] },
        partitions: [{ treatment: 'on', size: 100 }, { treatment: 'off', size: 0 }], // kept: used by the SDK manager to list treatments
        label: 'default rule'
      }]
    });
  });

  test('keeps non-default values', () => {
    const def = definition({
      trafficAllocation: 50,
      status: 'ARCHIVED',
      killed: true,
      impressionsDisabled: true,
      configurations: { on: '{"a":1}' },
      sets: ['set_a'],
      prerequisites: [{ n: 'other', ts: ['on'] }],
      conditions: [{
        conditionType: 'ROLLOUT',
        matcherGroup: { combiner: 'AND', matchers: [matcher({ matcherType: 'EQUAL_TO', negate: true, keySelector: { trafficType: 'user', attribute: 'age' }, unaryNumericMatcherData: { dataType: 'NUMBER', value: 3 } })] },
        partitions: [{ treatment: 'on', size: 50 }, { treatment: 'off', size: 50 }],
        label: 'rule'
      }]
    });

    const compacted: any = compactDefinition(def);
    expect(compacted.trafficAllocation).toBe(50);
    expect(compacted.trafficAllocationSeed).toBe(123);
    expect(compacted.status).toBe('ARCHIVED');
    expect(compacted.killed).toBe(true);
    expect(compacted.impressionsDisabled).toBe(true);
    expect(compacted.configurations).toEqual({ on: '{"a":1}' });
    expect(compacted.sets).toEqual(['set_a']);
    expect(compacted.prerequisites).toEqual([{ n: 'other', ts: ['on'] }]);
    expect(compacted.algo).toBeUndefined();
    expect(compacted.conditions[0].matcherGroup.matchers[0]).toEqual({ matcherType: 'EQUAL_TO', negate: true, keySelector: { trafficType: 'user', attribute: 'age' }, unaryNumericMatcherData: { dataType: 'NUMBER', value: 3 } });
  });

  test('does not mutate the input', () => {
    const def = definition();
    const copy = JSON.parse(JSON.stringify(def));
    compactDefinition(def);
    expect(def).toEqual(copy);
  });

  test('expandDefinition restores `killed`, which is required and returned as is by the SDK manager', () => {
    expect(expandDefinition(compactDefinition(definition())).killed).toBe(false);
    expect(expandDefinition(compactDefinition(definition({ killed: true }))).killed).toBe(true);
  });

  test('compactRBSegment omits default and empty values', () => {
    const rbSegment: IRBSegment = {
      name: 'rbs', changeNumber: 1, status: 'ACTIVE', excluded: { keys: ['k'], segments: [] },
      conditions: [{ matcherGroup: { combiner: 'AND', matchers: [matcher({ matcherType: 'IN_SEGMENT', userDefinedSegmentMatcherData: { segmentName: 'employees' } })] } }]
    };
    expect(compactRBSegment(rbSegment)).toEqual({
      name: 'rbs', changeNumber: 1, excluded: { keys: ['k'], segments: [] },
      conditions: [{ matcherGroup: { combiner: 'AND', matchers: [{ keySelector: { trafficType: 'user' }, matcherType: 'IN_SEGMENT', userDefinedSegmentMatcherData: { segmentName: 'employees' } }] } }]
    });
  });
});

// Edge cases not covered by the splitChanges mock
const edgeCaseDefinitions: IDefinition[] = [
  definition({ name: 'killed_with_configs', killed: true, defaultTreatment: 'off', configurations: { off: '{"k":true}', on: '{"k":false}' } }),
  definition({ name: 'archived', status: 'ARCHIVED' }),
  definition({ name: 'partial_traffic', trafficAllocation: 30, trafficAllocationSeed: -987 }),
  definition({ name: 'impressions_disabled', impressionsDisabled: true, sets: ['set_a', 'set_b'] }),
  definition({ name: 'with_prerequisites', prerequisites: [{ n: 'archived', ts: ['on'] }] }),
  definition({
    name: 'zero_partition_first_and_negate',
    conditions: [{
      conditionType: 'ROLLOUT',
      matcherGroup: { combiner: 'AND', matchers: [matcher({ matcherType: 'IN_SEGMENT', negate: true, userDefinedSegmentMatcherData: { segmentName: 'employees' } })] },
      partitions: [{ treatment: 'off', size: 0 }, { treatment: 'on', size: 100 }],
      label: 'not employees'
    }, {
      conditionType: 'ROLLOUT',
      matcherGroup: { combiner: 'AND', matchers: [matcher()] },
      partitions: [{ treatment: 'on', size: 0 }, { treatment: 'off', size: 40 }, { treatment: 'v3', size: 0 }, { treatment: 'v4', size: 60 }],
      label: 'default rule'
    }]
  }),
  definition({
    name: 'only_whitelist_conditions',
    conditions: [{
      conditionType: 'WHITELIST',
      matcherGroup: { combiner: 'AND', matchers: [matcher({ matcherType: 'WHITELIST', keySelector: null, whitelistMatcherData: { whitelist: ['key_1'] } })] },
      partitions: [{ treatment: 'on', size: 100 }, { treatment: 'off', size: 0 }],
      label: 'whitelisted'
    }]
  }),
  definition({
    name: 'attribute_matchers',
    conditions: [{
      conditionType: 'ROLLOUT',
      matcherGroup: {
        combiner: 'AND', matchers: [
          matcher({ matcherType: 'GREATER_THAN_OR_EQUAL_TO_SEMVER', keySelector: { trafficType: 'user', attribute: 'version' }, stringMatcherData: '2.1.0' }),
          matcher({ matcherType: 'CONTAINS_ANY_OF_SET', keySelector: { trafficType: 'user', attribute: 'tags' }, whitelistMatcherData: { whitelist: ['beta', 'vip'] } }),
          matcher({ matcherType: 'STARTS_WITH', keySelector: { trafficType: 'user', attribute: 'email' }, whitelistMatcherData: { whitelist: ['admin'] } }),
          matcher({ matcherType: 'EQUAL_TO_BOOLEAN', keySelector: { trafficType: 'user', attribute: 'flag' }, booleanMatcherData: true }),
        ]
      },
      partitions: [{ treatment: 'on', size: 100 }, { treatment: 'off', size: 0 }],
      label: 'attributes'
    }, ...definition().conditions]
  }),
  definition({
    name: 'in_rule_based_segment',
    conditions: [{
      conditionType: 'ROLLOUT',
      matcherGroup: { combiner: 'AND', matchers: [matcher({ matcherType: 'IN_RULE_BASED_SEGMENT', userDefinedSegmentMatcherData: { segmentName: 'rbs_employees' } })] },
      partitions: [{ treatment: 'on', size: 100 }, { treatment: 'off', size: 0 }],
      label: 'in rbs'
    }, definition().conditions[0]]
  }),
];

const rbSegments: IRBSegment[] = [{
  name: 'rbs_employees', changeNumber: 1, status: 'ACTIVE', excluded: { keys: ['key_2'], segments: [] },
  conditions: [{ matcherGroup: { combiner: 'AND', matchers: [matcher({ matcherType: 'IN_SEGMENT', userDefinedSegmentMatcherData: { segmentName: 'employees' } })] } }]
}];

// @ts-expect-error
const definitions: IDefinition[] = splitChangesMock.ff.d.concat(edgeCaseDefinitions);
const keys = ['key_1', 'key_2', 'some_key', 'tia@split.io', 'user_0001', 'user_9999', { matchingKey: 'some_key', bucketingKey: 'bucket_7' }];
const attributesList: Array<SplitIO.Attributes | undefined> = [
  undefined,
  { age: 30, agent: 'chrome', attr: 25, attr2: 'value', account: 'split', group: 'admins', version: '2.3.0', tags: ['vip'], email: 'admin@x.io', flag: true },
  { age: 99, attr: 0, version: '1.0.0', tags: ['other'], email: 'user@x.io', flag: false },
];

const sdkReadinessManagerMock = {
  readinessManager: { isReady: () => true, isReadyFromCache: () => true, isDestroyed: () => false },
  sdkStatus: {}
} as unknown as ISdkReadinessManager;

/**
 * What the SDK client uses from an evaluation (see `sdkClient/client.ts`): the evaluated `definition` itself is
 * not exposed, only its `changeNumber` and whether impressions are disabled (checked as truthy by the impressions tracker).
 */
function observable({ treatment, label, config, definition }: IEvaluation) {
  return { treatment, label, config, changeNumber: definition && definition.changeNumber, impressionsDisabled: !!(definition && definition.impressionsDisabled) };
}

async function populate(storage: IStorageSync) {
  if (storage.validateCache) await storage.validateCache();
  storage.definitions.update(definitions, [], 100);
  storage.rbSegments.update(rbSegments, [], 100);
  storage.segments.resetSegments({ k: [{ n: 'employees' }, { n: 'splitters' }] });
  return storage;
}

describe.each<[string, SplitIO.InLocalStorageOptions]>([
  ['localStorage', { prefix: 'compact_parity' }],
  ['storage wrapper', { prefix: 'compact_parity_wrapper', wrapper: createMemoryStorage() }],
])('Compacted definitions parity (%s)', (_, options) => {
  const params = { settings: fullSettings } as IStorageFactoryParams;

  test('evaluations and manager views are the same as with uncompacted definitions in memory', async () => {
    const expected = await populate(InMemoryStorageCSFactory(params));
    const actual = await populate(InLocalStorage(options)(params));

    // Definitions are persisted compacted: read the raw values from localStorage, or from the blob saved by the wrapper
    const keyBuilder = new KeyBuilderCS(validatePrefix(options.prefix), 'some_key');
    let readPersisted = (key: string) => localStorage.getItem(key);
    if (options.wrapper) {
      await actual.save!();
      const blob = JSON.parse((await options.wrapper.getItem(validatePrefix(options.prefix)))!);
      readPersisted = (key: string) => blob[key];
    }
    definitions.forEach(def => {
      expect(readPersisted(keyBuilder.buildDefinitionKey(def.name))).toBe(JSON.stringify(compactDefinition(def)));
      expect(JSON.stringify(compactDefinition(def)).length).toBeLessThan(JSON.stringify(def).length);
    });
    rbSegments.forEach(rbSegment => {
      expect(readPersisted(keyBuilder.buildRBSegmentKey(rbSegment.name))).toBe(JSON.stringify(compactRBSegment(rbSegment)));
    });

    let evaluations = 0;
    definitions.forEach(def => {
      keys.forEach(key => {
        attributesList.forEach(attributes => {
          expect(observable(evaluateFeature(loggerMock, key, def.name, attributes, actual) as IEvaluation))
            .toEqual(observable(evaluateFeature(loggerMock, key, def.name, attributes, expected) as IEvaluation));
          evaluations++;
        });
      });
    });
    expect(evaluations).toBe(definitions.length * keys.length * attributesList.length);

    const expectedManager = sdkManagerFactory({ mode: 'standalone', log: loggerMock }, expected.definitions, sdkReadinessManagerMock);
    const actualManager = sdkManagerFactory({ mode: 'standalone', log: loggerMock }, actual.definitions, sdkReadinessManagerMock);
    const byName = (a: SplitIO.SplitView, b: SplitIO.SplitView) => a.name < b.name ? -1 : 1;
    expect(actualManager.splits().sort(byName)).toEqual(expectedManager.splits().sort(byName));
    expect(actualManager.names().sort()).toEqual(expectedManager.names().sort());

    // Flag sets and segment usage are unaffected
    expect(actual.definitions.getNamesBySets(['set_a', 'set_b'])).toEqual(expected.definitions.getNamesBySets(['set_a', 'set_b']));
    expect(actual.definitions.usesSegments()).toBe(expected.definitions.usesSegments());
  });
});
