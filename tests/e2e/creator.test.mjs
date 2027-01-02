/**
 * Drives the form creator the way a cadre member drives it, and fails on any
 * synchronous throw.
 *
 *     node tests/e2e/creator.test.mjs        (needs a server on 8123)
 *
 * WHY THIS SUITE EXISTS
 *
 * The diagnostics files from the live beta have carried
 * `{where: 'client', code: 'error', routes: ['/instructor/create/:id']}` since
 * 14 December 2026, climbing 4 -> 5 -> 8 -> 10 across four captures, and nobody
 * has ever seen it happen. The reason nobody has is deliberate: `js/app.js`
 * records that counter from `window.addEventListener('error')` and renders
 * nothing, on the grounds that a toast on top of a half-drawn screen tells
 * somebody what they can already see.
 *
 * `code: 'error'` is set only when `event.error` is present, which narrows it
 * to a **synchronous** throw — an unhandled rejection records as
 * `unhandled-rejection` and a missing stylesheet or image as `resource`. That
 * matters, because `el()` in `js/util.js` attaches every handler with a bare
 * `addEventListener` and no wrapper, so a throw inside a click or input handler
 * reaches `window.onerror` untouched, while anything `await`ed cannot. Playwright's
 * `pageerror` is that same channel, so this suite is the counter made visible.
 *
 * WHAT IT DOES AND DOES NOT PROVE
 *
 * It runs green as written, on 28 December 2026, which is a real result and not
 * a vacuous one: it says the create and edit paths do not throw in local
 * backend mode with this data. It has **not** reproduced the live counter, and
 * two differences remain. The suite cannot drive proxy mode at all — the same
 * structural blind spot that let a documented offline submission ship when
 * proxy mode had none — and a detachment's roster carries 49 cadets and 26
 * reusable forms where this one carries a handful.
 *
 * So treat it as a regression guard that happens to have been written during a
 * bug hunt, rather than as the hunt's conclusion. If the counter is ever
 * explained, the explanation belongs here as a step.
 *
 * NOTE ON READING THE OUTPUT
 *
 * A synchronous throw does not fail the step it happened in — the step carries
 * on and still prints `ok`, because the throw was silent on the page exactly as
 * it is in production. It fails the *suite*, at the end, with the stack. That
 * asymmetry is deliberate and mirrors the app: the counter it exists to explain
 * was invisible for the same reason.
 *
 * Both halves were verified by mutation on 28 December 2026: a `throw` in the
 * add-question click handler, and a field access in the audience filter that
 * only evaluates once a search term is present. The second is worth knowing
 * about — it reddened this suite **once per keystroke**, which is the shape a
 * counter climbing in small multiples would have.
 */

import { chromium } from 'playwright';
import { launchOptions } from '../../tools/browser.mjs';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8123/index.html';
const ADMIN = 'capt.reyes@det025.edu';
const errors = [];

const browser = await chromium.launch(launchOptions());
const ctx = await browser.newContext({ viewport: { width: 1180, height: 950 } });
const page = await ctx.newPage();

/*
 * Google Identity Services initialises against a real, verified Client ID and
 * is refused, because 127.0.0.1 is not an authorised origin for it and never
 * should be. Matched narrowly rather than ignoring console errors wholesale —
 * see the same list in `app.test.mjs`, which this mirrors on purpose.
 */
const EXPECTED_ON_LOCALHOST = [
  /origin is not allowed for the given client ID/i,
  /accounts\.google\.com.*\b403\b|Failed to load resource.*\b403\b/i,
];

/** The step in progress, so a throw can be attributed to what provoked it. */
let during = 'startup';

page.on('pageerror', (e) => {
  // The whole point of the suite. A stack is filenames and line numbers, which
  // is what the diagnostics counter deliberately cannot carry.
  errors.push(`SYNCHRONOUS THROW during "${during}": ${e.message}`);
  console.log(`\n  !! ${e.message}`);
  console.log(`     ${(e.stack || '').split('\n').slice(1, 5).join('\n     ')}\n`);
});
page.on('console', (m) => {
  if (m.type() !== 'error') return;
  const text = m.text();
  if (!EXPECTED_ON_LOCALHOST.some((re) => re.test(text))) errors.push(`CONSOLE: ${text}`);
});

const step = async (label, fn) => {
  during = label;
  try { await fn(); console.log(`  ok   ${label}`); }
  catch (e) { console.log(`  FAIL ${label}: ${e.message.split('\n')[0]}`); errors.push(label); }
};

/* ---------------- install, local backend, an administrator ---------------- */

await step('install the detachment and claim it', async () => {
  await page.goto(BASE, { waitUntil: 'networkidle' });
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

  await page.goto(`${BASE}#/admin`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  await page.evaluate(async (email) => {
    const a = await import('/js/auth.js');
    await a.signInWithGoogle({ email, emailVerified: true, name: 'Capt Reyes', sub: 'sub-admin' });
  }, ADMIN);
});

await step('put cadets on the roster, so the audience picker has rows', async () => {
  const made = await page.evaluate(async () => {
    const a = await import('/js/auth.js');
    const names = [['cadet.alpha@det025.edu', 'Alpha Ann'], ['cadet.bravo@det025.edu', 'Bravo Ben'],
      ['cadet.cole@det025.edu', 'Cole Cara']];
    for (const [email, name] of names) {
      await a.createAccount({ email, name, roles: ['student'], asClass: 'AS200' });
    }
    return (await a.listStudents()).length;
  });
  if (made < 3) throw new Error(`only ${made} cadets on the roster`);
});

/* ---------------- the create path ---------------- */

await step('open the creator and fill it out', async () => {
  await page.goto(`${BASE}#/instructor/create/new`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.page-title', { timeout: 10000 });
  await page.fill('input[type=text]', 'Leadership Lab Week 3');
  // `add()` pushes a question, redraws, and focuses the new box by
  // interpolating its id into a CSS selector — a synchronous handler path.
  await page.click('button:has-text("Rating question")');
  await page.click('button:has-text("Written answer")');
  const boxes = await page.$$('[data-question-input]');
  if (!boxes.length) throw new Error('no question inputs rendered');
  for (let i = 0; i < boxes.length; i++) await boxes[i].fill(`Question ${i + 1}`);
});

await step('set an opening and a due date', async () => {
  const dates = await page.$$('input[type=date]');
  if (dates.length < 2) throw new Error(`expected two date inputs, found ${dates.length}`);
  await dates[0].fill('2027-02-01');
  await dates[1].fill('2027-02-28');
});

await step('narrow the audience and filter the cadet list', async () => {
  // Typing is the part that matters. `paint()` only evaluates
  // `s.name.toLowerCase()` and `s.username.includes(term)` when a term is
  // present, so an empty box never reaches either expression.
  await page.click('input[value="some"]', { force: true });
  await page.waitForSelector('input[type=search]', { timeout: 5000 });
  await page.type('input[type=search]', 'alpha', { delay: 60 });
  await page.waitForTimeout(300);
  await page.fill('input[type=search]', '');
  await page.click('button:has-text("Select all")');
  await page.click('button:has-text("Clear")');
  await page.click('button:has-text("Select all")');
});

/*
 * The step the suite was missing, and the reason a real throw survived a green
 * run for weeks. Everything above drives the same screen -- the `some` radio,
 * the search box, `Select all`, `Clear` -- and none of it ticks an individual
 * cadet, which is the only control wired to the warning refresher.
 *
 * A new form is anonymous by default and the roster holds exactly
 * `PRIVACY.minResponsesToShow` cadets, so one tick is under the threshold and
 * all three are at it: the warning must appear and then clear. Asserted on the
 * rendered notice rather than on `draft`, because the bug was never in the
 * state -- the selection was always right, only the screen was wrong.
 */
await step('ticking a cadet refreshes the anonymity warning', async () => {
  const WARNING = '.notice--warn:has-text("This form will never show results")';

  await page.click('input[value="some"]', { force: true });
  await page.waitForSelector('.picker__row input[type=checkbox]', { timeout: 5000 });

  // Clear first, and only then take handles: `paint()` remounts the list, so
  // anything captured beforehand is detached.
  await page.click('button:has-text("Clear")');
  await page.waitForTimeout(150);
  if (await page.$(WARNING)) throw new Error('no cadets selected, but the warning is up');

  const boxes = await page.$$('.picker__row input[type=checkbox]');
  if (boxes.length !== 3) throw new Error(`expected 3 cadet checkboxes, found ${boxes.length}`);

  await boxes[0].click({ force: true });
  await page.waitForTimeout(150);
  if (!await page.$(WARNING)) {
    throw new Error('one cadet on an anonymous form is under the threshold, but no warning shown');
  }

  await page.click('button:has-text("Select all")');
  await page.waitForTimeout(150);
  if (await page.$(WARNING)) {
    throw new Error('all three cadets meets the threshold, but the warning is still up');
  }

  // Back under the threshold, to cover the tick in the other direction -- and
  // then `Clear`, which is the third and last caller of the refresher. Handles
  // are taken again because `Select all` remounted the list.
  const after = await page.$$('.picker__row input[type=checkbox]');
  await after[0].click({ force: true });
  await page.waitForTimeout(150);
  if (!await page.$(WARNING)) throw new Error('two of three cadets is under the threshold, but no warning shown');

  await page.click('button:has-text("Clear")');
  await page.waitForTimeout(150);
  if (await page.$(WARNING)) throw new Error('the selection was cleared, but the warning is still up');

  // Hand the form back with a valid audience. `Selected cadets` with nothing
  // ticked fails the save rule, and the steps below this one save a draft.
  await page.click('button:has-text("Select all")');
  await page.waitForTimeout(150);
});

await step('preview the form', async () => {
  await page.click('button:has-text("Preview")');
  await page.waitForTimeout(500);
  const close = await page.$('button:has-text("Close")');
  if (close) await close.click();
  await page.waitForTimeout(200);
});

await step('remove a question and add another', async () => {
  const bin = await page.$$('button:has-text("Remove")');
  if (bin.length) await bin[0].click();
  await page.waitForTimeout(150);
  await page.click('button:has-text("Written answer")');
  const boxes = await page.$$('[data-question-input]');
  await boxes[boxes.length - 1].fill('Replacement question');
});

await step('save it as a draft', async () => {
  await page.click('button:has-text("Save draft")');
  await page.waitForTimeout(1200);
});

/* ---------------- the edit path, where :id is a real record ---------------- */

let requestId = null;
await step('the draft was stored', async () => {
  requestId = await page.evaluate(async () => {
    const d = await import('/js/data-source.js');
    return ((await d.loadCatalog()).requests || [])[0]?.id || null;
  });
  if (!requestId) throw new Error('nothing was saved');
});

await step('re-open it for editing', async () => {
  await page.goto(`${BASE}#/instructor/create/${requestId}`, { waitUntil: 'networkidle' });
  // The edit path alone fetches the response count to decide between Delete and
  // Close, and remounts a slot when it arrives.
  await page.waitForSelector('.page-title:has-text("Edit feedback form")', { timeout: 10000 });
  await page.waitForTimeout(1200);
});

await step('add a question while editing, then issue it', async () => {
  await page.click('button:has-text("Rating question")');
  const boxes = await page.$$('[data-question-input]');
  await boxes[boxes.length - 1].fill('Added while editing');
  await page.click('button:has-text("Issue to cadets")');
  await page.waitForTimeout(1500);
});

await step('re-open the issued request', async () => {
  await page.goto(`${BASE}#/instructor/create/${requestId}`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.page-title', { timeout: 10000 });
  await page.waitForTimeout(1200);
});

/* ---------------- a refused request save must not orphan a form ----------------
 *
 * `save()` writes the form first, because the request has to name it. If the
 * request write is then refused, the form is already on disk — and before
 * 1.5.0 the retry minted a *second* form id, because `toFormRecord()` reads
 * `draft.formId || makeId('form')` and nothing ever set `draft.formId` from the
 * save that had just succeeded.
 *
 * Found in the field, not here: staging, 29 Dec 2026, one `saveRequest` with
 * `ok: true, accepted: false` and a catalogue that gained two forms against one
 * request.
 *
 * The refusal is injected rather than provoked, because the `local` backend has
 * no validation that refuses a write — only an optimistic-concurrency conflict,
 * which takes a different branch (`resolveConflict`, a dialog). `idb` is a plain
 * object literal, so its methods are writable and every module that imported it
 * shares the one reference. Patching `put` for the `requests/` prefix therefore
 * reproduces exactly the shape the server produced: form written, request
 * refused, draft intact.
 */

/** Forms that no request names. Not zero at rest — a saved form with no request
 *  yet is exactly what "Start from -> Previous" reuses — so only the delta means
 *  anything. */
const countOrphans = () => page.evaluate(async () => {
  const d = await import('/js/data-source.js');
  const c = await d.loadCatalog();
  const used = new Set((c.requests || []).map((r) => r.formId));
  return {
    forms: (c.forms || []).length,
    orphans: (c.forms || []).filter((f) => !f.isTemplate && !used.has(f.id)).length,
  };
});

let before = { forms: 0, orphans: 0 };
await step('start a second request, from blank', async () => {
  before = await countOrphans();
  await page.goto(`${BASE}#/instructor/create/new`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.page-title', { timeout: 10000 });
  await page.fill('input[type=text]', 'Orphan check');
  // A blank draft arrives with three empty questions already in it and
  // FORM_RULES.minQuestions is 3, so every box has to be filled or `validate()`
  // refuses the save before any write happens — which looks identical to the
  // injected refusal and would make this suite lie.
  const boxes = await page.$$('[data-question-input]');
  if (boxes.length < 3) throw new Error(`expected the blank draft's three questions, got ${boxes.length}`);
  for (let i = 0; i < boxes.length; i++) await boxes[i].fill(`Orphan question ${i + 1}`);
});

await step('the request write is refused, and one form is written', async () => {
  await page.evaluate(async () => {
    const { idb } = await import('/js/storage/idb.js');
    window.__realPut = idb.put;
    idb.put = (store, value, key) => {
      if (value && typeof value.path === 'string' && value.path.startsWith('requests/')) {
        return Promise.reject(new Error('injected: the request write is refused'));
      }
      return window.__realPut(store, value, key);
    };
  });
  await page.click('button:has-text("Save draft")');
  await page.waitForTimeout(1500);

  const after = await page.evaluate(async () => {
    const d = await import('/js/data-source.js');
    const c = await d.loadCatalog();
    return { forms: (c.forms || []).length, named: (c.requests || [])
      .filter((r) => r.eventName === 'Orphan check').length };
  });
  if (after.named !== 0) throw new Error('the request was stored despite the refusal');
  if (after.forms !== before.forms + 1) {
    throw new Error(`expected one new form, got ${after.forms - before.forms}`);
  }
});

await step('the retry reuses that form instead of orphaning it', async () => {
  await page.evaluate(async () => {
    const { idb } = await import('/js/storage/idb.js');
    idb.put = window.__realPut;
  });
  await page.click('button:has-text("Save draft")');
  await page.waitForTimeout(1500);

  const stored = await page.evaluate(async () => {
    const d = await import('/js/data-source.js');
    const mine = ((await d.loadCatalog()).requests || [])
      .filter((r) => r.eventName === 'Orphan check');
    return mine.length;
  });
  if (stored !== 1) throw new Error(`expected the retry to store one request, got ${stored}`);

  const after = await countOrphans();
  // The assertion that carries the bug: ONE new form across both attempts, not
  // two. Without `draft.formId = form.id` the retry mints a second id and this
  // reads +2.
  if (after.forms !== before.forms + 1) {
    throw new Error(`the retry orphaned a form: ${after.forms - before.forms} new forms for one request`);
  }
  // The same fact from the other side, and the one that would catch a future
  // change that keeps the count right by writing the request against the wrong
  // form: no form is left unreferenced that was not unreferenced to begin with.
  if (after.orphans !== before.orphans) {
    throw new Error(`orphan forms went ${before.orphans} -> ${after.orphans}`);
  }
});

await browser.close();
console.log('\n' + (errors.length
  ? `${errors.length} problem(s):`
  : 'The form creator drew, edited and issued without throwing.'));
for (const e of [...new Set(errors)]) console.log('  - ' + e);
process.exit(errors.length ? 1 : 0);
