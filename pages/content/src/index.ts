import {
  accountChanged,
  AccountMismatchError,
  ActionBlockedError,
  actionBlockedError,
  AuthenticationError,
  captureException,
  buildScanReport,
  createCookieSession,
  createSessionCache,
  extractPageViewer,
  fetchHomePage,
  hasPageViewer,
  hasProgress,
  Instagram,
  isSameViewer,
  markStopped,
  notLoggedInError,
  readCheckpoint,
  readLoggedInUserId,
  readSessionCache,
  SCAN_PACING,
  SESSION_CACHE_MAX_STALE_MS,
  sessionViewer,
  scanStopMessage,
  resolveScanSpeed,
  ScanCancelledError,
  ScanStoppedError,
  summarizeCheckpoint,
  TYPES,
  withoutAccount,
  type InstagramSession,
  type Request,
  type ScanCheckpoint,
  type ScanProgress,
  type ScanStopReason,
  type User,
  type ViewerProfile,
} from '@extension/shared';
import { sendMessageToBackground } from '@src/lib/utils';

/** The last loaded Instagram session, reused while the same account stays logged in. */
const SESSION_KEY = 'unfolks-session';

/** One checkpoint per Instagram account, so switching accounts keeps each one's wait. */
const checkpointKey = (viewerId: string) => `unfolks-scan-checkpoint:${viewerId}`;

let viewer: ViewerProfile | undefined;
let setup: Promise<Instagram> | null = null;
/** The account `setup` was started for. */
let loadedUserId: string | null = null;
let scanning = false;
let scanAbort: AbortController | null = null;
/** The account session the running scan uses, once it is loaded. */
let scanInstagram: Instagram | null = null;
let lastProgress: ScanProgress | null = null;
let rateLimitUntil = 0;

function send(message: Request) {
  sendMessageToBackground(message).catch(console.error);
}

function pushProgress(progress: ScanProgress) {
  rateLimitUntil = progress.retryInMs && progress.retryInMs > 0 ? Date.now() + progress.retryInMs : 0;
  lastProgress = progress;
  send({
    type: TYPES.PROGRESS,
    phase: progress.phase,
    current: progress.current,
    total: progress.total,
    retryInMs: progress.retryInMs,
    // Chrome slows timers in background tabs down to about one step a minute.
    tabHidden: document.visibilityState === 'hidden',
  });
}

function pushScanState() {
  if (!scanning) return;
  const base = lastProgress ?? { phase: 'following', current: 0, total: 0 };
  const remaining = rateLimitUntil - Date.now();
  pushProgress({ ...base, retryInMs: remaining > 0 ? remaining : undefined });
}

document.addEventListener('visibilitychange', () => {
  if (scanning) pushScanState();
});

function pushViewer() {
  if (!viewer) return;
  send({ type: TYPES.SET_VIEWER_DATA, viewer });
}

async function readStoredSession(): Promise<unknown> {
  try {
    const stored = await chrome.storage.local.get(SESSION_KEY);
    return stored[SESSION_KEY];
  } catch (error) {
    console.error('Failed to read saved session', error);
    return undefined;
  }
}

async function storeSession(session: InstagramSession | null) {
  try {
    const cached = session ? createSessionCache(session, Date.now()) : null;
    if (cached) await chrome.storage.local.set({ [SESSION_KEY]: cached });
    else await chrome.storage.local.remove(SESSION_KEY);
  } catch (error) {
    console.error('Failed to save session', error);
  }
}

function readPageHtml(): string {
  return Array.from(document.scripts, script => script.textContent ?? '')
    .filter(hasPageViewer)
    .join('\n');
}

/**
 * The session of the account the `ds_user_id` cookie names. The profile comes
 * from the page itself; a page loaded before an account switch carries the
 * previous account, so then the saved copy or a fresh home page is used.
 */
async function loadSession(userId: string, pageHtml: string): Promise<InstagramSession> {
  const toSession = (viewer: ViewerProfile): InstagramSession => ({
    config: { viewerId: userId, csrf_token: '', viewer },
  });

  const fromPage = extractPageViewer(pageHtml, userId);
  if (fromPage) {
    const session = toSession(fromPage);
    await storeSession(session);
    return session;
  }

  const stored = await readStoredSession();
  const now = Date.now();
  const cached = readSessionCache(stored, userId, now);
  if (cached) return cached;

  let failure: unknown;
  try {
    const fresh = extractPageViewer(await fetchHomePage(), userId);
    if (fresh) {
      const session = toSession(fresh);
      await storeSession(session);
      return session;
    }
  } catch (error) {
    failure = error;
  }

  // Rate limited or Instagram is down: an older copy of the same account still works.
  const stale = readSessionCache(stored, userId, now, SESSION_CACHE_MAX_STALE_MS);
  if (stale) return stale;
  // Nothing saved: the cookies are enough to scan, only the profile card stays empty.
  const fromCookies = createCookieSession(document.cookie);
  if (fromCookies) return fromCookies;
  throw failure ?? new Error('Instagram session data is unavailable');
}

/**
 * Load the session once per account. A failed attempt is dropped so the next
 * request tries again, instead of leaving this tab unable to scan until it is
 * reloaded. Cookies are shared by all tabs, so a switch made in another tab
 * also replaces the session here.
 */
function ensureInstagram(): Promise<Instagram> {
  if (setup && loadedUserId && accountChanged(loadedUserId, document.cookie)) {
    setup = null;
    // Requests now go out as the new account; the running scan would mix the two.
    // A scan still waiting for its session simply gets the new one.
    if (scanInstagram) scanAbort?.abort();
  }

  if (!setup) {
    const userId = readLoggedInUserId(document.cookie);
    loadedUserId = userId;
    const attempt = (async () => {
      if (!userId) {
        await storeSession(null);
        throw notLoggedInError();
      }
      const pageHtml = readPageHtml();
      const session = await loadSession(userId, pageHtml);
      if (loadedUserId === userId) {
        viewer = sessionViewer(session);
        pushViewer();
      }
      const pageIsStale = hasPageViewer(pageHtml) && !extractPageViewer(pageHtml, userId);
      return new Instagram(session, pageIsStale);
    })();
    setup = attempt;
    attempt.catch(() => {
      if (setup === attempt) setup = null;
    });
  }
  return setup;
}

/** Tell the panel who is logged in now, loading the account first when it changed. */
function syncViewer() {
  const before = setup;
  ensureInstagram()
    .then(() => {
      // A new session already announced its account.
      if (setup === before) pushViewer();
    })
    .catch(() => {
      // Signed out or offline: reported when a scan or unfollow is requested.
    });
}

function checkAccount() {
  // Hidden tabs catch up when shown, unless their scan has to stop now.
  if (document.visibilityState === 'hidden' && !scanning) return;
  if (loadedUserId ? accountChanged(loadedUserId, document.cookie) : readLoggedInUserId(document.cookie)) syncViewer();
}

// Instagram can switch accounts without a message to us; the cookie is what changes.
(globalThis as { cookieStore?: EventTarget }).cookieStore?.addEventListener('change', checkAccount);
window.addEventListener('focus', checkAccount);
document.addEventListener('visibilitychange', checkAccount);

// Being logged out is normal while browsing; it is reported when a scan or unfollow is requested.
ensureInstagram().catch(error => {
  if (!(error instanceof AuthenticationError)) captureException(error as Error);
});

async function loadCheckpoint(viewerId: string): Promise<ScanCheckpoint | null> {
  const key = checkpointKey(viewerId);
  try {
    const stored = await chrome.storage.local.get(key);
    const checkpoint = readCheckpoint(stored[key], viewerId, Date.now());
    // Expired or unreadable data is removed rather than left on the computer.
    if (!checkpoint && stored[key] !== undefined) await chrome.storage.local.remove(key);
    return checkpoint;
  } catch (error) {
    console.error('Failed to read scan checkpoint', error);
    return null;
  }
}

async function saveCheckpoint(checkpoint: ScanCheckpoint) {
  try {
    await chrome.storage.local.set({ [checkpointKey(checkpoint.viewerId)]: checkpoint });
  } catch (error) {
    console.error('Failed to save scan checkpoint', error);
  }
}

async function clearCheckpoint(viewerId: string) {
  try {
    await chrome.storage.local.remove(checkpointKey(viewerId));
  } catch (error) {
    console.error('Failed to clear scan checkpoint', error);
  }
}

async function pushCheckpointInfo() {
  try {
    const instagram = await ensureInstagram();
    const checkpoint = await loadCheckpoint(instagram.viewerId);
    const usable = checkpoint && (hasProgress(checkpoint) || checkpoint.cooldownUntil > Date.now());
    send({ type: TYPES.CHECKPOINT_INFO, checkpoint: usable ? summarizeCheckpoint(checkpoint) : null });
  } catch {
    // Signed out: the saved scan cannot be read for this account, but it is not gone either.
  }
}

/** One line for bug reports: version, where the scan stopped, and what Instagram sent. */
function describeFailure(instagram: Instagram, error: unknown): string {
  const parts = [`v${chrome.runtime.getManifest().version}`];
  const progress = instagram.progress;
  if (progress) parts.push(`${progress.phase} ${progress.current}/${progress.total}`);
  const http = instagram.lastHttp;
  if (http) parts.push(`HTTP ${http.status}${http.message ? ` "${http.message}"` : ''}`);
  else if (error instanceof Error && error.message) parts.push(error.message.slice(0, 120));
  return parts.join(' · ');
}

/** Every request gets an answer, so the panel never waits on a spinner forever. */
function reportFailure(error: unknown, user?: User, errorDetail?: string) {
  const deletedId = user?.id;

  if (error instanceof AuthenticationError) {
    send({ type: TYPES.AUTH_ERROR, errorMessage: error.message, deletedId });
    return;
  }

  if (error instanceof ActionBlockedError) {
    send({
      status: false,
      type: TYPES.ACTION_BLOCKED,
      user,
      deletedId,
      errorMessage: error.message,
      cooldownMs: error.cooldownMs,
    });
    return;
  }

  if (!user) captureException(error as Error, errorDetail ? { detail: errorDetail } : undefined);
  send({
    status: false,
    type: TYPES.ERROR,
    user,
    deletedId,
    errorMessage: error instanceof Error ? error.message : undefined,
    errorDetail,
  });
}

function stopReasonOf(error: unknown): ScanStopReason {
  if (error instanceof ScanStoppedError) return error.reason;
  if (error instanceof AuthenticationError) return 'auth';
  return 'error';
}

/** Keep the progress of a scan that stopped, and tell the panel it can resume. */
async function handleScanFailure(instagram: Instagram, error: unknown) {
  if (accountChanged(instagram.viewerId, document.cookie)) {
    // Part of the progress may have been answered for the new account, so none of it is kept.
    await clearCheckpoint(instagram.viewerId);
    send({ type: TYPES.SCAN_CANCELLED, checkpoint: null });
    syncViewer();
    return;
  }

  if (error instanceof ScanCancelledError) {
    // Cancelling is the user's call, so there is no wait: whatever was loaded stays for Resume.
    const checkpoint = instagram.checkpoint;
    const keep = checkpoint && hasProgress(checkpoint);
    if (keep) await saveCheckpoint(checkpoint);
    else await clearCheckpoint(instagram.viewerId);
    send({ type: TYPES.SCAN_CANCELLED, checkpoint: keep ? summarizeCheckpoint(checkpoint) : null });
    return;
  }

  const errorDetail = describeFailure(instagram, error);
  const reason = stopReasonOf(error);
  const checkpoint = instagram.checkpoint;
  const keep = checkpoint && (hasProgress(checkpoint) || error instanceof ScanStoppedError);

  if (!checkpoint || !keep) {
    reportFailure(error, undefined, errorDetail);
    return;
  }

  const stopped = markStopped(checkpoint, reason, Date.now());
  await saveCheckpoint(stopped);
  if (reason === 'error') captureException(error as Error, { detail: errorDetail });

  send({
    type: TYPES.SCAN_STOPPED,
    stopReason: reason,
    errorMessage: error instanceof Error ? error.message : scanStopMessage('error'),
    errorDetail,
    checkpoint: summarizeCheckpoint(stopped),
  });
}

async function scan(request: Request) {
  if (scanning) {
    pushScanState();
    return;
  }

  scanning = true;
  scanAbort = new AbortController();
  let instagram: Instagram | null = null;
  try {
    instagram = await ensureInstagram();
    scanInstagram = instagram;
    const saved = await loadCheckpoint(instagram.viewerId);

    // Asking Instagram again before the wait is over only gets refused, and can escalate.
    if (saved && saved.cooldownUntil > Date.now()) {
      send({
        type: TYPES.SCAN_STOPPED,
        stopReason: saved.stopReason ?? 'rate',
        errorMessage: scanStopMessage(saved.stopReason ?? 'rate'),
        checkpoint: summarizeCheckpoint(saved),
      });
      return;
    }

    const resume = request.resume && saved && hasProgress(saved) ? saved : null;
    if (!resume) await clearCheckpoint(instagram.viewerId);

    const { users, incomplete } = await instagram.getPeople({
      pacing: SCAN_PACING[resolveScanSpeed(request.scanSpeed)],
      resume,
      onProgress: pushProgress,
      onCheckpoint: checkpoint => void saveCheckpoint(checkpoint),
      signal: scanAbort.signal,
    });
    if (accountChanged(instagram.viewerId, document.cookie)) throw new ScanCancelledError();
    await clearCheckpoint(instagram.viewerId);
    send({ users, viewer: sessionViewer(instagram.sharedData), incomplete, type: TYPES.SET_PEOPLE });
  } catch (error) {
    if (instagram) await handleScanFailure(instagram, error);
    else reportFailure(error);
  } finally {
    scanning = false;
    scanAbort = null;
    scanInstagram = null;
    lastProgress = null;
  }
}

async function unfollow(request: Request & { user: User }) {
  try {
    const instagram = await ensureInstagram();
    // The list may have been scanned with another account; this tab would unfollow from the current one.
    if (request.expectedViewer && !isSameViewer(request.expectedViewer, sessionViewer(instagram.sharedData))) {
      // The panel is behind; this makes it drop the old list and show the current account.
      pushViewer();
      throw new AccountMismatchError();
    }

    // While Instagram is blocking this account, more actions only make it worse.
    const before = await loadCheckpoint(instagram.viewerId);
    if (before?.stopReason === 'blocked' && before.cooldownUntil > Date.now()) {
      throw actionBlockedError(before.cooldownUntil - Date.now());
    }

    const { status, deletedId } = await instagram.unFollow(request.user);
    send({ status, type: TYPES.UNFOLLOWED, user: request.user, deletedId });

    // An account unfollowed now must not come back from a resumed scan. A
    // running scan owns the checkpoint, so it is left alone then.
    if (scanning) return;
    const saved = await loadCheckpoint(instagram.viewerId);
    if (saved) await saveCheckpoint(withoutAccount(saved, request.user.id));
  } catch (error) {
    reportFailure(error, request.user);
  }
}

/** Builds the bug report the panel puts in an email. */
async function sendLogs(request: Request) {
  const instagram = await ensureInstagram().catch(() => null);
  const report = buildScanReport({
    version: chrome.runtime.getManifest().version,
    detail: request.errorDetail,
    note: request.errorMessage,
    progress: instagram?.progress ?? lastProgress,
    lastHttp: instagram?.lastHttp ?? null,
    scanning,
    tabHidden: document.visibilityState === 'hidden',
    userAgent: navigator.userAgent,
    log: instagram?.log ?? [],
  });
  send({ type: TYPES.LOGS_REPORT, report });
}

async function discardCheckpoint() {
  try {
    const instagram = await ensureInstagram();
    const saved = await loadCheckpoint(instagram.viewerId);
    // The wait after a rate limit outlives the saved progress.
    if (saved && saved.cooldownUntil > Date.now()) {
      await saveCheckpoint({ ...saved, following: [], followingCursor: undefined, followingDone: false });
    } else {
      await clearCheckpoint(instagram.viewerId);
    }
  } finally {
    await pushCheckpointInfo();
  }
}

chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
  sendResponse({ reply: 'ok' });

  switch (request.type) {
    case TYPES.GET_VIEWER_DATA:
      syncViewer();
      return;
    case TYPES.GET_SCAN_STATE:
      pushScanState();
      return;
    case TYPES.GET_PEOPLE:
      void scan(request);
      return;
    case TYPES.UNFOLLOW:
      void unfollow(request);
      return;
    case TYPES.GET_CHECKPOINT:
      if (!scanning) void pushCheckpointInfo();
      return;
    case TYPES.CANCEL_SCAN:
      scanAbort?.abort();
      return;
    case TYPES.SEND_LOGS:
      void sendLogs(request);
      return;
    case TYPES.DISCARD_CHECKPOINT:
      if (!scanning) void discardCheckpoint();
      return;
  }
});
