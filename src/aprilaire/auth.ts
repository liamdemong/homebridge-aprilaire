import { AuthenticationDetails, CognitoUser, CognitoUserPool } from 'amazon-cognito-identity-js';
import type { CognitoUserSession } from 'amazon-cognito-identity-js';

import type { TokenProvider } from './client.js';
import { AprilAireAuthError, AprilAireRequestError, errorMessage } from './errors.js';
import { withTimeout } from './timeout.js';
import { COGNITO_CLIENT_ID, COGNITO_USER_POOL_ID } from './types.js';

const RENEW_BEFORE_EXPIRY_MS = 5 * 60_000;
/** The Cognito library sets no request timeout; without one, a hung sign-in would stall every request. */
const DEFAULT_AUTH_TIMEOUT_MS = 20_000;

const CREDENTIAL_ERROR_CODES = new Set([
  'NotAuthorizedException',
  'UserNotFoundException',
  'UserNotConfirmedException',
  'PasswordResetRequiredException',
]);

export interface AuthLogger {
  debug(message: string, ...parameters: Array<unknown>): void;
}

export interface CognitoAuthOptions {
  timeoutMs?: number;
  /** Called once, when AprilAire first rejects the credentials. */
  onRejected?: (err: AprilAireAuthError) => void;
}

function classifyCognitoError(err: unknown): Error {
  const { code, name } = (typeof err === 'object' && err !== null ? err : {}) as {
    code?: unknown;
    name?: unknown;
  };
  const errorCode = String(code ?? name ?? '');
  if (CREDENTIAL_ERROR_CODES.has(errorCode)) {
    return new AprilAireAuthError(`AprilAire sign-in failed (${errorCode}): ${errorMessage(err)}`, {
      cause: err,
    });
  }
  return new AprilAireRequestError(
    `AprilAire sign-in request failed: ${errorMessage(err)}`,
    undefined,
    { cause: err },
  );
}

/**
 * Signs in to the AprilAire Cognito user pool with SRP and keeps the ID token fresh.
 * Once AprilAire rejects the credentials, every later request fails with the same error without contacting Cognito:
 * signing in again with a rejected password can lock the account. Only a restart (with new settings) clears it.
 */
export class CognitoAuth implements TokenProvider {
  private readonly pool = new CognitoUserPool({
    UserPoolId: COGNITO_USER_POOL_ID,
    ClientId: COGNITO_CLIENT_ID,
  });
  private user?: CognitoUser;
  private session?: CognitoUserSession;
  private stale = false;
  private pending?: Promise<string>;
  private rejected?: AprilAireAuthError;
  private readonly timeoutMs: number;
  private readonly onRejected?: (err: AprilAireAuthError) => void;

  constructor(
    private readonly username: string,
    private readonly password: string,
    private readonly log: AuthLogger,
    options: CognitoAuthOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
    this.onRejected = options.onRejected;
  }

  getIdToken(): Promise<string> {
    if (this.rejected) {
      return Promise.reject(this.rejected);
    }
    if (this.session && !this.stale) {
      const idToken = this.session.getIdToken();
      if (idToken.getExpiration() * 1000 - Date.now() > RENEW_BEFORE_EXPIRY_MS) {
        return Promise.resolve(idToken.getJwtToken());
      }
    }
    this.pending ??= this.renew().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  invalidate(): void {
    this.stale = true;
  }

  private async renew(): Promise<string> {
    if (this.user && this.session) {
      try {
        this.session = await withTimeout(
          this.refresh(this.user, this.session),
          this.timeoutMs,
          'AprilAire session refresh',
        );
        this.stale = false;
        this.log.debug('Refreshed AprilAire session');
        return this.session.getIdToken().getJwtToken();
      } catch (error) {
        this.log.debug('AprilAire session refresh failed, signing in again:', errorMessage(error));
      }
    }
    try {
      this.session = await withTimeout(this.signIn(), this.timeoutMs, 'AprilAire sign-in');
    } catch (error) {
      if (error instanceof AprilAireAuthError) {
        this.reject(error);
      }
      throw error;
    }
    this.stale = false;
    this.log.debug('Signed in to AprilAire');
    return this.session.getIdToken().getJwtToken();
  }

  private reject(err: AprilAireAuthError): void {
    this.rejected = err;
    this.user = undefined;
    this.session = undefined;
    this.onRejected?.(err);
  }

  protected refresh(user: CognitoUser, session: CognitoUserSession): Promise<CognitoUserSession> {
    return new Promise((resolve, reject) => {
      user.refreshSession(
        session.getRefreshToken(),
        (err: unknown, refreshed: CognitoUserSession) => {
          if (err) {
            reject(err);
          } else {
            resolve(refreshed);
          }
        },
      );
    });
  }

  protected signIn(): Promise<CognitoUserSession> {
    const user = new CognitoUser({ Username: this.username, Pool: this.pool });
    const details = new AuthenticationDetails({ Username: this.username, Password: this.password });

    return new Promise((resolve, reject) => {
      const unsupported = (step: string) => () => {
        reject(
          new AprilAireAuthError(
            `AprilAire sign-in requires ${step}, which this plugin does not support`,
          ),
        );
      };
      user.authenticateUser(details, {
        onSuccess: (session) => {
          this.user = user;
          resolve(session);
        },
        onFailure: (err: unknown) => reject(classifyCognitoError(err)),
        newPasswordRequired: unsupported(
          'a new password (sign in to the Healthy Air app to set one)',
        ),
        mfaRequired: unsupported('multi-factor authentication'),
        totpRequired: unsupported('multi-factor authentication'),
        selectMFAType: unsupported('multi-factor authentication'),
        mfaSetup: unsupported('multi-factor authentication setup'),
        customChallenge: unsupported('a custom challenge'),
      });
    });
  }
}
