/**
 * Bootstrap: apply display settings, register routes, wire the app bar, and
 * start the service worker.
 */

import { APP, isStagingHost } from './config.js';
import { $, el, icon, toast, mount, remount } from './util.js';
import { applySettings, connection, isConfigured } from './state.js';
import { db } from './storage/index.js';
import { connectionStatus } from './data-source.js';
import { route, startRouter, navigate, currentPath, currentPattern } from './router.js';
import { recordFailure } from './failures.js';
import { renderHome } from './views/home.js';
import { renderSetup } from './views/setup.js';
import { renderJoin } from './views/join.js';
import { renderInvite } from './views/invite.js';
import { renderStudentList, renderStudentFill } from './views/student.js';
import { renderInstructor, renderCadre } from './views/instructor.js';
import { renderFormCreator } from './views/formCreator.js';
import { renderAdmin } from './views/admin.js';
import { renderSettings } from './views/settings.js';
import {
  primeOverlay, flushQueue, onQueueChange, queueState, setSubmitReplayer,
} from './storage/index.js';
import { currentIdToken } from './auth.js';
import { submitViaProxy } from './storage/proxy.js';

applySettings();

/* ------------------------------------------------------------------ *
 * routes
 * ------------------------------------------------------------------ */

/** Sends anyone who has not finished setup to the wizard. */
const requireSetup = () => (isConfigured() ? null : '/setup');

route('/', () => navigate('/home', { replace: true }));
route('/setup', ({ outlet, query }) => renderSetup(outlet, { rerun: query.get('rerun') === '1' }),
  { title: 'Setup' });
route('/join', ({ outlet, query }) => renderJoin(outlet, { query }), { title: 'Join' });
route('/home', ({ outlet }) => renderHome(outlet), { guard: requireSetup, title: 'Home' });

route('/student', ({ outlet }) => renderStudentList(outlet), { guard: requireSetup, title: 'Cadet' });
route('/student/fill/:id', ({ outlet, params }) => renderStudentFill(outlet, { params }),
  { guard: requireSetup, title: 'Feedback' });

route('/instructor', ({ outlet, query }) => renderInstructor(outlet, { query }),
  { guard: requireSetup, title: 'Instructor Panel' });
route('/instructor/create/:id', ({ outlet, params, query }) => renderFormCreator(outlet, { params, query }),
  { guard: requireSetup, title: 'Create Feedback' });

// The same screen as /instructor, pointed at the cadre and commander folders.
route('/cadre', ({ outlet, query }) => renderCadre(outlet, { query }),
  { guard: requireSetup, title: 'Cadre Panel' });

route('/admin/invite', ({ outlet }) => renderInvite(outlet),
  { guard: requireSetup, title: 'Invite' });
route('/admin', ({ outlet, query }) => renderAdmin(outlet, { query }),
  { guard: requireSetup, title: 'Database Administration' });

route('/settings', ({ outlet }) => renderSettings(outlet), { title: 'Settings' });

/* ------------------------------------------------------------------ *
 * app bar
 * ------------------------------------------------------------------ */

function buildAppBar() {
  const bar = $('#appbar');
  const conn = connection.get();

  // Beta feedback, 2 Nov: too easy to miss. It was `btn--ghost`, which is the
  // lowest-emphasis variant in the system — transparent background, transparent
  // border — and `btn--icon`, which forces a square and leaves no room for a
  // word. An arrow with no label beside a logo that is also clickable reads as
  // decoration.
  //
  // Labelled "Home" rather than "Back" because it calls navigate('/home')
  // unconditionally: it does not retrace a path, and for anyone who arrived by
  // join link or deep link there is no back to go to. The aria-label already
  // said "Back to home"; this just makes the screen say what it does.
  const back = el('button', {
    type: 'button', class: 'btn appbar__back', 'aria-label': 'Back to home',
    onclick: () => navigate('/home'),
  }, icon('arrowLeft'), el('span', { class: 'appbar__back-label' }, 'Home'));

  const brand = el('button', {
    type: 'button', class: 'appbar__brand',
    style: { background: 'none', border: '0', padding: '0', cursor: 'pointer', textAlign: 'left' },
    onclick: () => navigate('/home'),
  },
    el('span', { class: 'appbar__mark', 'aria-hidden': 'true' }, '931'),
    el('span', { style: { minWidth: '0' } },
      el('span', { class: 'appbar__title', style: { display: 'block' } }, APP.name),
      el('span', { class: 'appbar__sub', style: { display: 'block' } }, conn.orgName || 'Not configured')));

  const status = el('span', { class: 'conn', dataset: { status: 'unknown' }, id: 'conn-indicator' },
    el('span', { class: 'conn__dot' }),
    el('span', { class: 'conn__label' }, 'checking'),
    el('span', { class: 'visually-hidden' }, 'Database connection status'));

  // A persistent ribbon, not a dismissible toast. Staging is installed on real
  // phones during 1.4, where it has an icon and no address bar and is otherwise
  // indistinguishable from the live detachment's app. Anything that can be
  // dismissed will be dismissed, and then the one signal that this is not real
  // data is gone for the rest of the session.
  const stagingRibbon = isStagingHost()
    ? el('span', { class: 'appbar__staging', title: location.origin }, 'STAGING')
    : null;

  remount(bar, 
    back, brand,
    stagingRibbon,
    el('span', { class: 'appbar__spacer' }),
    buildQueuePill(),
    status,
    el('button', {
      type: 'button', class: 'btn btn--icon btn--ghost', 'aria-label': 'Settings',
      onclick: () => navigate('/settings'),
    }, icon('settings')));
}

/**
 * How long a connection reading is allowed to stand before it is taken again.
 *
 * The pill is refreshed on every navigation, and in proxy mode each refresh is
 * a request to the detachment's Apps Script deployment. Apps Script allows
 * thirty *simultaneous executions* across the whole account, so on a drill
 * night the cost of an untimed status pill is real: forty-five cadets moving
 * between the list and a form spend four or five executions each on it, and
 * every one of those is a slot a submission is queueing for.
 *
 * Thirty seconds is chosen against what the pill is for. It answers "is the
 * detachment's server reachable", which does not change minute to minute — and
 * the two things that *do* change it, the network flipping and the connection
 * being reconfigured, both refresh past the cache rather than waiting for it.
 */
const STATUS_TTL_MS = 30_000;

/** The last answer and when it was given, so navigation can reuse it. */
let lastStatus = null;

/** An in-flight check, so two callers at once make one request. */
let statusInFlight = null;

buildAppBar();
// The org name and connection live in the bar, so rebuild it when they change.
// A changed connection means the cached reading describes a server this device
// is no longer pointed at, so it is dropped rather than waited out.
connection.subscribe(() => {
  buildAppBar(); syncAppBar(); forgetStatus(); refreshStatus({ force: true });
});

/** Hides the back button on the home screen, where it has nowhere to go. */
function syncAppBar() {
  const path = currentPath();
  const atHome = path === '/home' || path === '/' || path === '/setup' || path === '/join';
  const back = $('#appbar .btn--icon');
  if (back) back.hidden = atHome;
}

/**
 * Connection pill: refreshed on navigation and when the network flips.
 *
 * @param {{force?: boolean}} options  `force` skips the cache, for the cases
 *   where the previous answer is known to be about a different server.
 */
async function refreshStatus({ force = false } = {}) {
  const node = $('#conn-indicator');
  if (!node) return;
  if (!isConfigured()) {
    node.dataset.status = 'unknown';
    node.querySelector('.conn__label').textContent = 'setup';
    return;
  }

  const paint = ({ status, detail }) => {
    node.dataset.status = status;
    node.querySelector('.conn__label').textContent = status;
    node.title = detail || '';
  };

  // Painted from the last answer rather than skipped: the app bar is rebuilt on
  // navigation, so a pill that returned early here would render blank.
  if (!force && lastStatus && Date.now() - lastStatus.at < STATUS_TTL_MS) {
    paint(lastStatus);
    return;
  }

  try {
    if (!statusInFlight) {
      statusInFlight = connectionStatus()
        .then((status) => ({ status: status.status, detail: status.detail || '' }))
        .catch((err) => ({ status: 'error', detail: err.message }))
        .finally(() => { statusInFlight = null; });
    }
    const answer = await statusInFlight;
    lastStatus = { ...answer, at: Date.now() };
    paint(answer);
  } catch (err) {
    // connectionStatus is caught above; this is anything the painting threw.
    node.dataset.status = 'error';
    node.querySelector('.conn__label').textContent = 'error';
    node.title = err.message;
  }
}

/** Drop the cached reading — the answer would be about a different server. */
function forgetStatus() {
  lastStatus = null;
  statusInFlight = null;
}

/**
 * Pending-write badge. Anything queued while offline is surfaced here rather
 * than silently held, and clicking it retries immediately.
 */
function buildQueuePill() {
  const pill = el('button', {
    type: 'button', class: 'conn queue-pill', id: 'queue-pill', hidden: true,
    title: 'Retry sending now',
    onclick: () => sendQueue({ manual: true }),
  }, icon('upload'), el('span', { id: 'queue-count' }, '0'));
  return pill;
}

async function refreshQueuePill(state = null) {
  const pill = $('#queue-pill');
  if (!pill) return;
  const { pending, draining } = state || await queueState();
  pill.hidden = pending === 0;
  pill.dataset.status = draining ? 'offline' : pending ? 'error' : 'ready';
  const count = $('#queue-count');
  if (count) count.textContent = draining ? 'sending…' : String(pending);
}

/**
 * How a queued proxy submission gets sent.
 *
 * Wired here because this is the only module above both `state.js` (the proxy
 * URL) and `auth.js` (the ID token); `queue.js` importing either would close a
 * cycle back through `storage/index.js`.
 *
 * **The token is deliberately not stored with the queued item.** It expires in
 * about an hour, so a stored one would usually be dead by the time the device
 * is back online — and a bearer token for a Google account sitting in IndexedDB
 * is worth more to anyone who picks the laptop up than the submission it would
 * send. The live session supplies it at replay time instead.
 *
 * Both "no proxy" and "signed out" are marked transient, which keeps the item
 * queued rather than dropping it. Neither is permanent: a cadet who signs back
 * in is the ordinary way this resolves, and `docs/RECOVERY.md`'s advice to sign
 * in again has to leave the feedback intact to be worth giving.
 */
setSubmitReplayer(async (data) => {
  const url = connection.get().proxyUrl;
  if (!url) {
    const err = new Error('This device is not connected to a submission service.');
    err.transient = true;
    throw err;
  }
  const idToken = currentIdToken();
  if (!idToken) {
    const err = new Error('Waiting for you to sign in again before sending.');
    err.transient = true;
    throw err;
  }
  return submitViaProxy(url, {
    idToken,
    requestId: data.requestId,
    formId: data.formId,
    answers: data.answers,
    schemaVersion: data.schemaVersion,
    flags: data.flags,
  }, { replay: true });
});

let flushing = false;
async function sendQueue({ manual = false } = {}) {
  if (flushing) return;
  flushing = true;
  try {
    const before = (await queueState()).pending;
    if (!before) {
      if (manual) toast('Nothing is waiting to send.', 'info', 2500);
      return;
    }
    const result = await flushQueue();
    if (result.sent) toast(`Sent ${result.sent} saved ${result.sent === 1 ? 'change' : 'changes'}.`, 'ok');
    else if (manual) toast('Still no connection — your work is safe on this device.', 'warn', 5000);
    // Said unconditionally, manual or not. This is the one path in the app that
    // throws somebody's work away, and it used to do it in silence.
    if (result.dropped) {
      toast(`${result.dropped} saved ${result.dropped === 1 ? 'change' : 'changes'} could not be sent `
        + 'and had to be discarded. Check with your cadre before redoing anything.', 'danger', 12000);
    }
  } catch (err) {
    if (manual) toast(err.message, 'danger', 6000);
  } finally {
    flushing = false;
    refreshQueuePill();
  }
}

onQueueChange((state) => refreshQueuePill(state));

window.addEventListener('online', () => {
  refreshStatus({ force: true });
  toast('Back online.', 'ok', 2500);
  sendQueue();
});
window.addEventListener('offline', () => {
  refreshStatus({ force: true });
  toast('Offline — your work is saved on this device and sent when you reconnect.', 'warn', 5000);
});

/* ------------------------------------------------------------------ *
 * start
 * ------------------------------------------------------------------ */

// Re-point the storage facade at whatever this device was set up with.
if (connection.get().backend) db.use(connection.get().backend);

startRouter($('#view'), {
  afterRender: (current) => {
    document.title = current.title ? `${current.title} · ${APP.name}` : APP.name;
    syncAppBar();
    refreshStatus();
    refreshQueuePill();
  },
});

// Restore anything queued from a previous session, then try to send it.
primeOverlay()
  .then(() => refreshQueuePill())
  .then(() => { if (navigator.onLine) sendQueue(); })
  .catch((err) => console.warn('[queue] could not restore', err));

/**
 * Bring the connected folder up to this build's schema before any view reads
 * it. A device opening a detachment's folder for the first time after an update
 * is the normal case, so this runs quietly and only speaks up if it did work.
 */
async function migrateIfNeeded() {
  if (!isConfigured()) return;
  try {
    const status = await db.migrationStatus();
    if (!status.pending.length) return;
    const busy = toast(`Updating your database to v${status.to}…`, 'info', 60000);
    const result = await db.migrate();
    busy.remove();
    if (result.ran.length) {
      toast(`Database updated from v${result.from} to v${result.to}.`, 'ok', 6000);
      console.info('[migrations]', result.ran, result.notes);
    }
  } catch (err) {
    console.error('[migrations]', err);
    toast(`Database update failed: ${err.message}`, 'danger', 12000);
  }
}

migrateIfNeeded();

/* ------------------------------------------------------------------ *
 * PWA plumbing
 * ------------------------------------------------------------------ */

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./service-worker.js').then((registration) => {
      registration.addEventListener('updatefound', () => {
        const installing = registration.installing;
        installing?.addEventListener('statechange', () => {
          if (installing.state === 'installed' && navigator.serviceWorker.controller) {
            // An installed app has no address bar to reload from, so the
            // notice has to carry the action itself.
            const notice = toast('An update is ready.', 'info', 15000);
            mount(notice, el('button', {
              type: 'button', class: 'btn btn--sm',
              style: { marginLeft: 'var(--sp-3)' },
              onclick: () => window.location.reload(),
            }, 'Reload'));
          }
        });
      });
    }).catch((err) => console.warn('[sw] registration failed', err));

    /*
     * A new worker took over while this page was still running.
     *
     * `skipWaiting()` plus `clients.claim()` means a new worker activates
     * immediately, and `activate` deletes the previous cache. This page keeps
     * running against modules from a build that no longer exists — and it
     * dynamic-imports several of them: migrations.js, storage/proxy.js,
     * data-source.js. Reaching one after the rollover gets code from the new
     * build into a page running the old one.
     *
     * Mid-submit, that costs a cadet their answers. Which is also why this
     * asks rather than reloads: a reload during a submission loses exactly
     * what it is meant to protect. The page keeps working until they say so.
     */
    let rolledOver = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (rolledOver) return;      // Fires again on every later claim.
      rolledOver = true;
      const notice = toast('This app has been updated in the background.', 'info', 0);
      mount(notice, el('button', {
        type: 'button', class: 'btn btn--sm',
        style: { marginLeft: 'var(--sp-3)' },
        onclick: () => window.location.reload(),
      }, 'Reload now'));
    });
  });
}

// Stashed so Settings can offer an explicit "Install this app" button.
window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  window.__nine31InstallPrompt = event;
});

/*
 * Client-side failures, counted as well as shown.
 *
 * Until 30 Nov 2026 an uncaught error left **no trace in a diagnostics file at
 * all** — the file counted Drive, proxy and queue failures and nothing the
 * client itself did. That gap had a cost the day it was closed: Det 752
 * reported a sign-in that "isn't logging in" with no message on screen, which
 * is precisely the shape of a rejection nobody caught, and the only instrument
 * that could have named it was a console on a machine nobody could reach.
 *
 * The code is fixed and the route is a pattern. **Never the message** — it
 * carries folder names, emails and free text, and the diagnostics file's whole
 * value is that a cadre member can read it before pressing send.
 */
window.addEventListener('unhandledrejection', (event) => {
  console.error('[unhandled]', event.reason);
  recordFailure('client', 'unhandled-rejection', currentPattern());
  toast(event.reason?.message || 'Something went wrong.', 'danger', 6000);
});

/*
 * Synchronous throws, which never reach `unhandledrejection`.
 *
 * Deliberately silent on screen. By the time one of these fires the render it
 * interrupted has usually already left a blank panel, and a toast on top of a
 * blank page tells somebody what they can already see. It is recorded so the
 * file can say it happened.
 *
 * `error` also fires for a stylesheet or image that failed to load, where there
 * is no exception object — worth telling apart, because a missing asset after a
 * service-worker update is a different fault from a bug in a view.
 */
window.addEventListener('error', (event) => {
  recordFailure('client', event.error ? 'error' : 'resource', currentPattern());
});
