import { IDefinitionCondition } from '../dtos/types';
import { findIndex } from '../utils/lang';

/**
 * Index of the condition from which the SDK manager collects the list of treatments of a definition, or -1 if there are no conditions.
 *
 * Rollout conditions are supposed to have the entire partitions list, so it is the first 'ROLLOUT' condition. Localstorage mode
 * could fall into a no rollout conditions state, so it is the first condition in that case.
 *
 * Also used by the InLocalStorage compaction (`storages/inLocalStorage/compact.ts`) to keep the partitions of this condition as is.
 */
export function treatmentsConditionIndex(conditions: IDefinitionCondition[]): number {
  if (!conditions || !conditions.length) return -1;
  const index = findIndex(conditions, condition => condition.conditionType === 'ROLLOUT');
  return index === -1 ? 0 : index;
}
