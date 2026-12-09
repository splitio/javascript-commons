import { storageAdapter } from '../storageAdapter';
import { loggerMock } from '../../../logger/__tests__/sdkLogger.mock';


const syncWrapper = {
  getItem: jest.fn(() => JSON.stringify({ key1: 'value1' })),
  setItem: jest.fn(),
  removeItem: jest.fn(),
};

const asyncWrapper = {
  getItem: jest.fn(() => Promise.resolve(JSON.stringify({ key1: 'value1' }))),
  setItem: jest.fn(() => Promise.resolve()),
  removeItem: jest.fn(() => Promise.resolve()),
};

test.each([
  [syncWrapper],
  [asyncWrapper],
])('storageAdapter', async (wrapper) => {

  const storage = storageAdapter(loggerMock, 'prefix', wrapper);

  expect(storage.length).toBe(0);

  // Load cache from storage wrapper
  await storage.load();

  expect(wrapper.getItem).toHaveBeenCalledWith('prefix');
  expect(storage.length).toBe(1);
  expect(storage.key(0)).toBe('key1');
  expect(storage.getItem('key1')).toBe('value1');

  // Set item
  storage.setItem('key2', 'value2');
  expect(storage.getItem('key2')).toBe('value2');
  expect(storage.length).toBe(2);

  // Remove item
  storage.removeItem('key1');
  expect(storage.getItem('key1')).toBe(null);
  expect(storage.length).toBe(1);

  // Until `save` is called, changes should not be saved/persisted
  await storage.whenSaved();
  expect(wrapper.setItem).not.toHaveBeenCalled();

  storage.setItem('.till', '1');
  expect(storage.length).toBe(2);
  expect(storage.key(0)).toBe('key2');
  expect(storage.key(1)).toBe('.till');

  // When `save` is called, changes should be saved/persisted immediately
  storage.save();
  await storage.whenSaved();
  expect(wrapper.setItem).toHaveBeenCalledWith('prefix', JSON.stringify({ key2: 'value2', '.till': '1' }));

  expect(wrapper.setItem).toHaveBeenCalledTimes(1);

  await storage.whenSaved();
  expect(wrapper.setItem).toHaveBeenCalledTimes(1);
});

describe('storageAdapter skips no-op saves', () => {
  const LAST_UPDATED_KEY = 'prefix.splits.lastUpdated';
  const MAX_AGE = 1000;

  function createWrapper(stored: Record<string, string> = {}) {
    return {
      getItem: jest.fn(() => JSON.stringify(stored)),
      setItem: jest.fn(),
      removeItem: jest.fn(),
    };
  }

  test('does not write if nothing changed', async () => {
    const wrapper = createWrapper({ key1: 'value1' });
    const storage = storageAdapter(loggerMock, 'prefix', wrapper, LAST_UPDATED_KEY, MAX_AGE);
    await storage.load();

    storage.save();
    storage.setItem('key1', 'value1'); // same value
    storage.removeItem('missing');
    storage.save();
    await storage.whenSaved();
    expect(wrapper.setItem).not.toHaveBeenCalled();

    // Queued saves write once
    storage.setItem('key1', 'value2');
    storage.save();
    storage.save();
    await storage.whenSaved();
    expect(wrapper.setItem).toHaveBeenCalledTimes(1);

    storage.removeItem('key1');
    storage.save();
    await storage.whenSaved();
    expect(wrapper.setItem).toHaveBeenCalledTimes(2);
    expect(wrapper.setItem).toHaveBeenLastCalledWith('prefix', '{}');
  });

  test('throttles writes of `lastUpdated` alone', async () => {
    const wrapper = createWrapper({ [LAST_UPDATED_KEY]: '10000' });
    const storage = storageAdapter(loggerMock, 'prefix', wrapper, LAST_UPDATED_KEY, MAX_AGE);
    await storage.load();

    storage.setItem(LAST_UPDATED_KEY, '10999'); // persisted value is not old enough
    storage.save();
    await storage.whenSaved();
    expect(wrapper.setItem).not.toHaveBeenCalled();

    storage.setItem(LAST_UPDATED_KEY, '11000'); // persisted value is old enough
    storage.save();
    await storage.whenSaved();
    expect(wrapper.setItem).toHaveBeenCalledWith('prefix', JSON.stringify({ [LAST_UPDATED_KEY]: '11000' }));

    storage.setItem(LAST_UPDATED_KEY, '11500'); // relative to the new persisted value
    storage.save();
    await storage.whenSaved();
    expect(wrapper.setItem).toHaveBeenCalledTimes(1);

    // Other changes persist `lastUpdated` too
    storage.setItem('key1', 'value1');
    storage.save();
    await storage.whenSaved();
    expect(wrapper.setItem).toHaveBeenLastCalledWith('prefix', JSON.stringify({ [LAST_UPDATED_KEY]: '11500', key1: 'value1' }));
  });

  test('retries on next save if write fails', async () => {
    const wrapper = createWrapper();
    wrapper.setItem.mockImplementationOnce(() => { throw new Error('quota'); });
    const storage = storageAdapter(loggerMock, 'prefix', wrapper);
    await storage.load();

    storage.setItem('key1', 'value1');
    storage.save();
    await storage.whenSaved();
    storage.save();
    await storage.whenSaved();
    expect(wrapper.setItem).toHaveBeenCalledTimes(2);
  });
});
