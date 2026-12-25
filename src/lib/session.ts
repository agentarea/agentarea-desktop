/**
 * Sign-in session: tokens plus what is needed to refresh them.
 *
 * Kept in memory for use and mirrored to the OS keychain (Rust `token_*`
 * commands, one entry per environment) so a restart — including every
 * `tauri dev` rebuild — does not sign you out. The access token lives ~1h;
 * `freshAccessToken()` renews it with the refresh token shortly before expiry.
 */
import { accountId, isSameUser, sameUser, tokenSubject } from './account';
import { config } from './config';

export interface Tokens {
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  expiresAt: number; // epoch ms
}

export interface Session extends Tokens {
  /** OAuth client the tokens were issued to (needed to refresh) */
  clientId: string;
  tokenEndpoint: string;
  /** The user's email, or their id when the server sent no email claim. */
  email: string;
  name?: string;
  /** The user's name for the app (accountOf), the same for the life of the session. */
  account?: string;
}

/**
 * The user a session is for. The one way to name them: Rust compares this with
 * what it got elsewhere, and an access token can be opaque.
 */
export const accountOf = (s: Session): string => s.account ?? subjectOf(s) ?? s.email;
/** Shown when the server says nothing about the user. It names nobody: two such users aren't one. */
export const NO_EMAIL = 'signed in';
const subjectOf = (s: Session) => tokenSubject(s.accessToken) ?? tokenSubject(s.idToken);

/**
 * The session with its user's name settled: a renewal may bring a user id where
 * there was only an email, or the other way round. One the app uses for this
 * user already stays.
 */
export function identified(s: Session): Session {
  const subject = subjectOf(s);
  for (const name of [s.email, s.account]) if (subject && name && name !== NO_EMAIL) sameUser(name, subject);
  if (s.account && s.account !== NO_EMAIL) return s;
  const account = subject ?? (s.email === NO_EMAIL ? `session:${crypto.randomUUID()}` : s.email);
  const known = accountId();
  return { ...s, account: known && isSameUser(known, account) ? known : account };
}

let current: Session | null = null;
/** the renewal under way, and the session it is for */
let refreshing: { of: Session; token: Promise<string | null> } | null = null;
/** called when the session can't be renewed (refresh token revoked/expired) */
let onExpired: (() => void) | null = null;

const key = () => `session:${config.apiBaseUrl}`;

async function invoke<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(cmd, args);
}

export function onSessionExpired(fn: () => void) {
  onExpired = fn;
}

/** The user the current token belongs to; null without one. */
export const sessionAccount = (): string | null => current && accountOf(current);

/** Hand the live access token to Rust, with whose it is (agent cloud tools use it mid-turn). */
function shareToken() {
  void invoke('set_cloud_token', { apiBase: config.apiBaseUrl, account: sessionAccount(), token: current?.accessToken ?? null }).catch(() => {});
}

/**
 * Renew ~90s before expiry even when nothing calls the API: a running agent's
 * cloud tools depend on the token staying fresh while the UI sits idle.
 */
let renewTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleRenewal() {
  if (renewTimer) clearTimeout(renewTimer);
  renewTimer = null;
  if (!current?.refreshToken) return;
  const due = Math.max(current.expiresAt - 90_000 - Date.now(), 5_000);
  renewTimer = setTimeout(() => void freshAccessToken(true), due);
}

export async function setSession(session: Session) {
  const s = identified(session);
  current = s;
  shareToken();
  scheduleRenewal();
  await invoke('token_save', { key: key(), value: JSON.stringify(s) }).catch((e) =>
    console.warn('could not save session to keychain', e),
  );
}

/** The keychain refused to hand back the saved session (denied, cancelled, locked). */
export class KeychainError extends Error {}

/**
 * The saved session for the current environment, if any. A keychain failure
 * throws KeychainError instead of looking like "never signed in", so the UI
 * can say why and offer a retry; a missing or unreadable entry is just null.
 */
export async function restoreSession(): Promise<Session | null> {
  let raw: string | null = null;
  let failure: unknown = null;
  try {
    raw = await invoke<string | null>('token_load', { key: key() });
  } catch (e) {
    failure = e;
  }
  try {
    current = raw ? (JSON.parse(raw) as Session) : null;
  } catch {
    current = null;
  }
  // A session from a dynamically registered client carries no grant the API accepts.
  if (current && current.clientId !== config.clientId) current = null;
  if (current) {
    const before = current;
    current = identified(before);
    // A name made up for this session has to outlive a restart.
    if (current.account !== before.account && current.account?.startsWith('session:'))
      void invoke('token_save', { key: key(), value: JSON.stringify(current) }).catch(() => {});
  }
  shareToken();
  scheduleRenewal();
  if (failure !== null) throw new KeychainError(String(failure));
  return current;
}

/** Sessions the user ended: nothing brings them back. */
const signedOut = new WeakSet<Session>();

export async function clearSession() {
  if (current) signedOut.add(current);
  current = null;
  shareToken();
  scheduleRenewal();
  await invoke('token_clear', { key: key() }).catch(() => {});
}

/** Forget the in-memory session only (switching environment keeps its keychain entry). */
export function dropSession() {
  current = null;
  shareToken();
  scheduleRenewal();
}

export function getAccessToken(): string | null {
  return current?.accessToken ?? null;
}

export function currentEmail(): string | null {
  return current?.email ?? null;
}

/**
 * A valid access token, renewed first if it expires within a minute (or when
 * `force`, e.g. after a 401). Concurrent callers share one refresh.
 */
export async function freshAccessToken(force = false): Promise<string | null> {
  if (!current) return null;
  if (!force && current.expiresAt - 60_000 > Date.now()) return current.accessToken;
  if (!current.refreshToken) return force ? null : current.accessToken;
  if (refreshing?.of !== current) {
    const mine = { of: current, token: refresh(current) };
    refreshing = mine;
    void mine.token.catch(() => {}).then(() => {
      if (refreshing === mine) refreshing = null;
    });
  }
  return refreshing.token;
}

/**
 * The user left while the session was being renewed, and its refresh token is
 * used up. If the keychain still has the old one (another server was picked, not
 * signed out), it gets the new one, so coming back needs no sign-in.
 */
async function keepForLater(k: string, old: Session, renewed: Session) {
  try {
    const raw = await invoke<string | null>('token_load', { key: k });
    const saved = raw ? (JSON.parse(raw) as Session) : null;
    if (signedOut.has(old) || saved?.refreshToken !== old.refreshToken) return;
    // Back on that server meanwhile, with what the keychain had.
    if (key() === k && current?.refreshToken === old.refreshToken) return await setSession(renewed);
    await invoke('token_save', { key: k, value: JSON.stringify(renewed) });
  } catch (e) {
    console.warn('could not save a renewed session', e);
  }
}

async function refresh(s: Session): Promise<string | null> {
  if (!s.refreshToken) return null;
  const k = key();
  const { fetch } = await import('@tauri-apps/plugin-http');
  let res: Response;
  try {
    res = await fetch(s.tokenEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: s.refreshToken,
        client_id: s.clientId,
      }).toString(),
    });
  } catch {
    return s.accessToken; // offline: keep what we have, try again next call
  }
  // The server is in trouble, which says nothing about the session.
  if (res.status >= 500) return s.accessToken;
  if (!res.ok) {
    // Signed out, or in again, meanwhile: the answer is about a session no longer used.
    if (current !== s) return null;
    // 400/401: the refresh token is gone (revoked, rotated elsewhere, expired).
    await clearSession();
    if (!current) onExpired?.();
    return null;
  }
  const tok = (await res.json()) as { access_token: string; refresh_token?: string; id_token?: string; expires_in?: number };
  const renewed: Session = {
    ...s,
    accessToken: tok.access_token,
    // Hydra rotates refresh tokens: the old one is now invalid.
    refreshToken: tok.refresh_token ?? s.refreshToken,
    idToken: tok.id_token ?? s.idToken,
    expiresAt: Date.now() + (tok.expires_in ?? 3600) * 1000,
  };
  if (current !== s) {
    await keepForLater(k, s, renewed);
    return null;
  }
  await setSession(renewed);
  return renewed.accessToken;
}
