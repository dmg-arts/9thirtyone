/**
 * The file a detachment sends when something is wrong and nobody can look.
 *
 * A detachment's install runs on its own Drive and its own Apps Script
 * deployment, and deliberately not on ours — that is the privacy arrangement the
 * whole design rests on. The cost of it is that when something misbehaves there
 * is nothing to inspect. This is the one channel back, and it has to earn its
 * place twice over: useful enough to diagnose an install sight unseen, and safe
 * enough that a cadre member can read it before pressing send.
 *
 * WHAT THIS REPLACED
 *
 * There was a diagnostics download before this, and it was a device dump: app
 * version, the connection record, display settings, round-trip times, user
 * agent. It described the browser rather than the install, and it was redacted
 * backwards — it hid `clientId`, which `config.js` says outright is public, while
 * emitting the detachment's name, its Drive folder id and URL, and the proxy URL
 * verbatim. That last one is capability-bearing: `doGet` verifies no token, so
 * anyone holding the URL can wake and poll a detachment's Apps Script quota.
 *
 * WHAT IS DELIBERATELY NOT HERE
 *
 *   - The roster, and anything derived from it but the counts.
 *   - Any free text at all: no audit summaries, no deletion reasons, no answers.
 *   - Queue paths. Receipts are stored as `receipts/<requestId>/<username>.json`,
 *     so a list of paths is a list of usernames, and "we only sent the paths, not
 *     the payloads" would not have been true.
 *   - Adapter `status().detail`, which is a sentence containing the folder name.
 *   - **Any timestamp with a time component.** A submission logged to the second
 *     lines up against a receipt written moments later, which is the correlation
 *     `export-anon.js` exists to defeat; it survives having the names removed.
 *     Dates here are months. Round trips keep their *spacing* — that is what
 *     diagnoses a cold start — as an offset from the first one, which says how
 *     the calls were spaced without saying when they happened.
 *
 * HOW IT STAYS THAT WAY
 *
 * Every section is built by naming the fields that go in, never by taking an
 * object and deleting from it. A field is here because somebody decided it
 * should be, not because nobody remembered to remove it — the same construction
 * `stripResponse` uses in `export-anon.js`. When a new field appears on
 * `connection` or on an audit entry, it does not silently arrive in this file.
 *
 * `tests/unit/diagnostics.test.mjs` searches the serialised text for seeded
 * names, emails, folder ids and the org name, rather than checking fields — a
 * field-by-field assertion only proves the fields somebody thought of are clean.
 */

import { APP, GOOGLE_CLIENT_ID, DB_LAYOUT, effectiveRoles } from './config.js';
import { connection, settings } from './state.js';
import { db } from './storage/index.js';
import {
  proxyTimings, proxyTimingSummary, checkProxy, isProxyUrl, fetchOverview,
} from './storage/proxy.js';
import { queueState } from './storage/queue.js';
import { failureCounts } from './failures.js';
import { currentIdToken, currentUser } from './session.js';

/**
 * Proxy mode, asked locally.
 *
 * `usingProxy()` lives in `js/data-source.js`, and this asks `connection`
 * directly instead — one line, and the same answer.
 *
 * The reason is dependency direction rather than any bug. `js/app.js` imports
 * `js/views/settings.js`, which imports this file, so anything this file
 * imports is pulled into the app's startup path. Diagnostics is a leaf concern:
 * it reads state, it does not drive it. `js/failures.js` was split out of this
 * same file on the same principle, when storage needed to record a failure and
 * importing diagnostics would have dragged storage in behind it.
 *
 * `state`, `session` and `storage/proxy` are all narrow; data-source is not.
 */
const viaProxy = () => Boolean(connection.get().proxyUrl);

/** Dates become months — the same reduction, and for the same reason, as export-anon.js. */
function toMonth(value) {
  const text = String(value || '');
  return /^\d{4}-\d{2}/.test(text) ? text.slice(0, 7) : null;
}

/**
 * Runs one section, and never lets it take the file down with it.
 *
 * Half the reason to ask for this file is that something is broken, so sections
 * failing is the expected case, not the exceptional one. A builder that threw on
 * the first missing folder would be useless exactly when it was needed. An
 * unavailable section says so and the rest of the file still arrives.
 */
async function section(fn) {
  try {
    const value = await fn();
    return value === undefined ? 'unavailable' : value;
  } catch {
    return 'unavailable';
  }
}

/** Which Client ID is in use, without reproducing it. */
function clientIdKind(clientId) {
  if (!clientId) return 'absent';
  return clientId === GOOGLE_CLIENT_ID ? 'shared-default' : 'custom';
}

/**
 * Browser and platform, coarsened.
 *
 * The full user-agent string is a fingerprint, and a detachment-level report
 * does not need one. Family and major version answer every question this file
 * exists to answer — "is this Safari on an old iPad" — and nothing else.
 */
function platform() {
  const ua = String(navigator.userAgent || '');
  const browser = [
    [/Edg\/(\d+)/, 'Edge'],
    [/OPR\/(\d+)/, 'Opera'],
    [/Firefox\/(\d+)/, 'Firefox'],
    [/Chrome\/(\d+)/, 'Chrome'],
    [/Version\/(\d+).*Safari/, 'Safari'],
  ].reduce((found, [re, name]) => found || (re.test(ua) ? `${name} ${ua.match(re)[1]}` : null), null);

  const os = [
    [/iPhone|iPad|iPod/, 'iOS'],
    [/Android/, 'Android'],
    [/Mac OS X/, 'macOS'],
    [/Windows/, 'Windows'],
    [/Linux/, 'Linux'],
  ].reduce((found, [re, name]) => found || (re.test(ua) ? name : null), null);

  return {
    browser: browser || 'unrecognised',
    os: os || 'unrecognised',
    online: navigator.onLine,
    secureContext: window.isSecureContext,
    standalone: window.matchMedia('(display-mode: standalone)').matches,
    touch: navigator.maxTouchPoints > 0,
  };
}

/**
 * Which build is actually executing.
 *
 * The largest blind spot in the old file. This is a PWA: a device whose service
 * worker is still serving an old shell is running code that was replaced, and
 * every report from it describes a build that no longer exists. `caches.keys()`
 * names the shells present, and `activate` prunes to one — so more than one
 * entry here means an update that did not finish.
 */
async function build() {
  const caches = 'caches' in window
    ? (await window.caches.keys()).filter((k) => k.startsWith('nine31-shell-'))
    : [];

  let worker = 'unsupported';
  if (navigator.serviceWorker) {
    const registration = await navigator.serviceWorker.getRegistration();
    worker = registration
      ? {
        active: registration.active?.state || null,
        waiting: Boolean(registration.waiting),
        installing: Boolean(registration.installing),
        controlling: Boolean(navigator.serviceWorker.controller),
      }
      : 'not registered';
  }

  return {
    appVersion: APP.version,
    schemaVersion: APP.schemaVersion,
    // Which copy of the app this is. Without it a file from staging and a file
    // from production are identical, which matters from 1.4 on: diagnostics
    // becomes the release-gate artefact, and "the numbers improved" is worth
    // nothing if nobody can tell which host produced them.
    //
    // Safe under this file's own contract. The origin is the app's public
    // address, the same string for every detachment on it, and it addresses the
    // publisher rather than anybody's data — unlike the proxy URL, which is a
    // working endpoint and stays out.
    origin: location.origin,
    shellCaches: caches,
    serviceWorker: worker,
  };
}

/**
 * Who is signed in on this device, as roles and nothing else.
 *
 * Added 30 Nov 2026, and the reason is specific. Det 752 reported staff refused
 * at the instructor and cadre gates while the database administrator gate let
 * them through, and **no diagnostics field could say what roles those accounts
 * held** — the roster is excluded by design, and the session was not reported at
 * all. The one fact that would have answered it in a second was missing.
 *
 * **Both lists, because the divergence is the bug.** `hasRole()` and the route
 * guards read `effectiveRoles`, where cadre implies instructor and commander
 * implies both; `signInWithGoogle`'s own check reads the literal roster strings.
 * When those two disagree an account passes one gate and is refused at another,
 * so printing them side by side makes that visible instead of inferred.
 *
 * **Safe under this file's contract, and the line is worth stating.** Role ids
 * are a closed set of fixed identifiers — `student`, `instructor`, `cadre`,
 * `commander`, `admin` — carrying no name, no email, no username and no AS
 * level. They describe the person *generating and sending the file*, which makes
 * this self-disclosure rather than exposure of a third party. At a five-person
 * detachment a role set may well identify its holder; that is acceptable only
 * because the holder is the sender, and it is why nothing here is ever recorded
 * about anybody else.
 *
 * Read from `session.js` and `config.js` directly rather than through
 * `auth.js`'s `activeRoles()`, which is the same expression. auth.js pulls in
 * data-source, and this file's whole dependency discipline is that it imports
 * only narrow leaves — see the note at the top.
 */
function session() {
  const who = currentUser();
  if (!who) return { signedIn: false };
  const roles = who.roles || [];
  return {
    signedIn: true,
    roles: [...roles],
    effectiveRoles: effectiveRoles(roles),
  };
}

/** How this device is pointed at a detachment, with nothing that addresses it. */
function install() {
  const conn = connection.get();
  return {
    backend: conn.backend || 'none',
    clientId: clientIdKind(conn.clientId),
    proxyConfigured: Boolean(conn.proxyUrl),
    // Whether the stored URL is even the right shape. A deployment pasted from
    // the wrong place is a common enough setup failure to be worth one boolean,
    // and it needs none of the URL to answer.
    proxyUrlWellFormed: conn.proxyUrl ? isProxyUrl(conn.proxyUrl) : null,
    connectedMonth: toMonth(conn.connectedAt),
    // Display preferences only: these change what a screenshot looks like,
    // which is worth knowing when somebody reports a layout fault. Named
    // individually rather than spread, so a future preference holding something
    // about a person does not arrive here by default.
    display: {
      theme: settings.get().theme || null,
      palette: settings.get().palette || null,
      contrast: settings.get().contrast || null,
      textSize: settings.get().textSize || null,
      reduceMotion: Boolean(settings.get().reduceMotion),
    },
  };
}

/**
 * The submission server, including the version it is actually running.
 *
 * `checkProxy` has always returned the deployed `PROXY_VERSION` and the client
 * has always discarded it — nothing compares it to anything, so a detachment on
 * a stale `Code.gs` reports perfectly healthy. It is one unauthenticated GET
 * that costs no `UrlFetch` quota, and it is the difference between fixing
 * something and guessing.
 *
 * **And the version alone is not enough**, which took until 9 Dec 2026 to
 * notice. `PROXY_VERSION` moves at a release; `BUILD` moves on every edit, and
 * `doGet` has returned both since 1.4 while `checkProxy` passed on only the
 * first. Two pastes of the same release — which is exactly what a fix after a
 * paste produces — were indistinguishable from each other in this file. `build`
 * is now carried, so "did the paste take" is answerable from an artefact the
 * detachment sends rather than from a `curl` only the developer can run.
 */
async function proxy() {
  const conn = connection.get();
  if (!conn.proxyUrl) return { configured: false };

  const rows = proxyTimings();
  const first = rows.length ? Date.parse(rows[0].at) : 0;

  const summary = proxyTimingSummary(rows);
  // `since` is a precise timestamp; the count it summarises is not.
  delete summary.since;

  return {
    configured: true,
    deployment: await section(async () => {
      const result = await checkProxy(conn.proxyUrl);
      return result.ok
        ? {
          reachable: true,
          version: result.version,
          // The content fingerprint, which is what makes a redeploy verifiable
          // when the version has not moved — and which is the whole question
          // between two pastes of the same release. See `checkProxy`.
          build: result.build,
          configured: result.configured,
          ms: result.ms,
        }
        : {
          reachable: false,
          // **Which of six faults it was, added 10 Dec 2026.**
          //
          // `checkProxy` refuses for six distinct reasons and this block used to
          // report all of them as one word, so the field read as "could not
          // connect" when it also covers *answered perfectly, Script Properties
          // missing* and *answered with Google's sign-in page*. A staging file on
          // 10 Dec cost three exchanges to work out, and the answer was in the
          // branch all along.
          //
          // Safe under this file's own contract: a closed set of failure-mode
          // names. It says nothing about the URL, the detachment or any person —
          // `tests/unit/diagnostics.test.mjs` holds the set closed, so a seventh
          // branch has to be decided about rather than arriving as `null`.
          reason: result.reason || null,
        };
    }),
    summary,
    // Spacing without wall-clock: how far each call sat from the first one in
    // the buffer, which is what shows a cold start followed by warm calls.
    roundTrips: rows.map((r) => ({
      action: r.action,
      ms: r.ms,
      // `ok` is "the server answered". `accepted` is "the server said yes".
      // A refused deleteRequest reads ok:true exactly like a completed one,
      // which is how a refusal looked identical to a success on 30 Oct.
      ok: r.ok,
      accepted: r.accepted === undefined ? null : r.accepted,
      sinceFirstMs: first ? Date.parse(r.at) - first : null,
    })),
  };
}

/**
 * Whether the folder tree is intact.
 *
 * `listFolders` returns folder names and nothing else, which is the only reason
 * this is safe to include: a *file* listing of `receipts/` would be a list of
 * usernames, because that is how receipts are stored.
 *
 * Only the Drive and local-folder adapters have it. IndexedDB has no folders to
 * miss, and proxy mode has no adapter on this device at all, so both report
 * unavailable rather than pretending to an answer.
 */
async function layout() {
  // In proxy mode this device never reads the folder directly, so an empty or
  // failing listing says nothing about the detachment's tree — only about this
  // laptop. Reporting it as a missing-folder finding would send somebody
  // looking for damage that is not there.
  if (viaProxy()) return 'not readable from this device (proxy mode)';
  if (typeof db.adapter?.listFolders !== 'function') return 'unavailable';
  const expected = Object.values(DB_LAYOUT.folders);
  const present = (await db.adapter.listFolders('')).map((f) => f.name || f);
  return {
    expected: expected.length,
    missing: expected.filter((name) => !present.includes(name)),
  };
}

/**
 * Builds the whole report.
 *
 * @returns {Promise<object>} ready to serialise; never throws.
 */
export async function buildDiagnostics() {
  const conn = connection.get();

  return {
    format: 'nine31-diagnostics',
    appVersion: APP.version,
    schemaVersion: APP.schemaVersion,
    generatedMonth: toMonth(new Date().toISOString()),

    // Stated in the file, so the person sending it can check rather than trust.
    redacted: {
      roster: 'never included',
      feedback: 'never included',
      freeText: 'never included, including audit summaries and deletion reasons',
      detachmentName: 'removed',
      folderId: 'removed',
      proxyUrl: 'removed — it is a working address, kept out of a file that travels',
      timestamps: 'reduced to the month; round trips keep spacing, not wall-clock',
      clientId: 'reported as shared-default, custom or absent',
      session: 'role identifiers only — never the name, email or username',
    },
    notice: 'Technical information about this installation only. It contains no '
      + 'roster, no feedback and no free text, and nothing here identifies a cadet.',

    build: await section(build),
    install: install(),
    session: session(),
    platform: platform(),
    proxy: await section(proxy),

    // Where the folder's schema stands against this build — behind, level, or
    // mid-migration.
    // Proxy mode holds no adapter on this device, so `migrationStatus` throws
    // and the section read `"unavailable"` — indistinguishable from a real
    // failure, which is how both of Det 752's 23 Nov files reported it. Say
    // which it is, the way the folder section already does.
    schema: viaProxy()
      ? 'not readable from this device (proxy mode)'
      : await section(() => db.migrationStatus()),

    // Enough to tell a five-person pilot from a full wing, which is what decides
    // whether a slow screen is a defect or a volume.
    //
    // The response numbers come from `responses/_counts.json`, and that document
    // is deliberately best-effort: a submission writes its own file and touches
    // no shared index, because a read-modify-write on a counter is exactly what
    // two simultaneous submissions would clobber. Readers repair it instead. So
    // a zero here means "nobody has opened a panel since these arrived" as often
    // as it means "none", and reporting the number without saying so would send
    // somebody looking for a bug in a detachment that simply has not been read
    // yet. `students` and `requests` are counted directly and are exact.
    scale: await section(async () => {
      // Proxy mode has no storage adapter to ask, so the counts come from the
      // server — the same fork the Home screen and the Database tab make. This
      // is a round trip, but the file is generated deliberately and rarely.
      const stats = viaProxy()
        ? (await fetchOverview(connection.get().proxyUrl, currentIdToken())).stats
        : await db.stats();
      const counts = viaProxy() ? { byRequest: {} } : await db.responseCounts();
      // Named rather than spread, like everything else here: a field added to
      // `db.stats()` later should have to be let in, not arrive.
      return {
        forms: stats.forms,
        requests: stats.requests,
        openRequests: stats.openRequests,
        // The roster headcount, and the only population count proxy mode can
        // actually answer today. `readStats` has returned it since proxy mode
        // shipped; this block never named it, so it was served on every overview
        // and discarded here — invisibly, because `JSON.stringify` drops an
        // undefined value and a field nobody named looks exactly like a field the
        // server declined to send. Found 7 Dec 2026, from a file that could not
        // say whether 117 `account.created` entries meant a roster with
        // duplicates on it. The four below need a paste — `readStats` answers
        // all four from `PROXY_VERSION` 1.5.0, and until a detachment deploys it
        // they stay undefined and absent from the file; this one never did.
        accounts: stats.accounts,
        students: stats.students,
        instructors: stats.instructors,
        admins: stats.admins,
        responses: stats.responses,
        responsesPerRequest: counts.byRequest || {},
        responseCountSource: viaProxy()
          ? 'server totals; per-request counts are not available in proxy mode'
          : 'index — best-effort, repaired when a panel reads responses',
      };
    }),

    health: {
      // The code, never the detail: every adapter's detail is a sentence with
      // the folder name in it.
      storage: await section(async () => (
        viaProxy() ? 'proxy — this device holds no folder access' : (await db.status()).status
      )),
      folders: await section(layout),
      queue: await section(async () => {
        const state = await queueState();
        return { pending: state.pending, draining: state.draining };
      }),
    },

    // What kinds of things have been done, never by whom or to what. The action
    // names are a closed set; everything else on an audit entry is identifying.
    activity: await section(async () => {
      const { loadAudit } = await import('./data-source.js');
      const entries = await loadAudit(3);
      const histogram = {};
      for (const entry of entries) {
        const key = `${toMonth(entry.at)} ${entry.action}`;
        histogram[key] = (histogram[key] || 0) + 1;
      }
      return histogram;
    }),

    failures: failureCounts(),

    // Named last because it is the one thing here that is not automatic: if the
    // proxy is configured but unreachable above, this says whether the device
    // even thinks it is online.
    reachability: {
      proxyConfigured: Boolean(conn.proxyUrl),
      online: navigator.onLine,
    },
  };
}

/** The filename, dated like every other export in the app. */
export function diagnosticsFilename() {
  return `nine31-diagnostics-${new Date().toISOString().slice(0, 10)}.json`;
}
