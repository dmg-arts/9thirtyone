/**
 * Offline write queue.
 *
 * An installable app that caches its shell offline implies it works offline.
 * Without this, a cadet who submits feedback on classroom wifi that has dropped
 * loses everything they typed.
 *
 * How it works: every write goes through `runWrite`. If the adapter fails for a
 * reason that looks like a connectivity problem, the operation is parked in
 * IndexedDB and replayed on the next `online` event (or on demand). Queued
 * writes are also mirrored into a pending overlay, so the UI shows the record
 * immediately rather than pretending nothing happened.
 *
 * Ordering is preserved: the queue drains oldest-first and stops at the first
 * failure, so a later edit can never land before the create it depends on.
 */

import { idb, openDb, STORE_QUEUE } from './idb.js';
import { recordFailure } from '../failures.js';

const STORE = STORE_QUEUE;

/** Listeners fired whenever the queue length or drain state changes. */
const listeners = new Set();
let draining = false;

export function onQueueChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

async function announce() {
  const state = await queueState();
  listeners.forEach((fn) => fn(state));
}

export async function queueState() {
  const items = await allItems();
  return {
    pending: items.length,
    draining,
    oldest: items[0]?.queuedAt || null,
  };
}

/* ------------------------------------------------------------------ *
 * classification
 * ------------------------------------------------------------------ */

/**
 * True when a failure is plausibly transient connectivity rather than the
 * server rejecting the request. A 403/404 means the folder is wrong or
 * permission is missing — queueing those would hide a real misconfiguration
 * behind a pending badge forever.
 */
export function isTransient(err) {
  // `postJson` in `storage/proxy.js` already decided this, and it decided it
  // from the thing itself rather than from prose: an `AbortError`, a `TypeError`
  // that never reached anybody, a 5xx, a refused lock. Honour that first.
  //
  // Not honouring it was a real gap. A submission that timed out while the
  // device was online carried the message "The submission service did not
  // answer in time", which matches none of the words below, so the regex said
  // "permanent" about the single most obviously retryable failure there is.
  if (err?.transient === true) return true;
  if (!navigator.onLine) return true;
  const message = String(err?.message || '');
  if (err instanceof TypeError && /fetch|network/i.test(message)) return true;
  return /network|failed to fetch|load failed|timeout|temporarily|rate limit|backend error|503|502|504|429/i
    .test(message);
}

/* ------------------------------------------------------------------ *
 * queued submissions
 *
 * A proxy-mode submission is an action, not a document write, so it cannot go
 * down `runWrite`'s path: there is no `writeDoc` to replay it with and no
 * document for the overlay to serve to a reader. It gets its own kind.
 *
 * **The replayer is injected rather than imported.** Replaying needs the proxy
 * URL and a live ID token, which live in `state.js` and `auth.js`; importing
 * either from here would close a cycle through `storage/index.js`. `app.js`
 * sits above all of them and wires it at start-up.
 * ------------------------------------------------------------------ */

let replaySubmit = null;

/** @param {(data: object) => Promise<any>} fn */
export function setSubmitReplayer(fn) { replaySubmit = fn; }

/** requestId by queue path, so the cadet's own list can show what is waiting. */
const submits = new Map();

/**
 * Request ids this cadet has a submission queued for.
 *
 * Scoped to one username deliberately. The set feeds "you have already
 * submitted this", and on a shared detachment laptop answering that question
 * from another cadet's queued work would lock a cadet out of a form they have
 * not answered.
 */
export function pendingSubmits(username) {
  const target = String(username || '').trim().toLowerCase();
  if (!target) return new Set();
  const out = new Set();
  for (const [, row] of submits) {
    if (String(row.username || '').toLowerCase() === target) out.add(row.requestId);
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * queue storage
 * ------------------------------------------------------------------ */

async function ensureStore() {
  // The store is declared in idb.js's upgrade; opening validates it exists.
  const db = await openDb();
  if (!db.objectStoreNames.contains(STORE)) {
    throw new Error('Offline queue store is missing — reload the app.');
  }
}

async function allItems() {
  try {
    await ensureStore();
    const items = await idb.all(STORE);
    return items.sort((a, b) => a.seq - b.seq);
  } catch {
    return [];
  }
}

async function enqueue(op) {
  await ensureStore();
  const item = { ...op, id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, seq: Date.now() + Math.random(), queuedAt: new Date().toISOString(), attempts: 0 };
  await idb.put(STORE, item);
  await announce();
  return item;
}

/* ------------------------------------------------------------------ *
 * the pending overlay
 * ------------------------------------------------------------------ */

/**
 * Path -> data for writes that have not landed yet, so reads can merge them.
 * Rebuilt from the queue on load so it survives a refresh.
 */
const overlay = new Map();
const deleted = new Set();

export async function primeOverlay() {
  overlay.clear();
  deleted.clear();
  submits.clear();
  for (const item of await allItems()) {
    if (item.kind === 'write') overlay.set(item.path, item.data);
    else if (item.kind === 'delete') { overlay.delete(item.path); deleted.add(item.path); }
    // A queued submission is not a document, so it contributes nothing to the
    // overlay — there is no receipt to serve a reader until the proxy writes
    // one. It is tracked separately so the cadet's list can still say so.
    else if (item.kind === 'submit') submits.set(item.path, item.data || {});
  }
  await announce();
}

export const pending = {
  get: (path) => (deleted.has(path) ? null : overlay.get(path)),
  has: (path) => overlay.has(path) || deleted.has(path),
  isDeleted: (path) => deleted.has(path),
  /** Paths queued under a folder prefix, for merging into list results. */
  under(folderPath) {
    const prefix = folderPath.endsWith('/') ? folderPath : `${folderPath}/`;
    return [...overlay.keys()].filter((p) => p.startsWith(prefix));
  },
  size: () => overlay.size,
};

/* ------------------------------------------------------------------ *
 * the write path
 * ------------------------------------------------------------------ */

/**
 * Attempts a write; queues it when the failure looks like connectivity.
 *
 * @param {'write'|'delete'} kind
 * @param {string} path
 * @param {object|null} data
 * @param {() => Promise<any>} attempt
 * @returns {Promise<{queued: boolean, data: any}>}
 */
export async function runWrite(kind, path, data, attempt) {
  try {
    const result = await attempt();
    // A successful direct write supersedes anything queued for the same path.
    // Unconditional: delete on an absent key is already a no-op, so the guard
    // this used to carry only asked the same question twice.
    overlay.delete(path);
    deleted.delete(path);
    return { queued: false, data: result ?? data };
  } catch (err) {
    if (!isTransient(err)) throw err;
    await enqueue({ kind, path, data });
    if (kind === 'write') { overlay.set(path, data); deleted.delete(path); }
    else { overlay.delete(path); deleted.add(path); }
    return { queued: true, data };
  }
}

/**
 * Attempts a proxy submission; queues it when the failure looks like connectivity.
 *
 * Keyed on the receipt path the proxy will eventually write, which makes a
 * second attempt at the same form replace the first rather than stack behind
 * it. The cadet cannot produce two genuinely different submissions to one
 * request — the server keeps one per person — so the newest answers are the
 * ones to keep.
 *
 * @param {string} path  the receipt path this submission will produce
 * @param {object} data  `{requestId, formId, answers, schemaVersion, username}`
 * @param {() => Promise<any>} attempt
 * @returns {Promise<{queued: boolean, data: any}>}
 */
export async function runSubmit(path, data, attempt) {
  try {
    const result = await attempt();
    await forget(path);
    return { queued: false, data: result ?? data };
  } catch (err) {
    if (!isTransient(err)) throw err;
    await forget(path);
    await enqueue({ kind: 'submit', path, data });
    submits.set(path, data);
    await announce();
    return { queued: true, data };
  }
}

/** Drops any queued submission for one receipt path. */
async function forget(path) {
  submits.delete(path);
  for (const item of await allItems()) {
    if (item.kind === 'submit' && item.path === path) await idb.delete(STORE, item.id);
  }
}

/**
 * Replays queued writes oldest-first. Stops at the first still-failing item so
 * ordering holds. Returns a summary for the UI.
 */
export async function drain(adapter) {
  if (draining) return { sent: 0, remaining: (await allItems()).length, stopped: true };
  draining = true;
  await announce();

  let sent = 0;
  let dropped = 0;
  let lastError = null;
  try {
    for (const item of await allItems()) {
      // Nothing can replay a submission yet — `app.js` wires the replayer at
      // start-up, and a drain can race it. Leave the item alone and stop:
      // dropping it here would discard a cadet's feedback over a load order.
      if (item.kind === 'submit' && !replaySubmit) break;
      try {
        if (item.kind === 'write') await adapter.writeDoc(item.path, item.data);
        else if (item.kind === 'submit') await replaySubmit(item.data);
        else await adapter.deleteDoc(item.path);
        await idb.delete(STORE, item.id);
        overlay.delete(item.path);
        deleted.delete(item.path);
        submits.delete(item.path);
        sent++;
      } catch (err) {
        lastError = err;
        if (isTransient(err)) {
          recordFailure('queue', 'transient');
          break; // still offline — try again later
        }
        // A permanent rejection would block the queue forever. Drop it and
        // surface it, rather than wedging every later write behind it.
        //
        // Counted, because this is the one path in the app that *discards*
        // somebody's write. It is visible in the moment as a toast and invisible
        // afterwards, which is exactly the kind of thing a maintainer should be
        // able to read off a device weeks later.
        recordFailure('queue', 'dropped');
        await idb.delete(STORE, item.id);
        overlay.delete(item.path);
        deleted.delete(item.path);
        submits.delete(item.path);
        dropped++;
      }
    }
  } finally {
    draining = false;
    await announce();
  }

  const remaining = (await allItems()).length;
  // `dropped` is reported separately because the caller has to *say* something
  // about it. A discarded queued write used to leave no trace in the UI at all;
  // for a submission that means a cadet's feedback is gone and the app looked
  // like it had sent it.
  return { sent, dropped, remaining, error: lastError };
}

