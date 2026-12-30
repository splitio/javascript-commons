export interface IDecodedJWTToken {
  ['x-ably-capability']: string
  exp: number // epoch seconds
  iat: number
  organization?: unknown
  project?: unknown

  /** Unused fields: */
  // orgId?: string,
  // envId?: string,
  // ['x-ably-clientId']?: string,
}
