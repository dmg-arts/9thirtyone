/**
 * Contract checks for the submission proxy.
 *
 *     npm run test:unit
 *
 * The proxy is the access boundary once cadre lose Drive access, so the thing
 * worth pinning is its shape: every action it will perform is enumerated with a
 * role requirement, and the caller never names a file. A read added without an
 * entry in that table would fall straight through the gate, and a read that
 * accepted a path would put the access decision back in the browser — which is
 * the arrangement being replaced.
 *
 * The script is checked as source rather than executed: it runs on Apps Script,
 * against DriveApp and UrlFetchApp, neither of which exists here.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fingerprint } from '../../tools/proxy/stamp.mjs';

const SOURCE = readFileSync(new URL('../../tools/proxy/Code.gs', import.meta.url), 'utf8');
const RELEASES = new URL('../../tools/proxy/releases/', import.meta.url);
const CLIENT = readFileSync(new URL('../../js/storage/proxy.js', import.meta.url), 'utf8');
const CALLERS = readFileSync(new URL('../../js/data-source.js', import.meta.url), 'utf8');

let failures = 0;
const check = (label, fn) => {
  try { fn(); console.log(`  ok   ${label}`); }
  catch (err) { console.log(`  FAIL ${label}: ${err.message}`); failures++; }
};

/**
 * Scoped to the ACTIONS object rather than matched across the file: the space
 * table has the same shape, and a check that quietly included it would report
 * "instructor" as an unhandled action.
 */
const ACTIONS_BLOCK = SOURCE.slice(
  SOURCE.indexOf('var ACTIONS = {'),
  SOURCE.indexOf('};', SOURCE.indexOf('var ACTIONS = {')));

const declared = new Set(
  [...ACTIONS_BLOCK.matchAll(/^\s{2}([a-zA-Z]+):\s*\[([^\]]*)\]/gm)].map((m) => m[1]));
const handled = new Set(
  [...SOURCE.matchAll(/body\.action === '([a-zA-Z]+)'/g)].map((m) => m[1]));
const requested = new Set(
  [...CLIENT.matchAll(/action:\s*'([a-zA-Z]+)'/g)].map((m) => m[1]));

/* ---------- the action table is the access model ---------- */

check('every action the client asks for is declared in the script', () => {
  const missing = [...requested].filter((a) => !declared.has(a));
  if (missing.length) throw new Error(`client asks for undeclared: ${missing.join(', ')}`);
});

check('every declared action is actually handled', () => {
  // `submit` is handled by the block after the reads, guarded by an explicit
  // check rather than falling through.
  const missing = [...declared].filter((a) => !handled.has(a) && a !== 'submit');
  if (missing.length) throw new Error(`declared but unhandled: ${missing.join(', ')}`);
  if (!/body\.action !== 'submit'/.test(SOURCE)) {
    throw new Error('the submit path is an implicit fall-through');
  }
});

/*
 * An action can be declared and handled without any client calling it, and
 * nothing here objects. That asymmetry is deliberate and is what makes a
 * server-ahead release possible: on 10 Nov the proxy is pasted first and the
 * client follows, so for a window measured in days the server must be able to
 * answer things nothing asks for yet. A server->client assertion would make
 * that state fail the suite and push the two halves into the same deploy,
 * which is the arrangement this release is built to avoid.
 *
 * The risk the asymmetry leaves is an action half-added — declared but not
 * handled, or handled but not declared — which the two checks above catch, or
 * an inert action quietly deleted as dead code before its client arrives.
 * This names the ones in flight so that deletion has to be deliberate.
 */
check('the inert actions are listed, and the list is still true', () => {
  // Derived rather than hand-kept. The first version of this check held a
  // literal list and told me to edit it the moment stage 5's client arrived,
  // which is the right behaviour once — but a list somebody has to remember to
  // update is a list that goes stale, and a stale one here would quietly stop
  // guarding the thing it exists for.
  //
  // `submit` is excluded for the same reason as the check above: it is handled
  // by an explicit guard rather than the dispatch chain.
  const inert = [...declared].filter((a) => !requested.has(a) && a !== 'submit').sort();

  // Every inert action must still be reachable: declared *and* handled. The
  // hazard is one half-added, or one deleted as dead code before the client
  // that calls it ships — which on 10 Nov is a window measured in days.
  for (const action of inert) {
    if (!handled.has(action)) throw new Error(`${action} is declared but never handled`);
  }

  console.log(`       inert in this build: ${inert.length ? inert.join(', ') : 'none'}`);
});

check('no action is declared with an empty role list', () => {
  for (const [, name, roles] of ACTIONS_BLOCK.matchAll(/^\s{2}([a-zA-Z]+):\s*\[([^\]]*)\]/gm)) {
    if (!roles.trim()) throw new Error(`${name} is open to everyone`);
  }
});

check('student-facing actions are limited to students', () => {
  for (const action of ['bundle', 'submit']) {
    const m = ACTIONS_BLOCK.match(new RegExp(`^\\s{2}${action}:\\s*\\[([^\\]]*)\\]`, 'm'));
    if (!m) throw new Error(`${action} is not declared`);
    if (m[1].replace(/['\s]/g, '') !== 'student') {
      throw new Error(`${action} is open to ${m[1]}`);
    }
  }
});

check('the audit log is not readable by instructors', () => {
  const m = ACTIONS_BLOCK.match(/^\s{2}audit:\s*\[([^\]]*)\]/m);
  if (!m) throw new Error('audit is not declared');
  if (/instructor/.test(m[1])) throw new Error(`audit is open to ${m[1]}`);
});

/* ---------- the caller must never name a file ---------- */

check('the client never sends a path, folder or filename', () => {
  const bad = [...CLIENT.matchAll(/^\s*(path|file|folder|segments):/gm)].map((m) => m[1]);
  if (bad.length) throw new Error(`client sends ${bad.join(', ')}`);
});

check('ids taken from the request are pattern-checked before use', () => {
  if (!/ID_PATTERN\.test\(requestId\)/.test(SOURCE)) {
    throw new Error('requestId reaches a Drive path unchecked');
  }
  if (!/var ID_PATTERN = \/\^\[A-Za-z0-9_-\]/.test(SOURCE)) {
    throw new Error('ID_PATTERN allows more than an id');
  }
});

/* ---------- identity is verified with Google, not decoded ---------- */

check('the ID token is verified against Google, not merely parsed', () => {
  if (!/oauth2\.googleapis\.com\/tokeninfo/.test(SOURCE)) {
    throw new Error('no call to Google to verify the token');
  }
});

check('the token audience is checked against this deployment', () => {
  if (!/claims\.aud !== expectedClientId/.test(SOURCE)) {
    throw new Error('a token minted for another app would be accepted');
  }
});

check('tokeninfo string values are compared as strings', () => {
  // tokeninfo returns every field as a string; comparing email_verified as a
  // boolean silently passes for an unverified address.
  if (!/String\(claims\.email_verified\) !== 'true'/.test(SOURCE)) {
    throw new Error('email_verified is not compared as a string');
  }
});

/* ---------- one submission per cadet is enforced, not assumed ---------- */

check('the receipt check and the write share a lock', () => {
  const locked = SOURCE.indexOf('LockService.getScriptLock');
  const receipt = SOURCE.indexOf('hasReceipt(root, located.space, requestId');
  const write = SOURCE.indexOf("writeJson(root, spacePath(located.space, 'responses'");
  if (locked < 0) throw new Error('no script lock');
  if (!(locked < receipt && receipt < write)) {
    throw new Error('the duplicate check is not inside the lock');
  }
});

check('roll-up index files are never served to a caller', () => {
  // They are caches the app rebuilds; handing them over invites the client to
  // trust them as though the server had vouched for them.
  if (!/name\.indexOf\('_'\) === 0/.test(SOURCE)) {
    throw new Error('index files are not filtered out of folder reads');
  }
});

/* ---------- what proxy mode means for the OAuth scope ---------- */

const JOIN = readFileSync(new URL('../../js/views/join.js', import.meta.url), 'utf8');
const DATA = readFileSync(new URL('../../js/data-source.js', import.meta.url), 'utf8');

check('joining a proxy detachment never asks for Drive', () => {
  // This is the whole prize: an app that requests only non-sensitive scopes
  // needs no verification, no CASA, and shows no unverified-app warning.
  const guard = JOIN.indexOf('if (viaProxy)');
  const connect = JOIN.indexOf('adapters.drive.connect');
  if (guard < 0) throw new Error('the join screen has no proxy branch');
  if (connect > 0 && connect < guard) throw new Error('Drive is reached before the proxy check');
  // What matters is that the proxy branch *returns* before anything can reach
  // Drive. Where it returns to is a product decision and not this check's
  // business: pinning it to '/student' meant that fixing the join landing on
  // 23 Oct surfaced here as an OAuth scope regression, which is a false alarm
  // in the one suite that should never cry wolf about scopes.
  if (!/\breturn navigate\(/.test(JOIN.slice(guard, connect > 0 ? connect : undefined))) {
    throw new Error('the proxy branch falls through to the Drive path');
  }
});

check('maintenance is refused in proxy mode rather than attempted', () => {
  // Backup, restore and wipe act on the whole folder. The proxy exposes no
  // action for any of them on purpose: an endpoint that could empty a
  // detachment on request is not one worth having.
  // Not merely that the guard exists — that it is the negation of proxy mode.
  // Checking only for the declaration would pass a body of `return true`.
  // The behavioural half runs in the browser suite, which can set a proxy URL
  // and call it; see "maintenance disappears once a proxy is configured".
  if (!/export function canDoMaintenance\(\)\s*\{\s*return !usingProxy\(\);/.test(DATA)) {
    throw new Error('canDoMaintenance is not defined as the negation of usingProxy');
  }
  // Scoped to the action table. Matched against the whole file, any two-space
  // indented line beginning "Export" — a comment would do — failed the build.
  for (const action of ['wipe', 'import', 'export', 'reindex', 'migrate']) {
    if (new RegExp(`^\\s{2}${action}\\s*:`, 'mi').test(ACTIONS_BLOCK)) {
      throw new Error(`the proxy exposes a ${action} action`);
    }
  }
});

check('every write action requires more than a student role', () => {
  const writes = ['saveForm', 'saveRequest', 'deleteForm', 'deleteRequest',
    'deleteResponse', 'accountCreate', 'accountUpdate', 'accountDelete', 'rollover'];
  for (const action of writes) {
    const m = ACTIONS_BLOCK.match(new RegExp(`^\\s{2}${action}:\\s*\\[([^\\]]*)\\]`, 'm'));
    if (!m) throw new Error(`${action} is not declared`);
    if (/student/.test(m[1])) throw new Error(`${action} is open to students`);
  }
});

check('roster changes run inside the script lock', () => {
  const withRoster = SOURCE.indexOf('function withRoster');
  const lock = SOURCE.indexOf('LockService.getScriptLock', withRoster);
  const write = SOURCE.indexOf("writeJson(root, ['users']", withRoster);
  if (!(withRoster >= 0 && lock > withRoster && write > lock)) {
    throw new Error('the roster write is not inside a lock');
  }
});

check('the audit actor comes from the token, never the request body', () => {
  // A client that could name its own actor could write someone else's name
  // against its own deletion, which is worse than having no log.
  const fn = SOURCE.slice(SOURCE.indexOf('function appendAudit'));
  const body = fn.slice(0, fn.indexOf('\n}'));
  if (/actor:\s*entry\./.test(body)) throw new Error('the actor is taken from the request');
  if (!/actor: \{ username: account\.username/.test(body)) {
    throw new Error('the actor is not taken from the verified account');
  }
});

check('at most two commanders, enforced on the server', () => {
  if (!/MAX_COMMANDERS = 2/.test(SOURCE)) throw new Error('no commander cap');
  if (!/function enforceCommanderCap/.test(SOURCE)) throw new Error('the cap is not enforced');
  for (const fn of ['addAccount', 'patchAccount']) {
    const body = SOURCE.slice(SOURCE.indexOf(`function ${fn}`));
    if (!/enforceCommanderCap/.test(body.slice(0, body.indexOf('\n}\n')))) {
      throw new Error(`${fn} can grant commander without the cap`);
    }
  }
});

/* ---------- locked spaces ---------- */

check('a space is a folder, not a flag on a record', () => {
  // The whole point. A label the client could ignore would make "locked" mean
  // "hidden", which is worthless against someone who opens Drive.
  if (!/var SPACE_FOLDERS = \{/.test(SOURCE)) throw new Error('no space folders declared');
  for (const space of ['cadre', 'commander']) {
    const m = SOURCE.match(new RegExp(`${space}: \\{ requests: \\['([a-z]+)'`));
    if (!m || m[1] !== space) throw new Error(`${space} does not have its own folder`);
  }
});

check('instructors reach only the shared space', () => {
  const m = SOURCE.match(/^\s{2}instructor: \[([^\]]*)\]/m);
  if (!m) throw new Error('instructor has no space access declared');
  if (/cadre|commander/.test(m[1])) throw new Error(`instructors reach ${m[1]}`);
});

check('cadre cannot reach the commander space', () => {
  const m = SOURCE.match(/^\s{2}cadre: \[([^\]]*)\]/m);
  if (!m) throw new Error('cadre has no space access declared');
  if (/commander/.test(m[1])) throw new Error(`cadre reach ${m[1]}`);
});

check('the commander reaches everything', () => {
  const m = SOURCE.match(/^\s{2}commander: \[([^\]]*)\]/m);
  for (const space of ['shared', 'cadre', 'commander']) {
    if (!m || !m[1].includes(space)) throw new Error(`commander cannot reach ${space}`);
  }
});

check('every read is scoped to the caller, not filtered after the fact', () => {
  // Reading everything and filtering would mean the records existed in the
  // response for a moment; these never open the folder at all.
  for (const fn of ['readCatalog', 'readAllResponses']) {
    const body = SOURCE.slice(SOURCE.indexOf(`function ${fn}`));
    if (!/spacesFor\(account\)/.test(body.slice(0, body.indexOf('\n}\n')))) {
      throw new Error(`${fn} does not scope by the caller's spaces`);
    }
  }
});

check('a request cannot be filed into a space the caller cannot reach', () => {
  const body = SOURCE.slice(SOURCE.indexOf('function saveRequestInSpace'));
  const fn = body.slice(0, body.indexOf('\n}\n'));
  if (!/mayReach\(account, space\)/.test(fn)) {
    throw new Error('the target space is not checked against the caller');
  }
  if (!/cannot be moved between spaces/.test(fn)) {
    throw new Error('an existing request can be moved between spaces, carrying its responses');
  }
});

check('the space comes from the stored record, never the request body', () => {
  // A caller that could name the space could read a commander's responses by
  // claiming its request lived in the shared area.
  for (const fn of ['readResponses', 'removeRequest', 'removeResponse']) {
    const body = SOURCE.slice(SOURCE.indexOf(`function ${fn}`));
    if (!/locateRequest\(root, requestId\)/.test(body.slice(0, body.indexOf('\n}\n')))) {
      throw new Error(`${fn} does not look the space up from the record`);
    }
  }
});

check('a cadet is offered requests from every space, but never a response', () => {
  const body = SOURCE.slice(SOURCE.indexOf('function buildBundle'));
  const fn = body.slice(0, body.indexOf('\n  return {'));
  if (!/Object\.keys\(SPACE_FOLDERS\)/.test(fn)) {
    throw new Error('cadets cannot be asked for feedback outside the shared space');
  }
  if (/readFolderDocs\(root, spacePath\([^)]*'responses'/.test(fn)) {
    throw new Error('the cadet bundle reads responses');
  }
});

check('a submitted answer is filed in its request\'s own space', () => {
  const body = SOURCE.slice(SOURCE.indexOf('// The response is filed'));
  if (!/spacePath\(located\.space, 'responses', requestId\)/.test(body.slice(0, 600))) {
    throw new Error('answers to a commander request would land in the shared folder');
  }
});

/* ---------- the notification, and what it must not become ---------- */

/**
 * MailApp sends. GmailApp would read.
 *
 * `MailApp.sendEmail` needs `script.send_mail`, which is send-only. `GmailApp`
 * needs `https://mail.google.com/` — a restricted scope granting full access to
 * the mailbox of the account that owns the folder. Somebody fixing a send by
 * reaching for the more capable class would quietly turn a notification feature
 * into a request for the detachment's entire inbox.
 */
check('mail goes out through MailApp, never GmailApp', () => {
  if (!SOURCE.includes('MailApp.sendEmail')) throw new Error('nothing sends mail any more');
  if (/\bGmailApp\b/.test(SOURCE)) {
    throw new Error('GmailApp appears — that is the full-mailbox scope, not send-only');
  }
});

/**
 * Inert means inert.
 *
 * A proxy with no mail switch configured must serve every action exactly as it
 * did before. If the configuration guard ever grows to mention the mail
 * properties, an unset switch would start refusing submissions.
 */
check('the configuration guard still asks only for the folder and the client id', () => {
  const guard = /if \(!cfg\.folderId \|\| !cfg\.clientId\)/.test(SOURCE);
  if (!guard) throw new Error('doPost no longer guards on exactly folderId and clientId');
  if (/cfg\.notifyEmail[^)]*\)\s*\{\s*\n\s*return fail\('This proxy has not been configured/.test(SOURCE)) {
    throw new Error('the mail switch has been folded into the configuration guard');
  }
});

/**
 * The wording of a feedback request is the disclosure, not the response to it.
 *
 * A commander-space request that mailed its own title would have carried
 * restricted content out of the restricted folder and into a personal inbox,
 * where it can be read from a lock screen. The behaviour suite seeds a title and
 * searches the sent message; this is the same rule stated against the text, so
 * the field cannot be reintroduced by someone who does not run that suite.
 */
check('the message is built without the title, the questions, or who it is about', () => {
  const start = SOURCE.indexOf('function notifyBody');
  if (start < 0) throw new Error('notifyBody is gone — this check needs rewriting');
  const body = SOURCE.slice(start, SOURCE.indexOf('\n}\n', start));
  const banned = ['request.title', 'request.eventName', 'request.instructions', 'request.subject'];
  const found = banned.filter((name) => body.includes(name));
  if (found.length) throw new Error(`the message reads ${found.join(', ')}`);
});

/**
 * A notification is a convenience; an issuance is not. Losing a cadre member's
 * feedback request because Gmail hiccuped would trade the thing that matters for
 * the thing that does not, and leave the record written but reported as failed.
 */
check('a failed notification cannot fail the issuance that triggered it', () => {
  // The semicolon matters: without it this finds the function's own definition,
  // which naturally has no try above it.
  const call = SOURCE.indexOf('notifyAddressed(root, request, cfg);');
  if (call < 0) throw new Error('nothing calls notifyAddressed any more');
  const before = SOURCE.slice(Math.max(0, call - 200), call);
  const after = SOURCE.slice(call, call + 300);
  if (!/try\s*\{/.test(before) || !/catch\s*\(/.test(after)) {
    throw new Error('the notify call is not wrapped in a try/catch');
  }
});

check('nothing keeps a second copy of the request timeout', () => {
  // 1.0.15 raised TIMEOUT_MS in js/storage/proxy.js from 30s to 60s and missed
  // the retry in resolveIdentity, which carried its own `timeoutMs: 30000`. The
  // comment above it says the retry "gets the full timeout", so the sentence
  // stopped being true and the cold-start retry stayed capped at half of what
  // the transport allowed. A real diagnostics export is what found it.
  //
  // The rule: a caller may shorten a request deliberately, but nothing restates
  // the ceiling. Omitting the option inherits TIMEOUT_MS, so there is one number
  // and it cannot drift.
  //
  // 10000 is the one allowed literal — resolveIdentity's first attempt is
  // deliberately short so a warm script never waits for a cold one's budget.
  const ALLOWED = new Set([10000]);
  const bad = [];
  for (const [file, source] of [['js/data-source.js', CALLERS],
    ['js/storage/proxy.js', CLIENT]]) {
    for (const m of source.matchAll(/timeoutMs:\s*(\d+)/g)) {
      const ms = Number(m[1]);
      if (!ALLOWED.has(ms)) bad.push(`${file} sets timeoutMs: ${ms}`);
    }
  }
  if (bad.length) {
    throw new Error(`${bad.join('; ')} — omit the option and inherit TIMEOUT_MS`);
  }
});


/* ------------------------------------------------------------------ *
 * admin-only actions, and the one the sign-in path used to call
 * ------------------------------------------------------------------ */

const AUTH = readFileSync(new URL('../../js/auth.js', import.meta.url), 'utf8');

check('the sign-in path calls no admin-only action', () => {
  // Deleted 10 Dec 2026, and pinned here so it cannot come back by accident.
  //
  // `signInWithGoogle` used to sync the roster's display name from Google:
  // `updateAccount(account.id, { name: profile.name })`, fired whenever the
  // two differed. It had never run in proxy mode, because `accountUpdate` is
  // admin-only — a cadet patching their own record is refused by role however
  // the client is written. The reasoning for removing it rather than fixing it
  // is in js/auth.js, at the point it used to occupy.
  //
  // What this defends is the rule rather than that one call: an action the
  // server reserves for administrators must not be reachable from the sign-in
  // path, because the person on that path has no session yet and may hold no
  // role at all. Getting it wrong is silent — the write is refused, the
  // refusal is swallowed, and the feature simply never happens.
  const adminOnly = [];
  for (const [, name, roles] of ACTIONS_BLOCK.matchAll(/^\s{2}([a-zA-Z]+):\s*\[([^\]]*)\]/gm)) {
    const held = roles.split(',').map((r) => r.trim().replace(/'/g, '')).filter(Boolean);
    if (held.length === 1 && held[0] === 'admin') adminOnly.push(name);
  }
  if (!adminOnly.length) throw new Error('no admin-only actions found, so this proves nothing');

  // The client names these by the function it calls, not by the action id.
  const byClientName = {
    accountCreate: 'createAccount',
    accountUpdate: 'updateAccount',
    accountDelete: 'deleteAccount',
    rollover: 'applyRollover',
  };

  // Everything from the start of signInWithGoogle to the startSession that
  // ends it: the window in which there is no session and no role.
  const from = AUTH.indexOf('export async function signInWithGoogle');
  if (from === -1) throw new Error('signInWithGoogle has been renamed');
  const session = AUTH.indexOf('startSession(account,', from);
  if (session === -1) throw new Error('signInWithGoogle no longer starts a session');
  const path = AUTH.slice(from, session);

  for (const action of adminOnly) {
    const fn = byClientName[action];
    if (!fn) continue;
    // `createAccount` is legitimate: the direct-mode bootstrap claims a folder
    // with nobody on the roster, so there is no roster to be refused by.
    if (fn === 'createAccount') continue;
    if (new RegExp(`\\b${fn}\\s*\\(`).test(path)) {
      throw new Error(`signInWithGoogle calls ${fn}(), and ${action} is admin-only — `
        + 'the write is refused and the refusal is swallowed');
    }
  }
});

/* ------------------------------------------------------------------ *
 * frozen releases
 * ------------------------------------------------------------------ */

/*
 * `tools/proxy/releases/` holds snapshots named by the version they declare, so
 * one can be pasted without checking out a branch. Two ways that goes wrong,
 * and both are silent:
 *
 *   - a file named for a version that no longer holds it, which is pasted in
 *     good faith and deploys something else entirely;
 *   - the 1.3.1 snapshot drifting from the tag. That one is the rollback
 *     artefact for 10 Nov. A rollback artefact that has quietly changed is
 *     worse than not having one, because it is the thing you reach for when
 *     something has already gone wrong and you are not in a mood to verify it.
 */
/*
 * The build marker has to describe the file it is in.
 *
 * It exists so a redeploy can be confirmed when PROXY_VERSION has not moved,
 * which is every build between releases. A stale marker is worse than none: it
 * would answer "did the paste take" with the previous build's fingerprint, in
 * the voice of a positive confirmation, at the moment that question matters
 * most.
 */
/*
 * Every Drive REST call asks for Shared Drive support.
 *
 * DriveApp resolved Shared Drives by itself. Stage 2 moved the enumeration to
 * REST, which does not unless asked — and an unasked listing of a Shared Drive
 * folder returns **empty rather than failing**, so a detachment would see every
 * staff screen show nothing with no error anywhere to explain it.
 *
 * Source-level because the harness cannot model a Shared Drive: the fake has
 * one tree and no concept of one. This checks the request is formed correctly;
 * E13 of the fidelity pass confirmed against real Drive that the flags are
 * harmless for a My Drive folder, which is what makes them safe to send always.
 */
check('every Drive REST call carries the Shared Drive flags', () => {
  const calls = [...SOURCE.matchAll(/DRIVE_API \+ '([^']+)'/g)].map((m) => m[1]);
  if (calls.length < 3) throw new Error(`only ${calls.length} Drive REST call sites found`);
  const bare = [...SOURCE.matchAll(/url: DRIVE_API \+ [^;]+;/g)]
    .map((m) => m[0])
    .filter((line) => !line.includes('DRIVE_SCOPE_FLAGS'));
  if (bare.length) throw new Error(`a REST call without the flags: ${bare[0].slice(0, 90)}`);
  // The listings build their URL across lines, so count rather than parse.
  const flagged = (SOURCE.match(/DRIVE_SCOPE_FLAGS/g) || []).length;
  if (flagged < 4) {
    throw new Error(`DRIVE_SCOPE_FLAGS appears ${flagged} times — one declaration plus `
      + 'every call site, and there are at least three');
  }
});

check('the build marker matches the file it is stamped into', () => {
  // Synchronous on purpose. An earlier draft made this callback `async` to use
  // a dynamic import, and `check` does not await — so the promise could never
  // reject and the check printed ok against a deliberately wrong marker. A
  // test that cannot fail is worse here than no test, because this one exists
  // to be trusted on ship day.
  const expected = fingerprint(SOURCE);
  if (!expected) throw new Error('Code.gs has no BUILD line to check');
  const found = /^var BUILD = '([^']*)';$/m.exec(SOURCE)[1];
  if (found !== expected) {
    throw new Error(`BUILD says ${found}, contents hash to ${expected} `
      + '— run node tools/proxy/stamp.mjs');
  }
});

check('every frozen release declares the version in its own filename', () => {
  const files = readdirSync(RELEASES).filter((f) => f.endsWith('.gs'));
  if (!files.length) throw new Error('no frozen releases at all');
  for (const file of files) {
    const named = /^Code-(.+)\.gs$/.exec(file);
    if (!named) throw new Error(`${file} is not named Code-<version>.gs`);
    const text = readFileSync(new URL(file, RELEASES), 'utf8');
    const declared = /var PROXY_VERSION = '([^']+)'/.exec(text);
    if (!declared) throw new Error(`${file} declares no PROXY_VERSION`);
    if (declared[1] !== named[1]) {
      throw new Error(`${file} declares ${declared[1]} — run node tools/proxy/snapshot.mjs`);
    }
  }
});

/**
 * A snapshot usually records a version `Code.gs` has already left behind, so it
 * normally differs from it. The exception is a snapshot taken *before* the
 * paste, so there is an unambiguous artefact to send and to paste from — which
 * is why `Code-1.4.0.gs` exists while `Code.gs` is still 1.4.0.
 *
 * That copy is only worth having if it cannot quietly go stale. Edit `Code.gs`
 * and the staged file is no longer what ships, while still being named as
 * though it were — and the one being emailed is the one nobody re-checks.
 *
 * Self-retiring: the moment `PROXY_VERSION` moves past a snapshot's version,
 * that snapshot stops being compared and goes back to being an archive.
 */
check('a snapshot naming the live version is byte-identical to Code.gs', () => {
  const live = /var PROXY_VERSION = '([^']+)'/.exec(SOURCE);
  if (!live) throw new Error('Code.gs declares no PROXY_VERSION');
  const staged = `Code-${live[1]}.gs`;
  const files = readdirSync(RELEASES).filter((f) => f.endsWith('.gs'));
  if (!files.includes(staged)) return;
  if (readFileSync(new URL(staged, RELEASES), 'utf8') !== SOURCE) {
    throw new Error(`${staged} has drifted from Code.gs — it is the file that gets `
      + 'pasted, so re-copy it or delete it rather than shipping a stale one');
  }
});

check('the rollback snapshot still matches the tag it claims to be', () => {
  // 1.3.1 is what Det 752 is running and what goes back in if 1.4.0 comes out.
  let tagged;
  try {
    tagged = execFileSync('git', ['show', 'v1.3.1-beta.1:tools/proxy/Code.gs'],
      { cwd: new URL('../../', import.meta.url).pathname, encoding: 'utf8' });
  } catch {
    throw new Error('cannot read v1.3.1-beta.1 from git, so the snapshot cannot be verified');
  }
  const frozen = readFileSync(new URL('Code-1.3.1.gs', RELEASES), 'utf8');
  if (frozen !== tagged) {
    throw new Error('Code-1.3.1.gs has drifted from v1.3.1-beta.1 — it is the rollback '
      + 'artefact and must be the bytes that were deployed');
  }
});

/*
 * The double-logging guard.
 *
 * Every action the server records itself must be one the client declines to
 * record a second time. This went wrong silently and stayed wrong for the whole
 * beta: `withRoster` was given a server-side audit write because a client could
 * decline to make one, and the client's own `recordAudit` call was never
 * removed — so in proxy mode each roster change and each deletion wrote two
 * entries. Det 752's 23 Nov 2026 log held 117 `account.created` for ~58
 * accounts, and a commander reading two "Response deleted" rows could not tell
 * whether two responses were deleted.
 *
 * Source-checked rather than executed, like everything else here, and checked
 * in both directions so neither side can drift alone.
 */
const serverAudited = new Set(
  [...SOURCE.matchAll(/appendAudit\(root, \{\s*\n\s*action: '([^']+)'/g)].map((m) => m[1]));

// `describeAccountChange` returns entries that `withRoster` appends, so its
// actions are server-recorded too even though the appendAudit call site is
// generic. Same for the rollover describe passed inline at the call site.
const DESCRIBED = SOURCE.slice(
  SOURCE.indexOf('function describeAccountChange'),
  SOURCE.indexOf('function normaliseEmail'));
for (const m of DESCRIBED.matchAll(/action: '([^']+)'/g)) serverAudited.add(m[1]);
for (const m of SOURCE.slice(
  SOURCE.indexOf("if (body.action === 'rollover')"),
  SOURCE.indexOf("if (body.action === 'rollover')") + 600,
).matchAll(/action: '([^']+)'/g)) serverAudited.add(m[1]);

const declined = new Set(
  [...CALLERS.slice(
    CALLERS.indexOf('const SERVER_RECORDED_AUDIT = new Set(['),
    CALLERS.indexOf('])', CALLERS.indexOf('const SERVER_RECORDED_AUDIT = new Set([')),
  ).matchAll(/'([^']+)'/g)].map((m) => m[1]));

check('every action the server audits is one the client declines to re-audit', () => {
  const missing = [...serverAudited].filter((a) => !declined.has(a));
  if (missing.length) {
    throw new Error(`the server writes ${missing.join(', ')} itself, so the client must not `
      + 'write them again — add them to SERVER_RECORDED_AUDIT in js/data-source.js, '
      + 'or the audit log gets two rows per action');
  }
});

check('the client declines nothing the server does not actually audit', () => {
  const phantom = [...declined].filter((a) => !serverAudited.has(a));
  if (phantom.length) {
    throw new Error(`SERVER_RECORDED_AUDIT names ${phantom.join(', ')}, which Code.gs does not `
      + 'write — so those actions would now be recorded by nobody at all');
  }
});

check('the server-side audit set is not empty, so the checks above can fail', () => {
  if (serverAudited.size < 4) {
    throw new Error(`only found ${serverAudited.size} server-side audit actions in Code.gs, `
      + 'so the regexes above have stopped matching and both checks are vacuous');
  }
});

/*
 * The third copy of that same list, and why it is allowed to exist.
 *
 * `SERVER_AUDIT_ACTIONS` in Code.gs is what stops a client *claiming* an action
 * the script writes itself — an instructor filing a `response.deleted` for a
 * response nobody touched, or an `account.roles.changed` for a grant that never
 * happened. It has to name exactly the actions the script really does write, in
 * both directions: one missing name is a forgeable row, and one extra name is
 * an action nobody can record at all.
 */
const guarded = new Set([...SOURCE.slice(
  SOURCE.indexOf('var SERVER_AUDIT_ACTIONS = {'),
  SOURCE.indexOf('};', SOURCE.indexOf('var SERVER_AUDIT_ACTIONS = {')),
).matchAll(/'([^']+)': true/g)].map((m) => m[1]));

check('the client-audit guard names every action the server writes', () => {
  const missing = [...serverAudited].filter((a) => !guarded.has(a));
  if (missing.length) {
    throw new Error(`a client could file ${missing.join(', ')} itself — add them to `
      + 'SERVER_AUDIT_ACTIONS in Code.gs, or the log can be made to describe events that '
      + 'never happened');
  }
});

check('the client-audit guard names nothing the server does not write', () => {
  const phantom = [...guarded].filter((a) => !serverAudited.has(a));
  if (phantom.length) {
    throw new Error(`SERVER_AUDIT_ACTIONS refuses ${phantom.join(', ')} from a client, and `
      + 'Code.gs does not write it either — so that action can now be recorded by nobody');
  }
});

check('the audit action a client sends goes through the guard, not straight to the log', () => {
  if (!/recordAudit'\) return appendClientAudit\(/.test(SOURCE)) {
    throw new Error('recordAudit calls appendAudit directly again, which accepts any action '
      + 'name, any detail and its own severity from any instructor');
  }
});

check('a client cannot choose the severity of its own audit entry', () => {
  const fn = SOURCE.slice(SOURCE.indexOf('function appendClientAudit'));
  const body = fn.slice(0, fn.indexOf('\n}'));
  if (/severe: Boolean\(entry\.severe\)|severe: entry\.severe/.test(body)) {
    throw new Error('severity is taken from the request, so a wipe can be filed as routine');
  }
  if (!/CLIENT_AUDIT_ACTIONS\[action\]/.test(body)) {
    throw new Error('severity does not come from the table');
  }
});

/*
 * The sign-in record, source-checked for the two things that cannot be proven
 * by running it: that it cannot record somebody who was refused, and that it
 * cannot refuse somebody because it failed.
 */
check('the sign-in record is written after the role check, never before it', () => {
  const roleCheck = SOURCE.indexOf("return fail('That account is not allowed to do this.')");
  const stamp = SOURCE.indexOf('noteSignIn(root, account', roleCheck - 4000);
  if (roleCheck < 0 || stamp < 0) throw new Error('one of the two is no longer there');
  if (stamp < roleCheck) {
    throw new Error('a caller the roster refuses would be recorded as having signed in');
  }
});

check('nothing the sign-in record does can fail the request it describes', () => {
  const fn = SOURCE.slice(SOURCE.indexOf('function noteSignIn'));
  const body = fn.slice(0, fn.indexOf('\nfunction '));
  if (!/try \{\s*\n\s*refusal = recordSignIn\(/.test(body)) {
    throw new Error('the Drive work is no longer inside a try, so a bad minute on the identity '
      + 'gate locks out the whole detachment at once');
  }
  if (!/catch \(err\) \{[\s\S]{0,400}?return null;/.test(body)) {
    throw new Error('the catch no longer swallows');
  }
});

check('the identity pin is off unless the deployment asks for it', () => {
  if (!/identityPinning: String\(props\.getProperty\('IDENTITY_PINNING'\)/.test(SOURCE)) {
    throw new Error('pinning is no longer read from a Script Property, so switching it on or '
      + 'off needs another paste');
  }
  if (!/cfg\.identityPinning === 'refuse'/.test(SOURCE)) {
    throw new Error('the refusal is not gated on the property');
  }
});

/*
 * Audit retention, source-checked for the four things running it cannot show:
 * that a prune is recoverable, that it costs nobody else anything, that it
 * never describes more than it did, and that the number can be changed without
 * another paste.
 */
check('a prune trashes, so a wrong retention figure is recoverable for 30 days', () => {
  const fn = SOURCE.slice(SOURCE.indexOf('function pruneAudit'));
  const body = fn.slice(0, fn.indexOf('\n/* ---'));
  if (!/setTrashed\(true\)/.test(body)) {
    throw new Error('the prune no longer trashes — if it deletes outright, a prune run against '
      + 'the wrong window cannot be undone by anybody');
  }
  if (/\.removeFolder\(|Drive\.Files\.remove|files\.delete/.test(body)) {
    throw new Error('the prune can now delete permanently');
  }
});

check('a prune takes no lock, so deleting old records cannot stall a submission', () => {
  const fn = SOURCE.slice(SOURCE.indexOf('function pruneAudit'));
  const body = fn.slice(0, fn.indexOf('\n/* ---'));
  // Without this the check passes on an empty slice — a renamed or deleted
  // function would read as "holds no lock" rather than as a broken check.
  if (!/doomed\[p\]\.setTrashed/.test(body)) {
    throw new Error('pruneAudit is not where this check looks, so it proves nothing');
  }
  if (/waitLock|getScriptLock/.test(body)) {
    throw new Error('the prune now holds the lock that decides how many cadets can submit at '
      + 'once, for work that touches no shared document');
  }
});

check('the prune records what it trashed, after trashing it', () => {
  // The other order writes a row describing a prune that may not have happened,
  // which is the exact failure SERVER_AUDIT_ACTIONS exists to stop a client
  // causing on purpose.
  const fn = SOURCE.slice(SOURCE.indexOf('function pruneAudit'));
  const body = fn.slice(0, fn.indexOf('\n/* ---'));
  const trash = body.indexOf('setTrashed(true)');
  const record = body.indexOf('appendAudit(root, {');
  if (trash < 0 || record < 0) throw new Error('one of the two is no longer there');
  if (record < trash) throw new Error('the entry is written before the months are trashed');
});

check('the retention window is a Script Property, and has a floor', () => {
  if (!/auditRetentionMonths: retentionMonths\(props\.getProperty\('AUDIT_RETENTION_MONTHS'\)/
    .test(SOURCE)) {
    throw new Error('retention is no longer read from a Script Property, so changing 24 months '
      + 'needs another paste of a file that is meant to be pasted once');
  }
  if (!/months < MIN_RETENTION_MONTHS\) return MIN_RETENTION_MONTHS/.test(SOURCE)) {
    throw new Error('a mistyped property can now cut the log below the floor');
  }
});

check('pruning the audit log is admin-only', () => {
  if (!/auditPrune:\s*\['admin'\]/.test(SOURCE)) {
    throw new Error('auditPrune is no longer administrators only');
  }
});

/*
 * F1, source-checked for the three things running it cannot show: that the
 * ambient join is gone from both the write and the read, that the row does not
 * carry the answer, and that nothing is disclosed before it is recorded.
 */
check('the submit path stores no timestamp on a receipt', () => {
  const write = SOURCE.slice(SOURCE.indexOf("'receipts', requestId), account.username + '.json'"));
  const body = write.slice(0, write.indexOf('});'));
  if (!/responseId: record\.id/.test(body)) {
    throw new Error('the deliberate link is no longer stored, so identifyRespondent has nothing '
      + 'to follow for anything submitted from now on');
  }
  if (/submittedAt/.test(body)) {
    throw new Error('the receipt carries the submission timestamp again — that is the identical '
      + 'millisecond string the response carries, and readResponses hands both to any instructor');
  }
});

check('the response read projects receipts instead of returning them whole', () => {
  if (!/receipts: publicReceipts\(readFolderDocs\(/.test(SOURCE)) {
    throw new Error('readResponses returns stored receipts directly again — which re-exposes '
      + 'every receipt already written, not only new ones');
  }
  const fn = SOURCE.slice(SOURCE.indexOf('function publicReceipts'));
  const body = fn.slice(0, fn.indexOf('\n/* ---'));
  if (!/out\.push\(\{ username:/.test(body)) {
    throw new Error('publicReceipts is not where this check looks, so it proves nothing');
  }
  for (const leak of ['submittedAt', 'responseId']) {
    if (new RegExp(`${leak}:`).test(body)) throw new Error(`the projection passes ${leak} through`);
  }
});

check('the identification row carries the reason and never the answer', () => {
  const fn = SOURCE.slice(SOURCE.indexOf('function identifyRespondent'));
  const body = fn.slice(0, fn.indexOf('\n/* ---') > 0 ? fn.indexOf('\n/* ---') : undefined);
  const entry = body.slice(body.indexOf("action: 'response.identified'"), body.indexOf('}, account);'));
  if (!entry) throw new Error('the audit call is not where this check looks');
  if (!/reason: reason/.test(entry)) throw new Error('the written reason is not recorded');
  if (/username|name:/.test(entry)) {
    throw new Error('the row names the respondent — that puts the answer in front of every '
      + 'commander and administrator for as long as retention keeps it');
  }
});

check('nothing is disclosed before the disclosure is recorded', () => {
  // The opposite order from pruneAudit, and deliberately so: there the deletion
  // has already happened, here nothing has, so an unrecordable identification
  // is one that must not take place.
  const fn = SOURCE.slice(SOURCE.indexOf('function identifyRespondent'));
  const body = fn.slice(0, fn.indexOf('\nfunction '));
  const record = body.indexOf("action: 'response.identified'");
  const answer = body.indexOf("return json({ ok: true, method: method, username: username");
  if (record < 0 || answer < 0) throw new Error('one of the two is no longer there');
  if (answer < record) throw new Error('the identity is returned before the row is written');
  if (/try \{[\s\S]{0,200}appendAudit/.test(body)) {
    throw new Error('the audit write is wrapped, so a failed log would still disclose');
  }
});

check('identifying an author needs a commander or an administrator, and a reason', () => {
  if (!/identifyRespondent: \['commander', 'admin'\]/.test(SOURCE)) {
    throw new Error('the role list for identifyRespondent changed');
  }
  if (!/reason\.length < MIN_IDENTIFY_REASON/.test(SOURCE)) {
    throw new Error('the reason is no longer required');
  }
});

check('deleting an account takes the link with it', () => {
  const fn = SOURCE.slice(SOURCE.indexOf('function anonymiseEverywhere'));
  const body = fn.slice(0, fn.indexOf('\n/**'));
  const replacement = body.slice(body.indexOf('rFolder.createFile'), body.indexOf("'application/json', replacement"));
  if (!replacement) throw new Error('the scrub is not where this check looks');
  for (const leak of ['submittedAt', 'responseId']) {
    if (replacement.includes(leak)) {
      throw new Error(`a scrubbed receipt still carries ${leak}, so a deleted account can be `
        + 'identified back out of records that exist to identify nobody');
    }
  }
});

/* ------------------------------------------------------------------ *
 * the contract freeze — scope items 6 and 7
 *
 * The proxy is pasted by hand, once, and after production an update means
 * asking an unknown set of detachment owners to paste code. So "locked" has to
 * stop being an intention. This hashes the parts of the script a deployed
 * client depends on — the action table with its roles, the space and folder
 * layout, and the fields of every stored record — and pins the hash against the
 * version that shipped it.
 *
 * **What this catches that nothing else does:** a change to any of them that
 * arrives *without* a `PROXY_VERSION` bump. A new version with its own entry
 * and a migration note is the deliberate act and passes; editing the shape of a
 * version that has already been pasted somewhere does not.
 *
 * `BUILD` deliberately does not feed this. The build hash changes on every
 * comment; the contract is what a client can observe.
 * ------------------------------------------------------------------ */

/** The parts of the script a deployed client is entitled to rely on. */
function contractOf(source) {
  const block = (start, end = '};') => source.slice(
    source.indexOf(start), source.indexOf(end, source.indexOf(start)));

  const pairs = (text, pattern) => [...text.matchAll(pattern)]
    .map((m) => `${m[1]}=${m[2].replace(/['\s]/g, '')}`).sort();

  const fieldsOf = (marker, stop) => {
    const fn = source.slice(source.indexOf(marker));
    const body = fn.slice(0, fn.indexOf(stop, 1));
    // Indents run from 2 (a top-level literal) to 8 (the receipt write, which
    // sits inside doPost's try inside its lock), and `publicReceipts` builds
    // its row inline — so this matches a field wherever it sits rather than at
    // one depth. Anchored on `(` or `,` or line start so a colon inside a
    // string or a ternary is not read as a field.
    return [...body.matchAll(/(?:^|[{,]\s*)([a-zA-Z][a-zA-Z0-9_]*):/gm)]
      .map((m) => m[1]).filter((name, i, all) => all.indexOf(name) === i).sort();
  };

  return {
    // Every action, with who may call it. A role added or removed here changes
    // who can reach a detachment's records.
    actions: pairs(block('var ACTIONS = {'), /(\w+):\s*(\[[^\]]*\])/g),
    // Which roles reach which spaces, and where each space keeps its records.
    spaceAccess: pairs(block('var SPACE_ACCESS = {'), /(\w+):\s*(\[[^\]]*\])/g),
    spaceFolders: pairs(block('var SPACE_FOLDERS = {'), /(\w+):\s*(\{[^}]*\})/g),
    // The stored shapes. A field dropped from one of these is a field some
    // deployed client is still reading.
    response: fieldsOf('function buildResponse', '\n  var flags'),
    receipt: fieldsOf("'receipts', requestId), account.username + '.json'", '});'),
    audit: fieldsOf('var record = {\n    schemaVersion: 4', '};'),
    publicReceipt: fieldsOf('function publicReceipts', '\n  return out;'),
  };
}

/**
 * Every contract this proxy has shipped, by `PROXY_VERSION`.
 *
 * **Adding an entry is the deliberate act.** When this check fails, the
 * question it is asking is: has this version been pasted anywhere yet? If it
 * has, the change needs a new version and a note saying what a client must do
 * about it. If it has not, update the hash for the current version and say why
 * in the note.
 */
const SHIPPED_CONTRACTS = {
  '1.5.0': {
    hash: '14d790df5b10',
    note: 'Adds auditPrune and identifyRespondent; removes submittedAt from the stored receipt '
      + 'and adds responseId, both of which are stripped from the wire by publicReceipts. No '
      + 'client reads either field, so nothing deployed has to change.',
  },
};

const liveContract = contractOf(SOURCE);
const contractHash = createHash('sha256')
  .update(JSON.stringify(liveContract, Object.keys(liveContract).sort()))
  .digest('hex').slice(0, 12);

check('the contract is extracted, so the freeze below is not vacuous', () => {
  // Every one of these has gone empty at least once while this was written, and
  // an empty contract hashes to a stable value that never changes again.
  const sizes = Object.entries(liveContract).map(([k, v]) => `${k}:${v.length}`);
  for (const [key, value] of Object.entries(liveContract)) {
    if (!value.length) {
      throw new Error(`${key} came back empty, so the hash is of nothing — ${sizes.join(' ')}`);
    }
  }
  if (!liveContract.actions.some((a) => a.startsWith('submit='))) {
    throw new Error(`the action table did not parse: ${liveContract.actions.slice(0, 3)}`);
  }
  if (!liveContract.receipt.includes('responseId')) {
    throw new Error(`the receipt shape did not parse: ${liveContract.receipt}`);
  }
});

check('the wire contract matches the version that shipped it', () => {
  const version = (SOURCE.match(/var PROXY_VERSION = '([^']+)'/) || [])[1];
  if (!version) throw new Error('PROXY_VERSION is no longer readable');
  const shipped = SHIPPED_CONTRACTS[version];
  if (!shipped) {
    throw new Error(`PROXY_VERSION is ${version} and SHIPPED_CONTRACTS has no entry for it. `
      + `Add one: { hash: '${contractHash}', note: '<what a deployed client must do>' }`);
  }
  if (!shipped.note || shipped.note.length < 20) {
    throw new Error(`${version} has no migration note. Say what a client already deployed `
      + 'against an earlier version has to do about this contract.');
  }
  if (shipped.hash === null) {
    throw new Error(`${version} has no recorded hash yet. The live contract hashes to `
      + `'${contractHash}' — put that in SHIPPED_CONTRACTS once it is the shape you mean to ship.`);
  }
  if (shipped.hash !== contractHash) {
    throw new Error(`the wire contract changed without a version bump: ${version} shipped `
      + `'${shipped.hash}' and this file is '${contractHash}'. If ${version} has been pasted `
      + 'anywhere, this needs a new PROXY_VERSION and a migration note; if it has not, update '
      + `the hash and extend the note.\n         live contract: ${JSON.stringify(liveContract)}`);
  }
});

check('the folder layout is frozen, and matches the client that reads it', () => {
  // Scope item 6: a change to the layout is a proxy change by definition, and a
  // client whose DB_LAYOUT disagrees reads empty folders rather than failing.
  const layout = readFileSync(new URL('../../js/config.js', import.meta.url), 'utf8');
  const declared = [...layout.slice(
    layout.indexOf('export const DB_LAYOUT = {'),
    layout.indexOf('};', layout.indexOf('export const DB_LAYOUT = {')),
  ).matchAll(/^\s{4}(\w+): '([^']+)',/gm)].map((m) => m[2]);
  if (declared.length < 8) throw new Error(`DB_LAYOUT did not parse: ${declared}`);

  // Every folder the proxy actually addresses has to be one the client names.
  const used = new Set();
  for (const m of SOURCE.matchAll(/spacePath\('(\w+)', '(\w+)'/g)) used.add(m[2]);
  for (const m of SOURCE.matchAll(/\[\s*'(config|users|forms|requests|responses|receipts|audit|roster|reports|archive|activity)'/g)) {
    used.add(m[1]);
  }
  const stray = [...used].filter((name) => !declared.includes(name) && name !== 'activity');
  if (stray.length) {
    throw new Error(`the proxy addresses ${stray.join(', ')}, which DB_LAYOUT does not name — `
      + 'the client would read an empty folder rather than fail');
  }
  // `activity/` is the one folder the proxy owns outright: the client has no
  // Drive access in proxy mode and reaches it only through the roster action,
  // so it is deliberately absent from DB_LAYOUT. Pinned so that stays a
  // decision rather than drift.
  if (!used.has('activity')) throw new Error('the activity store is no longer addressed');
});

/* ---------- the replay contract (client item 10) ---------- */

/**
 * The one coupling in this feature that nothing else would catch.
 *
 * A queued submission is replayed, and a replay that comes back "you have
 * already submitted this feedback" is treated as **success** — otherwise a
 * cadet is told that filed work failed. The client recognises that refusal by
 * matching prose, because `fail()` sends `{ok:false, error}` and no code. So
 * the client's pattern and the server's sentence are a contract held together
 * by nothing but these two files agreeing, and a reworded message would turn
 * every successful replay into a false failure, silently.
 */
check('the client\'s duplicate pattern matches the sentence the script actually sends', () => {
  const pattern = CLIENT.match(/const DUPLICATE = \/([^/]+)\/i;/);
  if (!pattern) throw new Error('the client no longer defines a DUPLICATE pattern');
  const re = new RegExp(pattern[1], 'i');

  // Taken from the script rather than retyped, so this check cannot agree with
  // a copy of the sentence that the script has since stopped sending.
  const sentences = [...SOURCE.matchAll(/return fail\('([^']*already submitted[^']*)'\)/g)]
    .map((m) => m[1]);
  if (!sentences.length) {
    throw new Error('the script no longer refuses a second submission with a matchable sentence — '
      + 'if the refusal moved or was reworded, the client replay rule is now dead code');
  }
  const unmatched = sentences.filter((s) => !re.test(s));
  if (unmatched.length) {
    throw new Error(`the script says "${unmatched[0]}", which /${pattern[1]}/i does not match — `
      + 'a replayed submission would report filed feedback as failed');
  }
});

check('duplicate-as-success is scoped to replays and nothing else', () => {
  // A first attempt refused this way is a true answer the cadet should see, so
  // the guard has to test `replay` as well as the message. Without the flag in
  // the condition, a form would thank somebody for a submission they did not
  // just make.
  const guard = CLIENT.match(/if \(([^)]*DUPLICATE\.test[^)]*)\)/);
  if (!guard) throw new Error('nothing in the client tests the DUPLICATE pattern any more');
  if (!/\breplay\b/.test(guard[1])) {
    throw new Error(`the duplicate refusal is accepted without checking it is a replay: ${guard[1]}`);
  }
});

check('the queue honours the transient flag the proxy client sets', () => {
  const QUEUE = readFileSync(new URL('../../js/storage/queue.js', import.meta.url), 'utf8');
  const body = QUEUE.slice(QUEUE.indexOf('export function isTransient'));
  const end = body.indexOf('\n}');
  if (!/err\?\.transient === true/.test(body.slice(0, end))) {
    throw new Error('isTransient no longer honours `err.transient`, so a submission that timed out '
      + 'while online would be reported as permanent and never queued — `postJson` marks that '
      + 'case with a message ("did not answer in time") that matches none of the keywords below it');
  }
});

check('a queued submission carries no credential', () => {
  const VIEW = readFileSync(new URL('../../js/views/student.js', import.meta.url), 'utf8');
  const start = VIEW.indexOf('const queued = {');
  if (start < 0) throw new Error('the student view no longer builds a queued submission payload');
  const payload = VIEW.slice(start, VIEW.indexOf('};', start));
  if (/idToken|token/i.test(payload)) {
    throw new Error('an ID token is stored with the queued submission — it would be expired by the '
      + 'time the device reconnects, and is worth more to whoever picks the laptop up than the '
      + 'submission it would send');
  }
});

console.log(failures ? `\n${failures} proxy check(s) failed.` : '\nAll proxy checks passed.');
process.exit(failures ? 1 : 0);
