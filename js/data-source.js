/**
 * Where the app gets its data.
 *
 * There are two answers, and which one applies is a property of the
 * detachment, not of the person:
 *
 *   - **Proxy mode.** The detachment has deployed the Apps Script. The cadet has
 *     no Drive access at all; one call returns their assignments, the forms to
 *     render them, and what they have already submitted. The server decides what
 *     they may see.
 *   - **Direct mode.** No proxy. The cadet reads Drive themselves, which means
 *     they have Editor on the folder and can read every response in it. It works,
 *     and the setup guide is honest about what it costs.
 *
 * This module exists so that choice is made once, here, instead of at every
 * place a view touches storage. The views ask for what they need and do not
 * care which mode is in force — which matters most as cadre reads move across,
 * because there are far more of those and each would otherwise be a chance to
 * forget the branch.
 */

import { connection } from './state.js';
import { db } from './storage/index.js';
import {
  fetchBundle, fetchCatalog, fetchResponses, fetchAllResponses, fetchRoster, fetchAudit,
  fetchPeople,
  PROXY_SERVICE, PROXY_SERVICE_LEGACY,
  saveFormViaProxy, saveRequestViaProxy, deleteFormViaProxy, deleteRequestViaProxy,
  fetchPeopleSummary,
  deleteResponseViaProxy, createAccountViaProxy, updateAccountViaProxy,
  deleteAccountViaProxy, rolloverViaProxy, recordAuditViaProxy,
} from './storage/proxy.js';
import { currentIdToken, currentUser, IDENTITY_CHANGED } from './session.js';
import { ROLES, MINIMUM_PROXY_VERSION, proxyVersionAtLeast } from './config.js';
import { peopleScope } from './people-scope.js';
import { recent as recentAudit, record as recordAuditDirect } from './audit.js';

/** True when this detachment routes people through the submission proxy. */
export function usingProxy() {
  return Boolean(connection.get().proxyUrl);
}

/**
 * Whether this device can perform folder maintenance.
 *
 * Backup, restore, wipe, reindex and migrate all operate on the folder as a
 * whole, and the proxy deliberately exposes no action for any of them: an
 * endpoint that could empty a detachment's records on request is not one worth
 * having. They stay with whoever owns the folder — which is the account the
 * Apps Script itself runs as, so someone always can.
 */
export function canDoMaintenance() {
  return !usingProxy();
}

/** Connection state for the header, without needing a storage adapter. */
export async function connectionStatus() {
  if (usingProxy()) {
    const url = proxyUrl();
    try {
      // Bounded. This had no timeout at all, so a deployment that accepts a
      // connection and never answers left a promise pending for the life of the
      // page — and the header sat on whatever it last said, indefinitely. Shorter
      // than the submission timeout on purpose: this only paints a status pill,
      // and a pill that is late is worth less than one that is wrong.
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      let response;
      try {
        response = await fetch(url, { method: 'GET', redirect: 'follow', signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
      const body = await response.json();
      if (body?.service === PROXY_SERVICE) {
        // A server older than this client can answer some actions and not
        // others, so without this the first screen that needs a new one says
        // "That action is not implemented" — true, useless, and
        // indistinguishable from a bug.
        //
        // It is the pairing that matters, not the number: on ship day the
        // server moves first and the client follows days later, so a server
        // *ahead* of its client is normal and must stay quiet. Only behind is
        // worth saying, and the pill is where it belongs — persistent, and
        // visible before somebody opens the screen that would have failed.
        if (!proxyVersionAtLeast(body.version)) {
          return {
            status: 'error',
            detail: `Your detachment's submission server is version ${body.version || 'unknown'} `
              + `and this app needs ${MINIMUM_PROXY_VERSION}. Ask whoever installed it to paste `
              + 'the current Code.gs and deploy a new version.',
          };
        }
        return { status: 'ready', detail: 'Through your detachment\'s server' };
      }
      // The pre-rename script answers, so "did not answer properly" was both
      // wrong and unactionable. Settings already says what to do; the header
      // just has to stop calling it healthy.
      if (body?.service === PROXY_SERVICE_LEGACY) {
        return { status: 'error', detail: 'The server is running an older script — redeploy it.' };
      }
      return { status: 'error', detail: 'The submission service did not answer properly.' };
    } catch {
      return { status: 'offline', detail: 'Cannot reach the submission service.' };
    }
  }
  return db.status();
}

/**
 * Cached per page load.
 *
 * A cadet moves between the list and a form and back, and re-fetching the
 * bundle each time would be three round trips to Apps Script on a connection
 * that may be a phone on a bad campus signal. Cleared after a submission, which
 * is the only thing that changes what the bundle would say.
 */
let cached = null;

/**
 * A bundle fetched during sign-in, waiting for the session that will claim it.
 *
 * `resolveIdentity` fetches a cadet's bundle to find out who they are, and that
 * bundle is everything the feedback list is about to ask for. It could not
 * simply be cached: `startSession` fires IDENTITY_CHANGED immediately
 * afterwards, which clears `cached` by design, so the fetch was thrown away and
 * repeated one screen later — two round trips where the detachment can afford
 * one.
 *
 * Held beside the cache rather than in it, tagged with the email it describes,
 * and adopted only when the signed-in person matches. That keeps the guarantee
 * the IDENTITY_CHANGED listener exists for — nobody is ever served a bundle
 * belonging to someone else — while letting the one bundle that *is* theirs
 * survive the event.
 */
let carried = null;

/* ------------------------------------------------------------------ *
 * The proxy read cache
 *
 * Direct mode has had a 20-second cache since the beginning, in
 * `js/storage/index.js` — but it is keyed by Drive document path and sits
 * *inside* `db`, so proxy mode never reaches it: every read below returns from
 * its `usingProxy()` branch before `db` is touched. The result was that a cadre
 * member editing one feedback request paid five sequential Apps Script
 * executions, three of them the identical catalog.
 *
 * So the same idea, one level up, where the fork already lives. Same 20-second
 * window, and the same rule that a write clears what it could have changed.
 *
 * Everything is cleared on IDENTITY_CHANGED alongside the bundle. `people` is
 * additionally keyed by username, because it is narrowed per account and a
 * shared office laptop signs one person out and the next one in without ever
 * reloading the page.
 * ------------------------------------------------------------------ */

const PROXY_CACHE_MS = 20_000;
const proxyCache = new Map();

/**
 * Serves a proxy read from cache, or fetches and remembers it.
 *
 * The entry holds the **promise**, not the resolved value, so two callers
 * asking for the same read in the same tick share one Apps Script execution.
 *
 * That is not a micro-optimisation. `js/views/admin.js` renders the rollover
 * guard and the activity panel on one screen load, and Det 752's 23 Nov 2026
 * diagnostics show the resulting pair of `audit` calls arriving **1ms apart**,
 * each taking 15-32s against a 60s timeout — and on 9 Nov, each taking the full
 * 60s and failing. Remembering the resolved value could never have helped:
 * neither call had resolved when the other started.
 *
 * A rejection is dropped rather than remembered, so a read that failed once is
 * not served from cache for the rest of the window. The entry is only removed
 * if it is still this call's — a write may have cleared it, and a later caller
 * may already have put a fresh read in its place.
 */
async function viaCache(key, fetcher) {
  const hit = proxyCache.get(key);
  if (hit && Date.now() - hit.at < PROXY_CACHE_MS) return hit.promise;
  const promise = fetcher();
  proxyCache.set(key, { at: Date.now(), promise });
  try {
    return await promise;
  } catch (err) {
    if (proxyCache.get(key)?.promise === promise) proxyCache.delete(key);
    throw err;
  }
}

/**
 * Drops cached reads by action name. No argument drops everything.
 *
 * Written as one table below rather than as `forget()` calls scattered through
 * the writes, so that what a write invalidates can be read in one place and
 * checked against what it changes.
 */
function forget(...actions) {
  if (!actions.length) return proxyCache.clear();
  for (const key of [...proxyCache.keys()]) {
    if (actions.some((a) => key === a || key.startsWith(`${a}:`))) proxyCache.delete(key);
  }
  return undefined;
}

/**
 * What each kind of write can change.
 *
 * Deliberately generous. A stale read is a real bug and a wasted round trip is
 * only a slow screen, so where it was not obvious the entry clears more rather
 * than less — `overview` counts forms, requests and responses, so every write
 * touches it.
 */
const INVALIDATES = {
  // A form or request changes the catalog, the counts, and the By-instructor
  // view, which is built out of requests and forms.
  catalogWrite: ['catalog', 'overview', 'people'],
  // A deleted response changes the response sets and the counts.
  responseWrite: ['allResponses', 'responses', 'overview', 'people'],
  // An account change moves people between the roster and the tiers.
  rosterWrite: ['roster', 'people', 'overview'],
  auditWrite: ['audit'],
};

export function invalidateStudentData() {
  cached = null;
  carried = null;
  // A submission changes the response sets and the counts. It is nearly always
  // a cadet's own device, where nothing is reading those — but staff panels and
  // the cadet list can share a browser, and a stale count is cheap to avoid.
  forget(...INVALIDATES.responseWrite);
}

// The bundle belongs to one person. A shared office laptop signs one cadre
// member out and the next one in without ever reloading the page, so holding it
// past a sign-in would show them somebody else's feedback.
if (typeof window !== 'undefined') {
  window.addEventListener(IDENTITY_CHANGED, () => { cached = null; forget(); });
}

async function loadBundle() {
  if (cached) return cached;

  // Claimed by email, so a bundle fetched for one person can never be handed to
  // the next one to sign in on a shared device.
  const me = String(currentUser()?.email || '').trim().toLowerCase();
  if (carried && me && carried.email === me) {
    cached = carried.bundle;
    carried = null;
    return cached;
  }
  carried = null;

  const token = currentIdToken();
  if (!token) throw new Error('Your sign-in has expired. Sign in again.');
  cached = await fetchBundle(connection.get().proxyUrl, token);
  return cached;
}

/**
 * Everything the feedback list needs.
 *
 * @returns {Promise<{requests: object[], submitted: Set<string>, account: object|null}>}
 */
export async function loadAssignments(session) {
  if (usingProxy()) {
    const bundle = await loadBundle();
    return {
      requests: bundle.requests || [],
      submitted: new Set(bundle.submitted || []),
      account: bundle.account || null,
    };
  }

  const requests = await db.listRequests();
  const submitted = new Set();
  // Only ask about requests this cadet could actually answer; a receipt lookup
  // per request across a term's worth of closed forms is wasted reads.
  for (const request of requests) {
    if (await db.hasSubmitted(request.id, session.username)) submitted.add(request.id);
  }
  return { requests, submitted, account: null };
}

/**
 * One request, its form, and whether this cadet has already answered it.
 *
 * @returns {Promise<{request: object|null, form: object|null, submitted: boolean}>}
 */
export async function loadForFilling(session, requestId) {
  if (usingProxy()) {
    const bundle = await loadBundle();
    const request = (bundle.requests || []).find((r) => r.id === requestId) || null;
    const form = request ? (bundle.forms || {})[request.formId] || null : null;
    return {
      request,
      form,
      submitted: (bundle.submitted || []).includes(requestId),
    };
  }

  const request = await db.getRequest(requestId);
  const form = request ? await db.getForm(request.formId) : null;
  const submitted = request ? await db.hasSubmitted(requestId, session.username) : false;
  return { request, form, submitted };
}

/**
 * Re-checks the cadet's own account at submission time.
 *
 * A session can outlive an administrator deactivating the account. In proxy
 * mode the server re-checks this anyway and is the authority; the local check
 * only saves a round trip and gives a clearer message.
 */
export async function loadOwnAccount(session) {
  if (usingProxy()) {
    const bundle = await loadBundle();
    return bundle.account || null;
  }
  // Direct mode: the roster is readable, so find them in it. Deliberately not
  // auth.findByUsername — importing auth here would put back the cycle that
  // session.js exists to prevent.
  const roster = await loadRoster();
  const target = String(session.username || '').trim().toLowerCase();
  return roster.find((a) => String(a.username || '').toLowerCase() === target) || null;
}

/* ------------------------------------------------------------------ *
 * cadre reads
 *
 * The same fork, for the screens instructors and cadre use. These exist so the
 * views stay unaware of which mode is in force — every one of them was reading
 * Drive directly, and adding a branch to each would have meant seven chances to
 * forget one.
 * ------------------------------------------------------------------ */

const token = () => {
  const value = currentIdToken();
  if (!value) throw new Error('Your sign-in has expired. Sign in again.');
  return value;
};

const proxyUrl = () => connection.get().proxyUrl;

/** Forms and requests together, so a panel opens in one round trip. */
export async function loadCatalog() {
  if (usingProxy()) return viaCache('catalog', () => fetchCatalog(proxyUrl(), token()));
  const [forms, requests] = await Promise.all([db.listForms(), db.listRequests()]);
  return { forms, requests };
}

/** Just the forms. */
export async function loadForms() {
  return (await loadCatalog()).forms;
}

/** Just the requests. */
export async function loadRequests() {
  return (await loadCatalog()).requests;
}

/**
 * One request, by id.
 *
 * Fetched through the catalog rather than by name: the proxy exposes no
 * single-record read, deliberately, because a call that takes an id and returns
 * whatever is at that id is a short step from a call that takes a path.
 */
export async function getRequest(requestId) {
  return (await loadRequests()).find((r) => r.id === requestId) || null;
}

export async function getForm(formId) {
  return (await loadForms()).find((f) => f.id === formId) || null;
}

/** Responses and receipts for one request. */
export async function loadResponsesFor(requestId) {
  if (usingProxy()) {
    return viaCache(`responses:${requestId}`, () => fetchResponses(proxyUrl(), token(), requestId));
  }
  const [responses, receipts] = await Promise.all([
    db.listResponses(requestId),
    db.listReceipts(requestId),
  ]);
  return { responses, receipts };
}

/** Every response, for analysis that spans forms. */
export async function loadAllResponses() {
  if (usingProxy()) return viaCache('allResponses', () => fetchAllResponses(proxyUrl(), token()));
  return db.listAllResponses();
}

/** Org record and headline counts, without shipping the records. */
export async function loadOverview() {
  if (usingProxy()) {
    return viaCache('overview', async () => {
      const { fetchOverview } = await import('./storage/proxy.js');
      return fetchOverview(proxyUrl(), token());
    });
  }
  return { org: await db.getOrg(), stats: await db.stats() };
}

/**
 * The By-instructor view, narrowed to what this account may see.
 *
 * In proxy mode the server does the narrowing and this is one call. In direct
 * mode there is no server to do it, so the same rule runs here over the local
 * reads — a lens, not a boundary, which is the same thing direct mode already
 * means for every other read. `js/people-scope.js` says so at more length.
 */
/**
 * Who is in scope and how much there is of each, without the feedback itself.
 *
 * By instructor took 9.6s on staging because `people` reads every response in
 * scope before anything appears. This is the landing: the server counts rather
 * than reads, so the list arrives in about two round trips and the full load
 * happens only when somebody opens a person.
 *
 * **Direct mode has no server to ask**, so it derives the same shape from
 * `loadPeople` — which is not faster there, and does not need to be: a
 * this-device-only install reads from local storage, which is where the
 * seconds were not.
 */
export async function loadPeopleSummary(spaces = null) {
  if (usingProxy()) {
    // Keyed by the scope as well as the account: a commander moving between the
    // Instructor and Cadre panels asks two different questions, and handing the
    // second the first one's answer is a wrong number rather than a stale one.
    const key = `peopleSummary:${currentUser()?.username || ''}:${(spaces || []).join('+')}`;
    return viaCache(key, () => fetchPeopleSummary(proxyUrl(), token(), spaces));
  }
  const people = await loadPeople();
  const byPerson = new Map();
  for (const request of people.requests) {
    const who = String(request.subject || '').toLowerCase();
    if (!who) continue;
    const row = byPerson.get(who) || { requests: 0, responses: 0 };
    row.requests += 1;
    byPerson.set(who, row);
  }
  for (const response of people.responses) {
    const request = people.requests.find((r) => r.id === response.requestId);
    const who = String(request?.subject || '').toLowerCase();
    if (!who) continue;
    const row = byPerson.get(who) || { requests: 0, responses: 0 };
    row.responses += 1;
    byPerson.set(who, row);
  }
  return {
    tier: people.tier,
    staff: people.staff.map((person) => ({
      username: person.username,
      name: person.name,
      roles: person.roles,
      requests: byPerson.get(String(person.username).toLowerCase())?.requests || 0,
      responses: byPerson.get(String(person.username).toLowerCase())?.responses || 0,
    })),
  };
}

export async function loadPeople() {
  // Keyed by account: `people` is narrowed to what this person may see, and the
  // next person to sign in on the same laptop must never be handed it.
  if (usingProxy()) {
    return viaCache(`people:${currentUser()?.username || ''}`, () => fetchPeople(proxyUrl(), token()));
  }

  const me = currentUser();
  const [catalog, responses, roster] = await Promise.all([
    loadCatalog(), db.listAllResponses(), loadRoster(),
  ]);
  const staffAll = roster.filter((a) => (a.roles || []).some((r) => r !== ROLES.student));
  const scope = peopleScope(me?.roles || [], me?.username || '',
    new Map(roster.map((a) => [a.username, a])));

  const requests = catalog.requests.filter((r) => scope.allows(r));
  const keep = new Set(requests.map((r) => r.id));
  return {
    requests,
    forms: catalog.forms,
    responses: responses.filter((r) => keep.has(r.requestId)),
    staff: staffAll.filter((a) => scope.allowsSubject(a.username)),
    tier: scope.tier,
  };
}

export async function loadRoster() {
  if (usingProxy()) return viaCache('roster', () => fetchRoster(proxyUrl(), token()));
  return (await db.getUsers()).users || [];
}

/**
 * The signing-in person's own account, found with a token that is not yet in
 * the session.
 *
 * Sign-in is the one read that cannot use `token()`, and the reason is circular:
 * the ID token is stored by `startSession`, and `startSession` runs only after
 * the roster has confirmed this person is allowed in. At the moment the roster
 * is read there is therefore nothing in sessionStorage to read it with. Proxy
 * mode deadlocked on exactly that — every sign-in failed with "your sign-in has
 * expired" before it had begun, which reads like a stale credential and is in
 * fact a credential that was never given a chance to be stored.
 *
 * So the token is passed in explicitly. Which action carries it depends on what
 * the caller turns out to be, and that is not known until the answer comes back:
 * `roster` is instructor-and-above, `bundle` is a cadet's own view. Try the
 * cadre action, fall back to the cadet one. Both exist in every proxy already
 * deployed, which is the point — a fix needing a redeployed script would strand
 * the detachments this locked out.
 *
 * @param {string} email    the verified Google address
 * @param {string|null} idToken  the raw token, straight from the credential
 */
export async function resolveIdentity(email, idToken, { onSlow = null } = {}) {
  const target = String(email || '').trim().toLowerCase();
  if (!target) return null;
  const match = (users) => (users || []).find(
    (a) => String(a.email || '').trim().toLowerCase() === target) || null;

  if (!usingProxy()) return match((await db.getUsers()).users);
  if (!idToken) throw new Error('Your sign-in has expired. Sign in again.');

  const url = proxyUrl();
  const ask = (fn, opts) => fn(url, idToken, opts);

  /**
   * One retry, and only for a request that never got an answer.
   *
   * Apps Script lets an idle deployment sleep, and the first call back has to
   * wake it — most often the first sign-in of the day, which is the worst place
   * to spend the failure. The first attempt is given a short ceiling so a warm
   * script is never made to wait for a cold one's budget; the second gets the
   * full timeout, since by then the script is either waking or genuinely down.
   *
   * The retry passes no ceiling of its own, so "the full timeout" means whatever
   * `TIMEOUT_MS` currently is rather than a second copy of the number. It was a
   * copy until 1.0.16: the transport went to 60s in 1.0.15 and this line stayed
   * at 30s, so the sentence above quietly stopped being true and the retry was
   * capped at half what it claimed.
   *
   * Deliberately not in `postJson`: `submitViaProxy` shares it, and a retried
   * submission whose first attempt succeeded but whose answer was lost would be
   * refused as a duplicate — telling a cadet their feedback failed when it is
   * already filed. Reads have no such hazard, which is why the retry lives with
   * the read rather than with the transport.
   */
  const once = async (fn) => {
    try {
      return await ask(fn, { timeoutMs: 10000 });
    } catch (err) {
      if (!err.transient) throw err;
      if (onSlow) onSlow();
      return ask(fn);
    }
  };

  /**
   * The cadet route first, because most of a detachment is cadets.
   *
   * Neither action serves everyone — `roster` is staff-only and `bundle` is
   * student-only — so whichever is tried first, the other group spends a
   * refused round trip finding that out. The question is only which group pays
   * it, and at a real detachment that is forty-five cadets against five staff.
   *
   * It is not a free call. Every refusal is an Apps Script execution, taken
   * from a pool of thirty simultaneous ones, at the exact moment a flight is
   * signing in together — and the roster is read and parsed before the refusal
   * is decided, so the cheap-looking one is not cheap.
   *
   * Staff still pay it, once per sign-in. That is the trade, and it is the
   * right way round.
   */
  try {
    const bundle = await once(fetchBundle);
    const found = bundle?.account || null;
    // Everything the feedback list is about to ask for, already in hand. See
    // `carried` above for why it cannot simply go in the cache from here.
    if (found) carried = { email: target, bundle };
    return found;
  } catch (err) {
    // "Not on the roster" is a real answer, not a reason to try the staff
    // route: retrying would turn one honest refusal into a second, less clear
    // one. Only a refusal of the *action* means "this may be staff".
    if (err.transient) throw err;
    if (/not on this detachment|deactivated/i.test(err.message)) throw err;
    return match(await once(fetchRoster));
  }
}

/** Active students only, for targeting a form and for completion tracking. */
export async function loadStudents() {
  const roster = await loadRoster();
  return roster
    .filter((a) => a.roles?.includes('student') && a.active !== false)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Audit entries, newest first.
 *
 * Sorted here rather than trusted from either source: direct mode sorts on the
 * way out of audit.js, the proxy returns them a month at a time, and a screen
 * that got them in a different order depending on deployment would be a bug
 * nobody could reproduce.
 */
export async function loadAudit(months = 6) {
  // Keyed by the exact window. A 12-month fetch does contain every 6-month
  // entry, but the server buckets by month folder while a client-side cutoff
  // would filter by timestamp, and the two disagree at a month boundary. A
  // read that returned different rows depending on what happened to be cached
  // is worse than the round trip it saves.
  const entries = usingProxy()
    ? await viaCache(`audit:${months}`, () => fetchAudit(proxyUrl(), token(), months))
    : await recentAudit({ months });
  return entries.slice().sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

/* ------------------------------------------------------------------ *
 * writes
 *
 * The same fork again. Through the proxy these are stronger than the direct
 * path they replace: the roster ones run their whole read-modify-write inside a
 * server-side lock, where the direct path could only compare revisions and
 * retry.
 * ------------------------------------------------------------------ */

/**
 * @param {object} form
 * @param {{expectRev?: number}} [options]  refuse the write if storage has moved on
 *
 * The options were accepted by the caller and dropped here for as long as the
 * feature existed: this took one parameter and forwarded one, so `expectRev`
 * never reached storage, `writeChecked` always took its unconditional branch,
 * and the conflict modal in formCreator.js was unreachable UI. Two cadre editing
 * one form was a silent last-write-wins overwrite — in an app whose purpose is
 * not losing what people wrote.
 *
 * Proxy mode still has no revision check: the server's actions take a record and
 * write it. Said out loud rather than left to be discovered, because the two
 * modes really do differ here — see saveFormViaProxy.
 */
export async function saveForm(form, options = {}) {
  if (usingProxy()) {
    forget(...INVALIDATES.catalogWrite);
    return saveFormViaProxy(proxyUrl(), token(), form);
  }
  return db.saveForm(form, options);
}

/**
 * Files a feedback request.
 *
 * `createdBy` is stamped from the signed-in account rather than accepted from
 * the caller — in proxy mode the server does it from the verified token, and
 * this keeps direct mode consistent. The commander reviews instructors by this
 * field, so it has to mean something.
 */
export async function saveRequest(request, options = {}) {
  if (usingProxy()) {
    forget(...INVALIDATES.catalogWrite);
    return saveRequestViaProxy(proxyUrl(), token(), request);
  }

  const me = currentUser();
  const existing = request.id ? await db.getRequest(request.id) : null;
  return db.saveRequest({
    ...request,
    createdBy: existing?.createdBy || me?.username || null,
    subject: request.subject || existing?.subject || me?.username || null,
  }, options);
}

export async function deleteForm(formId) {
  if (usingProxy()) {
    forget(...INVALIDATES.catalogWrite);
    return deleteFormViaProxy(proxyUrl(), token(), formId);
  }
  return db.deleteForm(formId);
}

export async function deleteRequest(requestId) {
  if (usingProxy()) {
    forget(...INVALIDATES.catalogWrite, ...INVALIDATES.responseWrite);
    return deleteRequestViaProxy(proxyUrl(), token(), requestId);
  }
  return db.deleteRequest(requestId);
}

/**
 * Deletes one response.
 *
 * The reason is mandatory in proxy mode and enforced by the server. Direct mode
 * cannot enforce it, which is one more reason the proxy is the better position.
 */
export async function deleteResponse(requestId, responseId, reason) {
  if (usingProxy()) {
    forget(...INVALIDATES.responseWrite);
    return deleteResponseViaProxy(proxyUrl(), token(), requestId, responseId, reason);
  }
  return db.deleteResponse(requestId, responseId);
}

export async function createAccountRecord(account) {
  if (usingProxy()) {
    forget(...INVALIDATES.rosterWrite);
    return createAccountViaProxy(proxyUrl(), token(), account);
  }
  let created = null;
  await db.updateUsers((users) => {
    if (users.some((u) => String(u.email || '').toLowerCase() === account.email)) {
      throw new Error(`${account.email} is already on the roster.`);
    }
    created = account;
    return [...users, account];
  });
  return created;
}

export async function updateAccountRecord(id, patch, mutate) {
  if (usingProxy()) {
    forget(...INVALIDATES.rosterWrite);
    return updateAccountViaProxy(proxyUrl(), token(), id, patch);
  }
  let result = null;
  await db.updateUsers((users) => {
    const next = mutate(users);
    result = next.find((a) => a.id === id) || null;
    return next;
  });
  return result;
}

/**
 * Removes someone and permanently anonymises what they left behind.
 *
 * Dropping the roster entry alone would leave their name on every attributed
 * response and their username on every receipt, so "delete this person" would
 * mean "stop them signing in" and nothing else — and a backup export would
 * carry all of it out of the folder anyway.
 *
 * Responses keep their content and lose their respondent. Receipts keep their
 * existence, because completion counts must still add up, and lose the name.
 * Irreversible on purpose; that is what makes it worth anything.
 */
export async function deleteAccountRecord(id) {
  if (usingProxy()) {
    forget(...INVALIDATES.rosterWrite);
    return deleteAccountViaProxy(proxyUrl(), token(), id);
  }

  const roster = await db.getUsers();
  const target = (roster.users || []).find((a) => a.id === id);
  if (!target) throw new Error('That account no longer exists.');

  const counts = await anonymiseInDrive(target.username);
  await db.updateUsers((users) => users.filter((a) => a.id !== id));
  return counts;
}

/**
 * The direct-mode equivalent of the proxy's sweep.
 *
 * Slower, because it reads every response folder rather than doing it
 * server-side, but deletion is rare and correctness matters more than speed.
 */
async function anonymiseInDrive(username) {
  const at = new Date().toISOString();
  const counts = { responses: 0, receipts: 0 };
  const target = String(username || '').toLowerCase();

  for (const request of await db.listRequests()) {
    for (const response of await db.listResponses(request.id)) {
      if (String(response.respondent?.username || '').toLowerCase() !== target) continue;
      await db.saveResponse({
        ...response,
        respondent: null,
        anonymous: true,      // it genuinely is now, and analysis must treat it so
        anonymisedAt: at,
      });
      counts.responses++;
    }
    if (await db.hasSubmitted(request.id, target)) {
      await db.anonymiseReceipt(request.id, target);
      counts.receipts++;
    }
  }
  return counts;
}

export async function applyRollover(moves, deactivate) {
  if (usingProxy()) {
    forget(...INVALIDATES.rosterWrite);
    return rolloverViaProxy(proxyUrl(), token(), moves, deactivate);
  }
  return db.updateUsers((users) => users.map((user) => {
    if (!user.roles?.includes('student')) return user;
    const to = moves[user.asClass];
    if (to === undefined) return user;
    if (to === null) return deactivate === false ? user : { ...user, active: false };
    return { ...user, asClass: to };
  }));
}

/** Writes one audit entry. The actor comes from the token, never the client. */
/**
 * Actions the proxy already writes to the audit trail itself.
 *
 * Each of these is recorded server-side from the verified token's identity, and
 * `withRoster` states why that is the stronger log: the client cannot decline
 * to write it. What was never removed is the client's own `recordAudit` call
 * afterwards — so in proxy mode every one of these produced **two entries**.
 *
 * Det 752's 23 Nov 2026 diagnostics show it twice over: thirteen `accountUpdate`
 * calls each followed by a separate `recordAudit` round trip in one session, and
 * an activity histogram reading **117 `account.created` for a detachment of ~58
 * accounts**. Two costs, and the second is the serious one:
 *
 *   - Every roster change and deletion paid an extra ~3.5s round trip.
 *   - **The accountability log showed every action twice.** A commander reading
 *     two "Response deleted" rows cannot tell whether two responses were
 *     deleted, which defeats the single purpose js/audit.js states for the log.
 *
 * It also doubled the audit folder, which is read one document at a time — the
 * cost that was timing the audit read out to begin with. Removing the duplicate
 * stops the growth; it cannot shrink what is already written.
 *
 * `account.roles.changed` is here although no client code writes it: the server
 * emits it in place of `account.updated` when roles move, so the client's
 * `account.updated` for that same edit is the duplicate.
 *
 * `account.first_signin` and `account.identity.changed` are here for a stronger
 * version of the same reason. Both are written at the proxy's identity gate,
 * which is the only place a sign-in can be recorded honestly: at sign-in there
 * is no session yet, so `token()` throws and the client could not write them
 * even if it were trusted to. They are listed because the contract is checked
 * in both directions — `tests/unit/proxy.test.mjs` fails if Code.gs writes an
 * action this set does not name, and fails again if this set names one Code.gs
 * does not write, so neither half can drift alone.
 *
 * **Nothing but action names belongs between the brackets below.** That check
 * reads this list by matching every quoted string in it, so an apostrophe in a
 * comment placed inside the set arrives as an action and fails both directions
 * at once.
 *
 * The maintenance actions are deliberately absent. `database.exported_anonymised`
 * and friends are reachable only when `canDoMaintenance()` is true, which is
 * `!usingProxy()`, so they never travel this path — and the proxy has no action
 * for them to be recorded by.
 */
const SERVER_RECORDED_AUDIT = new Set([
  'response.deleted',
  'request.deleted',
  'account.created',
  'account.updated',
  'account.roles.changed',
  'account.deleted',
  'account.first_signin',
  'account.identity.changed',
  'roster.rollover',
  'audit.pruned',
  'response.identified',
]);

export async function writeAudit(entry) {
  if (!usingProxy()) return recordAuditDirect(entry.action, entry);
  // The cached audit read is stale either way: the server wrote an entry even
  // when this call declines to write a second one.
  forget(...INVALIDATES.auditWrite);
  if (SERVER_RECORDED_AUDIT.has(entry.action)) return null;
  return recordAuditViaProxy(proxyUrl(), token(), entry);
}

/** Exposed for `tests/unit/proxy.test.mjs`, which checks it against Code.gs. */
export const serverRecordedAuditActions = () => [...SERVER_RECORDED_AUDIT];
