/**
 * The failure counter, and the discipline that keeps the diagnostics file safe.
 *
 *     node tests/unit/diagnostics.test.mjs
 *
 * Two different kinds of check live here, for two different reasons.
 *
 * The counter is behaviour, and it is tested as behaviour: it must count, it
 * must bound itself, it must never throw, and it must never record a time finer
 * than a month.
 *
 * The rest is a **source check**, in the same spirit as `tests/unit/proxy.test.mjs`
 * reading `Code.gs`. What makes `diagnostics.js` safe is not any individual
 * field but the way it is written — every value is named on its way in, and no
 * object is ever spread into the file wholesale. That is a property of the text,
 * and a property of the text is what a source check can hold.
 *
 * It matters because the failure mode is silent and in the future. Spreading
 * `connection.get()` is safe on the day it is written and becomes a leak the day
 * somebody adds a field to `connection` — which is exactly how the *previous*
 * diagnostics download came to be emitting the detachment's name, its Drive
 * folder id and its proxy URL. Nobody decided to send those. They arrived.
 *
 * The assertion that the file contains no personal data is not here, because it
 * cannot honestly be made here: it needs a real detachment with real names in
 * it. It lives in `tests/e2e/app.test.mjs`, which seeds one and then searches
 * the serialised text.
 */

import { readFileSync } from 'node:fs';

const ROOT = new URL('../../', import.meta.url);
const read = (p) => readFileSync(new URL(p, ROOT), 'utf8');

let failures = 0;
const check = (label, fn) => {
  try { fn(); console.log(`  ok   ${label}`); }
  catch (err) { console.log(`  FAIL ${label}: ${err.message}`); failures++; }
};

/* ---------- the counter ---------- */

// A localStorage good enough to exercise the module, including the failure the
// module is written to survive.
function fakeStorage({ broken = false } = {}) {
  const map = new Map();
  return {
    getItem: (k) => { if (broken) throw new Error('storage disabled'); return map.get(k) ?? null; },
    setItem: (k, v) => { if (broken) throw new Error('storage disabled'); map.set(k, v); },
    removeItem: (k) => { map.delete(k); },
    _map: map,
  };
}

globalThis.localStorage = fakeStorage();
const { recordFailure, failureCounts, clearFailures } = await import('../../js/failures.js');

check('a failure is counted, and counted again rather than duplicated', () => {
  clearFailures();
  recordFailure('drive', 403);
  recordFailure('drive', 403);
  recordFailure('proxy', 'timeout');

  const rows = failureCounts();
  if (rows.length !== 2) throw new Error(`${rows.length} rows, expected 2`);
  const drive = rows.find((r) => r.where === 'drive');
  if (drive.count !== 2) throw new Error(`drive counted ${drive.count}, expected 2`);
  if (drive.code !== '403') throw new Error(`code stored as ${JSON.stringify(drive.code)}`);
});

check('a counter records a month and never a time', () => {
  clearFailures();
  recordFailure('proxy', 'sign-in-page');
  const [row] = failureCounts();
  for (const value of [row.firstMonth, row.lastMonth]) {
    if (!/^\d{4}-\d{2}$/.test(value)) throw new Error(`not a bare month: ${value}`);
  }
});

check('the counter is bounded, keeping what happens most', () => {
  clearFailures();
  // One frequent failure and sixty rare ones: the frequent one is the report.
  recordFailure('drive', 'frequent');
  for (let i = 0; i < 200; i++) recordFailure('drive', 'frequent');
  for (let i = 0; i < 60; i++) recordFailure('proxy', `rare${i}`);

  const rows = failureCounts();
  if (rows.length > 40) throw new Error(`${rows.length} rows kept, budget 40`);
  if (!rows.some((r) => r.code === 'frequent')) {
    throw new Error('the most frequent failure was evicted by one-offs');
  }
});

check('a device with storage disabled records nothing and throws nothing', () => {
  globalThis.localStorage = fakeStorage({ broken: true });
  // Counting failures must never become a reason a submission fails.
  recordFailure('drive', 500);
  if (failureCounts().length !== 0) throw new Error('something was returned from broken storage');
  globalThis.localStorage = fakeStorage();
});

/* ---------- the construction discipline ---------- */

const source = read('js/diagnostics.js');

check('the report never spreads a stored object into itself', () => {
  // `{...connection.get()}` is how the previous diagnostics file came to carry
  // the detachment name, the folder id and the proxy URL. Every value in this
  // file is named individually, so a new field on `connection` or `settings`
  // cannot arrive in it by default.
  const spreads = [...source.matchAll(/\.\.\.\s*(connection|settings|conn|db|org)\b[^,\n]*/g)]
    .map((m) => m[0].trim());
  if (spreads.length) throw new Error(`spread into the report: ${spreads.join(', ')}`);
});

check('the report names no field that addresses or identifies the detachment', () => {
  // Allowed as a *key* in the redaction notice, which says these were removed —
  // so the check is for reading them off `conn`, not for the words appearing.
  const reads = [...source.matchAll(/conn\.(orgName|folderId|folderUrl|folderName)\b/g)]
    .map((m) => m[0]);
  if (reads.length) throw new Error(`read from the connection record: ${reads.join(', ')}`);
});

check('the proxy URL is used but never written into the file', () => {
  // Using it is fine and necessary — `checkProxy(conn.proxyUrl)` is how the
  // deployed version is learned, and testing it answers "is one configured, and
  // is it the right shape". What must never happen is it becoming a *value* in
  // the report, because that puts a working, unauthenticated endpoint into a
  // file that travels by email: anyone holding it can wake and poll the
  // detachment's Apps Script quota.
  //
  // So the check is for assignment, not for mention.
  const emitted = [...source.matchAll(/:\s*conn\.proxyUrl\b(?!\s*\?)/g)].map((m) => m[0].trim());
  if (emitted.length) throw new Error(`the proxy URL is assigned into the report: ${emitted.join(', ')}`);
});

check('round trips carry spacing, not wall-clock', () => {
  // The buffer rows hold a precise `at`. Emitting it would hand over a list of
  // submission times, which lines up against receipts — the correlation the
  // anonymised export exists to defeat.
  if (/\bat:\s*r\.at\b/.test(source) || /\.\.\.r\b/.test(source)) {
    throw new Error('a round trip was emitted with its timestamp');
  }
  if (!/sinceFirstMs/.test(source)) throw new Error('round trips no longer carry their spacing');
});

check('the failure key is registered with the others', () => {
  const config = read('js/config.js');
  if (!/failures:\s*'nine31\.failures\.v1'/.test(config)) {
    throw new Error('LS.failures is not declared in config.js');
  }
});

check('every module that records a failure passes a code, never a message', () => {
  for (const file of ['js/storage/drive.js', 'js/storage/proxy.js', 'js/storage/queue.js']) {
    const text = read(file);
    for (const call of [...text.matchAll(/recordFailure\(([^)]*)\)/g)]) {
      const args = call[1];
      // A message would arrive as a variable or a template with a space in it.
      if (/err\.message|`[^`]* [^`]*`|\bmessage\b/.test(args)) {
        throw new Error(`${file} passes a message: recordFailure(${args})`);
      }
    }
  }
});

/* ---------- the route a failure happened on (added 30 Nov 2026) ---------- */

check('a failure records the route it happened on, deduplicated', () => {
  clearFailures();
  recordFailure('client', 'unhandled-rejection', '/instructor');
  recordFailure('client', 'unhandled-rejection', '/instructor');
  recordFailure('client', 'unhandled-rejection', '/cadre');
  const [row] = failureCounts();
  if (row.count !== 3) throw new Error(`counted ${row.count}, expected 3`);
  if (!Array.isArray(row.routes)) throw new Error('no routes recorded');
  if (row.routes.join(',') !== '/instructor,/cadre') {
    throw new Error(`routes were ${JSON.stringify(row.routes)} — expected the set, deduplicated`);
  }
});

check('the route set is bounded, so it cannot become an event log', () => {
  clearFailures();
  for (let i = 0; i < 20; i++) recordFailure('client', 'error', `/route-${i}`);
  const [row] = failureCounts();
  if (row.routes.length > 5) {
    throw new Error(`kept ${row.routes.length} routes — an ordered history is the thing `
      + 'this module exists not to keep');
  }
});

check('a failure with no route still counts, and adds no empty field', () => {
  clearFailures();
  recordFailure('drive', 404);
  const [row] = failureCounts();
  if (row.count !== 1) throw new Error('the old two-argument call stopped counting');
  if ('routes' in row) throw new Error('a route-less failure invented a routes field');
});

check('recording a route still cannot throw, even with storage disabled', () => {
  const real = globalThis.localStorage;
  globalThis.localStorage = fakeStorage({ broken: true });
  try {
    recordFailure('client', 'error', '/instructor');
  } catch (err) {
    throw new Error(`it threw: ${err.message}`);
  } finally {
    globalThis.localStorage = real;
  }
});

/* ---------- the session section (added 30 Nov 2026) ---------- */

check('the report names the signed-in roles, and both lists of them', () => {
  // Both, because the divergence is the bug: `hasRole` reads effectiveRoles and
  // the sign-in gate reads the literal roster strings, so an account can pass
  // one gate and be refused at another. Printing one list would hide exactly
  // the fault this field was added to diagnose.
  if (!/session:\s*session\(\)/.test(source)) {
    throw new Error('buildDiagnostics does not emit a session section');
  }
  if (!/roles:\s*\[\.\.\.roles\]/.test(source)) throw new Error('the literal roles are not reported');
  if (!/effectiveRoles:\s*effectiveRoles\(roles\)/.test(source)) {
    throw new Error('the effective roles are not reported, so a raw/effective divergence stays invisible');
  }
});

check('the session section reports roles and nothing else about the person', () => {
  const body = source.slice(source.indexOf('function session()'),
    source.indexOf('function install()'));
  for (const field of ['name', 'email', 'username', 'idToken', 'asClass', 'id:']) {
    if (body.includes(field)) {
      throw new Error(`the session section reaches for \`${field}\` — role ids only, `
        + 'because the roster is excluded from this file by design');
    }
  }
});

check('diagnostics does not import auth.js to get the roles', () => {
  // `activeRoles()` is the same expression, but auth.js pulls in data-source,
  // and this file is a leaf by design — see the dependency note at its top.
  if (/from '\.\/auth\.js'/.test(source)) {
    throw new Error('diagnostics.js imports auth.js, which drags data-source into the startup path');
  }
});

check('the scale block names every count the server actually returns', () => {
  // The bug this prevents, found 7 Dec 2026: `readStats` has returned `accounts`
  // since proxy mode shipped and this block never named it, so the roster
  // headcount was in every proxy response and in no diagnostics file — while the
  // beta plan was written as though `scale.accounts` existed and could settle a
  // denominator question. Naming fields individually is right and deliberate;
  // what was missing is anything checking that list against the server's.
  //
  // `JSON.stringify` drops an undefined value, which is why the omission looks
  // identical to a field the server declined to send. That is the whole reason
  // this has to be a source check rather than a read of a generated file.
  const proxy = read('tools/proxy/Code.gs');
  const stats = proxy.slice(proxy.indexOf('function readStats('));
  const returned = /return\s*\{([^}]*)\}/.exec(stats);
  if (!returned) {
    throw new Error("cannot find readStats's return in Code.gs, so this check is vacuous");
  }
  const keys = [...returned[1].matchAll(/(\w+)\s*:/g)].map((m) => m[1]);
  if (keys.length < 4) {
    throw new Error(`readStats looks like it returns ${keys.length} field(s) — the pattern `
      + 'has drifted and this check is no longer reading the real list');
  }
  const block = source.slice(source.indexOf('scale: await section'), source.indexOf('health: {'));
  if (!block) throw new Error('cannot find the scale block in diagnostics.js');
  const missing = keys.filter((k) => !new RegExp(`\\b${k}:`).test(block));
  if (missing.length) {
    throw new Error(`readStats returns \`${missing.join('`, `')}\` and the scale block never `
      + `names ${missing.length === 1 ? 'it' : 'them'}, so the server sends the value and the `
      + 'file throws it away');
  }
});

check('every field doGet returns is either carried or deliberately dropped', () => {
  // The second instance of the same bug, found 9 Dec 2026 and two days after the
  // first. `Code.gs` has returned a `BUILD` content fingerprint from `doGet`
  // since 1.4, for one stated reason — `PROXY_VERSION` only moves at a release,
  // so during a development cycle every build reports the same version and
  // `doGet` is the only way to tell a fresh deployment from a stale one.
  // `checkProxy` passed on the version and dropped the fingerprint, so the one
  // mechanism built to answer "did the paste take" reached no screen and no
  // diagnostics file. It was noticed by needing it: a staging re-paste moving
  // BUILD 314fefc8 -> 3efaa3e1 without moving PROXY_VERSION off 1.5.0 was
  // invisible in a file.
  //
  // So the check is not "does it carry `build`" — that would pass for ever
  // without noticing the next field. It is that **every** key `doGet` returns
  // has been decided about: forwarded, or listed below as deliberately dropped.
  // A new field added to the server's health response has to be chosen either
  // way rather than silently vanishing.
  const proxy = read('tools/proxy/Code.gs');
  const doGet = proxy.slice(proxy.indexOf('function doGet()'), proxy.indexOf('function doPost('));
  const returned = /return json\(\{([^}]*)\}/.exec(doGet);
  if (!returned) {
    throw new Error("cannot find doGet's return in Code.gs, so this check is vacuous");
  }
  const keys = [...returned[1].matchAll(/(\w+)\s*:/g)].map((m) => m[1]);
  if (keys.length < 4) {
    throw new Error(`doGet looks like it returns ${keys.length} field(s) — the pattern has `
      + 'drifted and this check is no longer reading the real list');
  }

  // Structural, not descriptive. `ok` and `service` are how `checkProxy` decides
  // whether it is talking to a proxy at all, and `configured` it both reads and
  // re-states; none of the three describes *which build* is deployed.
  const dropped = new Set(['ok', 'service', 'configured']);

  const client = read('js/storage/proxy.js');
  const health = client.slice(client.indexOf('export async function checkProxy'),
    client.indexOf('export async function fetchBundle'));
  const unhandled = keys.filter((k) => !dropped.has(k) && !new RegExp(`body\\.${k}\\b`).test(health));
  if (unhandled.length) {
    throw new Error(`doGet returns \`${unhandled.join('`, `')}\`, which checkProxy neither reads `
      + 'nor is listed as deliberately dropping — so the server sends it and the client throws '
      + 'it away. Forward it, or add it to `dropped` in this check with the reason');
  }

  // And the half that matters for this file: what checkProxy forwards has to
  // reach the deployment block, or it stops at the storage layer.
  const block = source.slice(source.indexOf('deployment: await section'),
    source.indexOf('summary,', source.indexOf('deployment: await section')));
  if (!block) throw new Error('cannot find the deployment block in diagnostics.js');
  for (const field of ['version', 'build']) {
    if (!new RegExp(`\\b${field}:`).test(block)) {
      throw new Error(`checkProxy returns \`${field}\` and the deployment block never names it, `
        + 'so a detachment sends a file that cannot say which build answered');
    }
  }
});

check('every way checkProxy can refuse names which one it was', () => {
  // Added 10 Dec 2026, after `deployment.reachable: false` cost three exchanges
  // to interpret. The field covered six different faults with one word, and two
  // of them are not connection faults at all: an answer that was not JSON (the
  // deployment asking people to sign in) and `!configured` (answered perfectly,
  // Script Properties missing). The file even disproved the reading it invited —
  // it carried `health ok: true, ms: 1537` beside `reachable: false`.
  //
  // Structural rather than descriptive, like the doGet check above: the claim is
  // that **every** refusal branch has been decided about. A seventh branch added
  // without a reason reports `null` and we are back to one word for two faults.
  const client = read('js/storage/proxy.js');
  const fn = client.slice(client.indexOf('export async function checkProxy'),
    client.indexOf('export async function fetchBundle'));
  if (!fn) throw new Error('cannot find checkProxy, so this check is vacuous');

  const refusals = [...fn.matchAll(/ok:\s*false/g)];
  if (refusals.length < 6) {
    throw new Error(`checkProxy has ${refusals.length} refusal branches and this check `
      + 'expects at least 6 — if one was removed, confirm the reasons below still match');
  }

  // Each `ok: false` must be followed by a `reason:` before the branch closes.
  for (const match of refusals) {
    const tail = fn.slice(match.index, match.index + 240);
    if (!/reason:\s*'[a-z-]+'/.test(tail)) {
      // Locate it by line, because the branches are near-identical in shape and
      // a quoted fragment of one does not say which.
      const line = client.slice(0, client.indexOf('export async function checkProxy') + match.index)
        .split('\n').length;
      throw new Error('a checkProxy refusal carries no `reason`, so the diagnostics file '
        + `reports it as the same word as every other fault — js/storage/proxy.js:${line}`);
    }
  }

  // The set is closed. These are the only names a file may carry, and each one
  // is a failure mode rather than anything about the install.
  const allowed = new Set([
    'bad-url', 'no-answer', 'not-json', 'legacy', 'wrong-service', 'not-configured',
  ]);
  const used = new Set([...fn.matchAll(/reason:\s*'([a-z-]+)'/g)].map((m) => m[1]));
  for (const name of used) {
    if (!allowed.has(name)) {
      throw new Error(`checkProxy reports reason '${name}', which this check does not know. `
        + 'Add it here deliberately, and confirm it names a failure mode and never the '
        + 'URL, the detachment or a person');
    }
  }
  if (used.size !== refusals.length) {
    throw new Error(`${refusals.length} refusal branches share ${used.size} distinct reasons — `
      + 'two faults reporting one name is the defect this check exists to stop');
  }

  // And it has to reach the file, or it stops at the storage layer.
  const source = read('js/diagnostics.js');
  const block = source.slice(source.indexOf('deployment: await section'),
    source.indexOf('summary,', source.indexOf('deployment: await section')));
  if (!/reason:/.test(block)) {
    throw new Error('checkProxy names the reason and the deployment block drops it, which is '
      + 'the `scale.accounts` mistake again');
  }
});

check('a health round trip says whether the answer was the proxy, not just the address', () => {
  // The other half of the same fault. `recordTiming('health', ...)` used to fire
  // on arrival with no `accepted`, so a sign-in page scored `ok: true,
  // accepted: null` — indistinguishable from a healthy check. `ok` still means
  // the address answered; `accepted` now means the answer was this proxy's.
  const client = read('js/storage/proxy.js');
  const fn = client.slice(client.indexOf('export async function checkProxy'),
    client.indexOf('export async function fetchBundle'));
  // The arrival-time call must not be the one that records a verdict-free row.
  if (/recordTiming\('health', ms, true\)\s*;/.test(fn)) {
    throw new Error('checkProxy records the health row before judging the body, so an answer '
      + 'that is not this proxy still reads as an accepted round trip');
  }
  if (!/recordTiming\('health', ms, true, [^)]+\)/.test(fn)) {
    throw new Error('the health row carries no `accepted`, so it cannot tell "the address '
      + 'answered" from "the proxy answered"');
  }
});

console.log(failures
  ? `\n${failures} diagnostics check(s) failed.`
  : '\nDiagnostics carry technical facts and nothing else.');
process.exit(failures ? 1 : 0);
