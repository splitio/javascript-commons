import * as authProviderModule from '../authProvider';
import { authProviderFactory, IAuthProvider } from '../authProvider';
import { IServiceApi } from '../types';
import { serviceApiFactory } from '../serviceApi';
import { splitApiFactory } from '../splitApi';
import { ISettings } from '../../types';
import { settingsServiceApi } from '../../utils/settingsValidation/__tests__/settings.mocks';
import { makeJwtCredential } from '../../__tests__/testUtils/jwt';
import { ISdkFactoryParams } from '../../sdkFactory/types';

type ExpectedCredentialScope = Readonly<{ orgId?: unknown; projId?: unknown }> | undefined;
type ExpectedCredentialScopeAccessor = () => ExpectedCredentialScope;
type IsExact<A, B> =
  (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;

// Compile-time compatibility assertions. A false conditional fails assignment of `true`.
const authProviderAccessorIsOptional: undefined extends IAuthProvider['currentCredentialScope'] ? true : false = true;
const serviceApiAccessorIsOptional: undefined extends IServiceApi['currentCredentialScope'] ? true : false = true;
const authProviderAccessorShape: IsExact<NonNullable<IAuthProvider['currentCredentialScope']>, ExpectedCredentialScopeAccessor> = true;
const serviceApiAccessorShape: IsExact<NonNullable<IServiceApi['currentCredentialScope']>, ExpectedCredentialScopeAccessor> = true;
const authProviderFactoryAccessorShape: IsExact<ReturnType<typeof authProviderFactory>['currentCredentialScope'], ExpectedCredentialScopeAccessor> = true;
const serviceApiFactoryAccessorShape: IsExact<ReturnType<typeof serviceApiFactory>['currentCredentialScope'], ExpectedCredentialScopeAccessor> = true;
const splitApiFactoryAccessorShape: IsExact<ReturnType<typeof splitApiFactory>['currentCredentialScope'], ExpectedCredentialScopeAccessor> = true;

const legacyCredential = makeJwtCredential(3600, { organization: 'org-old', project: 'proj-old' });

// Old-shaped implementations without the accessor remain structurally valid.
const legacyAuthProvider: IAuthProvider = {
  credential: () => Promise.resolve(legacyCredential),
  invalidate: () => { },
  stop: () => { }
};
const legacyServiceApiCore: Omit<IServiceApi, 'currentCredentialScope'> = {} as Omit<IServiceApi, 'currentCredentialScope'>;
const legacyServiceApi: IServiceApi = legacyServiceApiCore;
// Legacy custom factories typed as returning IServiceApi (without the required accessor) remain assignable.
const legacyCustomServiceApiFactory: (...args: Parameters<typeof serviceApiFactory>) => IServiceApi = () => legacyServiceApi;
const legacySdkFactoryParams: Pick<ISdkFactoryParams, 'serviceApiFactory'> = {
  serviceApiFactory: legacyCustomServiceApiFactory
};

const telemetryTrackerMock = { trackHttp: jest.fn(() => () => { }) } as any;

function createServiceApi(fetchMock: jest.Mock = jest.fn(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(makeJwtCredential()), text: () => Promise.resolve('') }))) {
  return serviceApiFactory(
    settingsServiceApi as unknown as ISettings,
    { getFetch: () => fetchMock as any },
    telemetryTrackerMock
  );
}

describe('credential scope structural compatibility', () => {

  test('accessor is optional on both interfaces with the exact shape, while concrete factories require it', () => {
    expect(authProviderAccessorIsOptional).toBe(true);
    expect(serviceApiAccessorIsOptional).toBe(true);
    expect(authProviderAccessorShape).toBe(true);
    expect(serviceApiAccessorShape).toBe(true);
    expect(authProviderFactoryAccessorShape).toBe(true);
    expect(serviceApiFactoryAccessorShape).toBe(true);
    expect(splitApiFactoryAccessorShape).toBe(true);
  });

  test('old-shaped auth provider mock without the accessor remains valid', async () => {
    expect('currentCredentialScope' in legacyAuthProvider).toBe(false);
    expect(legacyAuthProvider.currentCredentialScope).toBeUndefined();
    expect(() => legacyAuthProvider.currentCredentialScope?.()).not.toThrow();

    const credential = await legacyAuthProvider.credential();
    expect(credential).toBe(legacyCredential);
  });

  test('old-shaped service API mock without the accessor remains valid', () => {
    expect('currentCredentialScope' in legacyServiceApi).toBe(false);
    expect(legacyServiceApi.currentCredentialScope).toBeUndefined();
    expect(() => legacyServiceApi.currentCredentialScope?.()).not.toThrow();
  });

  test('legacy custom serviceApiFactory returning IServiceApi is assignable via ISdkFactoryParams', () => {
    expect(legacySdkFactoryParams.serviceApiFactory).toBe(legacyCustomServiceApiFactory);
  });

  test('serviceApiFactory returns undefined without throwing when the auth provider lacks the accessor', async () => {
    const legacyProvider: IAuthProvider = {
      credential: jest.fn(() => Promise.resolve(legacyCredential)),
      invalidate: jest.fn(),
      stop: jest.fn()
    };
    const spy = jest.spyOn(authProviderModule, 'authProviderFactory')
      .mockReturnValue(legacyProvider as unknown as ReturnType<typeof authProviderFactory>);
    try {
      const serviceApi = createServiceApi();

      expect(() => serviceApi.currentCredentialScope()).not.toThrow();
      expect(serviceApi.currentCredentialScope()).toBeUndefined();

      const credential = await serviceApi.fetchAuth();
      expect(credential).toBe(legacyCredential);
      expect(legacyProvider.credential).toHaveBeenCalledTimes(1);
      expect(serviceApi.currentCredentialScope()).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  test('concrete factories expose the accessor with the documented behavior', async () => {
    const providerSettings = { urls: { auth: 'https://auth.split.io/api' }, log: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() } } as any;
    const providerHttpClient = jest.fn(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(legacyCredential), text: () => Promise.resolve('') }));
    const provider = authProviderFactory(providerSettings, providerHttpClient, telemetryTrackerMock);

    expect(typeof provider.currentCredentialScope).toBe('function');
    expect(provider.currentCredentialScope()).toBeUndefined();
    await provider.credential();
    expect(provider.currentCredentialScope()).toStrictEqual({ orgId: 'org-old', projId: 'proj-old' });

    const serviceApi = createServiceApi();
    expect(typeof serviceApi.currentCredentialScope).toBe('function');
    expect(serviceApi.currentCredentialScope()).toBeUndefined();

    const splitApi = splitApiFactory(
      settingsServiceApi as unknown as ISettings,
      { getFetch: () => jest.fn() as any },
      telemetryTrackerMock
    );
    expect(typeof splitApi.currentCredentialScope).toBe('function');
    expect(splitApi.currentCredentialScope()).toBeUndefined();
  });

});
