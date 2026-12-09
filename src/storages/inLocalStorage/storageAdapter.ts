import { ILogger } from '../../logger/types';
import SplitIO from '../../../types/splitio';
import { LOG_PREFIX } from './constants';
import { StorageAdapter } from '../types';


/**
 * @param lastUpdatedKey - key of the `lastUpdated` timestamp. Changes to it alone only mark the cache as dirty if the persisted value is older than `lastUpdatedMaxAge`.
 * @param lastUpdatedMaxAge - max age in millis of the persisted `lastUpdated` timestamp.
 */
export function storageAdapter(log: ILogger, prefix: string, wrapper: SplitIO.StorageWrapper, lastUpdatedKey?: string, lastUpdatedMaxAge = 0): Required<StorageAdapter> {
  let keys: string[] = [];
  let cache: Record<string, string> = {};

  // `true` if the cache has changes not yet persisted. Avoids stringifying and writing the whole cache when nothing changed.
  let isDirty = false;
  let persistedLastUpdated: string | undefined;

  let loadPromise: Promise<void> | undefined;
  let savePromise = Promise.resolve();

  return {
    load() {
      return loadPromise || (loadPromise = Promise.resolve().then(() => {
        return wrapper.getItem(prefix);
      }).then((storedCache) => {
        cache = JSON.parse(storedCache || '{}');
        keys = Object.keys(cache);
        if (lastUpdatedKey) persistedLastUpdated = cache[lastUpdatedKey];
      }).catch((e) => {
        log.error(LOG_PREFIX + 'Error calling wrapper `getItem` method: ' + e);
      }));
    },

    save() {
      return savePromise = savePromise.then(() => {
        // Checked when the queued save runs, so consecutive calls write at most once
        if (!isDirty) return;
        isDirty = false;
        const lastUpdated = lastUpdatedKey && cache[lastUpdatedKey];
        return Promise.resolve(wrapper.setItem(prefix, JSON.stringify(cache))).then(() => {
          if (lastUpdatedKey) persistedLastUpdated = lastUpdated as string;
        });
      }).catch((e) => {
        isDirty = true; // retry on next save
        log.error(LOG_PREFIX + 'Error calling wrapper `setItem` method: ' + e);
      });
    },

    whenSaved() {
      return savePromise;
    },

    get length() {
      return keys.length;
    },

    getItem(key: string) {
      return cache[key] || null;
    },

    key(index: number) {
      return keys[index] || null;
    },

    removeItem(key: string) {
      const index = keys.indexOf(key);
      if (index === -1) return;
      keys.splice(index, 1);
      delete cache[key];
      isDirty = true;
    },

    setItem(key: string, value: string) {
      if (cache[key] === value) return;
      if (keys.indexOf(key) === -1) keys.push(key);
      cache[key] = value;
      // `lastUpdated` changes on every sync. Only persist it if the stored value is too old, so cache expiration keeps working
      if (key !== lastUpdatedKey || !(parseInt(value, 10) - parseInt(persistedLastUpdated as string, 10) < lastUpdatedMaxAge)) isDirty = true;
    }
  };
}
