import { EventEmitter } from '../../../utils/MinEvents';
import { fullSettings, fullSettingsServerSide } from '../../../utils/settingsValidation/__tests__/settings.mocks';
import { syncTaskFactory } from '../../__tests__/syncTask.mock';

// Test target
import { pushManagerFactory } from '../pushManager';
import { IPushManager } from '../types';
import { PUSH_RETRYABLE_ERROR, PUSH_SUBSYSTEM_DOWN } from '../constants';

const paramsMock = {
  platform: {
    getEventSource: jest.fn(() => { return () => { }; }),
    EventEmitter
  },
  settings: fullSettings,
  storage: {},
  readiness: {}
};

test('pushManagerFactory returns undefined if EventSource is not available', () => {
  const params = {
    ...paramsMock,
    platform: {
      getEventSource: () => undefined,
      EventEmitter
    }
  }; // @ts-ignore
  const pushManagerCS = pushManagerFactory(params, {}); // @ts-ignore
  const pushManagerSS = pushManagerFactory(params, {});

  expect(pushManagerCS).toBe(undefined);
  expect(pushManagerSS).toBe(undefined);
});

describe('pushManager in client-side', () => {

  test('does not connect to streaming if it is stopped immediately after being started', async () => {
    const fetchAuthMock = jest.fn();

    const pushManager = pushManagerFactory({ // @ts-ignore
      ...paramsMock, serviceApi: { fetchAuth: fetchAuthMock }
    }, {}) as IPushManager;

    pushManager.start();
    pushManager.start();
    pushManager.stop();
    pushManager.stop();
    pushManager.start();
    pushManager.stop();

    await new Promise(res => setTimeout(res));
    expect(fetchAuthMock).not.toBeCalled();
  });

  test('re-authenticates asynchronously when it is resumed and when new users are added', async () => {
    const fetchAuthMock = jest.fn(() => Promise.reject({ message: 'error' }));

    const pushManager = pushManagerFactory({ // @ts-ignore
      ...paramsMock, serviceApi: { fetchAuth: fetchAuthMock }, settings: {
        ...fullSettings,
        scheduler: {
          ...fullSettings.scheduler,
          pushRetryBackoffBase: 10 // high authentication backoff
        }
      }
    }, {}) as IPushManager;

    // calling start again has no effect (authenticates asynchronously only once)
    expect(pushManager.isRunning()).toBe(false);
    pushManager.start();
    pushManager.stop();
    pushManager.start();
    pushManager.start();
    expect(pushManager.isRunning()).toBe(true);

    // authenticates asynchronously, only once for both users
    const mySegmentsSyncTask = syncTaskFactory();
    pushManager.add('user2', mySegmentsSyncTask);
    expect(fetchAuthMock).toHaveBeenCalledTimes(0);
    await new Promise(res => setTimeout(res));
    expect(fetchAuthMock).toHaveBeenLastCalledWith([fullSettings.core.key, 'user2']);

    // re-authenticates asynchronously due to new users
    pushManager.add('user3', mySegmentsSyncTask);
    pushManager.add('user4', mySegmentsSyncTask);
    expect(fetchAuthMock).toHaveBeenCalledTimes(1);
    await new Promise(res => setTimeout(res));
    expect(fetchAuthMock).toHaveBeenLastCalledWith([fullSettings.core.key, 'user2', 'user3', 'user4']);

    // pausing
    expect(pushManager.isRunning()).toBe(true);
    pushManager.stop();
    expect(pushManager.isRunning()).toBe(false);
    pushManager.stop();
    await new Promise(res => setTimeout(res));
    expect(fetchAuthMock).toHaveBeenCalledTimes(2);

    // re-authenticates asynchronously when resuming
    pushManager.start();
    pushManager.start();
    expect(fetchAuthMock).toHaveBeenCalledTimes(2);
    await new Promise(res => setTimeout(res));
    expect(fetchAuthMock).toHaveBeenLastCalledWith(['user2', 'user3', 'user4', fullSettings.core.key]);
    expect(fetchAuthMock).toHaveBeenCalledTimes(3);

    // doesn't re-authenticate if a user is removed
    pushManager.remove('user3');
    expect(fetchAuthMock).toHaveBeenCalledTimes(3);
    await new Promise(res => setTimeout(res));
    expect(fetchAuthMock).toHaveBeenCalledTimes(3);

    // re-authenticates asynchronously when resuming, considering the updated list of users
    pushManager.stop();
    pushManager.start();
    pushManager.stop();
    pushManager.start();
    await new Promise(res => setTimeout(res));
    expect(fetchAuthMock).toHaveBeenLastCalledWith(['user2', 'user4', fullSettings.core.key]);
    expect(fetchAuthMock).toHaveBeenCalledTimes(4);
    pushManager.stop();
  });

  test('pause/resume: defers start while paused, and reconnects on resume', async () => {
    const fetchAuthMock = jest.fn(() => Promise.reject({ message: 'error' }));

    const pushManager = pushManagerFactory({ // @ts-ignore
      ...paramsMock, serviceApi: { fetchAuth: fetchAuthMock }, settings: {
        ...fullSettings,
        scheduler: { ...fullSettings.scheduler, pushRetryBackoffBase: 10 } // high authentication backoff
      }
    }, {}) as IPushManager;

    // paused before being started (e.g., app instantiated in background): start is deferred
    pushManager.pause();
    pushManager.start();
    expect(pushManager.isRunning()).toBe(false);
    await new Promise(res => setTimeout(res));
    expect(fetchAuthMock).not.toBeCalled();

    // a new client added while paused doesn't trigger authentication
    const mySegmentsSyncTask = syncTaskFactory();
    pushManager.add('user2', mySegmentsSyncTask);
    await new Promise(res => setTimeout(res));
    expect(fetchAuthMock).not.toBeCalled();

    // resume connects, only once, including all user keys
    pushManager.resume();
    pushManager.resume();
    pushManager.start();
    expect(pushManager.isRunning()).toBe(true);
    await new Promise(res => setTimeout(res));
    expect(fetchAuthMock).toHaveBeenCalledTimes(1);
    expect(fetchAuthMock).toHaveBeenLastCalledWith(['user2', fullSettings.core.key]);

    // pause disconnects, and calling it again or calling start has no effect
    pushManager.pause();
    pushManager.pause();
    pushManager.start();
    expect(pushManager.isRunning()).toBe(false);
    await new Promise(res => setTimeout(res));
    expect(fetchAuthMock).toHaveBeenCalledTimes(1);

    // resume reconnects
    pushManager.resume();
    expect(pushManager.isRunning()).toBe(true);
    await new Promise(res => setTimeout(res));
    expect(fetchAuthMock).toHaveBeenCalledTimes(2);
    expect(fetchAuthMock).toHaveBeenLastCalledWith(['user2', fullSettings.core.key]);

    // pausing and resuming synchronously reconnects only once
    pushManager.pause();
    pushManager.resume();
    pushManager.pause();
    pushManager.resume();
    await new Promise(res => setTimeout(res));
    expect(fetchAuthMock).toHaveBeenCalledTimes(3);

    // stop while paused (e.g., SDK destroyed in background): resume has no effect
    pushManager.pause();
    pushManager.stop();
    pushManager.resume();
    expect(pushManager.isRunning()).toBe(false);
    await new Promise(res => setTimeout(res));
    expect(fetchAuthMock).toHaveBeenCalledTimes(3);
  });

  test('pause/resume: resume has no effect if not paused or not started', async () => {
    const fetchAuthMock = jest.fn();

    const pushManager = pushManagerFactory({ // @ts-ignore
      ...paramsMock, serviceApi: { fetchAuth: fetchAuthMock }
    }, {}) as IPushManager;

    pushManager.resume();
    pushManager.pause();
    pushManager.resume(); // not started
    pushManager.pause();
    pushManager.pause();
    pushManager.stop();
    pushManager.resume(); // stopped
    expect(pushManager.isRunning()).toBe(false);
    await new Promise(res => setTimeout(res));
    expect(fetchAuthMock).not.toBeCalled();
  });

  test('ignores retryable errors after being paused or stopped, to not fallback to polling', async () => {
    const fetchAuthMock = jest.fn(() => new Promise(() => { })); // never resolves

    const pushManager = pushManagerFactory({ // @ts-ignore
      ...paramsMock, serviceApi: { fetchAuth: fetchAuthMock }
    }, {}) as IPushManager;
    const onPushSubsystemDown = jest.fn();
    pushManager.on(PUSH_SUBSYSTEM_DOWN, onPushSubsystemDown);

    pushManager.start();
    await new Promise(res => setTimeout(res));

    // e.g., SSE error event emitted by an EventSource polyfill after the connection is closed
    pushManager.pause();
    pushManager.emit(PUSH_RETRYABLE_ERROR);
    pushManager.resume();
    pushManager.stop();
    pushManager.emit(PUSH_RETRYABLE_ERROR);
    expect(onPushSubsystemDown).not.toBeCalled();

    // while connected, retryable errors fallback to polling
    pushManager.start();
    pushManager.emit(PUSH_RETRYABLE_ERROR);
    expect(onPushSubsystemDown).toBeCalledTimes(1);
    pushManager.stop();
  });
});

describe('pushManager in server-side', () => {

  test('does not connect to streaming if it is stopped immediately after being started', async () => {
    const fetchAuthMock = jest.fn();

    const pushManager = pushManagerFactory({ // @ts-ignore
      ...paramsMock, serviceApi: { fetchAuth: fetchAuthMock }, settings: fullSettingsServerSide
    }, {}) as IPushManager;

    pushManager.start();
    pushManager.start();
    pushManager.stop();
    pushManager.stop();
    pushManager.start();
    pushManager.stop();

    await new Promise(res => setTimeout(res));
    expect(fetchAuthMock).not.toBeCalled();
  });

  test('re-authenticates asynchronously when it is resumed', async () => {
    const fetchAuthMock = jest.fn(() => Promise.reject({ message: 'error' }));

    const pushManager = pushManagerFactory({ // @ts-ignore
      ...paramsMock, serviceApi: { fetchAuth: fetchAuthMock }, settings: {
        ...fullSettingsServerSide,
        scheduler: {
          ...fullSettingsServerSide.scheduler,
          pushRetryBackoffBase: 10 // high authentication backoff
        }
      }
    }, {}) as IPushManager;

    // calling start again has no effect (authenticates asynchronously only once)
    expect(pushManager.isRunning()).toBe(false);
    pushManager.start();
    pushManager.start();
    expect(pushManager.isRunning()).toBe(true);
    // stopping & starting synchronously authenticates only once
    pushManager.stop();
    pushManager.start();
    pushManager.pause();
    pushManager.resume();
    expect(fetchAuthMock).toHaveBeenCalledTimes(0);
    await new Promise(res => setTimeout(res));
    expect(fetchAuthMock).toHaveBeenLastCalledWith(undefined);

    // pausing
    expect(pushManager.isRunning()).toBe(true);
    pushManager.stop();
    pushManager.stop();
    expect(pushManager.isRunning()).toBe(false);
    await new Promise(res => setTimeout(res));
    expect(fetchAuthMock).toHaveBeenCalledTimes(1);

    // re-authenticates asynchronously when resuming
    pushManager.start();
    pushManager.start();
    expect(fetchAuthMock).toHaveBeenCalledTimes(1);
    await new Promise(res => setTimeout(res));
    expect(fetchAuthMock).toHaveBeenCalledTimes(2);

    // re-authenticates asynchronously when stopping/resuming
    pushManager.stop();
    pushManager.stop();
    pushManager.start();
    pushManager.start();
    expect(fetchAuthMock).toHaveBeenCalledTimes(2);
    await new Promise(res => setTimeout(res));
    expect(fetchAuthMock).toHaveBeenCalledTimes(3);
    pushManager.stop();
  });

  test('pause/resume: defers start while paused, and reconnects on resume', async () => {
    const fetchAuthMock = jest.fn(() => Promise.reject({ message: 'error' }));

    const pushManager = pushManagerFactory({ // @ts-ignore
      ...paramsMock, serviceApi: { fetchAuth: fetchAuthMock }, settings: {
        ...fullSettingsServerSide,
        scheduler: { ...fullSettingsServerSide.scheduler, pushRetryBackoffBase: 10 } // high authentication backoff
      }
    }, {}) as IPushManager;

    pushManager.pause();
    pushManager.start();
    expect(pushManager.isRunning()).toBe(false);
    await new Promise(res => setTimeout(res));
    expect(fetchAuthMock).not.toBeCalled();

    pushManager.resume();
    expect(pushManager.isRunning()).toBe(true);
    await new Promise(res => setTimeout(res));
    expect(fetchAuthMock).toHaveBeenCalledTimes(1);
    expect(fetchAuthMock).toHaveBeenLastCalledWith(undefined);

    // resume has no effect after stop
    pushManager.pause();
    pushManager.stop();
    pushManager.resume();
    expect(pushManager.isRunning()).toBe(false);
    await new Promise(res => setTimeout(res));
    expect(fetchAuthMock).toHaveBeenCalledTimes(1);
  });

});
