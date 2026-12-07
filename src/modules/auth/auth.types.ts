export interface JwtPayload {
  sub: string;
  email: string;
  roleId: string;
  sessionVersion?: number;
  vendorId: string | null;
  roleName?: string;
  /** Set only on a short-lived impersonation token: the acting admin's user id. */
  impersonatedBy?: string | null;
  /** Set only on an impersonation token, so ending the session can make that one token stop working. */
  jti?: string;
}

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
}
