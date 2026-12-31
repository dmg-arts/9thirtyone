/**
 * A cadet's unsent answers, kept on their own device.
 *
 * WHY THIS EXISTS
 *
 * Until 1.5.0 a cadet's answers lived only in the DOM. That is fine right up to
 * the moment anything goes wrong, and then it is the whole of the problem:
 *
 *   - 1.4.1 capped the session at the credential it needs, so crossing the hour
 *     mid-response fails the submit and `restore()` only re-enables the button.
 *     The way to get a working sign-in is to reload, and reloading is what
 *     destroys the answers.
 *   - The owner hit the same gap from the other side on staging, 23 Dec 2026:
 *     *"There is no way to save a working feedback request submission for a
 *     cadet. It's either submit or it drops anything selected."* That needs no
 *     expiring session — only a failed submit, which proxy mode makes ordinary.
 *
 * So the answers are written to this device as they are typed, and read back
 * when the form is opened again. Nothing here is ever sent anywhere.
 *
 * WHY IT IS SCOPED TO ONE CADET AND PRUNES THE REST
 *
 * The app cannot tell a personal phone from a detachment laptop that four
 * cadets use in turn. A cadet's unsent free-text about an instructor sitting in
 * a shared browser for a fortnight is precisely the exposure this project
 * exists to prevent, and losing a draft is recoverable where a leak is not. So
 * opening a form keeps this cadet's drafts and **deletes everybody else's**.
 *
 * The cost is real and is accepted knowingly: two cadets with drafts on one
 * device, and the second to open a form destroys the first's work. If that ever
 * turns out to matter more than the exposure, the lever is `mine()` and nothing
 * else — but change it deliberately rather than by softening it.
 *
 * WHY IT SURVIVES A SIGN-OUT
 *
 * Deliberately. Signing out and back in is how a cadet recovers an expired
 * session, which is the first case above — clearing drafts there would put the
 * original bug back. Age and the submit are what end a draft, not the session.
 *
 * Nothing here may throw. A submission lost because the code *preserving* the
 * answers failed would be a poor trade. Same rule, and the same reason, as
 * `js/failures.js`.
 */

import { LS } from './config.js';

/** Drafts older than this are dropped on the next read or write. */
const KEPT_DAYS = 14;

/** Distinct drafts kept for one cadet. A cadet has a handful of open requests. */
const MAX_DRAFTS = 8;

/** Every stored draft, newest activity last. Shape: `{u, r, at, values}`. */
function all() {
  try {
    const raw = localStorage.getItem(LS.drafts);
    const rows = raw ? JSON.parse(raw) : [];
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

function write(rows) {
  try {
    localStorage.setItem(LS.drafts, JSON.stringify(rows.slice(-MAX_DRAFTS)));
  } catch { /* a full or disabled localStorage must never break the form */ }
}

/*
 * An unreadable `at` counts as stale rather than as fresh.
 *
 * `NaN < limit` is false either way, so this is what the comparison already
 * does — it is spelled out because the safe direction is not obvious: a draft
 * whose age cannot be read is dropped, never kept forever.
 */
const fresh = (row) => Date.now() - new Date(row.at).getTime() < KEPT_DAYS * 864e5;

/** This cadet's fresh drafts, and the write that drops everything else. */
function mine(username) {
  const rows = all();
  const kept = rows.filter((row) => row && row.u === username && fresh(row));
  if (kept.length !== rows.length) write(kept);
  return kept;
}

/**
 * What this cadet had typed into this request, or `null`.
 *
 * Keyed by question id, which is what makes this safe across an edit: a
 * question the instructor removed is simply never asked for again, and one they
 * added arrives blank. No migration, no version check.
 *
 * @returns {object|null} values in `collectAnswers` shape, or null if there is
 *   nothing worth restoring.
 */
export function readDraft(requestId, username) {
  if (!requestId || !username) return null;
  try {
    const row = mine(username).find((r) => r.r === requestId);
    if (!row || !row.values || typeof row.values !== 'object') return null;
    return Object.keys(row.values).length ? row.values : null;
  } catch {
    return null;
  }
}

/**
 * Records what is on screen now.
 *
 * An empty answer set clears instead of storing, so a cadet who opens a form,
 * touches nothing and leaves is not told "we kept what you had typed" about
 * nothing the next time.
 */
export function saveDraft(requestId, username, values) {
  if (!requestId || !username) return;
  try {
    if (!values || !Object.keys(values).length) return clearDraft(requestId, username);
    const rows = mine(username).filter((r) => r.r !== requestId);
    rows.push({ u: username, r: requestId, at: new Date().toISOString(), values });
    return write(rows);
  } catch { /* preserving answers must not break entering them */ }
  return undefined;
}

/** Drops this cadet's draft for one request. Called once a submission lands. */
export function clearDraft(requestId, username) {
  if (!requestId || !username) return;
  try {
    const rows = mine(username);
    const kept = rows.filter((r) => r.r !== requestId);
    if (kept.length !== rows.length) write(kept);
  } catch { /* nothing to clear */ }
}

/** Starts again. Used by the tests, and by nothing else. */
export function clearAllDrafts() {
  try { localStorage.removeItem(LS.drafts); } catch { /* nothing to clear */ }
}
