/**
 * The month walk the activity log reads through.
 *
 *     npm run test:unit
 *
 * One behaviour, and it is here rather than inside a view test because it is
 * arithmetic with a date in it, which is the kind of thing that is only ever
 * wrong on days nobody runs the suite.
 *
 * `recent()` in `js/audit.js` walked back a month at a time with
 * `cursor.setMonth(cursor.getMonth() - 1)`. From 31 March that lands on 31
 * February, which Date normalises to 3 March — so the walk read March twice and
 * never reached January. The consequences are both bad and both invisible:
 * every entry in the current month appeared **twice** in the Activity panel and
 * in the CSV export, and the oldest month asked for was silently missing. A log
 * that reads as though two things happened when one did is the single failure
 * `js/audit.js` names as the reason the log exists.
 *
 * `readAudit` in `tools/proxy/Code.gs` had the identical fault and was fixed in
 * `PROXY_VERSION` 1.5.0; `tests/proxy/behaviour.test.mjs` pins the same date
 * against the server's copy.
 *
 * Every check passes a fixed `from`. Using today's date would give a check that
 * is green for twenty-eight days a month and proves nothing on the other three,
 * which is the shape of a test that cannot fail.
 */

import { recentMonths } from '../../js/util.js';

let failures = 0;
const check = (label, fn) => {
  try { fn(); console.log(`  ok   ${label}`); }
  catch (err) { console.log(`  FAIL ${label}: ${err.message}`); failures++; }
};

check('three months back from 31 March reaches January', () => {
  const keys = recentMonths(3, new Date(Date.UTC(2027, 2, 31, 12)));
  if (keys.join(',') !== '2027-03,2027-02,2027-01') {
    throw new Error(`got ${keys.join(', ')}`);
  }
});

check('no month is ever visited twice, from any month-end', () => {
  for (let month = 0; month < 12; month++) {
    for (const day of [28, 29, 30, 31]) {
      // Date.UTC rolls an impossible day forward, which is exactly the hazard —
      // so skip the combinations that are not real dates rather than testing
      // the roll.
      const from = new Date(Date.UTC(2027, month, day, 12));
      if (from.getUTCMonth() !== month) continue;
      const keys = recentMonths(13, from);
      if (new Set(keys).size !== 13) {
        throw new Error(`a month repeats from 2027-${month + 1}-${day}: ${keys.join(', ')}`);
      }
    }
  }
});

check('the walk is newest first and strictly descending', () => {
  const keys = recentMonths(14, new Date(Date.UTC(2027, 0, 15, 12)));
  const sorted = [...keys].sort().reverse();
  if (keys.join(',') !== sorted.join(',')) throw new Error(keys.join(', '));
  if (keys[0] !== '2027-01' || keys[13] !== '2025-12') {
    throw new Error(`crossed the year boundary wrongly: ${keys.join(', ')}`);
  }
});

check('months are padded, so a key sorts as a string', () => {
  // The folder name is compared and sorted as text in several places, including
  // the proxy's `byMonth` lookup, so `2027-9` would never match `2027-09`.
  const keys = recentMonths(12, new Date(Date.UTC(2027, 11, 15, 12)));
  for (const key of keys) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(key)) throw new Error(`malformed key ${key}`);
  }
});

check('the keys are UTC, matching the folder an entry is filed under', () => {
  // `record()` files under `at.slice(0, 7)` of an ISO timestamp, which is UTC.
  // A local-time walk would look in the wrong folder for the first hours of
  // every month west of Greenwich, and for the last hours east of it.
  const from = new Date('2027-03-01T00:30:00.000Z');
  if (recentMonths(1, from)[0] !== '2027-03') {
    throw new Error(`half past midnight UTC on 1 March reads as ${recentMonths(1, from)[0]}`);
  }
});

console.log(failures ? `\n${failures} audit check(s) failed.` : '\nAll audit checks passed.');
process.exit(failures ? 1 : 0);
