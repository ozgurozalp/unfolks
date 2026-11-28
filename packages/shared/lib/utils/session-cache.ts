import { toViewerProfile, type ViewerProfile } from './shared-types';

/**
 * The logged-in account, as the extension uses it. `viewer` (name,
 * photo) is missing when the session was built from cookies alone.
 */
export interface InstagramSession {
  config: {
    viewerId: string;
    /** Fallback only: requests read the token from the `csrftoken` cookie first. */
    csrf_token: string;
    viewer?: ViewerProfile;
  };
}

export const SESSION_CACHE_VERSION = 1;
/** Within this age the saved session is used without asking Instagram again. */
export const SESSION_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
/** An older session is still used when Instagram refuses the request (rate limit, outage). */
export const SESSION_CACHE_MAX_STALE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * What is saved on the computer: the account id and the profile card fields.
 * No tokens; the CSRF token is read from the cookie on every request.
 */
export interface CachedSession {
  version: typeof SESSION_CACHE_VERSION;
  viewerId: string;
  savedAt: number;
  viewer: ViewerProfile;
}

/** Null for a session without profile data (or with only an account id), which is not worth saving. */
export function createSessionCache(session: InstagramSession, now: number): CachedSession | null {
  const { viewerId, viewer } = session.config;
  if (!viewer?.username) return null;
  return { version: SESSION_CACHE_VERSION, viewerId, savedAt: now, viewer: toViewerProfile(viewer) };
}

/**
 * Return the saved session when it belongs to `viewerId` and is younger than
 * `maxAgeMs`. Anything malformed counts as no session.
 */
export function readSessionCache(
  raw: unknown,
  viewerId: string,
  now: number,
  maxAgeMs: number = SESSION_CACHE_TTL_MS,
): InstagramSession | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Partial<CachedSession>;
  if (value.version !== SESSION_CACHE_VERSION || value.viewerId !== viewerId) return null;
  if (typeof value.savedAt !== 'number' || now - value.savedAt > maxAgeMs || value.savedAt > now) return null;

  const viewer = value.viewer;
  if (!viewer || typeof viewer !== 'object' || viewer.id !== viewerId || typeof viewer.username !== 'string') {
    return null;
  }
  return { config: { viewerId, csrf_token: '', viewer: toViewerProfile(viewer) } };
}

function readCookie(cookie: string, name: string): string {
  const match = cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
  if (!match) return '';
  try {
    return decodeURIComponent(match[1]).trim();
  } catch {
    return '';
  }
}

/** The logged-in account id from Instagram's `ds_user_id` cookie, or null when it is missing. */
export function readLoggedInUserId(cookie: string): string | null {
  const id = readCookie(cookie, 'ds_user_id');
  return /^\d+$/.test(id) ? id : null;
}

/**
 * A session built from cookies alone, for when Instagram refuses the session
 * request and nothing is saved. Scanning and unfollowing work; the profile
 * card stays empty. Null when either cookie is missing.
 */
export function createCookieSession(cookie: string): InstagramSession | null {
  const viewerId = readLoggedInUserId(cookie);
  const csrfToken = readCookie(cookie, 'csrftoken');
  if (!viewerId || !csrfToken) return null;
  return { config: { viewerId, csrf_token: csrfToken } };
}

/** The JSON object that starts at `start`, or null when it is cut off or malformed. */
function readJsonObjectAt(text: string, start: number): unknown {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (char === '\\') i += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth > 0) continue;
      try {
        return JSON.parse(text.slice(start, i + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

const PAGE_VIEWER_MARKER = '"PolarisViewer",[],';

/** Whether this HTML carries Instagram's viewer entry at all, for any account. */
export function hasPageViewer(html: string): boolean {
  return html.includes(PAGE_VIEWER_MARKER);
}

/**
 * The profile Instagram embeds in its own pages. Null unless it is `viewerId`'s:
 * a page loaded before an account switch still carries the previous account.
 */
export function extractPageViewer(html: string, viewerId: string): ViewerProfile | null {
  for (let at = html.indexOf(PAGE_VIEWER_MARKER); at >= 0; at = html.indexOf(PAGE_VIEWER_MARKER, at + 1)) {
    const start = at + PAGE_VIEWER_MARKER.length;
    if (html[start] !== '{') continue;
    const entry = readJsonObjectAt(html, start) as { data?: Partial<ViewerProfile> | null } | null;
    const data = entry?.data;
    if (!data || data.id !== viewerId || typeof data.username !== 'string' || !data.username) continue;

    const text = (value: unknown) => (typeof value === 'string' ? value : '');
    return {
      id: viewerId,
      fbid: text(data.fbid),
      username: data.username,
      full_name: text(data.full_name),
      profile_pic_url: text(data.profile_pic_url),
      profile_pic_url_hd: text(data.profile_pic_url_hd),
    };
  }
  return null;
}

/**
 * Who this session belongs to. Without profile data the account id alone is
 * returned, so the panel can still tell that the account changed.
 */
export function sessionViewer(session: InstagramSession): ViewerProfile {
  const { viewer, viewerId } = session.config;
  return viewer ?? { id: viewerId, fbid: '', username: '', full_name: '', profile_pic_url: '', profile_pic_url_hd: '' };
}

/** Another account is logged in now than the one loaded. A missing cookie is a sign-out, not a switch. */
export function accountChanged(loadedViewerId: string, cookie: string): boolean {
  const current = readLoggedInUserId(cookie);
  return current !== null && current !== loadedViewerId;
}
