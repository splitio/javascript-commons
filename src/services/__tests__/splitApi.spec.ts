// @ts-nocheck
import { splitApiFactory } from '../splitApi';
import { ISettings } from '../../types';
import { settingsServiceApi } from '../../utils/settingsValidation/__tests__/settings.mocks';
import { makeJwtCredential } from '../../__tests__/testUtils/jwt';

const settingsWithRuntime = { ...settingsServiceApi, runtime: { ip: 'ip', hostname: 'hostname' } } as ISettings;
const settingsWithSets = { ...settingsServiceApi, validateFilters: true, sync: { __splitFiltersValidation: { queryString: '&testFlagQueryString' }, flagSpecVersion: '1.1' } } as ISettings;

const telemetryTrackerMock = { trackHttp: jest.fn(() => () => { }) };

function assertHeaders(settings: ISettings, headers: Record<string, string>) {
  expect(headers['Accept']).toBe('application/json');
  expect(headers['Content-Type']).toBe('application/json');
  expect(headers['Authorization']).toBe(`Bearer ${settings.core.authorizationKey}`);
  expect(headers['SplitSDKVersion']).toBe(settings.version);

  if (settings.runtime && settings.runtime.ip) expect(headers['SplitSDKMachineIP']).toBe(settings.runtime.ip);
  if (settings.runtime && settings.runtime.hostname) expect(headers['SplitSDKMachineName']).toBe(settings.runtime.hostname);
}

describe('serviceApi', () => {

  test.each([settingsServiceApi, settingsWithRuntime, settingsWithSets])('performs requests with expected headers', (settings) => {

    const fetchMock = jest.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }));
    const serviceApi = splitApiFactory(settings, { getFetch: () => fetchMock }, telemetryTrackerMock);

    serviceApi.fetchAuth(['key1', 'key2']);
    let [url, { headers }] = fetchMock.mock.calls[0];
    assertHeaders(settings, headers);
    expect(url).toBe('auth/v2/auth?s=1.1&users=key1&users=key2');

    serviceApi.fetchMemberships('userKey', false, 80);
    [url, { headers }] = fetchMock.mock.calls[1];
    assertHeaders(settings, headers);
    expect(url).toBe('sdk/memberships/userKey?till=80');

    serviceApi.fetchSegmentChanges(-1, 'segmentName', false, 90);
    [url, { headers }] = fetchMock.mock.calls[2];
    assertHeaders(settings, headers);
    expect(url).toBe('sdk/segmentChanges/segmentName?since=-1&till=90');

    serviceApi.fetchSplitChanges(-1, false, 100, -1);
    [url, { headers }] = fetchMock.mock.calls[3];
    assertHeaders(settings, headers);
    expect(url).toBe(expectedFlagsUrl(-1, 100, settings.validateFilters || false, settings, -1));

    serviceApi.fetchConfigs(-1, false, 100, -1);
    [url, { headers }] = fetchMock.mock.calls[4];
    assertHeaders(settings, headers);
    expect(url).toBe(expectedConfigsUrl(-1, 100, settings.validateFilters || false, settings, -1));

    serviceApi.fetchConfigsSegmentChanges(-1, 'segmentName', false, 100);
    [url, { headers }] = fetchMock.mock.calls[5];
    assertHeaders(settings, headers);
    expect(url).toBe('configs/v1/segmentChanges/segmentName?since=-1&till=100');

    serviceApi.fetchConfigsMemberships('user/Key%', false, 110);
    [url, { headers }] = fetchMock.mock.calls[6];
    assertHeaders(settings, headers);
    expect(url).toBe('configs/v1/memberships/user%2FKey%25?till=110');

    serviceApi.postEventsBulk('fake-body');
    assertHeaders(settings, fetchMock.mock.calls[7][1].headers);

    serviceApi.postTestImpressionsBulk('fake-body');
    assertHeaders(settings, fetchMock.mock.calls[8][1].headers);
    expect(fetchMock.mock.calls[8][1].headers['SplitSDKImpressionsMode']).toBe(settings.sync.impressionsMode);

    serviceApi.postTestImpressionsCount('fake-body');
    assertHeaders(settings, fetchMock.mock.calls[9][1].headers);

    serviceApi.postMetricsConfig('fake-body');
    assertHeaders(settings, fetchMock.mock.calls[10][1].headers);
    serviceApi.postMetricsUsage('fake-body');
    assertHeaders(settings, fetchMock.mock.calls[11][1].headers);

    expect(telemetryTrackerMock.trackHttp).toBeCalledTimes(9);

    telemetryTrackerMock.trackHttp.mockClear();
    fetchMock.mockClear();


    function expectedFlagsUrl(since: number, till: number, usesFilter: boolean, settings: ISettings, rbSince?: number) {
      const filterQueryString = settings.sync.__splitFiltersValidation && settings.sync.__splitFiltersValidation.queryString;
      return `sdk/splitChanges?s=1.1&since=${since}${rbSince ? '&rbSince=' + rbSince : ''}${usesFilter ? filterQueryString : ''}${till ? '&till=' + till : ''}`;
    }

    function expectedConfigsUrl(since: number, till: number, usesFilter: boolean, settings: ISettings, rbSince?: number) {
      const filterQueryString = settings.sync.__splitFiltersValidation && settings.sync.__splitFiltersValidation.queryString;
      return `configs/v1/configs?since=${since}${rbSince ? '&rbSince=' + rbSince : ''}${usesFilter ? filterQueryString : ''}${till ? '&till=' + till : ''}`;
    }
  });

  test('rejects requests if fetch Api is not provided', (done) => {

    const serviceApi = splitApiFactory(settingsServiceApi, { getFetch: () => undefined }, telemetryTrackerMock);

    // Invoking any Service method, returns a rejected promise with Split error
    serviceApi.fetchConfigs().catch(error => {
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toBe('Global fetch API is not available.');
      done();
    });

  });

  test('performs requests with overwritten headers', () => {
    const fetchMock = jest.fn(() => Promise.resolve({ ok: true }));
    const serviceApi = splitApiFactory(settingsWithRuntime, { getFetch: () => fetchMock }, telemetryTrackerMock);

    const newHeaders = { SplitSDKVersion: 'newVersion', SplitSDKMachineIP: 'newIp', SplitSDKMachineName: 'newHostname' };
    const expectedHeaders = { ...settingsWithRuntime, version: newHeaders.SplitSDKVersion, runtime: { ip: newHeaders.SplitSDKMachineIP, hostname: newHeaders.SplitSDKMachineName } };

    serviceApi.postEventsBulk('fake-body', newHeaders);
    assertHeaders(expectedHeaders, fetchMock.mock.calls[0][1].headers);

    serviceApi.postTestImpressionsBulk('fake-body', newHeaders);
    assertHeaders(expectedHeaders, fetchMock.mock.calls[1][1].headers);
    expect(fetchMock.mock.calls[1][1].headers['SplitSDKImpressionsMode']).toBe(settingsWithRuntime.sync.impressionsMode);
  });

  test('currentCredentialScope returns undefined before and after fetchAuth, making no fetch by itself', async () => {
    const fetchMock = jest.fn(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(makeJwtCredential(3600, { organization: 'org-123', project: 'proj-456' })), text: () => Promise.resolve('') }));
    const serviceApi = splitApiFactory(settingsServiceApi, { getFetch: () => fetchMock }, telemetryTrackerMock);

    expect(serviceApi.currentCredentialScope()).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();

    await serviceApi.fetchAuth();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    expect(serviceApi.currentCredentialScope()).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('performs APIs health service check', (done) => {
    const fetchMock = jest.fn(() => Promise.resolve({ ok: true }));
    const serviceApi = splitApiFactory(settingsWithRuntime, { getFetch: () => fetchMock }, telemetryTrackerMock);

    serviceApi.getSdkAPIHealthCheck().then((res) => {
      expect(res).toEqual(true);
    });
    expect(fetchMock.mock.calls[0][0]).toMatch('sdk/version');

    serviceApi.getEventsAPIHealthCheck().then((res) => {
      expect(res).toEqual(true);
      done();
    });
    expect(fetchMock.mock.calls[1][0]).toMatch('events/version');
  });
});
