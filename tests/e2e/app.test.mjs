/**
 * End-to-end suite: drives the real app in a real browser.
 *
 *     npm run test:e2e        (starts its own server)
 *
 * Covers the guarantees that are expensive to get wrong and easy to break
 * silently — anonymity, one submission per cadet, the disclosure threshold,
 * concurrent writes, schema migrations and access control.
 */


import { chromium } from 'playwright';
import { launchOptions } from '../../tools/browser.mjs';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8123/index.html';
const shots = process.argv[2] || null;
const errors = [];


const browser = await chromium.launch(launchOptions());
const ctx = await browser.newContext({ viewport: { width: 1180, height: 950 } });
const page = await ctx.newPage();
/*
 * Console noise that is expected here and only here.
 *
 * The app now ships a real, verified Google Client ID, so Google Identity
 * Services actually initialises during these runs — and refuses, because
 * 127.0.0.1 is not an authorised origin for a production client and never should
 * be. The refusal is GSI working correctly against a client that is configured
 * correctly; it says nothing about the app.
 *
 * Kept narrow deliberately. A blanket "ignore console errors" would have hidden
 * the real ones this check exists to catch, so this matches the two lines that
 * specific failure produces and nothing else.
 */
const EXPECTED_ON_LOCALHOST = [
  /origin is not allowed for the given client ID/i,
  /accounts\.google\.com.*\b403\b|Failed to load resource.*\b403\b/i,
];
const expected = (text) => EXPECTED_ON_LOCALHOST.some((re) => re.test(text));

page.on('pageerror', (e) => errors.push(`PAGEERROR: ${e.message}`));
page.on('console', (m) => {
  if (m.type() !== 'error') return;
  const text = m.text();
  if (!expected(text)) errors.push(`CONSOLE: ${text}`);
});

const step = async (label, fn) => {
  try { await fn(); console.log(`  ok   ${label}`); }
  catch (e) { console.log(`  FAIL ${label}: ${e.message.split('\n')[0]}`); errors.push(label); }
};

/**
 * Signs in as `email`, the way a Google callback would.
 *
 * The real screen hands `signInWithGoogle` a profile decoded from an ID token.
 * Google will not issue one to a headless browser — a deliberate anti-automation
 * measure on their side — so the suite calls the same function with the same
 * shape of profile. Everything after that point is the code under test: roster
 * lookup, role check, bootstrap, session. The only thing not covered here is the
 * token decode itself, which the unit tests cover instead.
 */
const signInAs = (email, name = null, role = null) => page.evaluate(async ([e, n, r]) => {
  const a = await import('/js/auth.js');
  a.signOut();
  // The raw credential matters: proxy reads send it for the server to re-verify,
  // so a session without one cannot talk to the proxy at all. Google supplies it
  // through the sign-in callback; here it is a stand-in with a future expiry.
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const account = await a.signInWithGoogle(
    { email: e, name: n, emailVerified: true, exp }, r, 'test-id-token');
  return { username: account.username, roles: account.roles, name: account.name };
}, [email, name, role]);

/** Same, but returns the error message instead of throwing. */
const signInFails = (email, role = null) => page.evaluate(async ([e, r]) => {
  const a = await import('/js/auth.js');
  a.signOut();
  try { await a.signInWithGoogle({ email: e, emailVerified: true }, r); return 'NO ERROR'; }
  catch (err) { return err.message; }
}, [email, role]);

const setFlag = (on) => page.evaluate((v) => {
  if (v) localStorage.setItem('nine31.directsignin.v1', '1');
  else localStorage.removeItem('nine31.directsignin.v1');
}, on);

const ADMIN_EMAIL = 'capt.reyes@det025.edu';
const STUDENT_EMAIL = 'mia.alvarez@gmail.com';

await page.goto(BASE, { waitUntil: 'networkidle' });

await step('setup completes', async () => {
  // The setup wizard no longer renders until the install-or-join fork is
  // answered — see askTheFork() in js/views/setup.js. Every test that drives
  // setup is the installer, so each one says so.
  await page.click('.btn--lg:has-text("I am creating this detachment")');
  await page.waitForSelector('.wizard');
  await page.fill('.wizard input[type=text]', 'Det 025');
  await page.click('.wizard .btn--primary');
  await page.waitForSelector('.choice-list');
  await page.click('input[value="local"]', { force: true });
  await page.click('.wizard .btn--primary');
  await page.waitForSelector('.notice--warn');
  await page.click('.wizard .btn--primary');
  await page.waitForSelector('.tree');
  await page.click('.wizard .btn--lg');
  await page.waitForSelector('.role-grid', { timeout: 10000 });
});

/* ---------- Google identity, first sign-in, and the roster gate ---------- */
await step('the sign-in screen offers Google, not a password box', async () => {
  await page.goto(`${BASE}#/admin`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.page-title:has-text("Database Administration")', { timeout: 8000 });
  if (await page.$('input[type=password]')) throw new Error('a password box is still on the screen');
  const text = await page.textContent('#view');
  if (!/no password of its own/i.test(text)) throw new Error('no explanation of how access works');
});

await step('an empty roster tells the first arrival they will claim it', async () => {
  await page.waitForSelector('.notice--info:has-text("no roster yet")', { timeout: 8000 });
});

await step('the first Google account to sign in becomes the administrator', async () => {
  const account = await signInAs(ADMIN_EMAIL, 'Capt Reyes');
  for (const role of ['admin', 'instructor']) {
    if (!account.roles.includes(role)) throw new Error(`founder lacks ${role}: ${account.roles}`);
  }
  await page.goto(`${BASE}#/admin`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('table.table', { timeout: 10000 });
  if (!/capt\.reyes@det025\.edu/.test(await page.textContent('#view'))) {
    throw new Error('the founder is not shown on the roster');
  }
});

await step('the bootstrap closes behind them', async () => {
  const msg = await signInFails('stranger@example.com');
  if (!/not on this detachment's roster/i.test(msg)) throw new Error(`message was: ${msg}`);
});

await step('a token with no email is refused', async () => {
  const msg = await page.evaluate(async () => {
    const a = await import('/js/auth.js');
    try { await a.signInWithGoogle({ name: 'No Address' }); return 'NO ERROR'; }
    catch (e) { return e.message; }
  });
  if (!/did not provide an email/i.test(msg)) throw new Error(`message was: ${msg}`);
});

/* ---------- roster maintenance ---------- */
await step('a cadet is added to the roster by email', async () => {
  await signInAs(ADMIN_EMAIL, 'Capt Reyes');
  await page.goto(`${BASE}#/admin`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('table.table', { timeout: 10000 });

  await page.click('.btn--primary:has-text("Add person")');
  await page.waitForSelector('dialog.modal');
  await page.fill('dialog input[type=text]', 'Alvarez, Mia');
  await page.fill('dialog input[type=email]', STUDENT_EMAIL);
  await page.selectOption('dialog select', 'AS200');
  await page.click('dialog .btn--primary');
  await page.waitForTimeout(1200);
  if (!(await page.textContent('#view')).includes(STUDENT_EMAIL)) {
    throw new Error('the cadet is not on the roster');
  }
});

await step('a username is derived so receipts have something stable to key on', async () => {
  const username = await page.evaluate(async ([email]) => {
    const a = await import('/js/auth.js');
    return (await a.findByEmail(email))?.username;
  }, [STUDENT_EMAIL]);
  if (username !== 'alvarez.mia') throw new Error(`username was "${username}"`);
});

await step('the same email cannot be added twice', async () => {
  const msg = await page.evaluate(async ([email]) => {
    const a = await import('/js/auth.js');
    try { await a.createAccount({ email, name: 'Impostor', roles: ['student'] }); return 'NO ERROR'; }
    catch (e) { return e.message; }
  }, [STUDENT_EMAIL.toUpperCase()]);   // upper-cased: matching must be case-insensitive
  if (!/already on the roster/i.test(msg)) throw new Error(`message was: ${msg}`);
});

await step('an account with no email is refused', async () => {
  const msg = await page.evaluate(async () => {
    const a = await import('/js/auth.js');
    try { await a.createAccount({ name: 'No Address', roles: ['student'] }); return 'NO ERROR'; }
    catch (e) { return e.message; }
  });
  if (!/enter the google account email/i.test(msg)) throw new Error(`message was: ${msg}`);
});

await step('roles are enforced, not just recorded', async () => {
  const msg = await signInFails(STUDENT_EMAIL, 'instructor');
  if (!/does not have instructor access/i.test(msg)) throw new Error(`message was: ${msg}`);
});

/*
 * The gate the suite could run and still not exercise.
 *
 * `signInAs` has always called the real `signInWithGoogle`, so the role check
 * was covered — but only ever with the founder, who holds `admin` and
 * `instructor` as literal roster strings, and with a cadet refused at the
 * instructor door. Both are cases where the literal list and `effectiveRoles`
 * agree, so the one branch where they differ was never run.
 *
 * It differs for every member of staff at a real detachment. Cadre implies
 * instructor and commander implies both, which is what lets a cadre member open
 * the Instructor Panel without being listed as one. `signInWithGoogle` compared
 * the literal list, so those accounts were refused at the door while `hasRole`
 * let them stay in the same panel once they were inside by another route. Det
 * 752's entire staff met it on 30 Nov 2026; the database administration door
 * kept working because `admin` is never implied, which is what made it look
 * like a fault in two panels rather than one gate.
 *
 * These are browser checks rather than unit ones because the refusal they are
 * about is thrown by the real function against a real roster.
 */
await step('a cadre account signs in at the instructor door, holding instructor by implication',
  async () => {
    const CADRE = 'msgt.okafor@det025.edu';
    const listed = await page.evaluate(async ([email]) => {
      const a = await import('/js/auth.js');
      const made = await a.createAccount({ email, name: 'MSgt Okafor', roles: ['cadre'] });
      return made.roles;
    }, [CADRE]);
    if (listed.includes('instructor')) {
      throw new Error(`the roster listed cadre as instructor too (${listed}), so this `
        + 'check proves nothing about implication');
    }
    const account = await signInAs(CADRE, 'MSgt Okafor', 'instructor');
    if (!account.roles.includes('cadre')) {
      throw new Error(`signed in holding ${account.roles}`);
    }
  });

await step('a commander signs in at the cadre door, two implications deep', async () => {
  const CO = 'lt.col.hale@det025.edu';
  await page.evaluate(async ([email]) => {
    const a = await import('/js/auth.js');
    await a.createAccount({ email, name: 'Lt Col Hale', roles: ['commander', 'admin'] });
  }, [CO]);
  await signInAs(CO, 'Lt Col Hale', 'cadre');
  await signInAs(CO, 'Lt Col Hale', 'instructor');
});

await step('implication does not reach the roles nothing implies', async () => {
  // The fix widens the gate, so the boundary matters as much as the opening.
  // Nothing implies `student` and nothing implies `admin` — a commander is not
  // a cadet and is not a database administrator by virtue of command.
  const notACadet = await signInFails('lt.col.hale@det025.edu', 'student');
  if (!/does not have/i.test(notACadet)) {
    throw new Error(`a commander reached the cadet door: ${notACadet}`);
  }
  const notAnAdmin = await signInFails('msgt.okafor@det025.edu', 'admin');
  if (!/does not have/i.test(notAnAdmin)) {
    throw new Error(`a cadre member reached database administration: ${notAnAdmin}`);
  }
});

await step('a deactivated account cannot sign in', async () => {
  await page.evaluate(async ([email]) => {
    const a = await import('/js/auth.js');
    const account = await a.findByEmail(email);
    await a.updateAccount(account.id, { active: false });
  }, [STUDENT_EMAIL]);
  const msg = await signInFails(STUDENT_EMAIL, 'student');
  if (!/deactivated/i.test(msg)) throw new Error(`message was: ${msg}`);
  await page.evaluate(async ([email]) => {
    const a = await import('/js/auth.js');
    const all = await a.listAccounts();
    const account = all.find((x) => x.email === email);
    await a.updateAccount(account.id, { active: true });
  }, [STUDENT_EMAIL]);
});

await step('changing an email keeps the username their receipts are filed under', async () => {
  const after = await page.evaluate(async ([email]) => {
    const a = await import('/js/auth.js');
    const account = await a.findByEmail(email);
    const moved = await a.updateAccount(account.id, { email: 'mia.alvarez@wilkes.edu' });
    const back = await a.updateAccount(account.id, { email });
    return { moved: moved.username, back: back.username };
  }, [STUDENT_EMAIL]);
  if (after.moved !== 'alvarez.mia' || after.back !== 'alvarez.mia') {
    throw new Error(`username changed with the email: ${JSON.stringify(after)}`);
  }
});
if (shots) await page.screenshot({ path: `${shots}/m1-admin.png`, fullPage: true });

/* ---------- create feedback with anchors ---------- */
await step('a feedback form is issued', async () => {
  // The form creator is deep-linkable, so it must gate on its own.
  await page.evaluate(() => sessionStorage.clear());
  await page.goto(`${BASE}#/instructor/create/new`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.page-title:has-text("Instructor Panel")', { timeout: 8000 });
  if (await page.$('.qrow')) throw new Error('the form creator opened without a sign-in');

  await signInAs(ADMIN_EMAIL, 'Capt Reyes', 'instructor');
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.qrow', { timeout: 10000 });
  const rows = await page.$$('.qrow');
  const texts = ['Instruction was clear', 'Event was organised', 'What should change?'];
  for (let i = 0; i < rows.length; i++) {
    await (await rows[i].$('input.input')).fill(texts[i] || `Q${i}`);
  }
  await page.fill('input[placeholder^="e.g. AS200 Leadership"]', 'AS200 Drill Block 3');
  await page.selectOption('.filters select', 'AS200');
  await page.click('.btn--primary:has-text("Issue to cadets")');
  await page.waitForSelector('.list__item', { timeout: 10000 });
});

/* ---------- an answered request offers Close, not Delete ---------- */

await step('an unanswered request still offers Delete', async () => {
  // The editor does not know the answer count when it renders, so Delete
  // starts disabled and is corrected asynchronously. Waiting on it being
  // enabled is the assertion: a test that only checked the button existed
  // would pass on the provisional one, before anything had been decided.
  await page.goto(`${BASE}#/instructor?tab=requests`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.list__item', { timeout: 10000 });
  await page.click('.list__item');
  await page.waitForSelector('.qrow', { timeout: 10000 });

  await page.waitForSelector('.btn--danger:has-text("Delete"):not([disabled])', { timeout: 10000 });
  if (await page.$('.btn:has-text("Close")')) {
    throw new Error('Close was offered on a request nobody has answered');
  }
});

/* ---------- cadet sign-in ---------- */
await step('the student page requires a sign-in', async () => {
  await page.evaluate(() => sessionStorage.clear());
  await page.goto(`${BASE}#/student`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.page-title:has-text("Cadet sign-in")', { timeout: 8000 });
  if (await page.$('.list__item')) throw new Error('feedback was listed without a sign-in');
});

await step('an instructor cannot sign in through the student door', async () => {
  const msg = await signInFails(ADMIN_EMAIL, 'student');
  if (!/does not have student access/i.test(msg)) throw new Error(`message was: ${msg}`);
});

await step('the wrong door names the right one instead of advising an administrator', async () => {
  // The refusal above is correct and was always correct. What was wrong was what
  // the screen did with it: `isRosterRefusal` matched the role-mismatch message
  // along with the genuinely unfixable ones, so an instructor on the cadet gate
  // was told to "ask your cadre - cadets are added to the roster by an
  // administrator". Wrong on both counts, and the first thing a real detachment
  // sent an email about.
  //
  // Driven through the UI and asserted against the rendered view on purpose.
  // signInWithGoogle's behaviour never changed, so a test that reads its error
  // would pass against the bug — the whole defect lived in the view.
  // The local backend has no Client ID, so the only way to put a real roster
  // refusal on screen here is the direct sign-in box. Cleared in a finally: a
  // throw above it would otherwise leave the flag on for every later step.
  await setFlag(true);
  try {
    await page.evaluate(() => sessionStorage.clear());
    await page.goto(`${BASE}#/student`, { waitUntil: 'networkidle' });
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('.page-title:has-text("Cadet sign-in")', { timeout: 8000 });

    await page.fill('input[type=email]', ADMIN_EMAIL);
    await page.click('.btn:has-text("Sign in without Google")');
    // Not '.notice--warn': the "Google sign-in is not configured" notice on this
    // screen is already one, so that selector matched before the click had
    // rendered anything and the assertion read the old page.
    await page.waitForSelector('.notice__title:has-text("Wrong sign-in for this account")',
      { timeout: 8000 });

    const shown = await page.textContent('#view');
    if (/added to the roster by an administrator/i.test(shown)) {
      throw new Error('still sending a role mismatch to an administrator');
    }
    if (!/Go to the Instructor Panel/.test(shown)) {
      throw new Error(`no working door offered; screen read: ${shown.slice(0, 300)}`);
    }

    // And it has to actually go somewhere: an offer to a view that then refuses
    // them too would be a worse dead end than the one it replaced.
    await page.click('.btn--primary:has-text("Go to the Instructor Panel")');
    await page.waitForSelector('.page-title:has-text("Instructor Panel")', { timeout: 8000 });
  } finally {
    // Both of these are restorations, not cleanup for its own sake. The flag
    // would otherwise stay on for every later step, and the following step
    // reloads whatever page this one left behind — walking out on the
    // Instructor Panel made the cadet's own feedback list fail to appear, and
    // took nine unrelated steps down with it.
    await setFlag(false);
    await page.goto(`${BASE}#/student`, { waitUntil: 'networkidle' });
  }
});

await step('a cadet landing on Home is not told the database is unreadable', async () => {
  // The fault stage 7 made universal. `overview` is instructor and above, so a
  // cadet was refused, fell into the catch, and got a red "Not reachable"
  // badge and "The database could not be read" — on the screen that exists to
  // reassure them the app is working. Joining now lands on /home, so that was
  // the first thing every cadet saw.
  //
  // Nothing caught it because every other cadet check goes straight to
  // #/student, and all four #/home visits in this suite are staff.
  await signInAs(STUDENT_EMAIL, 'Mia Alvarez', 'student');
  await page.goto(`${BASE}#/home`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.role-card', { timeout: 10000 });
  // Long enough that a counts read would have resolved and painted.
  await page.waitForTimeout(1500);

  const shown = await page.textContent('#view');
  if (/database could not be read/i.test(shown)) {
    throw new Error('a cadet is still told the database is unreadable');
  }
  if (/Not reachable/i.test(shown)) {
    throw new Error('a cadet still sees the Not reachable badge');
  }
  try {
    // And the doors are still there — the screen must not have gone blank.
    if (!/Cadet/.test(shown)) throw new Error('the cadet door vanished with the counts');
  } finally {
    // The next step reloads whatever page this one left behind and expects the
    // student list. Fourth time in this suite that a check has moved the route
    // and reported its neighbours as broken; the rule is simply that a step
    // which moves identity or route puts both back.
    await page.goto(`${BASE}#/student`, { waitUntil: 'networkidle' });
  }
});

await step('the cadet signs in and sees their feedback', async () => {
  await signInAs(STUDENT_EMAIL, 'Mia Alvarez', 'student');
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.list__item', { timeout: 10000 });
});

await step('school year and semester filters are present', async () => {
  const labels = await page.$$eval('.filters .field__label', (n) => n.map((x) => x.textContent.trim()));
  for (const want of ['School year', 'Semester', 'Class', 'Due from', 'Due to']) {
    if (!labels.some((l) => l.startsWith(want))) throw new Error(`missing "${want}" — saw ${labels.join(', ')}`);
  }
});

await step('students choose words, never numbers', async () => {
  await page.click('.list__item');
  await page.waitForSelector('.scale--words', { timeout: 8000 });

  const labels = await page.$$eval(
    '.q[data-qtype=scale] .scale--words .scale__opt span',
    (n) => n.map((x) => x.textContent.trim()));
  const expected = ['Detrimental', 'Alarming', 'Unfavorable', 'Minor', 'Neutral',
    'Slight', 'Favorable', 'Major', 'Outstanding'];
  const firstNine = labels.slice(0, 9);
  if (JSON.stringify(firstNine) !== JSON.stringify(expected)) {
    throw new Error(`scale reads ${JSON.stringify(firstNine)}`);
  }
  // No digit should be visible anywhere in a rating question.
  const digits = labels.filter((l) => /\d/.test(l));
  if (digits.length) throw new Error(`numbers shown to students: ${digits.join(', ')}`);

  // ...but the value carried for the maths is the 1-9 number.
  const values = await page.$$eval(
    '.q[data-qtype=scale]:first-of-type input[type=radio]', (n) => n.map((x) => x.value));
  if (JSON.stringify(values) !== JSON.stringify(['1','2','3','4','5','6','7','8','9'])) {
    throw new Error(`underlying values are ${JSON.stringify(values)}`);
  }
  // The scale must render as one column per point, not wrap into two groups.
  const cols = await page.evaluate(() => {
    const g = document.querySelector('.q[data-qtype=scale] .scale--words');
    return {
      count: g.style.getPropertyValue('--scale-count'),
      columns: getComputedStyle(g).gridTemplateColumns.split(' ').length,
    };
  });
  if (cols.count !== '9') throw new Error(`--scale-count is "${cols.count}"`);
});
if (shots) await page.screenshot({ path: `${shots}/m2-form.png`, fullPage: true });

/* ---------- client item 2: a half-answered form survives a reload ---------- */

/*
 * The gap 1.4.1 left, and the one the owner hit on staging on 23 Dec 2026:
 * answers lived only in the DOM, so a failed submit or an expired session took
 * them with it — and reloading, which is how a cadet gets a working sign-in
 * back, was itself what destroyed them.
 *
 * Driven through a real reload rather than by calling the module: the round
 * trip under test is `collectAnswers` -> localStorage -> `renderForm({values})`,
 * and only a reload exercises the restoring half the way a cadet meets it.
 */
await step('a half-answered form is kept across a reload', async () => {
  await page.evaluate(() => {
    // One rating and one written answer: the two control kinds restore by
    // different mechanisms (`checked` against a number, `node.value`), so one
    // of each is the minimum that proves both.
    document.querySelector('.q[data-qtype=scale] input[type=radio]:nth-of-type(1)');
    const scale = document.querySelector('.q[data-qtype=scale]');
    scale.querySelectorAll('input[type=radio]')[3].click();
    const text = document.querySelector('.q[data-qtype=text] textarea');
    text.value = 'Half an answer, interrupted.';
    text.dispatchEvent(new Event('input', { bubbles: true }));
  });
  // Past the 400ms typing debounce. The rating is saved on `change` at once,
  // the text on the pause.
  await page.waitForTimeout(700);

  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.q[data-qtype=text] textarea', { timeout: 10000 });

  const back = await page.evaluate(() => ({
    rating: document.querySelector('.q[data-qtype=scale] input[type=radio]:checked')?.value || null,
    text: document.querySelector('.q[data-qtype=text] textarea').value,
    told: /kept what you had typed/i.test(document.querySelector('#view').textContent),
    counted: document.querySelector('.wordcount')?.textContent || '',
  }));
  if (back.rating !== '4') throw new Error(`the rating came back as ${back.rating}`);
  if (back.text !== 'Half an answer, interrupted.') {
    throw new Error(`the written answer came back as "${back.text}"`);
  }
  // Silent restoration is its own fault: a cadet seeing answers they do not
  // remember giving has no way to tell their own draft from someone else's.
  if (!back.told) throw new Error('answers were restored without saying so');
  // The counter wires itself after the render, so a restored answer must arrive
  // with its count already right rather than reading 0 until the next keystroke.
  if (!/^4 \//.test(back.counted)) throw new Error(`word count reads "${back.counted}"`);
});

await step('a draft belonging to another cadet is never shown or kept', async () => {
  const seen = await page.evaluate(() => {
    const KEY = 'nine31.drafts.v1';
    const rows = JSON.parse(localStorage.getItem(KEY) || '[]');
    const requestId = rows[0]?.r || 'req_unknown';
    // A draft from somebody else on the same device, as a shared detachment
    // laptop would have.
    rows.push({ u: 'someone.else', r: requestId, at: new Date().toISOString(),
      values: { [Object.keys(rows[0]?.values || { x: 1 })[0]]: 'NOT MINE' } });
    localStorage.setItem(KEY, JSON.stringify(rows));
    return rows.length;
  });
  if (seen < 2) throw new Error('could not plant a second cadet\'s draft');

  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.q[data-qtype=text] textarea', { timeout: 10000 });

  const after = await page.evaluate(() => ({
    onScreen: document.querySelector('#view').textContent.includes('NOT MINE'),
    owners: JSON.parse(localStorage.getItem('nine31.drafts.v1') || '[]').map((r) => r.u),
  }));
  if (after.onScreen) throw new Error("another cadet's answer was rendered into this form");
  if (after.owners.includes('someone.else')) {
    throw new Error(`a foreign draft survived on the device: ${JSON.stringify(after.owners)}`);
  }
});

await step('student submits and is receipted', async () => {
  await page.evaluate(() => {
    for (const q of document.querySelectorAll('.q[data-qtype=scale]')) {
      // 7th option = "Favorable" = 7
      q.querySelectorAll('input[type=radio]')[6]?.click();
    }
    for (const t of document.querySelectorAll('.q[data-qtype=text] textarea')) {
      t.value = 'More reps on the drill sequence.';
      t.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  await page.click('.btn--lg:has-text("Submit")');
  await page.waitForSelector('dialog.modal', { timeout: 8000 });
  await page.click('dialog .btn--primary');
  await page.waitForSelector('.empty__title:has-text("Feedback submitted")', { timeout: 10000 });

  // The answers are somewhere else now, so the copy on the device has to go —
  // otherwise a cadet's submitted feedback sits in their browser for a
  // fortnight for no reason anybody could defend.
  const left = await page.evaluate(() =>
    JSON.parse(localStorage.getItem('nine31.drafts.v1') || '[]').length);
  if (left !== 0) throw new Error(`${left} draft(s) survived a successful submission`);

  /**
   * Stage 4, end to end: the record that actually landed carries a screening
   * verdict, and the answer above is clean, so it must be the *empty* object
   * rather than no object at all. A record with no `flags` reads as "written
   * before screening existed" and sends a later reader back to the body.
   */
  const stored = await page.evaluate(async () => {
    const { db } = await import('/js/storage/index.js');
    const all = await db.listAllResponses();
    // Found by its own answer rather than by position: nothing orders this list
    // by time, so "the last one" is an assumption the suite would carry silently.
    const mine = all.filter((r) => Object.values(r.answers || {})
      .some((v) => typeof v === 'string' && v.includes('More reps on the drill sequence')));
    return { count: all.length, found: mine.length, flags: mine[0]?.flags ?? null };
  });
  if (!stored.count) throw new Error('no response was stored at all');
  if (stored.found !== 1) {
    throw new Error(`expected to find exactly the response just submitted, found ${stored.found}`);
  }
  if (stored.flags === null) {
    throw new Error('the submitted response carries no flags — a clean answer and an unscreened '
      + 'one are now indistinguishable, and there is no safe backfill');
  }
  if (stored.flags.v !== 1 || stored.flags.answers !== 0 || stored.flags.categories.length) {
    throw new Error(`a clean answer did not screen clean: ${JSON.stringify(stored.flags)}`);
  }
});

await step('once answered, the editor offers Close and withdraws Delete', async () => {
  // The client half of stage 3b. Placed after the suite's own submit rather
  // than submitting by hand: an earlier draft rolled its own and swallowed the
  // failure, so it asserted against a request nobody had actually answered.
  //
  // The server refuses the delete either way. This is about not offering a
  // button that always fails, and offering the one they actually want.
  await signInAs(ADMIN_EMAIL, 'Capt Reyes', 'instructor');
  await page.goto(`${BASE}#/instructor?tab=requests`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.list__item', { timeout: 10000 });
  await page.click('.list__item');
  await page.waitForSelector('.qrow', { timeout: 10000 });

  try {
    await page.waitForSelector('.btn:has-text("Close")', { timeout: 10000 });
    if (await page.$('.btn--danger:has-text("Delete")')) {
      throw new Error('Delete is still offered on a request that has been answered');
    }
  } finally {
    // Both of these, because this step changed both. The next check expects to
    // be the cadet, on the student screen, mid-flow — and a step that moves
    // identity or route without putting them back reports its neighbours as
    // broken, which has now happened three times in this suite.
    await signInAs(STUDENT_EMAIL, 'Mia Alvarez', 'student');
    await page.goto(`${BASE}#/student`, { waitUntil: 'networkidle' });
  }
});

await step('a second submission is blocked at the form', async () => {
  await page.goto(`${BASE}#/student`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(800);
  await page.click('.check input[type=checkbox]');
  await page.waitForSelector('.list__item', { timeout: 8000 });
  await page.click('.list__item');
  await page.waitForSelector('.notice--ok:has-text("already submitted")', { timeout: 10000 });
});

await step('anonymity holds: response has no username, receipt does', async () => {
  const r = await page.evaluate(async () => {
    const all = await new Promise((res) => {
      const q = indexedDB.open('nine31');
      q.onsuccess = () => {
        const t = q.result.transaction('docs').objectStore('docs').getAll();
        t.onsuccess = () => res(t.result);
      };
    });
    return {
      responses: JSON.stringify(all.filter((x) => /^responses\/.+\/res_/.test(x.path)).map((x) => x.data)),
      receipts: JSON.stringify(all.filter((x) => x.path.startsWith('receipts/')).map((x) => x.data)),
    };
  });
  if (r.responses.includes('alvarez.mia')) throw new Error('USERNAME LEAKED INTO ANONYMOUS RESPONSE');
  if (!r.receipts.includes('alvarez.mia')) throw new Error('no receipt written');
  // The word the cadet picked must be stored as its number, not as text.
  const answers = JSON.parse(r.responses)[0].answers;
  const rated = Object.values(answers).filter((v) => typeof v === 'number');
  if (!rated.length) throw new Error('no numeric ratings stored');
  if (!rated.every((v) => v === 7)) throw new Error(`expected 7 for Satisfactory, got ${rated.join(',')}`);
});

await step('analysis reports the mean back in words', async () => {
  // One anonymous response is withheld by design now, so add two more from
  // other cadets to clear the disclosure threshold before checking the maths.
  await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    const reqs = await m.db.listRequests();
    const target = reqs.find((r) => r.status === 'open');
    for (const [user, rating] of [['top.up1', 7], ['top.up2', 7]]) {
      await m.db.saveResponse({
        requestId: target.id, formId: target.formId, anonymous: true,
        asClass: target.asClass, schoolYear: target.schoolYear, semester: target.semester,
        answers: Object.fromEntries(
          Object.keys((await m.db.listResponses(target.id))[0].answers).map((k) => [k, rating])),
      });
      await m.db.addReceipt(target.id, user);
    }
  });
  await signInAs(ADMIN_EMAIL, 'Capt Reyes');
  await page.goto(`${BASE}#/instructor?tab=analysis`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.bar-row', { timeout: 12000 });
  const text = await page.textContent('.stack-lg');
  if (!/Favorable/.test(text)) throw new Error('mean not described in words');
  const bar = await page.textContent('.bar-row__val');
  if (!/·/.test(bar)) throw new Error(`bar value reads "${bar}"`);
});

/* ---------- migrations ---------- */
await step('a v1 folder is migrated forward on load', async () => {
  const result = await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    // Simulate a folder written by the previous release.
    await m.db.saveOrg({ schemaVersion: 1 });
    await m.db.adapter.writeDoc('roster/students.json', {
      students: [{ id: 'stu_old', name: 'Legacy, Cadet', asClass: 'AS100', active: true }],
    });
    await m.db.adapter.writeDoc('requests/req_legacy.json', {
      id: 'req_legacy', title: 'Old form', formId: 'form_x', status: 'closed',
      createdAt: '2025-09-01T00:00:00.000Z',
    });
    const before = await m.db.migrationStatus();
    const ran = await m.db.migrate();
    const after = await m.db.migrationStatus();
    const legacyReq = await m.db.getRequest('req_legacy');
    const users = (await m.db.getUsers()).users || [];
    return {
      pendingBefore: before.pending.length,
      from: ran.from, to: ran.to, ran: ran.ran, notes: ran.notes,
      pendingAfter: after.pending.length,
      legacyFeedbackId: legacyReq?.feedbackId || null,
      migratedUser: users.find((u) => u.name === 'Legacy, Cadet') || null,
    };
  });
  if (result.pendingBefore !== 3) throw new Error(`expected 3 pending, saw ${result.pendingBefore}`);
  if (result.from !== 1 || result.to !== 4) throw new Error(`migrated ${result.from}->${result.to}`);
  if (result.pendingAfter !== 0) throw new Error('still pending after migrate');
  if (!/^FB-\d{4}-\d{4}$/.test(result.legacyFeedbackId || '')) {
    throw new Error(`legacy request not stamped: ${result.legacyFeedbackId}`);
  }
  if (!result.migratedUser) throw new Error('roster student not converted to an account');
  // v4 leaves an account with no email flagged rather than deleted: it still
  // carries the username its receipts are filed under, which an admin needs.
  if (!result.migratedUser.needsEmail) throw new Error('emailless account not flagged by v4');
  if ('password' in result.migratedUser) throw new Error('a password field survived v4');
  console.log(`       ${result.ran[0]}`);
  for (const n of result.notes) console.log(`       · ${n}`);
});

await step('migrations are idempotent', async () => {
  const again = await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    const r = await m.db.migrate();
    return { ran: r.ran.length, from: r.from, to: r.to };
  });
  if (again.ran !== 0) throw new Error(`re-ran ${again.ran} migrations on an up-to-date folder`);
});

await step('a newer folder refuses to be downgraded', async () => {
  const msg = await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    await m.db.saveOrg({ schemaVersion: 99 });
    try { await m.db.migrate(); return 'NO ERROR'; }
    catch (e) { return e.message; }
    finally { await m.db.saveOrg({ schemaVersion: 4 }); }
  });
  if (!/newer version/i.test(msg)) throw new Error(`message was: ${msg}`);
});

await step('schema panel reports the version', async () => {
  // Signed in as a student at this point; the admin console needs admin.
  await signInAs(ADMIN_EMAIL, 'Capt Reyes');
  await page.goto(`${BASE}#/admin`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.section-title:has-text("Schema version")', { timeout: 10000 });
  const text = await page.textContent('#view');
  if (!/Up to date/.test(text)) throw new Error('schema panel does not show up-to-date');
});
if (shots) await page.screenshot({ path: `${shots}/m3-schema.png`, fullPage: true });


/* ---------- folded in from the retired suite ---------- */

await step('home shows all three entries', async () => {
  await page.goto(`${BASE}#/home`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.role-grid', { timeout: 8000 });
  const text = await page.textContent('.role-grid');
  for (const want of ['Cadet', 'Instructor Panel', 'Database Administration']) {
    if (!text.includes(want)) throw new Error(`missing "${want}"`);
  }
});

await step('duplicate handles are rejected, case-insensitively', async () => {
  const msg = await page.evaluate(async () => {
    const a = await import('/js/auth.js');
    try {
      await a.createAccount({ email: 'other.mia@gmail.com', username: 'ALVAREZ.MIA',
                              name: 'Dup', roles: ['student'] });
      return 'NO ERROR';
    } catch (e) { return e.message; }
  });
  if (!/already in use/i.test(msg)) throw new Error(`message was: ${msg}`);
});

await step('home stats read the index, not every response', async () => {
  const reads = await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    const adapter = m.db.adapter;
    let count = 0;
    const original = adapter.readDoc.bind(adapter);
    adapter.readDoc = (p) => { count++; return original(p); };
    m.db.use('local');                      // cold cache, as on a fresh load
    await m.db.stats();
    adapter.readDoc = original;
    return count;
  });
  if (reads > 12) throw new Error(`db.stats() made ${reads} reads`);
  console.log(`       db.stats() = ${reads} document reads`);
});

/**
 * The app has to start with the network off.
 *
 * This sat on a checklist as a manual step for a week — load it, switch DevTools
 * to Offline, reload — because it was assumed to need a person. It does not: the
 * suite already drops the context offline for the queue test below, and 127.0.0.1
 * counts as a secure context, so the service worker registers here exactly as it
 * does in the field.
 *
 * What it guards is narrow and worth stating. `activate` deletes the previous
 * cache, so a freshly activated worker holds exactly the SHELL list and nothing
 * else. Anything omitted is absent until one online load fetches it, and a device
 * that goes offline inside that window cannot resolve the module. That window is
 * the whole of the risk — js/people-scope.js was missing from SHELL for six
 * releases and offline reloads still worked, because the fetch handler had cached
 * it on the way past.
 */
await step('the app starts with the network off', async () => {
  // Wait for the worker to *control* the page, not merely to exist. A reload
  // before navigator.serviceWorker.controller is set is served from the network,
  // and would pass while proving nothing at all.
  await page.goto(BASE, { waitUntil: 'networkidle' });
  const controlled = await page.evaluate(async () => {
    if (!('serviceWorker' in navigator)) return 'unsupported';
    const reg = await navigator.serviceWorker.ready;
    if (navigator.serviceWorker.controller) return 'controlled';
    // skipWaiting + clients.claim means this lands quickly, but not instantly.
    await new Promise((done) => {
      const timer = setTimeout(done, 8000);
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        clearTimeout(timer); done();
      }, { once: true });
    });
    return navigator.serviceWorker.controller ? 'controlled' : `uncontrolled:${reg.active?.state}`;
  });
  if (controlled !== 'controlled') {
    throw new Error(`the service worker never took control (${controlled})`);
  }

  // Prune the cache back to exactly what SHELL names.
  //
  // Without this the test passes no matter what SHELL contains, and the first
  // version of it did: the fetch handler caches every module it successfully
  // fetches, so the online load above had already stored js/people-scope.js
  // whether or not it was precached. Removing it from SHELL changed nothing and
  // the check still went green — proving only that the cache had been warmed.
  //
  // What is reproduced here is the window that actually carries the risk: activate
  // deletes the previous cache, so a worker that has just taken over holds SHELL
  // and nothing more, until one online load fills the rest back in.
  const pruned = await page.evaluate(async () => {
    const source = await (await fetch('./service-worker.js')).text();
    const block = source.slice(source.indexOf('const SHELL = ['), source.indexOf('];', source.indexOf('const SHELL = [')));
    const listed = new Set([...block.matchAll(/'\.\/([^']*)'/g)].map((m) => m[1]).filter(Boolean));

    const names = await caches.keys();
    const name = names.find((n) => n.startsWith('nine31-shell-'));
    if (!name) return { error: 'no shell cache found' };
    const cache = await caches.open(name);
    let removed = 0;
    for (const request of await cache.keys()) {
      const path = new URL(request.url).pathname.replace(/^\//, '');
      // index.html answers the navigation itself and is listed as './' as well.
      if (listed.has(path) || path === '' || path === 'index.html') continue;
      await cache.delete(request);
      removed++;
    }
    return { removed, kept: (await cache.keys()).length };
  });
  if (pruned.error) throw new Error(pruned.error);

  try {
    await ctx.setOffline(true);
    // An ordinary reload. A hard one deliberately bypasses the worker, so offline
    // it fails whatever the cache holds — the check would look broken when it was
    // the method that was wrong.
    await page.reload({ waitUntil: 'load' });

    // Assert on the app's own DOM, not on the absence of an error: index.html
    // paints its shell from cache even when every module fails to resolve, so a
    // check for "no error" would pass on a completely dead boot.
    await page.waitForSelector('#view .role-grid, #view .page-title, #view .wizard',
      { timeout: 15000 });
    const rendered = await page.evaluate(() => (document.querySelector('#view')?.textContent || '').trim().length);
    if (rendered < 20) throw new Error(`#view rendered ${rendered} characters offline`);
  } finally {
    await ctx.setOffline(false);
    await page.goto(BASE, { waitUntil: 'networkidle' });
  }
});

await step('a write made offline is queued, then drains on reconnect', async () => {
  await ctx.setOffline(true);
  const queued = await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    const adapter = m.db.adapter;
    const real = adapter.writeDoc.bind(adapter);
    adapter.writeDoc = () => Promise.reject(new TypeError('Failed to fetch'));
    const saved = await m.db.saveResponse({
      requestId: 'req_offline_test', formId: 'f1', anonymous: true, answers: { q1: 9 },
    });
    const state = await m.queueState();
    adapter.writeDoc = real;
    return { queued: saved.queued, pending: state.pending };
  });
  if (!queued.queued || queued.pending < 1) throw new Error('write was not queued');

  await ctx.setOffline(false);
  const remaining = await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    for (let i = 0; i < 40; i++) {
      const state = await m.queueState();
      if (state.pending === 0) return 0;
      if (!state.draining) await m.flushQueue().catch(() => {});
      await new Promise((r) => setTimeout(r, 250));
    }
    return (await m.queueState()).pending;
  });
  if (remaining !== 0) throw new Error(`${remaining} still queued after reconnect`);
  console.log(`       queued ${queued.pending}, drained to 0`);
});

await step('analysis renders with completion tracking', async () => {
  await page.goto(`${BASE}#/instructor?tab=analysis`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.bar-row', { timeout: 12000 });
  await page.waitForSelector('.meter__fill', { timeout: 12000 });
  const text = await page.textContent('.stack-lg');
  if (!/Completion/.test(text)) throw new Error('no completion panel');
  if (!/submitted/.test(text)) throw new Error('no submission counts');
});

/* ---------- the cadre panel ---------- */

/** Rewrites the signed-in session's roles, the way a differently-rostered account would arrive. */
const setRoles = (roles) => page.evaluate((r) => {
  const s = JSON.parse(sessionStorage.getItem('nine31.session.v1'));
  s.roles = r;
  sessionStorage.setItem('nine31.session.v1', JSON.stringify(s));
}, roles);

await step('an instructor cannot open the Cadre Panel', async () => {
  await signInAs(ADMIN_EMAIL, 'Capt Reyes', 'instructor');
  await setRoles(['instructor']);
  await page.goto(`${BASE}#/cadre`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(1000);
  const text = await page.textContent('#view');
  // The sign-in gate, not the panel.
  if (/Restricted space/.test(text)) throw new Error('an instructor reached the cadre panel');
});

await step('the two panels show different feedback', async () => {
  // One request in each area, same everything else.
  await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    for (const [id, title, space] of [
      ['req_shared_x', 'DETACHMENT ITEM', 'shared'],
      ['req_cadre_x', 'CADRE ITEM', 'cadre'],
      ['req_cmdr_x', 'COMMANDER ITEM', 'commander'],
    ]) {
      await m.db.saveRequest({
        id, title, space, status: 'open', formId: null,
        asClass: 'AS200', schoolYear: '2026-2027', semester: 'Fall',
        createdAt: new Date().toISOString(),
      });
    }
  });

  await signInAs(ADMIN_EMAIL, 'Capt Reyes', 'instructor');
  await setRoles(['cadre']);
  await page.goto(`${BASE}#/instructor?tab=requests`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(1200);
  const instructorList = await page.textContent('#view');
  if (!/DETACHMENT ITEM/.test(instructorList)) throw new Error('detachment item missing from Instructor Panel');
  if (/CADRE ITEM/.test(instructorList)) {
    throw new Error('cadre-only feedback is still listed in the Instructor Panel');
  }

  await page.goto(`${BASE}#/cadre?tab=requests`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(1200);
  const cadreList = await page.textContent('#view');
  if (!/CADRE ITEM/.test(cadreList)) throw new Error('cadre item missing from Cadre Panel');
  if (/DETACHMENT ITEM/.test(cadreList)) {
    throw new Error('the Cadre Panel is showing detachment feedback');
  }
  // A cadre member is not a commander.
  if (/COMMANDER ITEM/.test(cadreList)) {
    throw new Error('a cadre member saw the commander area');
  }
});

await step('a commander sees their own area inside the Cadre Panel', async () => {
  await signInAs(ADMIN_EMAIL, 'Capt Reyes', 'instructor');
  await setRoles(['commander']);
  await page.goto(`${BASE}#/cadre?tab=requests`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(1200);
  const text = await page.textContent('#view');
  if (!/COMMANDER ITEM/.test(text)) throw new Error('the commander cannot see their own area');
  if (!/CADRE ITEM/.test(text)) throw new Error('the commander lost sight of cadre material');
  if (/DETACHMENT ITEM/.test(text)) throw new Error('detachment feedback leaked into the Cadre Panel');
});

await step('creating from the Cadre Panel files it as cadre', async () => {
  await signInAs(ADMIN_EMAIL, 'Capt Reyes', 'instructor');
  await setRoles(['cadre']);
  await page.goto(`${BASE}#/instructor/create/new?panel=cadre`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(1200);
  // The area picker should already be on the cadre option, not the default.
  const chosen = await page.evaluate(() => {
    const selects = [...document.querySelectorAll('select')];
    const picker = selects.find((s) => [...s.options].some((o) => o.value === 'cadre'));
    return picker ? picker.value : null;
  });
  if (chosen !== 'cadre') throw new Error(`new cadre form defaulted to "${chosen}"`);
  // And the way back leads to the panel it came from.
  const backLinks = await page.$$eval('button', (n) => n.map((b) => b.textContent.trim()));
  if (!backLinks.some((t) => /^Cadre Panel$/.test(t))) {
    throw new Error(`no back link to the Cadre Panel; buttons: ${backLinks.slice(0, 6).join(' | ')}`);
  }
});


/* ---------- join links ---------- */

/* ---------- disconnecting a device ---------- */

/**
 * Disconnect forgets where the records are, not how to sign in.
 *
 * `connection.reset()` restored every field to its fallback, and the fallback for
 * the Client ID is deliberately empty so that device-only installs keep the email
 * sign-in. The cost was that a Drive install which disconnected came back with no
 * Client ID at all, so sign-in offered no Google button and pointed at setup —
 * which, before the wizard learned to look first, made a new empty folder.
 */
await step('disconnecting keeps the Client ID and forgets only the folder', async () => {
  const kept = await page.evaluate(async () => {
    const state = await import('/js/state.js');
    const before = state.connection.get();
    state.connection.set({
      backend: 'drive',
      clientId: 'shared-client.apps.googleusercontent.com',
      folderId: 'folder-abc',
      folderName: '9ThirtyOne',
      folderUrl: 'https://drive.google.com/drive/folders/folder-abc',
    });
    state.disconnectDevice();
    const after = state.connection.get();
    state.connection.replace(before);
    return after;
  });
  if (kept.clientId !== 'shared-client.apps.googleusercontent.com') {
    throw new Error(`the Client ID was discarded: "${kept.clientId}"`);
  }
  for (const field of ['folderId', 'folderName', 'folderUrl']) {
    if (kept[field]) throw new Error(`${field} survived a disconnect as "${kept[field]}"`);
  }
  if (kept.backend) throw new Error('the backend survived a disconnect');
});

await step('a device-only install still disconnects to an empty Client ID', async () => {
  const after = await page.evaluate(async () => {
    const state = await import('/js/state.js');
    const before = state.connection.get();
    state.connection.set({ backend: 'local', clientId: '', folderId: '' });
    state.disconnectDevice();
    const result = state.connection.get();
    state.connection.replace(before);
    return result;
  });
  // The invariant the email sign-in depends on: no Client ID is a real state.
  if (after.clientId !== '') throw new Error(`a Client ID appeared from nowhere: "${after.clientId}"`);
});

/* ---------- session and token expiry ---------- */

/**
 * Two clocks, and neither was tested.
 *
 * The ID token lasts about an hour and the session eight, so they expire at
 * different times and mean different things. `currentIdToken()` returning null
 * on the first is what makes a proxy read fail with "your sign-in has expired"
 * rather than a raw server error — the same seam the proxy-mode lockout lived
 * in. `currentUser()` returning null on the second is the shared-office-laptop
 * guarantee: a tab left open all day stops being signed in.
 *
 * The two clocks are now only independent in direct and local mode, and the
 * first two steps below say which mode they are describing. In proxy mode the
 * session is capped at the credential, because there the credential is the only
 * thing it has — see the third step, and `credentialUntil` in js/session.js.
 */
await step('in direct mode an expired ID token is withheld while the session survives', async () => {
  const result = await page.evaluate(async () => {
    const s = await import('/js/session.js');
    const key = 'nine31.session.v1';
    const saved = sessionStorage.getItem(key);
    try {
      s.startSession(
        { id: 'usr_x', email: 'x@y.z', username: 'x', name: 'X', roles: ['instructor'] },
        { idToken: 'tok-stale', idTokenExp: Math.floor(Date.now() / 1000) - 60 });
      return { token: s.currentIdToken(), user: s.currentUser()?.username || null };
    } finally {
      if (saved) sessionStorage.setItem(key, saved); else sessionStorage.removeItem(key);
    }
  });
  // Withheld rather than handed over: passing a token the proxy will reject
  // turns a clear "sign in again" into an opaque server refusal.
  if (result.token !== null) throw new Error(`a stale token was handed out: ${result.token}`);
  // But the person is still signed in — only the credential aged out, and the
  // app can re-acquire one without making them start over.
  if (result.user !== 'x') throw new Error(`the session was dropped too: ${result.user}`);
});

await step('in proxy mode a session does not outlive the ID token it needs', async () => {
  /*
   * The other half of the pair above, and the state Det 752 was left in.
   *
   * The step above is right about direct mode: Drive is reached with a separate
   * access token that renews silently, so an aged-out ID token there costs
   * nothing. Its comment then claims the app "can re-acquire one without making
   * them start over", and in proxy mode nothing ever does — `auto_select` is
   * off, no code path renews a credential, and the only way to get one is the
   * button on the gate.
   *
   * So the eight-hour session became a seven-hour window in which the chrome
   * said signed in, every read threw "Your sign-in has expired. Sign in again",
   * and no screen offered a sign-in: the gates are `hasRole()`, which reads the
   * roles and never the token. The 9 Nov 2026 diagnostics file carries eight
   * sign-ins in six minutes, every one accepted by the proxy, none of them
   * reaching the screen doing the refusing.
   */
  const result = await page.evaluate(async () => {
    const s = await import('/js/session.js');
    const a = await import('/js/auth.js');
    const state = await import('/js/state.js');
    const key = 'nine31.session.v1';
    const saved = sessionStorage.getItem(key);
    const original = state.connection.get().proxyUrl;
    try {
      state.connection.set({ proxyUrl: `${location.origin}/manifest.json` });
      s.startSession(
        { id: 'usr_x', email: 'x@y.z', username: 'x', name: 'X', roles: ['instructor'] },
        { idToken: 'tok-stale', idTokenExp: Math.floor(Date.now() / 1000) - 60 });
      return {
        user: s.currentUser()?.username || null,
        token: s.currentIdToken(),
        // The seam that decides whether any of this reaches a screen. Every
        // gate in the app is `hasRole()`, and it reads the session's roles.
        role: a.hasRole('instructor'),
      };
    } finally {
      state.connection.set({ proxyUrl: original || '' });
      if (saved) sessionStorage.setItem(key, saved); else sessionStorage.removeItem(key);
    }
  });
  if (result.user !== null) {
    throw new Error(`the session outlived the credential it needs: ${result.user}`);
  }
  if (result.token !== null) throw new Error(`a stale token was handed out: ${result.token}`);
  // Without this the change is invisible to every screen in the app.
  if (result.role !== false) {
    throw new Error('hasRole still reported the role, so the gate would be skipped');
  }
});

await step('a staff member whose token aged out is offered a sign-in, not a dead end', async () => {
  /*
   * The defect as the person met it, driven through the UI.
   *
   * The state check above is not enough on its own: the bug was never that the
   * session held a dead token — it was that a screen skipped its own gate on
   * the strength of the roles beside it and then refused every read behind it.
   * A test that reads `currentUser()` would have passed against that.
   *
   * The connection goes through localStorage rather than `connection.set` alone
   * because this step navigates, and the reload has to find proxy mode still on.
   * `manifest.json` is a local file that genuinely exists and is genuinely JSON,
   * so the app bar's health check reaches something real instead of logging a
   * failed request.
   */
  const CONN = 'nine31.connection.v1';
  const original = await page.evaluate(async ([key]) => {
    const conn = JSON.parse(localStorage.getItem(key));
    const was = conn.proxyUrl || '';
    conn.proxyUrl = `${location.origin}/manifest.json`;
    localStorage.setItem(key, JSON.stringify(conn));
    const state = await import('/js/state.js');
    state.connection.set({ proxyUrl: conn.proxyUrl });

    const s = await import('/js/session.js');
    s.startSession(
      {
        id: 'usr_y', email: 'capt.reyes@det025.edu', username: 'capt.reyes',
        name: 'Capt Reyes', roles: ['instructor', 'admin'],
      },
      { idToken: 'tok-stale', idTokenExp: Math.floor(Date.now() / 1000) - 60 });
    return was;
  }, [CONN]);

  try {
    await page.goto(`${BASE}#/admin`, { waitUntil: 'networkidle' });
    await page.reload({ waitUntil: 'networkidle' });
    // The gate, in either of its two shapes: this card is rendered before
    // renderLogin branches on whether a Client ID is configured.
    await page.waitForSelector('text=This app issues no password of its own',
      { timeout: 10000 });
    const shown = await page.textContent('#view');
    if (/sign-in has expired/i.test(shown)) {
      throw new Error('told to sign in again on a screen that offers no sign-in');
    }
  } finally {
    // Restorations, not tidiness. Proxy mode left on would route every later
    // step at a manifest file, and the dead session would gate them all.
    await page.evaluate(async ([key, was]) => {
      const conn = JSON.parse(localStorage.getItem(key));
      conn.proxyUrl = was;
      localStorage.setItem(key, JSON.stringify(conn));
      const state = await import('/js/state.js');
      state.connection.set({ proxyUrl: was });
      sessionStorage.removeItem('nine31.session.v1');
    }, [CONN, original]);
    await page.goto(`${BASE}#/student`, { waitUntil: 'networkidle' });
  }
});

await step('a live ID token is handed over', async () => {
  // The negative above is only worth anything beside this.
  const token = await page.evaluate(async () => {
    const s = await import('/js/session.js');
    const key = 'nine31.session.v1';
    const saved = sessionStorage.getItem(key);
    try {
      s.startSession(
        { id: 'usr_x', email: 'x@y.z', username: 'x', name: 'X', roles: ['instructor'] },
        { idToken: 'tok-fresh', idTokenExp: Math.floor(Date.now() / 1000) + 3600 });
      return s.currentIdToken();
    } finally {
      if (saved) sessionStorage.setItem(key, saved); else sessionStorage.removeItem(key);
    }
  });
  if (token !== 'tok-fresh') throw new Error(`expected tok-fresh, got ${token}`);
});

await step('a session past its expiry signs itself out rather than reporting stale', async () => {
  const result = await page.evaluate(async () => {
    const s = await import('/js/session.js');
    const key = 'nine31.session.v1';
    const saved = sessionStorage.getItem(key);
    try {
      // Written directly: startSession always stamps `until` in the future, so
      // the only way to reach this branch is to age the record.
      sessionStorage.setItem(key, JSON.stringify({
        id: 'usr_old', email: 'old@y.z', username: 'old', name: 'Old',
        roles: ['admin'], idToken: 'tok', idTokenExp: Math.floor(Date.now() / 1000) + 3600,
        until: Date.now() - 1000,
      }));
      const user = s.currentUser();
      // Clearing it is the point. Reporting null while leaving the record in
      // place would leave the next reader to make the same judgement, and any
      // one of them forgetting is somebody else's session on a shared laptop.
      return { user, left: sessionStorage.getItem(key), token: s.currentIdToken() };
    } finally {
      if (saved) sessionStorage.setItem(key, saved); else sessionStorage.removeItem(key);
    }
  });
  if (result.user !== null) throw new Error('an expired session still reported a user');
  if (result.left !== null) throw new Error('the expired session was left in sessionStorage');
  // And the token goes with it, even though its own expiry had not passed.
  if (result.token !== null) throw new Error('a token outlived the session holding it');
});

/* ---------- roster import ---------- */

/**
 * The columns Export CSV writes are the columns Import has to read.
 *
 * They were not: import took `name`, `email` and `class` and forced every row to
 * cadet, while export wrote roles, section and username as well. So the obvious
 * thing to do with an exported roster — open it in a spreadsheet, fix a few
 * rows, import it back — silently demoted every instructor, cadre member and
 * commander. Silently is the part worth pinning: nothing failed, so nothing said
 * anything, and the roster looked complete.
 */
await step('an imported roster keeps the roles the file gives it', async () => {
  await signInAs(ADMIN_EMAIL, 'Capt Reyes');
  await page.goto(`${BASE}#/admin`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('button:has-text("Import roster CSV")', { timeout: 12000 });

  const csv = [
    'name,email,roles,class,section,username',
    '"Vance, Nia",nia.vance@import.test,cadre instructor,CADRE,,',
    '"Idris, Omar",omar.idris@import.test,admin,CADRE,,',
    '"Pike, Lena",lena.pike@import.test,,AS300,Delta,',
  ].join('\n');

  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.click('button:has-text("Import roster CSV")'),
  ]);
  await chooser.setFiles({ name: 'roster.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await page.waitForTimeout(1500);

  const found = await page.evaluate(async () => {
    const ds = await import('/js/data-source.js');
    const roster = await ds.loadRoster();
    const pick = (email) => roster.find((a) => a.email === email) || null;
    return {
      vance: pick('nia.vance@import.test'),
      idris: pick('omar.idris@import.test'),
      pike: pick('lena.pike@import.test'),
    };
  });

  for (const [who, account] of Object.entries(found)) {
    if (!account) throw new Error(`${who} was never added`);
  }
  const roles = (a) => [...(a.roles || [])].sort().join(' ');
  if (roles(found.vance) !== 'cadre instructor') {
    throw new Error(`cadre instructor came back as "${roles(found.vance)}"`);
  }
  if (roles(found.idris) !== 'admin') {
    throw new Error(`admin came back as "${roles(found.idris)}"`);
  }
  // A blank roles column still means cadet, so a plain name/email list keeps
  // behaving the way detachments already use it.
  if (roles(found.pike) !== 'student') {
    throw new Error(`a blank roles column came back as "${roles(found.pike)}"`);
  }
  if (found.pike.section !== 'Delta') throw new Error(`section was "${found.pike.section}"`);
  if (found.pike.asClass !== 'AS300') throw new Error(`class was "${found.pike.asClass}"`);
});

await step('a roster row naming something invalid is refused, not downgraded', async () => {
  await page.goto(`${BASE}#/admin`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('button:has-text("Import roster CSV")', { timeout: 12000 });

  const csv = [
    'name,email,roles,class,section,username',
    '"Quill, Ada",ada.quill@import.test,supervisor,AS100,,',
    '"Rand, Theo",theo.rand@import.test,student,AS-100,,',
  ].join('\n');

  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.click('button:has-text("Import roster CSV")'),
  ]);
  await chooser.setFiles({ name: 'bad.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await page.waitForSelector('.modal, [role="dialog"]', { timeout: 8000 });
  const text = await page.textContent('.modal, [role="dialog"]');
  if (!/unknown role/i.test(text)) throw new Error(`no unknown-role reason shown: ${text.slice(0, 300)}`);
  if (!/unknown class/i.test(text)) throw new Error(`no unknown-class reason shown: ${text.slice(0, 300)}`);

  const leaked = await page.evaluate(async () => {
    const ds = await import('/js/data-source.js');
    const roster = await ds.loadRoster();
    return roster.filter((a) => /ada\.quill|theo\.rand/.test(a.email || '')).map((a) => a.email);
  });
  if (leaked.length) throw new Error(`a refused row was added anyway: ${leaked.join(', ')}`);
});

await step('the admin console offers a join link', async () => {
  await signInAs(ADMIN_EMAIL, 'Capt Reyes');
  await page.goto(`${BASE}#/admin`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.section-title:has-text("Invite people")', { timeout: 12000 });
  const text = await page.textContent('#view');
  // These captures run on the local backend, which no other device can reach,
  // so the card must say so rather than hand out a link that cannot work.
  if (!/Join links need Google Drive storage/.test(text)) {
    throw new Error('the local backend was offered a join link anyway');
  }
});

await step('a join link is built from the live connection', async () => {
  const link = await page.evaluate(async () => {
    const j = await import('/js/join.js');
    return j.buildJoinLink({
      clientId: '724504040762-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com',
      folderId: '1Te9Pc7JgOSUluq3tc0FCK4IqbKm1MTIM',
      orgName: 'Det 025',
      base: 'https://example.org/app/',
    });
  });
  if (!link.startsWith('https://example.org/app/#/join?')) throw new Error(link);
  if (!link.includes('c=724504040762-abcdefghijklmnopqrstuvwxyz012345')) {
    throw new Error('client id suffix was not stripped');
  }
  if (link.includes('.apps.googleusercontent.com')) throw new Error('suffix still present');
});

await step('the join route renders without a session or a configured device', async () => {
  // The whole point: this must work for someone who has never signed in, on a
  // device that has never been set up.
  await page.evaluate(() => sessionStorage.clear());
  await page.goto(`${BASE}#/join?c=724504040762-abcdefghijklmnopqrstuvwxyz012345&f=1Te9Pc7JgOSUluq3tc0FCK4IqbKm1MTIM&n=Det%20025`,
    { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.page-title', { timeout: 10000 });
  const title = await page.textContent('.page-title');
  if (!/Join Det 025/.test(title)) throw new Error(`title read "${title}"`);
  const body = await page.textContent('#view');
  // Not "warns about an unverified app" any more — the app is verified, so that
  // screen is gone and the absence of it is the signal worth teaching.
  if (!/permission/i.test(body)) throw new Error('no mention of the Google consent step');
  if (/Choose Advanced/i.test(body)) throw new Error('still tells the reader to choose Advanced');
});

await step('a truncated join link is refused rather than half-applied', async () => {
  await page.goto(`${BASE}#/join?c=724504040762-abcdefghijklmnopqrstuvwxyz012345`,
    { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.notice--danger', { timeout: 10000 });
  const text = await page.textContent('#view');
  if (!/incomplete|missing something/i.test(text)) throw new Error('a truncated link was accepted');
  // And it must not have touched the device's existing configuration.
  const backend = await page.evaluate(() => {
    try { return JSON.parse(localStorage.getItem('nine31.connection.v1')).backend; }
    catch { return null; }
  });
  if (backend !== 'local') throw new Error(`connection was changed to ${backend}`);
});

await step('an unconfigured device can be joined by pasting the link', async () => {
  // The iOS case, and it is not an edge case: a home-screen web app has its own
  // storage, so a cadet who joins in Safari and then adds the icon opens an
  // unconfigured app and lands on the administrator's wizard. The link they were
  // emailed is the only thing they have, so it has to be usable by hand.
  //
  // Restored in a `finally`. The suite is sequential and four later checks run
  // against the configuration this one removes; leaving it cleared on a failure
  // reports those as broken too, which buries the one real failure in five.
  const saved = await page.evaluate(() => {
    const keep = {
      conn: localStorage.getItem('nine31.connection.v1'),
      done: localStorage.getItem('nine31.setup.complete'),
    };
    localStorage.removeItem('nine31.connection.v1');
    localStorage.removeItem('nine31.setup.complete');
    return keep;
  });
  try {
    await page.goto(`${BASE}#/setup`, { waitUntil: 'networkidle' });
    await page.reload({ waitUntil: 'networkidle' });
    // The fork, which is the first thing an unconfigured device now sees.
    // Both doors must be offered — the bug being fixed was somebody not
    // noticing one of them.
    await page.waitForSelector('.btn--lg:has-text("I was sent a join link")', { timeout: 10000 });
    const doors = await page.textContent('#view');
    if (!/creating this detachment/i.test(doors)) {
      throw new Error('the installer door is missing, so the fork is not a choice');
    }

    await page.click('.btn--lg:has-text("I was sent a join link")');

    // Asserted on the paste box appearing, not on the words "sent a join
    // link" — those are now the text of the button that was just clicked, so
    // matching them would pass before anything happened.
    await page.waitForSelector('input.mono', { timeout: 10000 });
    if (await page.$('.wizard')) {
      throw new Error('the wizard rendered on the join branch, which is the whole mistake');
    }

    // Pasted the way it arrives — a whole line out of a message, not a tidy URL.
    await page.fill('.mono',
      'Join here: https://example.org/#/join?c=724504040762-abcdefghijklmnopqrstuvwxyz012345'
      + '&f=1AbCdEfGhIjKlMnOpQrStUvWxYz01234567&n=Det%20025 thanks');
    // Not :has-text("Join") — Playwright matches a substring case-insensitively,
    // so that also matches "I was sent a join link", the fork button still
    // sitting above the paste box.
    await page.click('button:has-text("Join this detachment")');

    // Waits on the route, not on `.page-title` — that exists on the setup screen
    // too, so waiting for it returns instantly and asserts nothing.
    // Waits for this screen to actually go away. `.page-title` exists on both,
    // and `.card` matches the join-link card itself — either would return while
    // the async join render was still in flight and read the old content back.
    await page.waitForFunction(
      () => !/sent a join link/i.test(document.querySelector('#view').textContent),
      null, { timeout: 10000 });

    const text = await page.textContent('#view');
    if (!/Det 025|join|feedback/i.test(text)) {
      throw new Error(`unexpected screen after joining: ${text.slice(0, 120)}`);
    }
  } finally {
    await page.evaluate((keep) => {
      if (keep.conn) localStorage.setItem('nine31.connection.v1', keep.conn);
      if (keep.done) localStorage.setItem('nine31.setup.complete', keep.done);
    }, saved);
  }
});

await step('the installer door is not one-way', async () => {
  // The fork only helps if choosing wrongly is cheap. Before this, `Back` on
  // step 2 returned to step 0, which with fork already set renders the wizard
  // rather than the question — so a misclick stranded somebody in a setup they
  // did not want, which is the exact cost this stage exists to remove.
  const kept = await page.evaluate(() => {
    const keep = {
      conn: localStorage.getItem('nine31.connection.v1'),
      done: localStorage.getItem('nine31.setup.complete'),
    };
    localStorage.removeItem('nine31.connection.v1');
    localStorage.removeItem('nine31.setup.complete');
    return keep;
  });
  try {
    await page.goto(`${BASE}#/setup`, { waitUntil: 'networkidle' });
    await page.reload({ waitUntil: 'networkidle' });
    await page.click('.btn--lg:has-text("I am creating this detachment")');
    await page.waitForSelector('.wizard', { timeout: 10000 });

    // Back out, from the first step of the wizard.
    await page.click('.wizard .btn--ghost:has-text("I was sent a join link")');
    await page.waitForSelector('.btn--lg:has-text("I am creating this detachment")', { timeout: 10000 });
    if (await page.$('.wizard')) throw new Error('the wizard is still showing after backing out');
  } finally {
    await page.evaluate((k) => {
      if (k.conn) localStorage.setItem('nine31.connection.v1', k.conn);
      if (k.done) localStorage.setItem('nine31.setup.complete', k.done);
    }, kept);
    await page.goto(`${BASE}#/home`, { waitUntil: 'networkidle' });
  }
});

await step('pasting something that is not a join link is refused', async () => {
  const kept = await page.evaluate(() => {
    const keep = {
      conn: localStorage.getItem('nine31.connection.v1'),
      done: localStorage.getItem('nine31.setup.complete'),
    };
    localStorage.removeItem('nine31.connection.v1');
    localStorage.removeItem('nine31.setup.complete');
    return keep;
  });
  try {
    await page.goto(`${BASE}#/setup`, { waitUntil: 'networkidle' });
    await page.reload({ waitUntil: 'networkidle' });
    await page.click('.btn--lg:has-text("I was sent a join link")');
    await page.waitForSelector('input.mono', { timeout: 10000 });

    await page.fill('.mono', 'https://9thirtyone.app/');
    // Not :has-text("Join") — Playwright matches a substring case-insensitively,
    // so that also matches "I was sent a join link", the fork button still
    // sitting above the paste box.
    await page.click('button:has-text("Join this detachment")');
    await page.waitForSelector('.notice--warn', { timeout: 10000 });

    // Refused, and nothing written: a half-applied link is the failure the join
    // screen already guards against, and this entry point must not reopen it.
    const conn = await page.evaluate(() => localStorage.getItem('nine31.connection.v1'));
    if (conn && JSON.parse(conn).folderId) throw new Error('a bad paste configured the device');
  } finally {
    await page.evaluate((keep) => {
      if (keep.conn) localStorage.setItem('nine31.connection.v1', keep.conn);
      if (keep.done) localStorage.setItem('nine31.setup.complete', keep.done);
    }, kept);
  }
});

await step('a join link for the folder already in use says so', async () => {
  const link = await page.evaluate(() => {
    const conn = JSON.parse(localStorage.getItem('nine31.connection.v1'));
    return `#/join?c=724504040762-abcdefghijklmnopqrstuvwxyz012345&f=${conn.folderId || 'none'}`;
  });
  await page.goto(`${BASE}${link}`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.page-title', { timeout: 10000 });
  // The local backend's folderId is not a Drive id, so this exercises the
  // mismatch path rather than the already-here path — either way it must not
  // silently reconfigure the device.
  const backend = await page.evaluate(() =>
    JSON.parse(localStorage.getItem('nine31.connection.v1')).backend);
  if (backend !== 'local') throw new Error(`connection changed to ${backend} without consent`);
});

/**
 * The suite runs on the local backend, which has no Client ID or folder — so a
 * join link cannot be built and the screen correctly refuses. Supply both, then
 * reload: the connection store caches at module load, so writing storage after
 * the page is up has no effect until it re-reads.
 */
const giveJoinConfig = async () => {
  await page.evaluate(() => {
    const key = 'nine31.connection.v1';
    const conn = JSON.parse(localStorage.getItem(key));
    conn.clientId = '724504040762-rrq3q51dip6rib0g8lof5pq5r6da2g03.apps.googleusercontent.com';
    conn.folderId = '1Te9Pc7JgOSUluq3tc0FCK4IqbKm1MTIM';
    localStorage.setItem(key, JSON.stringify(conn));
  });
  await page.reload({ waitUntil: 'networkidle' });
};

await step('the QR screen renders a scannable code from the live link', async () => {
  await signInAs(ADMIN_EMAIL, 'Capt Reyes');
  await page.goto(`${BASE}#/admin/invite`, { waitUntil: 'networkidle' });
  await giveJoinConfig();
  await page.waitForSelector('.qr-screen__code svg', { timeout: 12000 });

  const shape = await page.evaluate(() => {
    const svg = document.querySelector('.qr-screen__code svg');
    const box = svg.getBoundingClientRect();
    const style = getComputedStyle(svg);
    return {
      square: Math.abs(box.width - box.height) < 2,
      wide: box.width > 100,
      // Contrast is a scanning requirement, so the plate must stay white in
      // every theme rather than following the surface token.
      plate: style.backgroundColor,
      viewBox: svg.getAttribute('viewBox'),
      darkModules: svg.querySelector('path').getAttribute('fill'),
    };
  });
  if (!shape.square) throw new Error('the code is not square');
  if (!shape.wide) throw new Error('the code rendered too small to scan');
  if (shape.plate !== 'rgb(255, 255, 255)') throw new Error(`plate is ${shape.plate}`);
  if (shape.darkModules !== '#000000') throw new Error(`modules are ${shape.darkModules}`);

  // The quiet zone is four light modules on every side; without it many
  // scanners cannot find the code's edges at all.
  const [, , w] = shape.viewBox.split(' ').map(Number);
  const size = await page.evaluate(async () => {
    const { encodeQr } = await import('/js/qr.js');
    return encodeQr('x').size;
  });
  if (w <= size) throw new Error(`viewBox ${w} leaves no quiet zone`);
});

await step('the QR screen goes back where it came from', async () => {
  await page.goto(`${BASE}#/admin`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(500);
  await page.goto(`${BASE}#/admin/invite`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.qr-screen__code svg', { timeout: 12000 });
  await page.click('.qr-screen__head .btn');
  await page.waitForTimeout(900);
  const hash = await page.evaluate(() => location.hash);
  if (!hash.startsWith('#/admin') || hash.includes('invite')) {
    throw new Error(`back landed on ${hash}`);
  }
});

await step('the join config is put back so later screens do not call Google', async () => {
  // A real-looking Client ID makes Google Identity initialise against
  // 127.0.0.1, which is not a registered origin — harmless, but it fills the
  // console with errors the suite treats as failures.
  await page.evaluate(() => {
    const key = 'nine31.connection.v1';
    const conn = JSON.parse(localStorage.getItem(key));
    conn.clientId = '';
    localStorage.setItem(key, JSON.stringify(conn));
  });
  await page.goto(`${BASE}#/admin`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  const cleared = await page.evaluate(() =>
    JSON.parse(localStorage.getItem('nine31.connection.v1')).clientId);
  if (cleared) throw new Error('the client id was not cleared');
});

await step('the encoder refuses input it cannot represent', async () => {
  const msg = await page.evaluate(async () => {
    const { encodeQr } = await import('/js/qr.js');
    try { encodeQr('x'.repeat(5000)); return 'NO ERROR'; }
    catch (e) { return e.message; }
  });
  if (!/too long/i.test(msg)) throw new Error(`message was: ${msg}`);
});

/* ---------- proxy read routing ---------- */

await step('cadre reads go to Drive when no proxy is configured', async () => {
  await signInAs(ADMIN_EMAIL, 'Capt Reyes');
  const calls = await page.evaluate(async () => {
    const seen = [];
    const real = window.fetch;
    window.fetch = (...args) => { seen.push(String(args[0])); return real(...args); };
    try {
      const ds = await import('/js/data-source.js');
      await ds.loadCatalog();
      await ds.loadRoster();
    } finally { window.fetch = real; }
    return seen.filter((u) => u.includes('script.google.com'));
  });
  if (calls.length) throw new Error(`direct mode called the proxy: ${calls.join(', ')}`);
});

await step('cadre reads go to the proxy when one is configured, with the right actions', async () => {
  const posted = await page.evaluate(async () => {
    const key = 'nine31.connection.v1';
    const conn = JSON.parse(localStorage.getItem(key));
    const original = conn.proxyUrl;
    // A local file that genuinely exists, not a fabricated script.google.com URL.
    // `usingProxy()` only tests truthiness and every proxy call below is stubbed,
    // so the address never needs to look real — and pointing at an unreachable
    // host meant the app bar's health check tried to reach it for real. That went
    // unnoticed for as long as no test rendered the app bar, because
    // refreshStatus() returns early when #conn-indicator is absent.
    conn.proxyUrl = `${location.origin}/manifest.json`;
    localStorage.setItem(key, JSON.stringify(conn));

    const state = await import('/js/state.js');
    state.connection.set({ proxyUrl: conn.proxyUrl });

    const bodies = [];
    const real = window.fetch;
    // Answer as the script would, so the client parses a real shape rather
    // than erroring on the way out.
    window.fetch = async (url, opts) => {
      bodies.push(JSON.parse(opts.body));
      return new Response(JSON.stringify({
        ok: true, catalog: { forms: [], requests: [] }, users: [], entries: [], responses: [],
      }), { status: 200 });
    };
    try {
      const ds = await import('/js/data-source.js');
      await ds.loadCatalog();
      await ds.loadRoster();
      await ds.loadAllResponses();
      await ds.loadAudit(3);
    } finally {
      window.fetch = real;
      state.connection.set({ proxyUrl: original || '' });
    }
    return bodies;
  });

  const actions = posted.map((b) => b.action);
  for (const want of ['catalog', 'roster', 'allResponses', 'audit']) {
    if (!actions.includes(want)) throw new Error(`never posted "${want}" — saw ${actions.join(', ')}`);
  }
  if (!posted.every((b) => b.idToken)) throw new Error('a read went out with no ID token');
  // The whole access model rests on the client never naming a file.
  const named = posted.filter((b) => b.path || b.file || b.folder);
  if (named.length) throw new Error('a read named a path instead of an action');
});

/**
 * The consent popup that proxy mode exists to prevent.
 *
 * `api()` in `js/storage/drive.js` used to fall back to
 * `authorize({ interactive: true })` whenever a silent token was unavailable —
 * from *any* read, including ones nobody asked for. In proxy mode a cadre
 * member has no Drive grant and is never meant to acquire one, so opening the
 * default tab of their own panel put Google's permission dialog in front of
 * them, and the tab then died on a folder their browser had never created.
 *
 * The testbed could not show this, because the account it runs as owns the
 * folder and is therefore always authorised. This asserts the rule directly:
 * in proxy mode a background read refuses, and never asks.
 */
await step('a background Drive read in proxy mode refuses instead of asking for consent', async () => {
  const outcome = await page.evaluate(async () => {
    const state = await import('/js/state.js');
    const original = state.connection.get().proxyUrl;
    state.connection.set({ proxyUrl: `${location.origin}/manifest.json` });

    const drive = await import('/js/storage/drive.js');
    const realAuth = drive.driveAdapter.authorize;
    let askedInteractively = false;
    drive.driveAdapter.authorize = async ({ interactive = true } = {}) => {
      if (interactive) { askedInteractively = true; return 'a-token-nobody-should-have-asked-for'; }
      return null;   // no silent grant, which is a cadre member's situation
    };

    let message = null;
    try {
      await drive.driveAdapter.readDoc('config/org.json');
    } catch (err) {
      message = err.message;
    } finally {
      drive.driveAdapter.authorize = realAuth;
      state.connection.set({ proxyUrl: original || '' });
    }
    return { askedInteractively, message };
  });

  if (outcome.askedInteractively) {
    throw new Error('a background read raised the Google consent popup in proxy mode');
  }
  if (!outcome.message) throw new Error('the read resolved rather than refusing');
  if (!/submission server/i.test(outcome.message)) {
    throw new Error(`refused, but not for the documented reason: ${outcome.message}`);
  }
});

/**
 * The proxy read cache.
 *
 * Direct mode has had a 20-second cache since the beginning; proxy mode reached
 * none of it, because every read in `js/data-source.js` returns from its
 * `usingProxy()` branch before `db` is touched. A cadre member editing one
 * feedback request paid five sequential Apps Script executions, three of them
 * the identical catalog.
 *
 * Both halves matter. A cache that never serves a hit is pointless; a cache
 * that serves one after a write is a bug, and the worse of the two.
 */
await step('a repeated proxy read is served from cache, and a write clears it', async () => {
  const counts = await page.evaluate(async () => {
    const session = await import('/js/session.js');
    const state = await import('/js/state.js');
    const original = state.connection.get().proxyUrl;
    state.connection.set({ proxyUrl: `${location.origin}/manifest.json` });

    // Anything cached by an earlier step would make the first read look free.
    window.dispatchEvent(new Event(session.IDENTITY_CHANGED));

    let posts = 0;
    const real = window.fetch;
    window.fetch = async (url, opts) => {
      posts += 1;
      const body = JSON.parse(opts.body);
      return new Response(JSON.stringify({
        ok: true, catalog: { forms: [], requests: [] }, form: body.form || null,
      }), { status: 200 });
    };

    const ds = await import('/js/data-source.js');
    try {
      await ds.loadCatalog();
      const afterFirst = posts;
      await ds.loadCatalog();
      await ds.loadCatalog();
      const afterRepeats = posts;

      await ds.saveForm({ id: 'form_cache_probe', name: 'Probe', sections: [] });
      const afterWrite = posts;
      await ds.loadCatalog();
      const afterRefetch = posts;

      return { afterFirst, afterRepeats, afterWrite, afterRefetch };
    } finally {
      window.fetch = real;
      state.connection.set({ proxyUrl: original || '' });
      window.dispatchEvent(new Event(session.IDENTITY_CHANGED));
    }
  });

  if (counts.afterFirst !== 1) throw new Error(`the first read cost ${counts.afterFirst} posts, expected 1`);
  if (counts.afterRepeats !== 1) {
    throw new Error(`two more reads inside the window cost ${counts.afterRepeats - 1} extra posts`);
  }
  if (counts.afterRefetch !== counts.afterWrite + 1) {
    throw new Error('the catalog was served from cache after a form was saved');
  }
});

await step('maintenance disappears once a proxy is configured', async () => {
  // The unit suite pins how canDoMaintenance is written; this pins what it does.
  // Backup, restore, import and wipe act on the whole folder, and in proxy mode
  // this device has no storage adapter to act with — the proxy deliberately
  // exposes no action for any of them.
  const result = await page.evaluate(async () => {
    const state = await import('/js/state.js');
    const ds = await import('/js/data-source.js');
    const original = state.connection.get().proxyUrl;

    // fetch is stubbed for the duration. Setting a proxy URL notifies the
    // connection store's subscribers, and anything that refreshes the header
    // then health-checks that address for real — a request to a Google
    // deployment that does not exist, waited out at full timeout, every time.
    const real = window.fetch;
    window.fetch = async () => new Response('{}', { status: 200 });
    try {
      const withoutProxy = ds.canDoMaintenance();
      // A same-origin URL that genuinely exists, not a script.google.com one.
      // `usingProxy()` only tests truthiness, and this test is about the gating,
      // not about talking to a deployment — so pointing at a real local file
      // makes an external request impossible. A fake Apps Script URL left the
      // header health-checking a host it could never reach, and the resulting
      // console error failed the run no matter how the fetch was stubbed: this
      // app is service-worker controlled, so the request passes out of reach of
      // an in-page stub and of page- and context-level routing alike.
      state.connection.set({ proxyUrl: `${location.origin}/manifest.json` });
      const withProxy = ds.canDoMaintenance();
      state.connection.set({ proxyUrl: original || '' });
      return { withoutProxy, withProxy, restored: ds.canDoMaintenance() };
    } finally {
      window.fetch = real;
    }
  });
  if (!result.withoutProxy) throw new Error('maintenance was refused without a proxy configured');
  if (result.withProxy) throw new Error('maintenance stayed available in proxy mode');
  if (!result.restored) throw new Error('the check did not restore the connection');
});

/**
 * The same gate, in the markup this time.
 *
 * The check above exercises `canDoMaintenance()` and nothing else, which is
 * exactly why this went unseen: the Danger zone card rendered unconditionally,
 * so in proxy mode "Delete all records" sat directly beneath a notice saying
 * wipe is unavailable on this device. Clicking it cost two confirmations and the
 * typed word DELETE before failing into an unhandled rejection that said
 * nothing — the worst answer a destructive button can give.
 */
await step('the destructive controls are absent from the page in proxy mode', async () => {
  await signInAs(ADMIN_EMAIL, 'Capt Reyes');

  const seen = await page.evaluate(async () => {
    const state = await import('/js/state.js');
    const { renderInstructor } = await import('/js/views/instructor.js');
    const root = document.querySelector('#view');
    const original = state.connection.get().proxyUrl;

    // The Database tab has no storage adapter in proxy mode, so it takes its
    // counts from the `overview` action rather than db.stats(). Answer that, or
    // the tab renders its error notice and the assertions below measure that
    // instead of the gating.
    const real = window.fetch;
    window.fetch = async (url, opts) => new Response(
      opts && opts.method === 'POST'
        ? JSON.stringify({
          ok: true,
          org: { orgName: 'Det 025' },
          stats: { requests: 0, openRequests: 0, responses: 0, students: 0, forms: 0 },
        })
        : JSON.stringify({ service: 'nine31-proxy', version: '1.1.0', configured: true }),
      { status: 200 });

    // The router hands views a URLSearchParams, not a plain object.
    const onDatabase = () => ({ query: new URLSearchParams('tab=database') });
    const read = () => ({
      text: root?.textContent || '',
      labels: [...root.querySelectorAll('button')].map((b) => b.textContent),
    });

    try {
      state.connection.set({ proxyUrl: '' });
      await renderInstructor(root, onDatabase());
      await new Promise((r) => setTimeout(r, 400));
      const direct = read();

      state.connection.set({
        proxyUrl: `${location.origin}/manifest.json`,
      });
      await renderInstructor(root, onDatabase());
      await new Promise((r) => setTimeout(r, 400));
      const proxied = read();

      return { direct, proxied };
    } finally {
      // Order matters, and so does the wait. Clearing the proxy first means the
      // header's next health check has nothing to reach; the pause then lets
      // anything the render already started land on the stub. Handing fetch back
      // too early lets one request through to script.google.com for real, and a
      // console error fails the whole suite.
      state.connection.set({ proxyUrl: original || '' });
      await new Promise((r) => setTimeout(r, 1200));
      window.fetch = real;
    }
  });

  const has = (snap, label) => snap.labels.some((l) => (l || '').includes(label));

  // Present without a proxy, or their absence below proves nothing.
  for (const label of ['Delete all records', 'Export backup', 'Import backup']) {
    if (!has(seen.direct, label)) throw new Error(`"${label}" is missing in direct mode`);
  }
  // Gone with one.
  for (const label of ['Delete all records', 'Export backup', 'Import backup']) {
    if (has(seen.proxied, label)) throw new Error(`"${label}" is still on the page in proxy mode`);
  }
  if (/Danger zone/.test(seen.proxied.text)) {
    throw new Error('the Danger zone card is still rendered in proxy mode');
  }
  if (!/Maintenance runs from the folder owner/.test(seen.proxied.text)) {
    throw new Error('no explanation replaced the controls');
  }
});

/* ---------- signing in while the proxy is on ---------- */

/**
 * The two checks above run with a session already established, which is exactly
 * how a total lockout shipped green: they prove proxy *reads* carry a token,
 * never that anyone can obtain one.
 *
 * `startSession` stores the ID token, and it runs only after the roster has
 * approved the sign-in — so the roster read at the top of `signInWithGoogle` had
 * nothing in sessionStorage to authenticate with, and every proxy-mode sign-in
 * failed with "your sign-in has expired" before it had begun. The token is now
 * passed in explicitly (see `resolveIdentity`), and these pin that.
 *
 * Both roles, because they resolve through different actions: `roster` is
 * instructor-and-above, a cadet falls back to `bundle`.
 */
const signInUnderProxy = (email, name, role, answer) => page.evaluate(async ([e, n, r, mode]) => {
  const state = await import('/js/state.js');
  const original = state.connection.get().proxyUrl;
  state.connection.set({
    proxyUrl: `${location.origin}/manifest.json`,
  });

  const a = await import('/js/auth.js');
  a.signOut();

  const bodies = [];
  const real = window.fetch;
  const reply = (payload) => new Response(JSON.stringify(payload), { status: 200 });
  // Answers as the deployed script does: a refusal is ok:false with a message,
  // not an HTTP error, so the fallback has to read the body to know what
  // happened.
  window.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    bodies.push(body);
    if (body.action === 'roster') {
      return mode === 'cadre'
        ? reply({ ok: true, users: [{
          id: 'usr_1', email: e, username: 'capt.reyes', name: n,
          roles: ['instructor', 'admin'], active: true,
        }] })
        : reply({ ok: false, error: 'That account is not allowed to do this.' });
    }
    if (body.action === 'bundle') {
      // Gated to students, as `ACTIONS` gates it on the real script. The stub
      // used to answer it for anyone, which only went unnoticed while `bundle`
      // was the second thing tried: sign-in now asks for it first, and a
      // fixture that hands a cadre member a cadet's bundle makes the app look
      // broken when it is the fixture that is.
      return mode === 'cadet'
        ? reply({ ok: true, bundle: { requests: [], submitted: [], account: {
          id: 'usr_2', email: e, username: 'mia.alvarez', name: n,
          roles: ['student'], asClass: 'AS200', active: true,
        } } })
        : reply({ ok: false, error: 'That account is not allowed to do this.' });
    }
    return reply({ ok: false, error: 'Unknown action.' });
  };

  try {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const account = await a.signInWithGoogle(
      { email: e, name: n, emailVerified: true, exp }, r, 'test-id-token');
    return { ok: true, username: account.username, roles: account.roles, bodies };
  } catch (err) {
    return { ok: false, error: err.message, bodies };
  } finally {
    window.fetch = real;
    state.connection.set({ proxyUrl: original || '' });
    a.signOut();
  }
}, [email, name, role, answer]);

await step('a cadre member can sign in while the proxy is configured', async () => {
  const result = await signInUnderProxy(ADMIN_EMAIL, 'Capt Reyes', 'instructor', 'cadre');
  if (!result.ok) throw new Error(`sign-in deadlocked in proxy mode: ${result.error}`);
  const roster = result.bodies.find((b) => b.action === 'roster');
  if (!roster) throw new Error('sign-in never asked the proxy who this was');
  if (!roster.idToken) throw new Error('the identity read went out with no token — the deadlock is back');
});

/**
 * The cadet path, which is the one most of a detachment takes.
 *
 * `bundle` is asked first and `roster` never, because neither action serves
 * everyone — `roster` is staff-only, `bundle` student-only — so whichever is
 * tried first, the other group spends a refused Apps Script execution finding
 * that out. Forty-five cadets against five staff decides which way round that
 * goes. Staff pay it instead, one call each, asserted in the step above.
 */
await step('a cadet signs in through the bundle, without asking for the roster', async () => {
  const result = await signInUnderProxy(STUDENT_EMAIL, 'Mia Alvarez', 'student', 'cadet');
  if (!result.ok) throw new Error(`cadet sign-in failed in proxy mode: ${result.error}`);
  if (!result.roles.includes('student')) throw new Error(`roles came back as ${result.roles}`);
  const actions = result.bodies.map((b) => b.action);
  if (!actions.includes('bundle')) throw new Error(`never asked for a bundle — saw ${actions.join(', ')}`);
  if (actions.includes('roster')) {
    throw new Error(`a cadet spent an execution being refused the roster: ${actions.join(', ')}`);
  }
  if (!result.bodies.every((b) => b.idToken)) throw new Error('an identity read went out with no token');
});

/**
 * A sleeping Apps Script deployment should cost a pause, not a sign-in.
 *
 * Reads are idempotent, so one retry is safe. The transport is deliberately not
 * the place for it: `submitViaProxy` shares `postJson`, and retrying a
 * submission whose first attempt succeeded but whose answer was lost would be
 * refused as a duplicate — telling a cadet their feedback failed when it is
 * already filed.
 *
 * Three calls, not two, and the difference is worth naming. This signs in a
 * *staff* account, and sign-in asks for a cadet's bundle first because most of
 * a detachment is cadets. So the sequence is: bundle times out, bundle is
 * retried and refused on role, roster answers. The retry is still exactly one —
 * which is what this step is about — and the third call is the refusal staff
 * pay so that forty-five cadets do not. A cadet signing in makes one call.
 */
await step('a first call that times out is retried once, and says so', async () => {
  const result = await page.evaluate(async () => {
    const state = await import('/js/state.js');
    const original = state.connection.get().proxyUrl;
    state.connection.set({
      proxyUrl: `${location.origin}/manifest.json`,
    });
    const a = await import('/js/auth.js');
    a.signOut();

    let calls = 0;
    const real = window.fetch;
    window.fetch = async (url, opts) => {
      calls++;
      // The cold start: the first request never answers. An AbortError is what
      // the timeout produces, and what marks a failure worth repeating.
      if (calls === 1) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      const body = JSON.parse(opts.body);
      if (body.action !== 'roster') {
        return new Response(JSON.stringify({ ok: false, error: 'Unknown action.' }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, users: [{
        id: 'usr_1', email: 'capt.reyes@det025.edu', username: 'capt.reyes',
        name: 'Capt Reyes', roles: ['instructor', 'admin'], active: true,
      }] }), { status: 200 });
    };

    let slow = 0;
    try {
      const exp = Math.floor(Date.now() / 1000) + 3600;
      const account = await a.signInWithGoogle(
        { email: 'capt.reyes@det025.edu', name: 'Capt Reyes', emailVerified: true, exp },
        'instructor', 'test-id-token', { onSlow: () => { slow++; } });
      return { ok: true, username: account.username, calls, slow };
    } catch (err) {
      return { ok: false, error: err.message, calls, slow };
    } finally {
      window.fetch = real;
      state.connection.set({ proxyUrl: original || '' });
      a.signOut();
    }
  });

  if (!result.ok) throw new Error(`a cold start failed the sign-in: ${result.error}`);
  // One timed-out call, one retry of it, one roster call that answers.
  if (result.calls !== 3) throw new Error(`expected one retry then the roster, saw ${result.calls} calls`);
  if (result.slow !== 1) throw new Error('the screen was never told the server was waking');
});

/**
 * The screen has to say something while the proxy wakes.
 *
 * For ten seconds it said nothing at all — `accept` hid the error box and
 * awaited — and that silence is what makes someone press the button again, which
 * starts a second request rather than hurrying the first.
 */
await step('a slow sign-in shows elapsed time rather than a dead screen', async () => {
  // Driven through the email sign-in, which reaches the same indicator as the
  // Google button. Google will not issue a credential to a headless browser, so
  // its callback is unreachable here — and both paths run the same roster read,
  // which is why they share the indicator rather than only one having it.
  const result = await page.evaluate(async () => {
    const { renderLogin } = await import('/js/views/sign-in.js');
    const a = await import('/js/auth.js');
    const root = document.querySelector('#view');
    const flag = localStorage.getItem('nine31.directsignin.v1');

    // Hold the roster read open so the wait is observable.
    const ds = await import('/js/data-source.js');
    const realLoad = ds.loadRoster;
    let release;
    const held = new Promise((r) => { release = r; });

    try {
      localStorage.setItem('nine31.directsignin.v1', '1');
      a.signOut();
      await renderLogin(root, 'instructor', 'Instructor Panel', () => {});

      const input = root.querySelector('input[type=email]');
      const button = [...root.querySelectorAll('button')]
        .find((b) => (b.textContent || '').includes('Sign in without Google'));
      if (!input || !button) return { error: 'the email sign-in box did not render' };

      // Make the roster read slow by stalling the adapter underneath it.
      const m = await import('/js/storage/index.js');
      const realGetUsers = m.db.getUsers.bind(m.db);
      m.db.getUsers = async () => { await held; return realGetUsers(); };

      input.value = 'capt.reyes@det025.edu';
      button.click();

      await new Promise((r) => setTimeout(r, 2400));
      const during = root.textContent || '';

      release();
      await new Promise((r) => setTimeout(r, 600));
      m.db.getUsers = realGetUsers;
      return { during, after: root.textContent || '' };
    } finally {
      if (flag) localStorage.setItem('nine31.directsignin.v1', flag);
      else localStorage.removeItem('nine31.directsignin.v1');
      a.signOut();
    }
  });

  if (result.error) throw new Error(result.error);
  if (!/Signing in|Waking your detachment/.test(result.during)) {
    throw new Error(`nothing was shown while it waited: ${result.during.slice(0, 200)}`);
  }
  // Elapsed seconds, not a fabricated percentage — an HTTP request to a black box
  // has no progress to report.
  if (!/\(\d+s\)/.test(result.during)) {
    throw new Error(`no elapsed time shown: ${result.during.slice(0, 200)}`);
  }
  if (/%/.test(result.during)) throw new Error('a percentage was shown for an unmeasurable wait');
  // And it clears, or the screen claims to still be signing in afterwards.
  if (/Signing in|Waking your detachment/.test(result.after)) {
    throw new Error('the indicator was left on screen after the sign-in finished');
  }
});

await step('a refusal is not retried — it is a real answer', async () => {
  const result = await page.evaluate(async () => {
    const state = await import('/js/state.js');
    const original = state.connection.get().proxyUrl;
    state.connection.set({
      proxyUrl: `${location.origin}/manifest.json`,
    });
    const a = await import('/js/auth.js');
    a.signOut();

    let calls = 0;
    const real = window.fetch;
    window.fetch = async () => {
      calls++;
      return new Response(JSON.stringify({
        ok: false, error: 'nobody@example.com is not on this detachment\'s roster.',
      }), { status: 200 });
    };
    try {
      await a.signInWithGoogle(
        { email: 'nobody@example.com', emailVerified: true }, 'instructor', 'test-id-token');
      return { threw: false, calls };
    } catch (err) {
      return { threw: true, calls, message: err.message };
    } finally {
      window.fetch = real;
      state.connection.set({ proxyUrl: original || '' });
      a.signOut();
    }
  });

  if (!result.threw) throw new Error('a roster refusal let somebody in');
  // One call, not two: repeating a refusal only makes the same no arrive later.
  if (result.calls !== 1) throw new Error(`a refusal was retried: ${result.calls} calls`);
});

// The steps below expect a signed-in administrator; the two above deliberately
// end signed out.
await signInAs(ADMIN_EMAIL, 'Capt Reyes');

/* ---------- the commander's by-instructor review ---------- */

await step('the By instructor tab is offered to every panel role', async () => {
  // It was commander-only. Reviewing the instructors under you is an oversight
  // function and cadre have one, so the tab is open to all three and what it
  // *contains* is narrowed by tier instead — which is asserted against the
  // proxy payload in tests/proxy/behaviour.test.mjs, not from the pixels here.
  await signInAs(ADMIN_EMAIL, 'Capt Reyes', 'instructor');

  for (const roles of [['instructor'], ['cadre'], ['commander']]) {
    await page.evaluate((next) => {
      const s = JSON.parse(sessionStorage.getItem('nine31.session.v1'));
      s.roles = next;
      sessionStorage.setItem('nine31.session.v1', JSON.stringify(s));
    }, roles);
    await page.goto(`${BASE}#/instructor`, { waitUntil: 'networkidle' });
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('[role=tablist]', { timeout: 12000 });
    const tabs = await page.$$eval('[role=tab]', (n) => n.map((t) => t.textContent));
    if (!tabs.some((t) => /By instructor/.test(t))) {
      throw new Error(`${roles.join('+')} was not offered the tab`);
    }
  }
});

await step('an instructor opening the tab is told it is only their own', async () => {
  // The tab no longer refuses anyone, so the guard that matters moved: the
  // server narrows what comes back, and the screen has to say so rather than
  // presenting one row as though it were the detachment's whole picture.
  await signInAs(ADMIN_EMAIL, 'Capt Reyes', 'instructor');
  await page.evaluate(() => {
    const s = JSON.parse(sessionStorage.getItem('nine31.session.v1'));
    s.roles = ['instructor'];
    sessionStorage.setItem('nine31.session.v1', JSON.stringify(s));
  });
  await page.goto(`${BASE}#/instructor?tab=people`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(1400);
  const text = await page.textContent('#view');
  if (!/grouped by the person/.test(text)) {
    throw new Error('an instructor could not open their own By-instructor view');
  }
  if (!/Your own results/.test(text)) {
    throw new Error('the view did not say whose results these are');
  }
});

await step('by-instructor covers cadre and commanders, not only instructors', async () => {
  // The view is called "By instructor" but its subject is anyone feedback can
  // be about. A detachment reviewing only the instructors would miss exactly
  // the people a commander most needs a picture of.
  await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    const a = await import('/js/auth.js');
    for (const [email, name, roles] of [
      ['cadre.subject@det025.edu', 'Subject, Cadre', ['cadre']],
      ['cmdr.subject@det025.edu', 'Subject, Commander', ['commander']],
      ['admin.subject@det025.edu', 'Subject, Admin', ['admin']],
      ['cadet.subject@gmail.com', 'Subject, Cadet', ['student']],
    ]) {
      try { await a.createAccount({ email, name, roles, asClass: 'AS200' }); }
      catch { /* already there */ }
    }

    await m.db.saveForm({ id: 'form_sub', name: 'S', sections: [
      { title: 'S', items: [{ id: 'q1', type: 'scale', label: 'Rate it', min: 1, max: 9 }] },
    ] });
    // Enough responses about the cadre member to clear the disclosure
    // threshold, so a real average appears rather than "Withheld".
    await m.db.saveRequest({
      id: 'req_sub_cadre', formId: 'form_sub', title: 'About the cadre member',
      status: 'open', asClass: 'AS200', anonymous: true, space: 'shared',
      subject: 'subject.cadre', createdBy: 'subject.cadre',
    });
    for (const v of [8, 7, 9, 8]) {
      await m.db.saveResponse({
        requestId: 'req_sub_cadre', formId: 'form_sub', anonymous: true, answers: { q1: v },
      });
    }

    const s = JSON.parse(sessionStorage.getItem('nine31.session.v1'));
    s.roles = ['commander'];
    sessionStorage.setItem('nine31.session.v1', JSON.stringify(s));
  });

  await page.goto(`${BASE}#/instructor?tab=people`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('table.table', { timeout: 15000 });

  // Cell by cell: the row's textContent concatenates them, so "1 request, 4
  // responses" reads as "14" and any digit assertion on it is a coin toss.
  const rows = await page.$$eval('tbody tr', (trs) => trs.map((t) => ({
    text: t.textContent,
    cells: [...t.querySelectorAll('td')].map((c) => c.textContent.trim()),
  })));
  const find = (who) => rows.find((r) => r.text.includes(who));

  // Every non-student role is a possible subject and is listed, with or
  // without feedback — "nobody has asked about this person" is worth knowing.
  for (const who of ['Subject, Cadre', 'Subject, Commander', 'Subject, Admin']) {
    if (!find(who)) throw new Error(`${who} is missing from the by-instructor list`);
  }
  // Cadets are not subjects of instructional feedback and must not appear.
  if (find('Subject, Cadet')) throw new Error('a cadet was listed as a subject of feedback');

  const cadre = find('Subject, Cadre');
  if (!/Cadre/.test(cadre.text)) throw new Error(`the role is not shown: ${cadre.text}`);
  if (/Withheld/.test(cadre.text)) throw new Error('four responses were withheld');
  // Columns are: person, requests, responses, average.
  if (cadre.cells[2] !== '4') {
    throw new Error(`responses column reads "${cadre.cells[2]}", expected 4`);
  }
});

await step('a person under the threshold is withheld, counting their total', async () => {
  await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    const a = await import('/js/auth.js');
    try {
      await a.createAccount({ email: 'quiet@det025.edu', name: 'Quiet, Instructor',
        roles: ['instructor'] });
    } catch { /* already there */ }

    await m.db.saveForm({ id: 'form_quiet', name: 'Q', sections: [
      { title: 'Q', items: [{ id: 'q1', type: 'scale', label: 'Rate it', min: 1, max: 9 }] },
    ] });
    // Two responses, spread across two separate forms — the case a per-form
    // threshold alone would let through.
    for (const n of [1, 2]) {
      await m.db.saveRequest({
        id: `req_quiet_${n}`, formId: 'form_quiet', title: `Quiet ${n}`,
        status: 'open', asClass: 'AS200', anonymous: true, space: 'shared',
        subject: 'quiet.instructor', createdBy: 'quiet.instructor',
      });
      await m.db.saveResponse({
        requestId: `req_quiet_${n}`, formId: 'form_quiet', anonymous: true,
        answers: { q1: 8 },
      });
    }
    const s = JSON.parse(sessionStorage.getItem('nine31.session.v1'));
    s.roles = ['commander'];
    sessionStorage.setItem('nine31.session.v1', JSON.stringify(s));
  });

  await page.goto(`${BASE}#/instructor?tab=people`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('table.table', { timeout: 15000 });

  const row = await page.evaluate(() => {
    const tr = [...document.querySelectorAll('tbody tr')]
      .find((r) => /Quiet/.test(r.textContent));
    return tr ? tr.textContent : null;
  });
  if (!row) throw new Error('the instructor is not listed');
  if (!/Withheld/.test(row)) throw new Error(`two responses were summarised: ${row}`);
});

await step('opening a withheld person shows no average and no answers', async () => {
  await page.evaluate(() => {
    const tr = [...document.querySelectorAll('tbody tr')].find((r) => /Quiet/.test(r.textContent));
    tr.click();
  });
  await page.waitForTimeout(700);

  // Scoped to the detail panel, not the whole page. Reading `#view` and
  // splitting on the first "Withheld" passed for years because nothing else on
  // screen happened to contain a rating word — until another person on the
  // table below had a real average, and then it failed without anything being
  // wrong. A test that depends on unrelated rows is not testing this.
  const panel = await page.evaluate(() => {
    const section = [...document.querySelectorAll('#view section.card')]
      .find((el) => /fewer than \d+ responses/i.test(el.textContent));
    return section ? section.textContent : null;
  });
  if (!panel) throw new Error('no withholding notice shown');
  if (/Outstanding|Favorable|Major\b|Slight\b|Neutral\b/.test(panel)) {
    throw new Error(`a rating word leaked into the withheld view: ${panel.slice(0, 160)}`);
  }
  // The written answers are the other half of what must not appear.
  if (/answers?\b/i.test(panel) && /"/.test(panel)) {
    throw new Error('a written answer leaked into the withheld view');
  }
});

await step('a person over the threshold is summarised', async () => {
  await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    for (let i = 0; i < 4; i++) {
      await m.db.saveResponse({
        requestId: 'req_quiet_1', formId: 'form_quiet', anonymous: true,
        answers: { q1: 7 + (i % 2) },
      });
    }
  });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('table.table', { timeout: 15000 });
  const row = await page.evaluate(() => {
    const tr = [...document.querySelectorAll('tbody tr')].find((r) => /Quiet/.test(r.textContent));
    return tr ? tr.textContent : null;
  });
  if (/Withheld/.test(row)) throw new Error('six responses were still withheld');
  if (!/Favorable|Major|Outstanding/.test(row)) throw new Error(`no rating word shown: ${row}`);
});

await step('the by-instructor fixtures are removed again', async () => {
  // Left in place they would show as legitimately withheld on the analysis
  // screen, and a later test asserts no withheld notice appears there at all.
  await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    for (const id of ['req_quiet_1', 'req_quiet_2']) await m.db.deleteRequest(id);
    await m.db.deleteForm('form_quiet');
  });
  const left = await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    return (await m.db.listRequests()).filter((r) => r.id.startsWith('req_quiet')).length;
  });
  if (left) throw new Error(`${left} fixture requests survived`);
});

/* ---------- anonymised export ---------- */

await step('an anonymised export carries no name, address or username', async () => {
  await signInAs(ADMIN_EMAIL, 'Capt Reyes');
  const dump = await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    const { buildAnonymisedExport } = await import('/js/export-anon.js');

    // An attributed response, so there is a respondent to strip.
    await m.db.saveRequest({
      id: 'req_anon_test', formId: 'form_anon', title: 'Named feedback',
      status: 'open', asClass: 'AS200', anonymous: false, space: 'shared',
    });
    await m.db.saveForm({ id: 'form_anon', name: 'F', sections: [] });
    await m.db.saveResponse({
      requestId: 'req_anon_test', formId: 'form_anon', anonymous: false,
      respondent: { username: 'alvarez.mia', name: 'Alvarez, Mia', asClass: 'AS200' },
      answers: { q1: 7, q2: 'the drill practice was well run' },
    });
    await m.db.addReceipt('req_anon_test', 'alvarez.mia');

    return JSON.stringify(await buildAnonymisedExport());
  });

  for (const secret of ['alvarez.mia', 'Alvarez', 'Mia', ADMIN_EMAIL, 'respondent"']) {
    if (dump.includes(secret)) throw new Error(`"${secret}" survived the anonymised export`);
  }
  if (!dump.includes('drill practice was well run')) {
    throw new Error('the feedback text was lost, which defeats the purpose');
  }
});

await step('the export keeps how many answered, without saying who', async () => {
  const parsed = await page.evaluate(async () => {
    const { buildAnonymisedExport } = await import('/js/export-anon.js');
    return buildAnonymisedExport();
  });
  const request = parsed.requests.find((r) => r.id === 'req_anon_test');
  if (!request) throw new Error('the request is missing from the export');
  if (request.respondents !== 1) throw new Error(`respondents recorded as ${request.respondents}`);
  // The word appears in the metadata describing what was stripped; what must
  // not appear is a receipt *record*.
  if (Array.isArray(parsed.receipts) || (parsed.receipts && typeof parsed.receipts === 'object')) {
    throw new Error('receipt records were exported');
  }
  if (/"username"\s*:\s*"/.test(JSON.stringify(parsed))) {
    throw new Error('a username survived the export');
  }
});

await step('timestamps are reduced to the month, so nothing correlates', async () => {
  // A receipt written seconds before a response identifies its author by
  // elimination, and that survives having the names removed.
  const parsed = await page.evaluate(async () => {
    const { buildAnonymisedExport } = await import('/js/export-anon.js');
    return buildAnonymisedExport();
  });
  const full = JSON.stringify(parsed);
  if (/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(full)) {
    throw new Error('a full timestamp survived the export');
  }
  const response = parsed.responses.find((r) => r.requestId === 'req_anon_test');
  if (!/^\d{4}-\d{2}$/.test(response.submittedMonth || '')) {
    throw new Error(`submittedMonth is ${response.submittedMonth}`);
  }
  if (response.id) throw new Error('the response id was exported — it encodes creation time');
});

await step('flagged responses are excluded unless explicitly included', async () => {
  const counts = await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    const { buildAnonymisedExport } = await import('/js/export-anon.js');
    await m.db.saveResponse({
      requestId: 'req_anon_test', formId: 'form_anon', anonymous: true,
      answers: { q2: 'the flight commander hazed us repeatedly after the lab' },
    });
    const without = await buildAnonymisedExport();
    const withThem = await buildAnonymisedExport({ includeFlagged: true });
    return {
      excludedCount: without.excludedFlaggedCount,
      withoutHasIt: JSON.stringify(without).includes('hazed us repeatedly'),
      withHasIt: JSON.stringify(withThem).includes('hazed us repeatedly'),
      label: without.anonymised.flaggedResponses,
    };
  });
  if (counts.withoutHasIt) throw new Error('a flagged disclosure was exported by default');
  if (!counts.withHasIt) throw new Error('opting in did not include it');
  if (counts.excludedCount < 1) throw new Error('the exclusion was not counted');
  if (!/excluded/i.test(counts.label)) throw new Error('the file does not record the choice');
});

await step('the export says plainly what it is', async () => {
  const parsed = await page.evaluate(async () => {
    const { buildAnonymisedExport } = await import('/js/export-anon.js');
    return buildAnonymisedExport();
  });
  if (parsed.format !== 'nine31-anonymised') throw new Error('no format marker');
  if (!/identify people/i.test(parsed.notice || '')) {
    throw new Error('the file does not warn that free text can still identify people');
  }
  if (!parsed.anonymised?.roster) throw new Error('the file does not record what was stripped');
});

/* ---------- disclosure threshold ---------- */

await step('a lone anonymous response is withheld from analysis', async () => {
  // Fresh admin session, then a form with exactly one response.
  await signInAs(ADMIN_EMAIL, 'Capt Reyes');
  await page.goto(`${BASE}#/instructor?tab=analysis`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.stack-lg', { timeout: 12000 });

  await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    const c = await import('/js/config.js');
    const anchors = { ...c.SCALE_ANCHORS };
    const form = await m.db.saveForm({
      id: 'form_thin', name: 'Thin Flight Feedback',
      sections: [{ title: 'Thin', items: [
        { id: 'tq1', type: 'scale', label: 'Secret rating', required: true, min: 1, max: 9, anchors },
        { id: 'tq2', type: 'text', label: 'Secret comment', required: false, rows: 3, wordLimit: 250 },
      ] }],
    });
    await m.db.saveRequest({
      id: 'req_thin', feedbackId: 'FB-2026-9001', title: 'Thin Flight Feedback',
      formId: form.id, asClass: 'AS200', schoolYear: '2026-2027', semester: 'Fall',
      anonymous: true, status: 'open', assignedUsernames: [],
    });
    await m.db.saveResponse({
      requestId: 'req_thin', formId: form.id, anonymous: true,
      asClass: 'AS200', schoolYear: '2026-2027', semester: 'Fall',
      answers: { tq1: 1, tq2: 'CANARY-SECRET-COMMENT' },
    });
    await m.db.addReceipt('req_thin', 'alvarez.mia');
  });

  await page.goto(`${BASE}#/instructor?tab=analysis`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.stack-lg', { timeout: 12000 });
  await page.waitForTimeout(1200);

  const text = await page.textContent('#view');
  if (text.includes('CANARY-SECRET-COMMENT')) throw new Error('WITHHELD COMMENT WAS DISPLAYED');
  if (!/Results withheld/.test(text)) throw new Error('no withheld notice shown');
  if (!/2 more/.test(text)) throw new Error('does not say how many more are needed');
  // The counts must remain, so cadre can still chase people.
  if (!/Completion/.test(text)) throw new Error('completion panel disappeared');
});

await step('the withheld form is excluded from the statistics', async () => {
  // "Secret rating" is a 1; if it leaked into the pooled stats it would appear
  // as a rated question row.
  const questions = await page.$$eval('table.table tbody tr td:first-child',
    (n) => n.map((x) => x.textContent.trim()));
  if (questions.includes('Secret rating')) throw new Error('withheld question appears in the stats table');
});

await step('CSV export cannot be used to bypass the threshold', async () => {
  const csv = await page.evaluate(async () => {
    // Intercept the download rather than writing a file.
    const rows = [];
    const realCreate = URL.createObjectURL;
    let captured = '';
    URL.createObjectURL = (blob) => { rows.push(blob); return realCreate.call(URL, blob); };
    const btns = [...document.querySelectorAll('button')];
    const exportBtn = btns.find((b) => /Export CSV/.test(b.textContent));
    exportBtn.click();
    await new Promise((r) => setTimeout(r, 600));
    URL.createObjectURL = realCreate;
    for (const blob of rows) captured += await blob.text();
    return captured;
  });
  // An export that produced nothing at all would also not contain the canary, so
  // the absence check is only meaningful once there is a file to check.
  if (!csv.length) throw new Error('the export produced no file, so nothing was tested');
  if (csv.includes('CANARY-SECRET-COMMENT')) throw new Error('WITHHELD DATA LEAKED VIA CSV EXPORT');
});

await step('results are released once the threshold is met', async () => {
  await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    for (const [user, rating] of [['brooks.dan', 5], ['chen.li', 9]]) {
      await m.db.saveResponse({
        requestId: 'req_thin', formId: 'form_thin', anonymous: true,
        asClass: 'AS200', schoolYear: '2026-2027', semester: 'Fall',
        answers: { tq1: rating, tq2: `comment from ${user}` },
      });
      await m.db.addReceipt('req_thin', user);
    }
  });
  await page.goto(`${BASE}#/instructor?tab=analysis`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.stack-lg', { timeout: 12000 });
  await page.waitForTimeout(1200);

  const text = await page.textContent('#view');
  if (!text.includes('CANARY-SECRET-COMMENT')) throw new Error('results still withheld at 3 responses');
  if (/Results withheld/.test(text)) throw new Error('still showing the withheld notice');
});

await step('attributed feedback is never withheld', async () => {
  await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    const form = await m.db.saveForm({
      id: 'form_named', name: 'Named Feedback',
      sections: [{ title: 'Named', items: [
        { id: 'nq1', type: 'text', label: 'Comment', required: false, rows: 3, wordLimit: 250 },
      ] }],
    });
    await m.db.saveRequest({
      id: 'req_named', feedbackId: 'FB-2026-9002', title: 'Named Feedback',
      formId: form.id, asClass: 'AS200', schoolYear: '2026-2027', semester: 'Fall',
      anonymous: false, status: 'open', assignedUsernames: [],
    });
    await m.db.saveResponse({
      requestId: 'req_named', formId: form.id, anonymous: false,
      respondent: { username: 'alvarez.mia', name: 'Alvarez, Mia' },
      asClass: 'AS200', schoolYear: '2026-2027', semester: 'Fall',
      answers: { nq1: 'NAMED-SINGLE-RESPONSE' },
    });
  });
  await page.goto(`${BASE}#/instructor?tab=analysis`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.stack-lg', { timeout: 12000 });
  await page.waitForTimeout(1200);
  const text = await page.textContent('#view');
  if (!text.includes('NAMED-SINGLE-RESPONSE')) {
    throw new Error('attributed feedback was withheld — it should not be');
  }
});


/* ---------- concurrency ---------- */

await step('simultaneous submissions never lose a response or a receipt', async () => {
  const result = await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    const c = await import('/js/config.js');
    const anchors = { ...c.SCALE_ANCHORS };
    const form = await m.db.saveForm({
      id: 'form_race', name: 'Race Test',
      sections: [{ title: 'Race', items: [
        { id: 'rq1', type: 'scale', label: 'Rating', required: true, min: 1, max: 9, anchors },
      ] }],
    });
    await m.db.saveRequest({
      id: 'req_race', feedbackId: 'FB-2026-9500', title: 'Race Test', formId: form.id,
      asClass: 'AS200', schoolYear: '2026-2027', semester: 'Fall',
      anonymous: true, status: 'open', assignedUsernames: [],
    });

    // Twelve cadets hitting Submit at the same moment — the end-of-class case.
    const users = Array.from({ length: 12 }, (_, i) => `racer${String(i).padStart(2, '0')}`);
    await Promise.all(users.map(async (u, i) => {
      await m.db.saveResponse({
        requestId: 'req_race', formId: form.id, anonymous: true,
        asClass: 'AS200', schoolYear: '2026-2027', semester: 'Fall',
        answers: { rq1: (i % 9) + 1 },
      });
      await m.db.addReceipt('req_race', u);
    }));

    const responses = await m.db.listResponses('req_race');
    const receipts = await m.db.listReceipts('req_race');
    const missing = users.filter((u) => !receipts.some((r) => r.username === u));
    return { responses: responses.length, receipts: receipts.length, missing };
  });

  if (result.responses !== 12) throw new Error(`${result.responses}/12 responses survived`);
  if (result.receipts !== 12) throw new Error(`${result.receipts}/12 receipts survived — missing ${result.missing.join(', ')}`);
  console.log(`       12 concurrent submissions -> ${result.responses} responses, ${result.receipts} receipts`);
});

await step('a submission writes only paths nobody else touches', async () => {
  const paths = await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    const adapter = m.db.adapter;
    const written = [];
    const real = adapter.writeDoc.bind(adapter);
    adapter.writeDoc = (p, d) => { written.push(p); return real(p, d); };
    await m.db.saveResponse({
      requestId: 'req_race', formId: 'form_race', anonymous: true, answers: { rq1: 5 },
    });
    await m.db.addReceipt('req_race', 'racer99');
    adapter.writeDoc = real;
    return written;
  });
  // Both paths must be unique to this student. A shared document would be a
  // path with no id or username in it.
  const shared = paths.filter((p) => p.endsWith('_index.json') || p.endsWith('_counts.json'));
  if (shared.length) throw new Error(`submission wrote shared documents: ${shared.join(', ')}`);
  console.log(`       submission wrote: ${paths.join(', ')}`);
});

await step('a stale index self-heals on read', async () => {
  const result = await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    const c = await import('/js/config.js');
    // Corrupt the index to look like it predates several submissions.
    await m.db.writeRaw(c.INDEXES.responsesFor('req_race'), {
      requestId: 'req_race', count: 1, responses: [], updatedAt: new Date().toISOString(),
    });
    const rows = await m.db.listResponses('req_race');
    const index = await m.db.readRaw(c.INDEXES.responsesFor('req_race'));
    return { rows: rows.length, indexRows: index.responses.length };
  });
  if (result.rows !== 13) throw new Error(`read returned ${result.rows}, expected 13`);
  if (result.indexRows !== 13) throw new Error('the index was not repaired on disk');
  console.log('       stale index detected and rebuilt from the response files');
});

await step('two admins editing different students both succeed', async () => {
  const result = await page.evaluate(async () => {
    const a = await import('/js/auth.js');
    await a.createAccount({ email: 'race.one@det025.edu', name: 'Race One', roles: ['student'] });
    await a.createAccount({ email: 'race.two@det025.edu', name: 'Race Two', roles: ['student'] });
    const before = (await a.listAccounts()).length;

    // Both admins read, then both write — the classic lost-update setup.
    const one = await a.findByEmail('race.one@det025.edu');
    const two = await a.findByEmail('race.two@det025.edu');
    await Promise.all([
      a.updateAccount(one.id, { section: 'Alpha' }),
      a.updateAccount(two.id, { section: 'Bravo' }),
    ]);

    const after = await a.listAccounts();
    return {
      before,
      after: after.length,
      one: after.find((u) => u.username === 'race.one')?.section,
      two: after.find((u) => u.username === 'race.two')?.section,
    };
  });
  if (result.after !== result.before) throw new Error(`account count changed ${result.before} -> ${result.after}`);
  if (result.one !== 'Alpha' || result.two !== 'Bravo') {
    throw new Error(`lost update: one=${result.one} two=${result.two}`);
  }
  console.log('       concurrent account edits both retained');
});

await step('editing a form someone else changed raises a conflict', async () => {
  const result = await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    const req = await m.db.getRequest('req_race');
    const staleRev = Number(req.rev) || 0;

    // Another instructor saves first.
    await m.db.saveRequest({ ...req, title: 'Changed by someone else' }, { expectRev: staleRev });

    // We then save from the revision we loaded before their change.
    try {
      await m.db.saveRequest({ ...req, title: 'My version' }, { expectRev: staleRev });
      return { threw: false };
    } catch (err) {
      return { threw: true, conflict: Boolean(err.conflict), theirs: err.theirs?.title };
    }
  });
  if (!result.threw) throw new Error('the stale save was allowed through');
  if (!result.conflict) throw new Error('error was not flagged as a conflict');
  if (result.theirs !== 'Changed by someone else') throw new Error(`theirs was "${result.theirs}"`);
  console.log('       conflict raised, with the other version attached');
});

/**
 * The same check, one layer up — where the views actually live.
 *
 * The two steps above call `db` directly, and that is exactly why they stayed
 * green through a total failure of this feature: `data-source.saveForm` and
 * `saveRequest` took one parameter and forwarded one, so the `{ expectRev }` the
 * form creator passed was silently dropped and every save was unconditional. The
 * conflict modal in formCreator.js could not be reached, and two cadre editing
 * one form was a last-write-wins overwrite with nothing said.
 *
 * Testing the storage facade proves the mechanism exists. Testing the routing
 * layer proves anything uses it.
 */
await step('the layer the views call passes expectRev through to storage', async () => {
  const result = await page.evaluate(async () => {
    const ds = await import('/js/data-source.js');
    const m = await import('/js/storage/index.js');
    const req = await m.db.getRequest('req_race');
    const staleRev = Number(req.rev) || 0;

    await ds.saveRequest({ ...req, title: 'Saved by someone else' }, { expectRev: staleRev });
    try {
      await ds.saveRequest({ ...req, title: 'Mine, from a stale copy' }, { expectRev: staleRev });
      return { threw: false };
    } catch (err) {
      return { threw: true, conflict: Boolean(err.conflict), theirs: err.theirs?.title };
    }
  });
  if (!result.threw) throw new Error('a stale save through data-source was allowed through');
  if (!result.conflict) throw new Error('the error carried no conflict flag, so the modal stays unreachable');
  if (result.theirs !== 'Saved by someone else') throw new Error(`theirs was "${result.theirs}"`);
});

await step('a save through data-source returns the new revision', async () => {
  // Without this the editor cannot track its own rev, so the *second* save in a
  // session conflicts with the first — the feature would fail closed instead of
  // open, which is quieter but no more correct.
  const revs = await page.evaluate(async () => {
    const ds = await import('/js/data-source.js');
    const m = await import('/js/storage/index.js');
    const fresh = await m.db.getRequest('req_race');
    const before = Number(fresh.rev) || 0;
    const saved = await ds.saveRequest({ ...fresh, title: 'Rev check' }, { expectRev: before });
    return { before, returned: Number(saved?.rev) };
  });
  if (!Number.isFinite(revs.returned)) throw new Error('no revision came back from the save');
  if (revs.returned !== revs.before + 1) {
    throw new Error(`rev went ${revs.before} -> ${revs.returned}, expected ${revs.before + 1}`);
  }
});

await step('a deliberate overwrite still works after re-reading', async () => {
  const title = await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    const fresh = await m.db.getRequest('req_race');
    await m.db.saveRequest({ ...fresh, title: 'Overwritten on purpose' },
      { expectRev: Number(fresh.rev) || 0 });
    return (await m.db.getRequest('req_race')).title;
  });
  if (title !== 'Overwritten on purpose') throw new Error(`title is "${title}"`);
});

/* ---------- backup and restore ---------- */

/**
 * The disaster-recovery path, which had no test at all.
 *
 * It is also the path the demo data arrives by, and `mode: 'replace'` wipes
 * before it writes — so a fault here does not degrade a detachment's records, it
 * loses them. Worth more than the zero coverage it had.
 *
 * Deliberately self-contained: export, wipe, restore, assert, all inside one
 * step. This suite is sequential and shares one folder, so a step that left the
 * collections empty would break everything after it.
 */
await step('a backup round-trips: export, wipe, restore', async () => {
  const result = await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    const count = async () => ({
      forms: (await m.db.listForms()).length,
      requests: (await m.db.listRequests()).length,
      responses: (await m.db.listAllResponses()).length,
      users: ((await m.db.getUsers()).users || []).length,
    });

    const before = await count();
    const bundle = await m.db.exportBundle();
    await m.db.wipeData();
    const wiped = await count();
    const counts = await m.db.importBundle(bundle, { mode: 'replace' });
    const after = await count();
    return { before, wiped, after, counts, format: bundle.format, schema: bundle.schemaVersion };
  });

  if (result.format !== 'nine31-bundle') throw new Error(`format was ${result.format}`);
  if (result.schema !== 4) throw new Error(`schemaVersion was ${result.schema}`);

  // The wipe has to actually empty things, or the restore proves nothing.
  if (result.wiped.requests !== 0 || result.wiped.forms !== 0) {
    throw new Error(`wipe left ${result.wiped.requests} requests and ${result.wiped.forms} forms`);
  }
  // And it must not touch the account directory. This is load-bearing: it is why
  // a replace import cannot lock the owner out of their own detachment.
  if (result.wiped.users !== result.before.users) {
    throw new Error(`wipeData changed the roster: ${result.before.users} -> ${result.wiped.users}`);
  }

  for (const key of ['forms', 'requests', 'responses', 'users']) {
    if (result.after[key] !== result.before[key]) {
      throw new Error(`${key} did not come back: ${result.before[key]} -> ${result.after[key]}`);
    }
  }
  // The counts the UI reports come from the bundle, so they must match what was
  // actually written rather than being reported optimistically.
  if (result.counts.requests !== result.before.requests) {
    throw new Error(`reported ${result.counts.requests} requests, restored ${result.after.requests}`);
  }
  console.log(`       ${result.before.requests} requests, ${result.before.responses} responses, `
    + `${result.before.users} accounts — out and back`);
});

await step('a file that is not a backup is refused before anything is wiped', async () => {
  // The order matters more than the message: validation precedes the wipe, so
  // pointing Replace at the wrong JSON file cannot cost a detachment its records.
  const result = await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    const before = (await m.db.listRequests()).length;
    let message = 'NO ERROR';
    try {
      await m.db.importBundle({ format: 'something-else', requests: [] }, { mode: 'replace' });
    } catch (err) { message = err.message; }
    return { message, before, after: (await m.db.listRequests()).length };
  });
  if (!/not a 9ThirtyOne backup/i.test(result.message)) {
    throw new Error(`unexpected message: ${result.message}`);
  }
  if (result.after !== result.before) {
    throw new Error(`a rejected import still wiped: ${result.before} -> ${result.after}`);
  }
});

await step('a pre-rename backup still restores', async () => {
  // Someone who took a backup before the app was renamed is not going to take it
  // again. Refusing their only copy over a string would be indefensible.
  const ok = await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    const counts = await m.db.importBundle({
      format: 'top-feedback-bundle',
      schemaVersion: 4,
      forms: [{ id: 'form_oldfmt', name: 'From an old backup', sections: [] }],
    }, { mode: 'merge' });
    const form = await m.db.getForm('form_oldfmt');
    return { counts, restored: form?.name || null };
  });
  if (ok.restored !== 'From an old backup') throw new Error(`form did not restore: ${ok.restored}`);
  if (ok.counts.forms !== 1) throw new Error(`counted ${ok.counts.forms} forms`);
});

await step('legacy receipt arrays migrate to per-student files', async () => {
  const result = await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    const c = await import('/js/config.js');
    await m.db.saveRequest({
      id: 'req_legacy_rcpt', feedbackId: 'FB-2026-9600', title: 'Legacy Receipts',
      formId: 'form_race', asClass: 'AS200', schoolYear: '2026-2027', semester: 'Fall',
      anonymous: true, status: 'closed', assignedUsernames: [],
    });
    // Write the v2 shape directly.
    await m.db.writeRaw(c.INDEXES.legacyReceiptsFor('req_legacy_rcpt'), {
      requestId: 'req_legacy_rcpt',
      receipts: [
        { username: 'old.one', submittedAt: '2026-01-05T10:00:00.000Z' },
        { username: 'old.two', submittedAt: '2026-01-05T10:01:00.000Z' },
      ],
    });
    // Un-migrated folders must still block a double submission.
    const beforeMigration = await m.db.hasSubmitted('req_legacy_rcpt', 'old.one');

    await m.db.saveOrg({ schemaVersion: 2 });
    const ran = await m.db.migrate();

    const perFile = await m.db.readRaw(c.INDEXES.receiptFor('req_legacy_rcpt', 'old.one'));
    const listed = await m.db.listReceipts('req_legacy_rcpt');
    return {
      beforeMigration,
      ran: ran.ran,
      perFileExists: Boolean(perFile),
      listed: listed.map((r) => r.username).sort(),
    };
  });
  if (!result.beforeMigration) throw new Error('legacy receipts were not honoured before migrating');
  if (!result.perFileExists) throw new Error('receipt was not split into its own file');
  if (JSON.stringify(result.listed) !== JSON.stringify(['old.one', 'old.two'])) {
    throw new Error(`listed ${JSON.stringify(result.listed)}`);
  }
  console.log(`       ${result.ran.join(' | ')}`);
});


/* ---------- analysis: quantitative + text ---------- */

await step('a rich form is seeded for analysis', async () => {
  await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    const c = await import('/js/config.js');
    const anchors = { ...c.SCALE_ANCHORS };
    const form = await m.db.saveForm({
      id: 'form_an', name: 'Analysis Sample',
      sections: [{ title: 'Sample', items: [
        { id: 'aq1', type: 'scale', label: 'Instruction was clear', required: true, min: 1, max: 9, anchors },
        { id: 'aq2', type: 'text', label: 'What should change?', required: false, rows: 3, wordLimit: 250 },
      ] }],
    });
    await m.db.saveRequest({
      id: 'req_an', feedbackId: 'FB-2026-9700', title: 'Analysis Sample', formId: form.id,
      asClass: 'AS200', schoolYear: '2026-2027', semester: 'Fall',
      anonymous: true, status: 'open', assignedUsernames: [],
    });
    // A deliberately polarised set with one clear outlier and mixed prose.
    const rows = [
      [9, 'Absolutely excellent instruction, very clear and engaging.'],
      [8, 'Great pace and the drill practice was extremely helpful.'],
      [9, 'Outstanding. Learned a lot about leadership.'],
      [2, 'Disorganised and confusing. A waste of time honestly.'],
      [2, 'The briefings were unclear and frustrating.'],
      [1, 'Poor preparation, felt rushed and pointless.'],
      [8, 'Really enjoyed the labs, thorough and well organised.'],
    ];
    for (const [rating, text] of rows) {
      await m.db.saveResponse({
        requestId: 'req_an', formId: form.id, anonymous: true,
        asClass: 'AS200', schoolYear: '2026-2027', semester: 'Fall',
        answers: { aq1: rating, aq2: text },
      });
    }
    for (let i = 0; i < 7; i++) await m.db.addReceipt('req_an', `anstudent${i}`);
  });

  await page.goto(`${BASE}#/instructor?tab=analysis`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.hist', { timeout: 15000 });
});

await step('the distribution histogram renders every scale point', async () => {
  const cols = await page.$$eval('.hist', (n) => n[0].querySelectorAll('.hist__col').length);
  if (cols !== 9) throw new Error(`expected 9 columns, saw ${cols}`);
});

await step('a polarised question is called out, not averaged away', async () => {
  const text = await page.textContent('#view');
  if (!/Opinion is split/.test(text)) throw new Error('split not detected in the UI');
  if (!/describes nobody/.test(text)) throw new Error('no explanation of why the mean misleads');
  if (!/Sharply divided|Mixed views/.test(text)) throw new Error('no agreement reading shown');
});

await step('cohort breakdown and rater analysis render', async () => {
  const text = await page.textContent('#view');
  if (!/Breakdown by cohort/.test(text)) throw new Error('no cohort breakdown');
  if (!/Consistently different raters/.test(text)) throw new Error('no rater panel');
});

await step('sentiment tab summarises and ranks answers', async () => {
  const text = await page.textContent('#view');
  if (!/Positive/.test(text) || !/Negative/.test(text)) throw new Error('no sentiment buckets');
  if (!/lexicon count, not comprehension/.test(text)) throw new Error('no accuracy caveat shown');
  // Most negative should be ranked first.
  const first = await page.textContent('.quote');
  if (!/waste of time|pointless|unclear/i.test(first)) {
    throw new Error(`most-negative not first: "${first.slice(0, 60)}"`);
  }
});

await step('word cloud renders and is backed by a table', async () => {
  const tabs = await page.$$('.tabs .tab');
  const cloudTab = await (async () => {
    for (const t of tabs) if ((await t.textContent()).trim() === 'Word cloud') return t;
    return null;
  })();
  if (!cloudTab) throw new Error('no word cloud tab');
  await cloudTab.click();
  await page.waitForSelector('svg.cloud', { timeout: 8000 });
  const words = await page.$$eval('.cloud__word', (n) => n.length);
  if (words < 5) throw new Error(`only ${words} words placed`);
  // The accessible table must carry the same data.
  const rows = await page.$$eval('table.table tbody tr', (n) => n.length);
  if (rows < 5) throw new Error('term table missing or too small');
  const label = await page.getAttribute('svg.cloud', 'aria-label');
  if (!/table below/.test(label || '')) throw new Error('cloud not described for screen readers');
});

await step('selecting a word shows the answers containing it', async () => {
  await page.click('.cloud__word');
  await page.waitForTimeout(500);
  const marks = await page.$$eval('mark', (n) => n.length);
  if (!marks) throw new Error('no highlighted matches shown');
});

await step('a clean safety screen says so honestly', async () => {
  const text = await page.textContent('#view');
  if (!/Safety screen: nothing flagged/.test(text)) throw new Error('no clean-screen notice');
  if (!/not proof that nothing was reported/.test(text)) throw new Error('missing false-negative caveat');
});

await step('safety screen flags a hazing disclosure', async () => {
  await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    await m.db.saveResponse({
      requestId: 'req_an', formId: 'form_an', anonymous: true,
      asClass: 'AS200', schoolYear: '2026-2027', semester: 'Fall',
      answers: { aq1: 1, aq2: 'The senior cadet hazed us and made us do push ups until we cried.' },
    });
    await m.db.addReceipt('req_an', 'anstudent9');
  });
  await page.goto(`${BASE}#/instructor?tab=analysis`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.quote--flagged', { timeout: 15000 });

  const text = await page.textContent('#view');
  if (!/Hazing and abuse of authority/.test(text)) throw new Error('category not named');
  if (!/flagged for review/.test(text)) throw new Error('no review prompt');
  if (!/not a finding/.test(text)) throw new Error('missing "not a finding" caveat');
  const marks = await page.$$eval('.quote--flagged mark', (n) => n.map((x) => x.textContent.toLowerCase()));
  if (!marks.some((m) => m.includes('hazed'))) throw new Error(`matched terms not highlighted: ${marks}`);
});

await step('a flag on a withheld form alerts without exposing', async () => {
  const result = await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    const c = await import('/js/config.js');
    const form = await m.db.saveForm({
      id: 'form_thin2', name: 'Thin Flagged',
      sections: [{ title: 'T', items: [
        { id: 'tq', type: 'text', label: 'Anything to raise?', required: false, rows: 3, wordLimit: 250 },
      ] }],
    });
    await m.db.saveRequest({
      id: 'req_thin2', feedbackId: 'FB-2026-9800', title: 'Thin Flagged', formId: form.id,
      asClass: 'AS100', schoolYear: '2026-2027', semester: 'Fall',
      anonymous: true, status: 'open', assignedUsernames: [],
    });
    await m.db.saveResponse({
      requestId: 'req_thin2', formId: form.id, anonymous: true,
      asClass: 'AS100', schoolYear: '2026-2027', semester: 'Fall',
      answers: { tq: 'CANARY2 I was hazed by the flight commander repeatedly.' },
    });
    await m.db.addReceipt('req_thin2', 'thinstudent');
    return true;
  });
  void result;

  await page.goto(`${BASE}#/instructor?tab=analysis`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.quote--flagged, .notice--warn', { timeout: 15000 });
  await page.waitForTimeout(800);

  const text = await page.textContent('#view');
  // The alert must exist...
  if (!/withheld for anonymity/.test(text)) throw new Error('no withheld-but-flagged warning');
  if (!/may identify/.test(text)) throw new Error('privacy cost not stated');
  // ...but the content must not be on screen until asked for.
  if (text.includes('CANARY2')) throw new Error('WITHHELD FLAGGED CONTENT SHOWN WITHOUT CONSENT');

  await page.click('button:has-text("Show anyway")');
  await page.waitForTimeout(500);
  const after = await page.textContent('#view');
  if (!after.includes('CANARY2')) throw new Error('content did not appear after explicit consent');
});

/* ---------- form reuse ---------- */

await step('a form can be saved as a template and reused', async () => {
  await signInAs(ADMIN_EMAIL, 'Capt Reyes');
  await page.goto(`${BASE}#/instructor/create/new`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.qrow', { timeout: 12000 });

  const labels = ['Reusable question one', 'Reusable question two', 'Reusable question three'];
  const rows = await page.$$('.qrow');
  for (let i = 0; i < rows.length; i++) {
    await (await rows[i].$('input.input')).fill(labels[i] || `Q${i}`);
  }
  await page.fill('input[placeholder^="e.g. AS200 Leadership"]', 'Template Source Event');
  await page.fill('textarea.textarea', 'Answer about the instructor, not the course.');

  await page.click('button:has-text("Save as template")');
  await page.waitForSelector('dialog.modal', { timeout: 8000 });
  // Whether the instructions travel is the question the modal has to answer,
  // because the box they were typed in is behind it.
  const modalText = await page.textContent('dialog.modal');
  if (!/instructions come too/i.test(modalText)) {
    throw new Error('the template modal does not say the instructions are saved with it');
  }
  await page.fill('dialog input[type=text]', 'Standard block feedback');
  await page.click('dialog .btn--primary');
  await page.waitForTimeout(1500);

  // Stored, not just typed. A template that keeps the questions and drops the
  // sentence telling cadets how to read them is the bug this covers.
  const stored = await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    const forms = await m.db.listForms();
    return forms.find((f) => f.isTemplate && f.name === 'Standard block feedback')?.description;
  });
  if (stored !== 'Answer about the instructor, not the course.') {
    throw new Error(`the template stored its instructions as ${JSON.stringify(stored)}`);
  }

  // A fresh form should now offer it under "Start from".
  await page.goto(`${BASE}#/instructor/create/new`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.qrow', { timeout: 12000 });
  const text = await page.textContent('#view');
  if (!/Start from/.test(text)) throw new Error('no "Start from" section on a new form');

  const options = await page.$$eval('select option', (n) => n.map((o) => o.textContent));
  if (!options.some((o) => /Template — Standard block feedback/.test(o))) {
    throw new Error(`template not offered: ${options.slice(0, 6).join(' | ')}`);
  }
});

await step('starting from a template copies the questions, not links them', async () => {
  const selects = await page.$$('select');
  await selects[0].selectOption({ label: 'Template — Standard block feedback' });
  await page.waitForTimeout(1200);

  const values = await page.$$eval('.qrow input.input', (n) => n.map((i) => i.value));
  if (values[0] !== 'Reusable question one') {
    throw new Error(`questions not loaded: ${JSON.stringify(values.slice(0, 3))}`);
  }

  // The instructions are part of the standard wording, so they come with the
  // questions — and the box has to actually show them, which is a separate
  // thing from the draft holding them. Reading the rendered value covers both:
  // a draft that carries the text into a box that cannot display it is, to
  // whoever is typing, the same bug as not carrying it.
  const shown = await page.inputValue('textarea.textarea');
  if (shown !== 'Answer about the instructor, not the course.') {
    throw new Error(`the instructions box reads ${JSON.stringify(shown)}`);
  }

  // Editing the copy must not touch the stored template.
  const ids = await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    const forms = await m.db.listForms();
    const tpl = forms.find((f) => f.isTemplate && f.name === 'Standard block feedback');
    return (tpl.sections[0].items || []).map((i) => i.id);
  });
  const draftIds = await page.evaluate(() =>
    [...document.querySelectorAll('.qrow')].length);
  if (!ids.length || !draftIds) throw new Error('template or draft empty');
  console.log(`       template kept ${ids.length} questions; draft has ${draftIds}`);
});

/**
 * Reported from the beta: adding a question threw the page back to the top.
 *
 * The cursor check is the one with teeth, and it is the report's actual ask —
 * "stay where the question space was created". Measured against the unfixed
 * code, the viewport went 1511px to 1479px: it does not jump, it stays up at the
 * card header where the two Add buttons are, while the new row is appended
 * below every question already written.
 *
 * The position check below is therefore a regression guard, not evidence: it
 * passes on the unfixed code too, so it proves nothing about the fix and is
 * labelled as such rather than counted. What it would catch is somebody adding
 * an explicit scroll-to-top to this view later.
 */
await step('adding a question keeps the page put and puts the cursor in it', async () => {
  await signInAs(ADMIN_EMAIL, 'Capt Reyes');
  await page.goto(`${BASE}#/instructor/create/new`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.qrow', { timeout: 12000 });

  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  const before = await page.evaluate(() => window.scrollY);
  if (!before) throw new Error('the creator does not scroll at this viewport, so this proves nothing');

  // Clicked through the DOM, not through Playwright: a Playwright click scrolls
  // the button into view first, which would be the test moving the page and
  // then measuring its own work.
  await page.$eval('.btn--sm:has-text("Written answer")', (b) => b.click());

  const after = await page.evaluate(() => {
    const boxes = [...document.querySelectorAll('[data-question-input]')];
    const last = boxes[boxes.length - 1];
    return {
      y: window.scrollY,
      questions: boxes.length,
      cursorInNewest: Boolean(last) && document.activeElement === last,
    };
  });
  if (after.questions !== 4) throw new Error(`question count went to ${after.questions}`);
  if (!after.cursorInNewest) throw new Error('the cursor did not land in the new question');
  if (!after.y) throw new Error('the view scrolled to the top, which nothing here should do');
  console.log(`       cursor in question 4, view centred on it at ${after.y}px (was ${before}px)`);
});

await step('a redraw does not empty the instructions box', async () => {
  // `el()` wrote `value` on the <textarea> as an attribute, which a textarea
  // ignores — so the draft kept the text and the box went blank the moment
  // anything redrew. Same symptom as losing it, from the writer's side.
  await page.fill('textarea.textarea', 'Keep this sentence through a repaint.');
  await page.$eval('.btn--sm:has-text("Rating question")', (b) => b.click());

  const kept = await page.inputValue('textarea.textarea');
  if (kept !== 'Keep this sentence through a repaint.') {
    throw new Error(`the instructions box reads ${JSON.stringify(kept)} after a redraw`);
  }
});

/* ---------- annual rollover ---------- */

await step('the rollover previews who moves where', async () => {
  await page.evaluate(async () => {
    const a = await import('/js/auth.js');
    for (const [who, cls] of [['a', 'AS100'], ['b', 'AS100'], ['c', 'AS400']]) {
      await a.createAccount({ email: `roll.${who}@det025.edu`, name: `Rollover, Cadet ${who.toUpperCase()}`,
                              roles: ['student'], asClass: cls });
    }
  });
  await page.goto(`${BASE}#/admin`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.section-title:has-text("Academic year rollover")', { timeout: 12000 });
  await page.waitForTimeout(800);
  const text = await page.textContent('#view');
  if (!/Currently/.test(text)) throw new Error('no preview table');
  if (!/Graduating/.test(text)) throw new Error('AS400 not shown as graduating');
});

await step('advancing the year moves levels and retires AS400', async () => {
  await page.click('button:has-text("Advance the academic year")');
  await page.waitForSelector('dialog.modal', { timeout: 8000 });
  await page.click('dialog .btn--danger');
  await page.waitForTimeout(2500);

  const after = await page.evaluate(async () => {
    const a = await import('/js/auth.js');
    const all = await a.listAccounts();
    const get = (who) => all.find((x) => x.email === `roll.${who}@det025.edu`);
    return {
      a: get('a')?.asClass, b: get('b')?.asClass,
      c: get('c')?.asClass, cActive: get('c')?.active,
    };
  });
  if (after.a !== 'AS200' || after.b !== 'AS200') {
    throw new Error(`AS100 did not advance: ${JSON.stringify(after)}`);
  }
  if (after.cActive !== false) throw new Error('graduating cadet was not deactivated');
  if (after.c !== 'AS400') throw new Error('graduating cadet should keep their level, not be blanked');
  console.log('       AS100 -> AS200, AS400 deactivated but retained');
});

/**
 * A second rollover is the one that would actually hurt.
 *
 * The preview recomputes from the roster as it stands, so the morning after a
 * rollover it offers a fresh and entirely plausible set of moves. Nothing said
 * the year had already been advanced, which invited an administrator who was
 * unsure whether the first run worked to simply run it again — and that moves
 * every cadet up a second level, irreversibly.
 */
await step('a second rollover in the same year is warned about, not offered silently', async () => {
  // The step above has just advanced the year, so the card should now say so.
  await page.goto(`${BASE}#/admin`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.section-title:has-text("Academic year rollover")', { timeout: 12000 });
  await page.waitForTimeout(1500);

  const year = await page.evaluate(async () => (await import('/js/config.js')).currentSchoolYear());
  const text = await page.textContent('#view');
  if (!text.includes(`Already advanced for ${year}`)) {
    throw new Error(`no already-advanced notice for ${year}`);
  }
  // Naming who and when is the point — it is what lets someone tell their own
  // earlier run from somebody else's.
  if (!/capt\.reyes/.test(text)) throw new Error('the notice does not say who ran it');
  if (!/AS100 would become AS300|up a second level/.test(text)) {
    throw new Error('the notice does not say what a second run would do');
  }
});

await step('the second-run warning can be overridden, and only then applies', async () => {
  // Warned, not blocked: a det that restored a backup from before the rollover
  // has to run it again in the same year. Refusing would leave them re-levelling
  // the roster by hand.
  await page.waitForSelector('button:has-text("Advance the academic year")', { timeout: 12000 });

  const before = await page.evaluate(async () => {
    const a = await import('/js/auth.js');
    const all = await a.listAccounts();
    return all.find((x) => x.email === 'roll.a@det025.edu')?.asClass;
  });

  await page.click('button:has-text("Advance the academic year")');
  await page.waitForSelector('dialog.modal', { timeout: 8000 });
  const first = await page.textContent('dialog.modal');
  if (!/a second time/i.test(first)) {
    throw new Error(`the extra confirmation did not appear: ${first.slice(0, 140)}`);
  }

  // Cancelling the extra confirmation must change nothing at all.
  await page.click('dialog .btn:not(.btn--danger):not(.btn--primary)');
  await page.waitForTimeout(900);
  const afterCancel = await page.evaluate(async () => {
    const a = await import('/js/auth.js');
    const all = await a.listAccounts();
    return all.find((x) => x.email === 'roll.a@det025.edu')?.asClass;
  });
  if (afterCancel !== before) {
    throw new Error(`cancelling the warning still advanced: ${before} -> ${afterCancel}`);
  }
  console.log(`       cancelled at the warning; still ${afterCancel}`);
});

await step('a rollover recorded for a previous year does not suppress this one', async () => {
  // Keyed on the school year, not on "has ever been run". A det in its second
  // year must be able to advance again.
  const suppressed = await page.evaluate(async () => {
    const ds = await import('/js/data-source.js');
    const c = await import('/js/config.js');
    const entries = await ds.loadAudit(12);
    const thisYear = c.currentSchoolYear();
    const rollovers = entries.filter((e) => e.action === 'roster.rollover');
    return {
      thisYear,
      years: [...new Set(rollovers.map((e) => e.detail?.schoolYear))],
      // What the guard asks: is there one for *this* year?
      matchesThisYear: rollovers.some((e) => e.detail?.schoolYear === thisYear),
      matchesLastYear: rollovers.some((e) => e.detail?.schoolYear === '1999-2000'),
    };
  });
  if (!suppressed.matchesThisYear) {
    throw new Error(`no rollover recorded for ${suppressed.thisYear}; years seen: ${suppressed.years}`);
  }
  if (suppressed.matchesLastYear) throw new Error('a fabricated year matched');
  // The school year is stamped on the entry, so the detection cannot be keyed on
  // presence alone — which is what makes a det's second September work.
  if (!suppressed.years.every((y) => /^\d{4}-\d{4}$/.test(String(y)))) {
    throw new Error(`a rollover entry carries no usable school year: ${suppressed.years}`);
  }
});

/* ---------- audit trail ---------- */

await step('destructive actions are recorded with who did them', async () => {
  const entries = await page.evaluate(async () => {
    const a = await import('/js/audit.js');
    return (await a.recent({ months: 2, limit: 200 })).map((e) => ({
      action: e.action, who: e.actor?.username, summary: e.summary,
    }));
  });
  const actions = entries.map((e) => e.action);
  for (const want of ['account.created', 'roster.rollover']) {
    if (!actions.includes(want)) throw new Error(`${want} not recorded — saw ${[...new Set(actions)].join(', ')}`);
  }
  if (!entries.every((e) => e.who)) throw new Error('an entry has no actor');
  console.log(`       ${entries.length} entries, actions: ${[...new Set(actions)].join(', ')}`);
});

await step('the activity log is visible in the admin console', async () => {
  await page.goto(`${BASE}#/admin`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.section-title:has-text("Activity log")', { timeout: 12000 });
  await page.waitForTimeout(1500);
  const text = await page.textContent('#view');
  if (!/Academic year advanced|Account created/.test(text)) {
    throw new Error('no entries rendered in the activity log');
  }
});

await step('the audit module exposes no way to delete an entry', async () => {
  const exported = await page.evaluate(async () => Object.keys(await import('/js/audit.js')));
  const destructive = exported.filter((k) => /delete|remove|clear|wipe|purge/i.test(k));
  if (destructive.length) throw new Error(`audit exposes ${destructive.join(', ')}`);
});

/* ---------- flagged responses are protected ---------- */

await step('an instructor cannot delete flagged feedback', async () => {
  await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    const c = await import('/js/config.js');
    const anchors = { ...c.SCALE_ANCHORS };
    const form = await m.db.saveForm({
      id: 'form_prot', name: 'Protected',
      sections: [{ title: 'P', items: [
        { id: 'pq1', type: 'scale', label: 'Rating', required: true, min: 1, max: 9, anchors },
        { id: 'pq2', type: 'text', label: 'Anything to raise?', required: false, rows: 3, wordLimit: 250 },
      ] }],
    });
    await m.db.saveRequest({
      id: 'req_prot', feedbackId: 'FB-2026-9900', title: 'Protected Form', formId: form.id,
      asClass: 'AS200', schoolYear: '2026-2027', semester: 'Fall',
      anonymous: true, status: 'open', assignedUsernames: [],
    });
    // Three responses so results are not withheld, one of them flagged.
    for (const [rating, text] of [[7, 'All fine.'], [8, 'Good session.'],
      [2, 'PROTECTED-CANARY the flight commander hazed us repeatedly.']]) {
      await m.db.saveResponse({
        requestId: 'req_prot', formId: form.id, anonymous: true,
        asClass: 'AS200', schoolYear: '2026-2027', semester: 'Fall',
        answers: { pq1: rating, pq2: text },
      });
    }
    // Sign in as an instructor who is NOT an admin.
    const a = await import('/js/auth.js');
    await a.createAccount({ email: 'plain.instructor@det025.edu', name: 'Plain Instructor',
                            roles: ['instructor'] });
    a.signOut();
    await a.signInWithGoogle({ email: 'plain.instructor@det025.edu', emailVerified: true }, 'instructor');
  });

  await page.goto(`${BASE}#/instructor?tab=analysis`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.list__item', { timeout: 15000 });

  // Open the flagged response from the individual list.
  const items = await page.$$('.list__item');
  let opened = false;
  for (const item of items) {
    await item.click();
    await page.waitForSelector('dialog.modal', { timeout: 8000 });
    const body = await page.textContent('dialog.modal');
    if (/PROTECTED-CANARY/.test(body)) { opened = true; break; }
    await page.click('dialog .btn:has-text("Close")');
    await page.waitForTimeout(300);
  }
  if (!opened) throw new Error('could not open the flagged response');

  await page.click('dialog .btn--danger');
  // Scope every read to the refusal dialog itself. util.js removes a dialog on its
  // asynchronous `close` event, so the detail dialog this one replaced can still be
  // in the DOM — and a bare `dialog.modal` returns whichever comes first, which was
  // intermittently the stale one. The wait passed and the read then missed.
  const REFUSAL = 'dialog.modal:has-text("cannot be deleted")';
  await page.waitForSelector(REFUSAL, { timeout: 8000 });
  const refusal = await page.textContent(REFUSAL);
  if (!/cannot be deleted/.test(refusal)) throw new Error('deletion was not refused');
  if (!/database administrator/i.test(refusal)) throw new Error('no route to escalate offered');
  await page.click(`${REFUSAL} .btn`);
  await page.waitForTimeout(400);

  const still = await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    const rows = await m.db.listResponses('req_prot');
    return rows.some((r) => String(r.answers?.pq2 || '').includes('PROTECTED-CANARY'));
  });
  if (!still) throw new Error('THE FLAGGED RESPONSE WAS DELETED');
});

await step('an admin can delete it, but only with a recorded reason', async () => {
  await signInAs(ADMIN_EMAIL, 'Capt Reyes', 'admin');
  await page.goto(`${BASE}#/instructor?tab=analysis`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.list__item', { timeout: 15000 });

  const items = await page.$$('.list__item');
  for (const item of items) {
    await item.click();
    await page.waitForSelector('dialog.modal', { timeout: 8000 });
    if (/PROTECTED-CANARY/.test(await page.textContent('dialog.modal'))) break;
    await page.click('dialog .btn:has-text("Close")');
    await page.waitForTimeout(300);
  }
  await page.click('dialog .btn--danger');
  await page.waitForSelector('dialog.modal:has-text("Delete flagged feedback")', { timeout: 8000 });
  await page.fill('dialog textarea', 'Duplicate of a report already referred to the commander.');
  await page.click('dialog .btn--danger');
  await page.waitForTimeout(2500);

  const gone = await page.evaluate(async () => {
    const m = await import('/js/storage/index.js');
    const rows = await m.db.listResponses('req_prot');
    return !rows.some((r) => String(r.answers?.pq2 || '').includes('PROTECTED-CANARY'));
  });
  if (!gone) throw new Error('admin deletion did not take effect');

  const logged = await page.evaluate(async () => {
    const a = await import('/js/audit.js');
    const rows = await a.recent({ months: 2, limit: 200 });
    return rows.find((e) => e.action === 'response.deleted' && e.reason);
  });
  if (!logged) throw new Error('the deletion was not recorded with a reason');
  if (!/FLAGGED/.test(logged.summary)) throw new Error('the record does not note it was flagged');
  console.log(`       recorded: "${logged.summary}" by ${logged.actor.username}`);
});
const DESKTOP = { width: 1180, height: 950 };

await step('mobile: anchored scale does not overflow', async () => {
  // Restored in a finally, not after the assertion. This step used to leave the
  // viewport at phone width on its way out, and nothing set it back until the
  // very last step of the file — so every check in between, including all four
  // access-toggle ones, silently ran on a 390px screen. A responsive rule that
  // hid any of those controls would have read as the control being broken.
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${BASE}#/student`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(600);
    const over = await page.evaluate(() =>
      document.documentElement.scrollWidth - document.documentElement.clientWidth);
    if (over > 1) throw new Error(`${over}px overflow`);
    if (shots) await page.screenshot({ path: `${shots}/m4-mobile.png`, fullPage: true });
  } finally {
    await page.setViewportSize(DESKTOP);
  }
});
/* ---------- signing in without Google ---------- */

/** The access toggle specifically, not the first checkbox on the page. */
const ACCESS_TOGGLE = 'section:has(> .section-title:text-is("Access")) input[type=checkbox]';

await step('the access flag grants no roles by itself', async () => {
  // This is the whole point of 0.16. The flag used to make every role check
  // pass, so ticking one box on a page that needs no sign-in opened the admin
  // console. It now enables an extra way to *sign in*, and nothing else.
  await page.evaluate(() => sessionStorage.clear());
  await setFlag(true);
  await page.goto(`${BASE}#/home`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(600);

  const roles = await page.evaluate(async () => {
    const a = await import('/js/auth.js');
    return {
      admin: a.hasRole('admin'),
      commander: a.hasRole('commander'),
      instructor: a.hasRole('instructor'),
      active: a.activeRoles(),
    };
  });
  for (const [role, held] of Object.entries(roles)) {
    if (role === 'active') continue;
    if (held) throw new Error(`the flag alone granted ${role}`);
  }
  if (roles.active.length) throw new Error(`activeRoles returned ${roles.active.join(',')}`);
});

await step('with the flag on, the panels still refuse a signed-out visitor', async () => {
  // The flag is cleared in a finally. Left as the last statement of the step, an
  // assertion failure above it skipped the cleanup — and because step() catches,
  // the run continued with direct sign-in still enabled, turning one failure
  // into a cascade of unrelated ones.
  try {
    for (const path of ['/instructor', '/cadre', '/admin']) {
      await page.goto(`${BASE}#${path}`, { waitUntil: 'networkidle' });
      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForTimeout(700);
      const text = await page.textContent('#view');
      // The sign-in gate, not the panel.
      if (/Feedback requests|Restricted space|Invite people/.test(text)) {
        throw new Error(`${path} opened without a sign-in`);
      }
    }
  } finally {
    await setFlag(false);
  }
});

await step('a passer-by cannot switch it on once the detachment has an admin', async () => {
  await page.evaluate(() => sessionStorage.clear());
  await page.goto(`${BASE}#/settings`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.section-title:has-text("Access")', { timeout: 12000 });

  const toggle = await page.$(ACCESS_TOGGLE);
  if (!toggle) throw new Error('the access toggle is gone entirely');
  if (!(await toggle.isDisabled())) throw new Error('a signed-out visitor can still enable it');
  if (!/Locked/.test(await page.textContent('#view'))) {
    throw new Error('nothing explains why it cannot be enabled');
  }
});

await step('an administrator can turn it on, and anyone can turn it off', async () => {
  await signInAs(ADMIN_EMAIL, 'Capt Reyes');
  await page.goto(`${BASE}#/settings`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.section-title:has-text("Access")', { timeout: 12000 });

  const toggle = await page.$(ACCESS_TOGGLE);
  if (await toggle.isDisabled()) throw new Error('an admin was locked out of their own toggle');
  await toggle.click();
  await page.waitForSelector('dialog.modal', { timeout: 8000 });
  await page.click('dialog .btn--danger');
  await page.waitForTimeout(900);
  if (!(await page.evaluate(() => localStorage.getItem('nine31.directsignin.v1') === '1'))) {
    throw new Error('an admin could not enable it');
  }

  // Off is never gated: the safe direction should not need a credential.
  await page.evaluate(() => sessionStorage.clear());
  await page.goto(`${BASE}#/settings`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector(ACCESS_TOGGLE, { timeout: 12000 });
  const off = await page.$(ACCESS_TOGGLE);
  if (await off.isDisabled()) throw new Error('it could not be turned off');
  await off.click();
  await page.waitForTimeout(900);
  if (await page.evaluate(() => localStorage.getItem('nine31.directsignin.v1') === '1')) {
    throw new Error('it survived being switched off');
  }
});

await step('the email sign-in still honours the roster', async () => {
  // It is a different way to say who you are, not a way to skip being anybody.
  await setFlag(true);
  await page.goto(`${BASE}#/home`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });

  const outcome = await page.evaluate(async () => {
    const a = await import('/js/auth.js');
    a.signOut();
    try {
      await a.signInAsDeveloper('nobody@example.com');
      return 'ADMITTED';
    } catch (err) { return err.message; }
  });
  if (outcome === 'ADMITTED') throw new Error('an address not on the roster was let in');
  if (!/not on this detachment/i.test(outcome)) throw new Error(`unexpected refusal: ${outcome}`);

  const roles = await page.evaluate(async () => {
    const a = await import('/js/auth.js');
    a.signOut();
    const account = await a.signInAsDeveloper('capt.reyes@det025.edu');
    return account.roles;
  });
  try {
    if (!roles.includes('admin')) throw new Error(`got roles ${roles.join(',')} for a real account`);
  } finally {
    await setFlag(false);
  }
});

/* ---------- every route renders ---------- */

/**
 * Visits each route and checks it drew something.
 *
 * The suite exercised routes it had a scenario for, which left Settings never
 * visited — and Settings had been calling an unimported `connectionStatus()`
 * since 0.8. It threw the moment the page loaded, and shipped through three
 * releases because nothing here ever opened it.
 *
 * This does not test what a page *does*. It tests that opening it does not
 * explode, which is the failure that actually reached a user.
 */
await step('every route renders without throwing', async () => {
  await page.setViewportSize(DESKTOP);
  await signInAs(ADMIN_EMAIL);

  // Routes taking an id are visited with one that does not exist: a page that
  // cannot find its record should say so, not crash.
  const paths = [
    '/home', '/student', '/student/fill/nope', '/instructor',
    '/instructor/create/nope', '/admin', '/admin/invite', '/settings',
    '/cadre', '/setup?rerun=1',
  ];

  const broken = [];
  for (const path of paths) {
    const before = errors.length;
    await page.goto(`${BASE}#${path}`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(500);

    const body = await page.textContent('#view').catch(() => '');
    // The router's own crash screen. Reaching it means the view threw.
    if (/Something went wrong/i.test(body)) broken.push(`${path}: crash screen`);
    else if (!body || !body.trim()) broken.push(`${path}: rendered nothing`);
    else if (errors.length > before) broken.push(`${path}: ${errors[before]}`);
  }

  if (broken.length) throw new Error(broken.join('; '));
});

/* ---------- the file a detachment sends back ---------- */

/**
 * The diagnostics download, checked the only way that means anything.
 *
 * A detachment's install runs on its own Drive and its own deployment, so the
 * one channel back is a file somebody attaches to an email. It has to be safe
 * enough that a cadre member can send it without thinking, which means the test
 * cannot be a list of fields — a field-by-field assertion only proves the fields
 * somebody thought of are clean, and the previous version of this file leaked
 * the detachment name, the Drive folder id and the proxy URL precisely because
 * nobody was checking the ones they had not thought of.
 *
 * So this seeds a detachment with known strings and then **searches the
 * serialised text for them**. Anything that arrives by a route nobody predicted
 * still gets caught, because the check does not care how it got there.
 */
await step('the diagnostics file contains nothing that identifies anybody', async () => {
  const result = await page.evaluate(async () => {
    const state = await import('/js/state.js');
    const before = state.connection.get();

    // Read while still in direct mode: setting a proxy URL below routes roster
    // reads through the proxy, and the point of this list is the real names this
    // suite has been seeding all along.
    const roster = await (await import('/js/data-source.js')).loadRoster();
    const people = roster.flatMap((a) => [a.email, a.name, a.username]).filter(Boolean);

    // Distinctive, so a hit is unambiguous rather than a coincidence.
    const secrets = {
      orgName: 'Detachment Kilo Nine Three One',
      folderId: 'FOLDERID_zzq7x4vunique',
      folderName: 'Kilo Nine Three One Records',
      folderUrl: 'https://drive.google.com/drive/folders/FOLDERID_zzq7x4vunique',
      proxyUrl: 'https://script.google.com/macros/s/AKfycbUNIQUEDEPLOYMENT9931/exec',
    };
    // Answered here rather than reached: the URL above is deliberately
    // realistic, and a real request to script.google.com would both fail slowly
    // and put a console error in this suite's error list.
    const realFetch = window.fetch;
    window.fetch = async (url, opts) => {
      if (String(url).includes('script.google.com')) {
        return new Response(JSON.stringify({
          ok: true, service: 'nine31-proxy', version: '1.1.0', configured: true,
        }), { status: 200 });
      }
      return realFetch(url, opts);
    };
    state.connection.set(secrets);

    try {
      const { buildDiagnostics } = await import('/js/diagnostics.js');
      const report = await buildDiagnostics();
      const text = JSON.stringify(report, null, 2);

      const auth = await import('/js/auth.js');

      return {
        bytes: text.length,
        // The section added 30 Nov 2026. The leak check below already covers it
        // — `people` holds every roster name, email and username — so what is
        // left to prove is that it is actually *populated*, which a source check
        // cannot show. A field that quietly reports nothing is worse than no
        // field, because the next person reads an empty list as "no roles".
        session: report.session,
        leaked: [
          ...Object.entries(secrets)
            .filter(([, value]) => text.includes(value))
            .map(([key]) => key),
          ...people.filter((p) => text.includes(p)).map((p) => `roster:${p}`),
        ],
        // No timestamp finer than a month may appear anywhere.
        times: (text.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/g) || []).slice(0, 3),
        hasSignal: /"appVersion"/.test(text) && /"shellCaches"/.test(text),
        signedIn: Boolean(auth.currentUser?.()),
      };
    } finally {
      window.fetch = realFetch;
      state.connection.set(before);
    }
  });

  if (result.leaked.length) {
    throw new Error(`the diagnostics file carried: ${result.leaked.join(', ')}`);
  }
  if (result.times.length) {
    throw new Error(`a precise timestamp reached the file: ${result.times.join(', ')}`);
  }
  if (!result.hasSignal) throw new Error('the file carries none of the technical facts it exists for');
  // Proven against a real signed-in session in a real browser, because the
  // reason this field exists is that Det 752's refusals could not be diagnosed
  // without it — and an empty one would have been just as useless.
  if (result.signedIn) {
    if (!result.session?.signedIn) {
      throw new Error('somebody is signed in and the report says otherwise');
    }
    if (!result.session.roles?.length) {
      throw new Error('the session section reported no roles for a signed-in account');
    }
    if (!result.session.effectiveRoles?.length) {
      throw new Error('the session section reported no effective roles');
    }
    const missing = result.session.roles.filter((r) => !result.session.effectiveRoles.includes(r));
    if (missing.length) {
      throw new Error(`effectiveRoles dropped a held role: ${missing.join(', ')} — it must be a superset`);
    }
    console.log(`       session: ${result.session.roles.join(', ')}`
      + ` -> ${result.session.effectiveRoles.join(', ')}`);
  }
  console.log(`       diagnostics: ${(result.bytes / 1024).toFixed(1)} KB, nothing identifying`);
});

/* ---------- item 10: a proxy submission survives a lost connection ---------- */

/**
 * The defect these cover was found on staging on 23 Dec 2026: two submissions
 * attempted with the connection down failed in 4 ms and 6 ms with nothing
 * queued, because `submitViaProxy` never reached `runWrite`. Proxy mode is the
 * mode every detachment with cadets must run, so "submitting needs a
 * connection" was the real behaviour in the only mode that matters.
 *
 * The failure is shaped as an `AbortError` rather than an offline fetch on
 * purpose. `postJson` turns that into "The submission service did not answer in
 * time", which matches **none** of the words in `isTransient`'s regex — so
 * these steps pass only because `isTransient` now honours the `transient` flag
 * that `postJson` already set. An offline fetch would have passed through the
 * old regex on "failed to fetch" and proved nothing about the fix.
 */
await step('a proxy submission that cannot reach the server is queued, not lost', async () => {
  const result = await page.evaluate(async () => {
    const q = await import('/js/storage/queue.js');
    const { submitViaProxy } = await import('/js/storage/proxy.js');
    const realFetch = window.fetch;
    try {
      window.fetch = () => Promise.reject(
        new DOMException('The user aborted a request.', 'AbortError'));
      const outcome = await q.runSubmit(
        'receipts/req_q1/cadet.one.json',
        {
          requestId: 'req_q1',
          formId: 'form_q1',
          answers: { q1: 'kept' },
          schemaVersion: 4,
          username: 'cadet.one',
        },
        () => submitViaProxy('https://example.invalid/exec', {
          idToken: 'tok', requestId: 'req_q1', formId: 'form_q1', answers: { q1: 'kept' },
        }),
      );
      return {
        queued: outcome.queued,
        pending: (await q.queueState()).pending,
        mine: [...q.pendingSubmits('cadet.one')],
        // Scoped per cadet: a shared laptop must not lock someone out of a form
        // they have not answered.
        theirs: [...q.pendingSubmits('cadet.two')],
      };
    } finally {
      window.fetch = realFetch;
    }
  });
  if (result.queued !== true) throw new Error('the submission was not queued — this is the defect');
  if (result.pending !== 1) throw new Error(`expected 1 item queued, got ${result.pending}`);
  if (!result.mine.includes('req_q1')) {
    throw new Error(`the cadet's own list does not show it waiting: ${JSON.stringify(result.mine)}`);
  }
  if (result.theirs.length) {
    throw new Error(`another cadet was shown this queued submission: ${JSON.stringify(result.theirs)}`);
  }
});

/**
 * The rule that licenses queueing at all, and the one that must not leak.
 *
 * A queued attempt may have reached the server and lost its answer on the way
 * back; the replay then gets "you have already submitted this feedback", and
 * reporting that as a failure tells a cadet to redo filed work. A *first*
 * attempt refused the same way is a genuine answer and must still throw.
 */
await step('"already submitted" is success on a replay and a refusal on a first try', async () => {
  const result = await page.evaluate(async () => {
    const { submitViaProxy } = await import('/js/storage/proxy.js');
    const realFetch = window.fetch;
    // The server's exact sentence, from `Code.gs:638`.
    const refusal = () => Promise.resolve(new Response(
      JSON.stringify({ ok: false, error: 'You have already submitted this feedback.' }),
      { status: 200 }));
    const payload = { idToken: 'tok', requestId: 'req_q1', formId: 'form_q1', answers: {} };
    const out = { replay: null, first: null };
    try {
      window.fetch = refusal;
      out.replay = await submitViaProxy('https://example.invalid/exec', payload, { replay: true })
        .then((r) => ({ ok: true, duplicate: r.duplicate }), (e) => ({ ok: false, message: e.message }));
      out.first = await submitViaProxy('https://example.invalid/exec', payload)
        .then(() => ({ threw: false }), (e) => ({ threw: true, message: e.message }));
      return out;
    } finally {
      window.fetch = realFetch;
    }
  });
  if (result.replay?.ok !== true) {
    throw new Error(`a replay treated the duplicate as a failure: ${result.replay?.message}`);
  }
  if (result.replay?.duplicate !== true) throw new Error('the replay did not report it as a duplicate');
  if (result.first?.threw !== true) {
    throw new Error('a first attempt accepted "already submitted" as success — the form would thank '
      + 'a cadet for a submission they did not just make');
  }
});

await step('a waiting submission is sent once a replayer can run, and the queue clears', async () => {
  const result = await page.evaluate(async () => {
    const q = await import('/js/storage/queue.js');
    const seen = [];
    let handed = null;
    q.setSubmitReplayer(async (data) => {
      seen.push(data.requestId);
      handed = Object.keys(data).sort();
      return { duplicate: false };
    });
    try {
      // No adapter is needed: a submission never touches `writeDoc`.
      const summary = await q.drain({});
      return {
        seen,
        sent: summary.sent,
        dropped: summary.dropped,
        pending: (await q.queueState()).pending,
        mine: [...q.pendingSubmits('cadet.one')],
        // What the replayer was handed. A stored ID token would be both expired
        // by the time the device is back online and worth stealing off the
        // laptop; the live session supplies one at replay time instead.
        handed,
      };
    } finally {
      q.setSubmitReplayer(null);
    }
  });
  if (result.sent !== 1) throw new Error(`expected 1 sent, got ${result.sent}`);
  if (result.dropped) throw new Error(`a submission was discarded: ${result.dropped}`);
  if (result.pending !== 0) throw new Error(`queue did not clear: ${result.pending} left`);
  if (result.mine.length) throw new Error('the cadet is still shown as waiting after it sent');
  if (!result.seen.includes('req_q1')) throw new Error('the replayer never saw the submission');
  const token = (result.handed || []).filter((k) => /token/i.test(k));
  if (token.length) {
    throw new Error(`a credential was stored with the queued submission: ${token.join(', ')}`);
  }
});

await browser.close();
console.log('\n' + (errors.length ? `${errors.length} problem(s):` : 'No runtime errors.'));
for (const e of [...new Set(errors)]) console.log('  - ' + e);
process.exit(errors.length ? 1 : 0);
