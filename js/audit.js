/**
 * Audit trail.
 *
 * Records who did the things that cannot be undone. It exists mainly for one
 * scenario: an instructor who is the subject of a complaint should not be able
 * to delete that complaint and leave no trace. Response and account deletions,
 * roster changes, imports, wipes and the annual rollover all land here.
 *
 * Design notes:
 *
 *   - **One file per entry**, under `audit/<YYYY-MM>/`. Same reasoning as
 *     receipts: an append-to-one-array log is a read-modify-write that two
 *     people can clobber, and a log that loses entries under load is worse than
 *     no log because it looks complete. Monthly folders keep any single listing
 *     small.
 *   - **No delete function is exposed.** Entries can still be removed from
 *     Drive directly by anyone with folder access — this is a client-side app
 *     and cannot pretend otherwise. What it gives you is a record that has to
 *     be *deliberately* destroyed rather than one that never existed.
 *   - **Logging never blocks the action it describes.** A failure to write the
 *     log is reported to the console and swallowed; losing an audit line is bad,
 *     but failing a cadet's submission because the log was unreachable is worse.
 */

import { APP, DB_LAYOUT, LS } from './config.js';
import { makeId, nowIso, recentMonths } from './util.js';
import { db } from './storage/index.js';

/** Actions worth a permanent record. Anything destructive or privileged. */
export const AUDIT = {
  responseDeleted: 'response.deleted',
  requestDeleted: 'request.deleted',
  accountCreated: 'account.created',
  accountUpdated: 'account.updated',
  accountDeleted: 'account.deleted',
  rolloverApplied: 'roster.rollover',
  dataExported: 'database.exported_anonymised',
  dataImported: 'database.imported',
  dataWiped: 'database.wiped',
  indexesRebuilt: 'database.reindexed',
};

export const AUDIT_LABELS = {
  'response.deleted': 'Response deleted',
  'request.deleted': 'Feedback deleted',
  'account.created': 'Account created',
  'account.updated': 'Account updated',
  'account.deleted': 'Account deleted',
  // Retired in v4, when Google accounts replaced app passwords. The label stays
  // so entries written before that still read properly in the viewer.
  'account.password_reset': 'Password reset',
  // Written server-side by Code.gs in place of `account.updated` when roles
  // move, so it never appears in AUDIT above — and without a label here the
  // viewer fell back to the raw action string. That made the single most
  // important row in the log, granting somebody the commander role, the one
  // row that read as a dotted identifier. Det 752's log held 22 of them.
  'account.roles.changed': 'Roles changed',
  // Written server-side at the identity gate, once per account ever. The log
  // cannot answer "who has never signed in" — that is an absence across all of
  // history, and this store is read a month at a time — but it is the
  // human-readable "joined on" row for the accounts that have.
  'account.first_signin': 'First sign-in',
  // The same roster address, a different Google account behind it. Severe: it
  // is either a recycled institutional address inheriting somebody else's
  // account, or a person's Google account being replaced, and the log is where
  // the difference gets established.
  'account.identity.changed': 'Google account changed',
  'roster.rollover': 'Academic year advanced',
  // Written by the proxy when an administrator prunes the log to the
  // retention window. Severe, and it is the one row that describes the
  // absence of other rows — so it has to read as plainly as possible.
  'audit.pruned': 'Audit history pruned',
  // A commander or administrator asked the proxy who wrote one anonymous
  // response, and had to say why. The row records that it happened and
  // never the answer — see identifyRespondent in Code.gs for why naming the
  // respondent here would be a wider disclosure than the act it records.
  'response.identified': 'Anonymous author identified',
  'database.exported_anonymised': 'Anonymised export',
  'database.imported': 'Backup imported',
  'database.wiped': 'All records deleted',
  'database.reindexed': 'Indexes rebuilt',
};

/** Destructive actions, highlighted in the viewer. */
const SEVERE = new Set([
  AUDIT.responseDeleted, AUDIT.requestDeleted, AUDIT.accountDeleted, AUDIT.dataWiped,
]);

/**
 * Reads the signed-in account straight from session storage.
 *
 * Deliberately not imported from auth.js: auth writes audit entries, so an
 * import in that direction would be a cycle.
 */
function actor() {
  try {
    const raw = sessionStorage.getItem(LS.session);
    if (!raw) return { username: 'unknown', name: 'Not signed in' };
    const s = JSON.parse(raw);
    return { username: s.username, name: s.name, roles: s.roles || [] };
  } catch {
    return { username: 'unknown', name: 'Not signed in' };
  }
}

const monthFolder = (iso) => `${DB_LAYOUT.folders.audit}/${iso.slice(0, 7)}`;

/**
 * Writes one entry. Never throws.
 *
 * @param {string} action  one of AUDIT
 * @param {{summary: string, target?: string, reason?: string, detail?: object}} info
 */
export async function record(action, info = {}) {
  const at = nowIso();
  const who = actor();
  const entry = {
    schemaVersion: APP.schemaVersion,
    id: makeId('aud'),
    action,
    at,
    actor: who,
    summary: info.summary || AUDIT_LABELS[action] || action,
    target: info.target || null,
    reason: info.reason || null,
    detail: info.detail || null,
    severe: SEVERE.has(action),
  };
  try {
    await db.writeRaw(`${monthFolder(at)}/${entry.id}.json`, entry);
  } catch (err) {
    console.warn('[audit] entry could not be written', action, err);
  }
  return entry;
}

/**
 * Most recent entries, newest first.
 *
 * Walks back a month at a time so a detachment with years of history does not
 * pay to list all of it just to show the last page.
 */
export async function recent({ months = 6, limit = 200 } = {}) {
  const out = [];

  // `recentMonths` rather than a Date cursor. Stepping a Date back a month at a
  // time repeats a month on the 29th, 30th and 31st — see the note on it in
  // `js/util.js` — and a repeated month here is read twice, so every entry in
  // it appears twice in the viewer and the oldest month asked for is never
  // visited at all.
  for (const month of recentMonths(months)) {
    if (out.length >= limit) break;
    const key = `${DB_LAYOUT.folders.audit}/${month}`;
    try {
      const entries = await db.listRawFolder(key);
      for (const entry of entries) {
        const doc = await db.readRaw(entry.path);
        if (doc) out.push(doc);
      }
    } catch (err) {
      console.warn('[audit] could not read', key, err);
    }
  }

  return out
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    .slice(0, limit);
}
