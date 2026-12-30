import { ISplitHttpClient, NetworkError, ICredentialScope } from './types';
import { IJwtCredential } from './types';
import { fetchAuthFactory, IPairedAuthResult } from './fetchAuth';
import { Backoff } from '../utils/Backoff';
import { LOG_PREFIX_SYNC_AUTH } from '../logger/constants';
import { ISettings } from '../types';
import { TOKEN } from '../utils/constants';
import { ITelemetryTracker } from '../trackers/types';

const SKEW_SECONDS = 30;

function isExpired(credential: IJwtCredential): boolean {
  return Date.now() / 1000 + SKEW_SECONDS >= credential.decodedToken.exp;
}

/**
 * Builds the `key` query params for the `/api/v3/auth` endpoint: one `&key=<userKey>` per unique user key,
 * sorted so that the same set of keys always maps to the same query.
 */
function userKeysToQueryParams(userKeys: string[]): string {
  return userKeys
    .filter((userKey, index) => userKeys.indexOf(userKey) === index)
    .sort()
    .map(userKey => '&key=' + encodeURIComponent(userKey))
    .join('');
}

function noCachedCredentialError() {
  return new Error(LOG_PREFIX_SYNC_AUTH + 'stopped without a cached credential');
}

type ICachedCredential = IPairedAuthResult & {
  scopeEligible?: boolean;
}

function projectClaimValue(value: unknown): unknown {
  if (value !== null && typeof value === 'object') return Object.freeze(Array.isArray(value) ? [] : {});
  return value;
}

export interface IAuthProvider {
  /**
   * Returns the cached credential, or fetches a new one if there isn't one cached, it's expired, or the user keys changed,
   * retrying with backoff on recoverable errors. Used by `secureSplitHttpClient` and `serviceApi.fetchAuth`.
   *
   * @param userKeys - optional set of user keys, sent as `key` query params to the `/api/v3/auth` endpoint so that the
   * credential covers their membership channels. Only provided in client-side (undefined in server-side).
   * It is remembered, so that subsequent calls without `userKeys` (e.g., by `secureSplitHttpClient`) reuse the same credential.
   */
  credential(userKeys?: string[]): Promise<IJwtCredential>;
  currentCredentialScope(): ICredentialScope | undefined;
  /**
   * Invalidates/clears the cached credential. Used by `secureSplitHttpClient` in the special case of 401 error,
   * and by `serviceApi.fetchAuth` to force a credential/token refresh.
   */
  invalidate(): void;
  stop(): void;
}

/**
 * Factory of AuthProvider, which provides JWT credentials for authenticated HTTP requests.
 * Credentials are fetched lazily on demand, cached in memory, and retried with backoff on failure.
 */
export function authProviderFactory(settings: ISettings, splitHttpClient: ISplitHttpClient, telemetryTracker: ITelemetryTracker): IAuthProvider {

  const { urls, log } = settings;

  // `key` query params of the latest user keys. The cached credential, if any, is for these keys.
  let userKeysQueryParams = '';

  const fetchAuth = fetchAuthFactory(() => {
    let url = `${urls.auth}/api/v3/auth?capabilities=config,aiconfig${userKeysQueryParams}`;
    return splitHttpClient(url, undefined, telemetryTracker.trackHttp(TOKEN), false, true);
  }, true);
  const backoff = new Backoff(fetchCredential);

  let cachedCredential: ICachedCredential | undefined;
  let inFlightPromise: Promise<IJwtCredential> | undefined;
  let stopped = false;
  let epoch = 0;

  function fetchCredential(): Promise<IJwtCredential> {
    const queryParams = userKeysQueryParams;
    const attemptEpoch = epoch;

    return fetchAuth().then((authResult: ICachedCredential) => {
      const credential = authResult.credential;
      // User keys changed while in flight: refetch for the latest keys, as part of the same in-flight promise
      if (queryParams !== userKeysQueryParams && !stopped) {
        backoff.reset();
        return fetchCredential();
      }

      log.info(LOG_PREFIX_SYNC_AUTH + 'credential fetched successfully');
      if (attemptEpoch === epoch) {
        authResult.scopeEligible = !stopped;
        cachedCredential = authResult;
      }
      inFlightPromise = undefined;
      backoff.reset();
      return credential;
    }).catch((error: NetworkError) => {
      // Avoid unnecessary retries after stop(): fall back to any cached credential, or reject
      // (never resolve with `undefined`, which callers would otherwise send as an unauthenticated request).
      if (stopped) return cachedCredential ? cachedCredential.credential : Promise.reject(noCachedCredentialError());

      if (error.statusCode && error.statusCode >= 400 && error.statusCode < 500) {
        log.error(LOG_PREFIX_SYNC_AUTH + 'non-retryable error fetching credential (status ' + error.statusCode + '): ' + error.message);
        inFlightPromise = undefined;
        throw error;
      }

      log.warn(LOG_PREFIX_SYNC_AUTH + 'credential fetch failed (attempt ' + (backoff.attempts + 1) + '). Error: ' + error.message);
      return backoff.scheduleCallAsync();
    });
  }

  return {
    credential(userKeys?: string[]): Promise<IJwtCredential> {
      if (userKeys) {
        const queryParams = userKeysToQueryParams(userKeys);
        if (queryParams !== userKeysQueryParams) {
          userKeysQueryParams = queryParams;
          epoch++;
          cachedCredential = undefined;
        }
      }

      if (cachedCredential && !isExpired(cachedCredential.credential)) {
        return Promise.resolve(cachedCredential.credential);
      }

      // Reuse any fetch already in flight (e.g. one started just before stop()), instead of firing a redundant one.
      if (inFlightPromise) return inFlightPromise;

      // No cached credential to fall back to and stopped: reject so callers don't send an unauthenticated request.
      if (stopped && !cachedCredential) {
        return Promise.reject(noCachedCredentialError());
      }

      if (cachedCredential) log.debug(LOG_PREFIX_SYNC_AUTH + 'cached credential expired');

      // If stopped, this is a last, bounded refetch: fetchCredential()'s catch short-circuits (no backoff retry)
      // once stopped, so it's a single attempt that falls back to the stale cached credential on failure.
      return inFlightPromise = fetchCredential();
    },

    currentCredentialScope(): ICredentialScope | undefined {
      const current = cachedCredential;
      if (!current || !current.scopeEligible || !current.credential.token) return undefined;

      const decoded = current.scope;
      if (decoded === null || typeof decoded !== 'object' || Array.isArray(decoded)) return undefined;

      const scope: { orgId?: unknown; projId?: unknown } = {};
      const organization = Object.getOwnPropertyDescriptor(decoded, 'organization');
      if (organization && 'value' in organization) scope.orgId = projectClaimValue(organization.value);
      const project = Object.getOwnPropertyDescriptor(decoded, 'project');
      if (project && 'value' in project) scope.projId = projectClaimValue(project.value);
      return Object.freeze(scope);
    },

    invalidate() {
      epoch++;
      cachedCredential = undefined;
    },

    stop() {
      stopped = true;
      // Keep any in-flight fetch and already-cached credential usable (e.g. by a final flush on destroy).
      // If a retry is only pending (not actively in flight), settle it immediately instead of waiting out the
      // backoff delay: with the cached credential if there is one, or rejected otherwise.
      backoff.reset(cachedCredential ? { value: cachedCredential.credential } : { error: noCachedCredentialError() });
    }
  };
}
