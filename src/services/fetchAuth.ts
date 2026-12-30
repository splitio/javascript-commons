import { IJwtCredential, IFetchAuth, IResponse } from './types';
import { objectAssign } from '../utils/lang/objectAssign';
import { decodeJWTtoken } from '../utils/jwt';
import { IDecodedJWTToken } from '../utils/jwt/types';

export type IPairedAuthResult = {
  credential: IJwtCredential;
  scope?: IDecodedJWTToken;
}

type IFetchPairedAuth = (userKeys?: string[]) => Promise<IPairedAuthResult>
type IFetchAuthResult<P extends boolean> = P extends true ? IFetchPairedAuth : IFetchAuth

/**
 * Factory of authentication function.
 *
 * @param fetchAuth - /auth endpoint
 */
export function fetchAuthFactory<P extends boolean = false>(fetchAuth: (userKeys?: string[]) => Promise<IResponse>, paired?: P): IFetchAuthResult<P> {

  /**
   * Run authentication requests to Auth Server, and returns a promise that resolves with the decoded JTW token.
   * @param userKeys - set of user Keys to track membership updates. It is undefined for server-side API.
   */
  return (function authenticate(userKeys?: string[]): Promise<IJwtCredential | IPairedAuthResult> {
    return fetchAuth(userKeys)
      .then(resp => resp.json())
      .then(json => {
        if (json.token) { // empty token when `"pushEnabled": false`
          let decodedToken: IDecodedJWTToken;
          try {
            decodedToken = decodeJWTtoken(json.token);
            if (typeof decodedToken.iat !== 'number' || typeof decodedToken.exp !== 'number') throw new Error('token properties "issuedAt" (iat) or "expiration" (exp) are missing or invalid');
          } catch (error) {
            if (!paired || (error instanceof Error && error.message === 'token properties "issuedAt" (iat) or "expiration" (exp) are missing or invalid')) throw error;
            throw new Error('Failed to decode authentication token');
          }

          let channels;
          try {
            channels = JSON.parse(decodedToken['x-ably-capability']);
          } catch (error) {
            if (!paired) throw error;
            throw new Error('Failed to parse authentication token capabilities');
          }
          const credential = objectAssign({
            decodedToken,
            channels
          }, json);
          // The `/api/v3/auth` endpoint nests the streaming settings under `config.streaming`. Normalize
          // them into the flat `pushEnabled`/`connDelay` properties used by the PushManager.
          const streaming = credential.config && credential.config.streaming;
          if (streaming) {
            credential.pushEnabled = streaming.enabled;
            credential.connDelay = streaming.delay;
          }
          return paired ? { credential, scope: decodedToken } : credential;
        }
        return paired ? { credential: json } : json;
      });
  }) as IFetchAuthResult<P>;
}
