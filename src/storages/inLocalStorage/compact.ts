import { IDefinition, IDefinitionCondition, IDefinitionMatcher, IRBSegment } from '../../dtos/types';
import { objectAssign } from '../../utils/lang/objectAssign';

/**
 * Compaction of definitions and rule-based segments persisted by InLocalStorage, to reduce the size of the cache and
 * the cost of parsing it on page load (FME-22845).
 *
 * Fields with default or empty values are omitted on write, since all their readers (evaluator, SDK manager, flag sets
 * and counters) handle them as absent. The only exception is `killed`, a required field returned as is by the SDK manager,
 * which is restored on read by `expandDefinition`.
 */

const MATCHER_DATA_KEYS: Array<keyof IDefinitionMatcher> = [
  'userDefinedSegmentMatcherData',
  'userDefinedLargeSegmentMatcherData',
  'whitelistMatcherData',
  'unaryNumericMatcherData',
  'betweenMatcherData',
  'dependencyMatcherData',
  'booleanMatcherData',
  'stringMatcherData',
  'betweenStringMatcherData'
];

function compactMatcher(matcher: IDefinitionMatcher): IDefinitionMatcher {
  const result: any = {};
  Object.keys(matcher).forEach(key => {
    const value = (matcher as any)[key];
    if (value === null && MATCHER_DATA_KEYS.indexOf(key as keyof IDefinitionMatcher) !== -1) return;
    if (key === 'negate' && value === false) return;
    if (key === 'keySelector') {
      if (value == null) return;
      if (value.attribute == null) {
        result.keySelector = { trafficType: value.trafficType };
        return;
      }
    }
    result[key] = value;
  });
  return result;
}

/**
 * Index of the condition from which the SDK manager collects the list of treatments: the first 'ROLLOUT' condition,
 * or the first condition if there is none. Its partitions are kept as is, including the ones with size 0.
 */
function treatmentsConditionIndex(conditions: IDefinitionCondition[]) {
  for (let i = 0; i < conditions.length; i++) {
    if (conditions[i].conditionType === 'ROLLOUT') return i;
  }
  return 0;
}

function compactConditions(conditions: IDefinitionCondition[]): IDefinitionCondition[] {
  const keepPartitionsIndex = treatmentsConditionIndex(conditions);

  return conditions.map((condition, index) => {
    const result = objectAssign({}, condition, {
      matcherGroup: objectAssign({}, condition.matcherGroup, {
        matchers: condition.matcherGroup.matchers.map(compactMatcher)
      })
    });
    // Partitions with size 0 are never selected by the bucketing
    if (condition.partitions && index !== keepPartitionsIndex) {
      result.partitions = condition.partitions.filter(partition => partition.size !== 0);
    }
    return result;
  });
}

function isEmptyObject(obj: object) {
  return Object.keys(obj).length === 0;
}

export function compactDefinition(definition: IDefinition): IDefinition {
  const result: any = objectAssign({}, definition);

  if (result.trafficAllocation === 100) {
    delete result.trafficAllocation;
    delete result.trafficAllocationSeed; // only used when trafficAllocation < 100
  }
  if (result.status === 'ACTIVE') delete result.status;
  if (result.killed === false) delete result.killed;
  if (result.impressionsDisabled === false) delete result.impressionsDisabled;
  if (result.prerequisites == null || result.prerequisites.length === 0) delete result.prerequisites;
  if (result.configurations == null || isEmptyObject(result.configurations)) delete result.configurations;
  if (result.sets == null || result.sets.length === 0) delete result.sets;
  delete result.algo; // not part of IDefinition, and not used by the evaluator

  if (result.conditions) result.conditions = compactConditions(result.conditions);

  return result;
}

export function expandDefinition(definition: IDefinition): IDefinition {
  if (definition.killed === undefined) definition.killed = false;
  return definition;
}

export function compactRBSegment(rbSegment: IRBSegment): IRBSegment {
  const result: any = objectAssign({}, rbSegment);
  if (result.status === 'ACTIVE') delete result.status;
  if (result.conditions) result.conditions = compactConditions(result.conditions);
  return result;
}
