import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { CognitoUserSession } from 'amazon-cognito-identity-js';

import { CognitoAuth } from '../../src/aprilaire/auth.js';
import { AprilAireAuthError, AprilAireRequestError } from '../../src/aprilaire/errors.js';
import { createLog } from './fakeHomebridge.js';

function session(jwt: string): CognitoUserSession {
  return {
    getIdToken: () => ({
      getJwtToken: () => jwt,
      getExpiration: () => Math.floor(Date.now() / 1000) + 3600,
    }),
    getRefreshToken: () => ({}),
  } as unknown as CognitoUserSession;
}

/** Replaces the Cognito calls with scripted results; `'hang'` never settles, like a request with no timeout. */
class ScriptedAuth extends CognitoAuth {
  signIns: Array<CognitoUserSession | Error | 'hang'> = [];
  attempts = 0;

  protected override signIn(): Promise<CognitoUserSession> {
    this.attempts++;
    const next = this.signIns.shift();
    if (next === undefined) {
      return Promise.reject(new Error('unexpected sign-in'));
    }
    if (next instanceof Error) {
      return Promise.reject(next);
    }
    return next === 'hang' ? new Promise(() => undefined) : Promise.resolve(next);
  }
}

describe('CognitoAuth', () => {
  it('fails a sign-in that hangs, and signs in again on the next request', async () => {
    const auth = new ScriptedAuth('you@example.com', 'secret', createLog().log, { timeoutMs: 20 });
    auth.signIns = ['hang', session('jwt-1')];

    await assert.rejects(
      auth.getIdToken(),
      (err) => err instanceof AprilAireRequestError && /timed out/.test(err.message),
    );
    assert.equal(await auth.getIdToken(), 'jwt-1');
  });

  it('shares one sign-in between concurrent requests and reuses the token', async () => {
    const auth = new ScriptedAuth('you@example.com', 'secret', createLog().log, {
      timeoutMs: 1_000,
    });
    auth.signIns = [session('jwt-1')];

    assert.deepEqual(await Promise.all([auth.getIdToken(), auth.getIdToken()]), ['jwt-1', 'jwt-1']);
    assert.equal(await auth.getIdToken(), 'jwt-1');
  });

  it('never signs in again after the credentials are rejected, and reports it once', async () => {
    const rejections: Array<AprilAireAuthError> = [];
    const auth = new ScriptedAuth('you@example.com', 'wrong', createLog().log, {
      onRejected: (err) => rejections.push(err),
    });
    const rejected = new AprilAireAuthError('AprilAire sign-in failed (NotAuthorizedException)');
    auth.signIns = [rejected, session('jwt-1')];

    await assert.rejects(auth.getIdToken(), (err) => err === rejected);
    auth.invalidate();
    await assert.rejects(auth.getIdToken(), (err) => err === rejected);
    await assert.rejects(auth.getIdToken(), (err) => err === rejected);
    assert.equal(auth.attempts, 1);
    assert.deepEqual(rejections, [rejected]);
  });

  it('keeps signing in after failures that are not about the credentials', async () => {
    const rejections: Array<AprilAireAuthError> = [];
    const auth = new ScriptedAuth('you@example.com', 'secret', createLog().log, {
      onRejected: (err) => rejections.push(err),
    });
    auth.signIns = [new AprilAireRequestError('fetch failed'), session('jwt-1')];

    await assert.rejects(auth.getIdToken(), AprilAireRequestError);
    assert.equal(await auth.getIdToken(), 'jwt-1');
    assert.deepEqual(rejections, []);
  });
});
