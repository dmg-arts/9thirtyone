/**
 * The sign-in gate, and the role it refuses to imply.
 *
 *     npm run test:unit
 *
 * Det 752 reported on 30 Nov 2026 that cadre and instructors could not sign in
 * while database administrators could. The 1 Dec diagnostics file showed six
 * sign-ins in 77 seconds that each resolved an identity against the roster and
 * then reached no screen at all, with nothing thrown and nothing counted — a
 * refusal, decided in the client, after the server had said yes.
 *
 * WHAT THE GATE GETS WRONG
 *
 * `js/config.js` states the contract in its own comment: "a cadre member opens
 * the Instructor Panel without also being listed as an instructor. Without this
 * a cadre-only account is locked out of the panel it is supposed to have more
 * access to, not less." `hasRole` and `activeRoles` honour it, both resolving
 * through `effectiveRoles`. The sign-in gate compares the roster's literal list
 * instead, so a role held by implication is not held at the door.
 *
 * `admin` is deliberately absent from `ROLE_IMPLIES`, so it is only ever held
 * literally — which is why the database administration door was the one that
 * kept working, and why this looked like a problem with the other two panels
 * rather than one shared gate.
 *
 * WHY A SOURCE CHECK
 *
 * `js/auth.js` cannot be imported here: it reads `window` at module scope. So
 * the first half asserts the contract against the functions that can be
 * imported, and the second reads the gate as text — the same arrangement
 * `audience.test.mjs` uses for `Code.gs`, and for the same reason. A predicate
 * three modules disagree about is not provable from any one of them.
 */

import { readFileSync } from 'node:fs';
import { ROLES, effectiveRoles } from '../../js/config.js';
import { PANELS, canOpenPanel } from '../../js/panels.js';

let failures = 0;
const check = (label, fn) => {
  try { fn(); console.log(`  ok   ${label}`); }
  catch (err) { console.log(`  FAIL ${label}: ${err.message}`); failures++; }
};
const ok = (cond, what) => { if (!cond) throw new Error(what); };

/** The three accounts Det 752 actually holds, by the roles they are listed as. */
const ACCOUNTS = {
  'a cadre member': [ROLES.cadre],
  'the commander': [ROLES.commander, ROLES.admin],
  'a cadre database administrator': [ROLES.cadre, ROLES.admin],
};

console.log('\nrole gate — what the app says these accounts may open');

for (const [who, roles] of Object.entries(ACCOUNTS)) {
  check(`${who} may open the Instructor Panel`, () => {
    const held = effectiveRoles(roles);
    ok(held.includes(ROLES.instructor),
      `effectiveRoles(${roles.join(', ')}) does not imply instructor: got ${held.join(', ')}`);
    ok(canOpenPanel(PANELS.instructor, held),
      'canOpenPanel disagrees with effectiveRoles about the Instructor Panel');
  });
}

check('none of them is listed as an instructor, which is the whole point', () => {
  for (const [who, roles] of Object.entries(ACCOUNTS)) {
    ok(!roles.includes(ROLES.instructor),
      `${who} holds instructor literally, so this file would prove nothing`);
  }
});

check('admin is held literally or not at all', () => {
  ok(!effectiveRoles([ROLES.commander]).includes(ROLES.admin),
    'commander now implies admin — the gate below would start passing for the '
    + 'wrong reason, and database administration would no longer be a separate grant');
});

console.log('\nrole gate — and what the sign-in gate decides');

check('the required-role refusal resolves roles through effectiveRoles', () => {
  const source = readFileSync(new URL('../../js/auth.js', import.meta.url), 'utf8');

  const gate = /if \(requiredRole && !(.+?)\.includes\(requiredRole\)\)/.exec(source);
  ok(gate, 'cannot find the required-role refusal in js/auth.js, so this check is vacuous');

  const subject = gate[1].trim();
  ok(/effectiveRoles\(/.test(subject),
    `the gate tests \`${subject}\`, which is the roster's literal list. A role held by `
    + 'implication — instructor for a cadre member, instructor or cadre for a commander — '
    + 'is refused at the door although hasRole, activeRoles and canOpenPanel all agree the '
    + 'account holds it. Resolve it through effectiveRoles(), as js/auth.js:401 does');
});

check('hasRole and activeRoles still resolve through effectiveRoles', () => {
  const source = readFileSync(new URL('../../js/auth.js', import.meta.url), 'utf8');
  for (const fn of ['hasRole', 'activeRoles']) {
    const body = source.slice(source.indexOf(`export function ${fn}(`));
    ok(/effectiveRoles\(/.test(body.slice(0, 200)),
      `${fn} no longer resolves through effectiveRoles — the gate above is now consistent `
      + 'with it by both being wrong');
  }
});

/*
 * A second gate that was telling people to use a door that is not there.
 *
 * Found 14 Dec 2026 from a staging diagnostics file. Settings told the user to
 * "Export a backup from Cadre → Database" before migrating or re-running setup
 * — and `canDoMaintenance()` is `!usingProxy()`, so in proxy mode the whole
 * Database maintenance section, export included, is never rendered. Every
 * install runs proxy mode. So the instruction named a surface nobody has, at
 * the exact moment somebody was about to move or clear their records.
 *
 * It read as a role problem to the owner — visible in admin mode, absent
 * otherwise — which is the reason this check exists rather than a comment: the
 * gate is the *mode*, and an admin has no more access to it than anybody else.
 */
check('settings never tells a proxy-mode install to export a backup', () => {
  const source = readFileSync(new URL('../../js/views/settings.js', import.meta.url), 'utf8');
  const mentions = [...source.matchAll(/Export a backup/g)].map((m) => m.index);
  if (!mentions.length) {
    throw new Error('no backup instruction found at all, so this check is pinning nothing — '
      + 'if the copy was removed deliberately, remove this check with it');
  }
  for (const at of mentions) {
    const before = source.slice(Math.max(0, at - 500), at);
    if (!before.includes('canDoMaintenance()')) {
      throw new Error(`"Export a backup" at ${at} is not behind canDoMaintenance(), so a `
        + 'proxy-mode install is being told to use an export it does not have');
    }
  }
});

check('the maintenance gate is about the mode, not the role', () => {
  // Nothing should start deciding this on hasAdmin: an administrator in proxy
  // mode has no folder access either, and gating it by role would hand the
  // full unredacted export to a role rather than to the folder's owner.
  const source = readFileSync(new URL('../../js/data-source.js', import.meta.url), 'utf8');
  const fn = source.slice(source.indexOf('export function canDoMaintenance'));
  const body = fn.slice(0, fn.indexOf('}') + 1);
  if (!/return !usingProxy\(\);/.test(body)) {
    throw new Error(`canDoMaintenance is no longer a mode test: ${body}`);
  }
  if (/hasAdmin|ROLES\./.test(body)) throw new Error('it now depends on a role');
});

console.log(failures ? `\n${failures} role gate check(s) failed.` : '\nAll role gate checks passed.');
process.exit(failures ? 1 : 0);
