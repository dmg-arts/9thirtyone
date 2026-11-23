/**
 * The one audience rule, and the drift it replaced.
 *
 *     npm run test:unit
 *
 * `js/audience.js` exists because this rule was written three times and the
 * copies disagreed. The disagreement had a victim, and the first section below
 * is that victim rather than an abstract case: a cadet with a blank AS level was
 * counted as outstanding on every AS-specific request, although the server never
 * delivered it to them and would have refused a submission.
 *
 * The last section reads `tools/proxy/Code.gs` as source and checks this module
 * agrees with it. That is the direction that matters: the server is the thing
 * that actually decides, so a client copy that drifts is wrong by definition.
 */

import { readFileSync } from 'node:fs';
import { isAddressedTo, addressedTo } from '../../js/audience.js';

let failures = 0;
const check = (label, fn) => {
  try { fn(); console.log(`  ok   ${label}`); }
  catch (err) { console.log(`  FAIL ${label}: ${err.message}`); failures++; }
};
const eq = (got, want, what) => {
  if (got !== want) throw new Error(`${what}: expected ${want}, got ${got}`);
};

const cadet = (username, asClass) => ({ username, asClass });

console.log('\naudience — the blank AS level, which is the case that was wrong');

check('a cadet with no AS level is NOT addressed by an AS-specific request', () => {
  eq(isAddressedTo({ asClass: 'AS100' }, cadet('nobody', '')), false, 'empty string');
  eq(isAddressedTo({ asClass: 'AS100' }, cadet('nobody', null)), false, 'null');
  eq(isAddressedTo({ asClass: 'AS100' }, cadet('nobody', undefined)), false, 'undefined');
  eq(isAddressedTo({ asClass: 'AS100' }, { username: 'nobody' }), false, 'field absent');
});

check('so they do not appear in the outstanding list for that request', () => {
  const roster = [cadet('a', 'AS100'), cadet('b', ''), cadet('c', 'AS200')];
  const targeted = addressedTo({ asClass: 'AS100' }, roster);
  eq(targeted.length, 1, 'targeted count');
  eq(targeted[0].username, 'a', 'who is targeted');
});

check('a request with no AS level addresses everybody, including them', () => {
  const roster = [cadet('a', 'AS100'), cadet('b', ''), cadet('c', 'AS200')];
  eq(addressedTo({}, roster).length, 3, 'no asClass on the request');
  eq(addressedTo({ asClass: '' }, roster).length, 3, 'empty asClass on the request');
});

console.log('\naudience — the named list wins outright');

check('a named list ignores the AS level entirely, on both sides', () => {
  eq(isAddressedTo({ assignedUsernames: ['x'], asClass: 'AS100' }, cadet('x', 'AS400')),
    true, 'named but wrong AS level');
  eq(isAddressedTo({ assignedUsernames: ['x'], asClass: 'AS100' }, cadet('y', 'AS100')),
    false, 'right AS level but not named');
  eq(isAddressedTo({ assignedUsernames: ['x'] }, cadet('x', '')), true, 'named, no AS level');
});

check('an empty named list falls through to the AS level rather than matching nobody', () => {
  eq(isAddressedTo({ assignedUsernames: [], asClass: 'AS100' }, cadet('x', 'AS100')),
    true, 'empty list is not a filter');
});

console.log('\naudience — matching the server, which is what actually decides');

check('this module and Code.gs isAddressedTo are the same rule', () => {
  const source = readFileSync(new URL('../../tools/proxy/Code.gs', import.meta.url), 'utf8');
  const body = source.slice(
    source.indexOf('function isAddressedTo('),
    source.indexOf('}', source.indexOf('return String(request.asClass)')));
  if (!body.includes('function isAddressedTo(')) {
    throw new Error('cannot find isAddressedTo in Code.gs, so this check is vacuous');
  }
  // The server's three decisions, asserted against our implementation rather
  // than compared as text: the two are different languages and will never match
  // character for character, but they must agree on every branch.
  if (!/if \(named\.length\) return named\.indexOf\(account\.username\) !== -1;/.test(body)) {
    throw new Error('the server no longer decides a named list first — re-check js/audience.js');
  }
  if (!/if \(!request\.asClass\) return true;/.test(body)) {
    throw new Error('the server no longer treats a request with no AS level as addressing all');
  }
  if (!/return String\(request\.asClass\) === String\(account\.asClass \|\| ''\);/.test(body)) {
    throw new Error('the server no longer compares AS levels as strings with an empty default '
      + '— a blank AS level may have become a wildcard there, which is the drift this file '
      + 'exists to catch');
  }
});

check('the Completion panel uses the shared rule, not a local paraphrase', () => {
  const panel = readFileSync(new URL('../../js/views/analysis.js', import.meta.url), 'utf8');
  if (!panel.includes("from '../audience.js'")) {
    throw new Error('js/views/analysis.js does not import the shared audience rule');
  }
  if (/!s\.asClass \|\|/.test(panel)) {
    throw new Error('the old paraphrase is back in analysis.js: `!s.asClass ||` treats a blank '
      + 'AS level as a wildcard, which counts cadets as outstanding on requests the server '
      + 'never sent them');
  }
});

console.log(failures ? `\n${failures} audience check(s) failed.` : '\nAll audience checks passed.');
process.exit(failures ? 1 : 0);
