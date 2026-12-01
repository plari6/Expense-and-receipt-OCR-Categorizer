// Google service-account auth with no SDK: sign a JWT (RS256) and trade it for an access token.
import { createSign } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

export const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const b64url = (buf) => Buffer.from(buf).toString('base64url');

/**
 * Service account from env:
 *  GOOGLE_SERVICE_ACCOUNT_FILE=./service-account.json   (path)
 *  GOOGLE_SERVICE_ACCOUNT_JSON={...} or base64 of it      (for Docker / PaaS secrets)
 */
export function loadServiceAccount(env = process.env, baseDir = process.cwd()) {
  let raw;
  if (env.GOOGLE_SERVICE_ACCOUNT_JSON) {
    raw = env.GOOGLE_SERVICE_ACCOUNT_JSON.trim();
    if (!raw.startsWith('{')) raw = Buffer.from(raw, 'base64').toString('utf8');
  } else if (env.GOOGLE_SERVICE_ACCOUNT_FILE) {
    const p = resolve(baseDir, env.GOOGLE_SERVICE_ACCOUNT_FILE);
    if (!existsSync(p)) throw new Error(`GOOGLE_SERVICE_ACCOUNT_FILE not found: ${p}`);
    raw = readFileSync(p, 'utf8');
  } else {
    throw new Error('No Google credentials: set GOOGLE_SERVICE_ACCOUNT_FILE (path to the key JSON) or GOOGLE_SERVICE_ACCOUNT_JSON');
  }
  let sa;
  try { sa = JSON.parse(raw); } catch { throw new Error('Service account JSON is not valid JSON'); }
  if (!sa.client_email || !sa.private_key) throw new Error('Service account JSON needs client_email and private_key (download a key for a service account, not an OAuth client)');
  return { client_email: sa.client_email, private_key: sa.private_key, token_uri: sa.token_uri || 'https://oauth2.googleapis.com/token' };
}

export function signJwt(sa, { scope = SHEETS_SCOPE, now = Date.now() } = {}) {
  const iat = Math.floor(now / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(JSON.stringify({ iss: sa.client_email, scope, aud: sa.token_uri, iat, exp: iat + 3600 }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${claims}`);
  return `${header}.${claims}.${b64url(signer.sign(sa.private_key))}`;
}

export class GoogleAuth {
  constructor({ serviceAccount, scope = SHEETS_SCOPE, fetchImpl = fetch, now = () => Date.now(), timeoutMs = 15_000 }) {
    this.sa = serviceAccount;
    this.scope = scope;
    this.fetch = fetchImpl;
    this.now = now;
    this.timeoutMs = timeoutMs;
    this.cached = null;
    this.inflight = null;
  }

  get email() { return this.sa.client_email; }

  invalidate() { this.cached = null; }

  async token() {
    if (this.cached && this.cached.expiresAt - 60_000 > this.now()) return this.cached.token;
    this.inflight ||= this.#fetchToken().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  async #fetchToken() {
    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: signJwt(this.sa, { scope: this.scope, now: this.now() }),
    });
    const res = await this.fetch(this.sa.token_uri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.access_token) {
      const hint = json.error === 'invalid_grant' ? ' (key deleted/disabled, or the server clock is wrong)' : '';
      const err = new Error(`Google token request failed: ${res.status} ${json.error || ''} ${json.error_description || ''}${hint}`.trim());
      err.status = res.status;
      err.retryable = res.status >= 500 || res.status === 429;
      throw err;
    }
    this.cached = { token: json.access_token, expiresAt: this.now() + (json.expires_in || 3600) * 1000 };
    return this.cached.token;
  }
}
