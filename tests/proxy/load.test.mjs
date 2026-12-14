/**
 * What the proxy costs, at the size a real detachment actually is.
 *
 *     npm run test:proxy
 *
 * `behaviour.test.mjs` asks whether the script is correct. This asks what it
 * costs, because correctness is not the thing that breaks on a drill night.
 *
 * WHY COUNTING OPERATIONS IS THE RIGHT MEASUREMENT
 *
 * The binding limit on Apps Script is not money and not UrlFetch quota — it is
 * **30 simultaneous executions**. Two things fill those slots: how many calls
 * each cadet makes, and how long each call runs. And `submit` holds one
 * script-wide lock across all of its Drive work, so every submission in the
 * detachment serialises behind it: at N seconds of held time the (20/N)th
 * simultaneous submitter is refused by `waitLock(20000)`.
 *
 * None of that can be reproduced offline — this harness says so itself, and it
 * is right. What *can* be measured exactly, with no clock and no flakiness, is
 * the number of Drive round trips, which is what the held time is made of. So
 * these are budgets on operation counts, not on milliseconds. A test that
 * asserted seconds against an in-memory Map would be measuring nothing.
 *
 * ABOUT THE CEILINGS
 *
 * They are set just above what the script costs today, so they catch a change
 * that makes things worse rather than describing a target. Two of them are
 * higher than they should be and are marked as such below; both want a change
 * to `Code.gs`, which means every detachment redeploying, and that is a
 * decision rather than a fix.
 */

import {
  createProxy, validToken, seedRoster, account, ops, resetOps, net,
} from './harness.mjs';

let failures = 0;
const check = (label, fn) => {
  try { fn(); console.log(`  ok   ${label}`); }
  catch (err) { console.log(`  FAIL ${label}: ${err.message}`); failures++; }
};

/** Beta scale: five staff and forty-five cadets, one open request. */
function detachment(cadets = 45) {
  const people = [
    account('instructor', 'instructor@x.edu', ['instructor']),
    account('cadre', 'cadre@x.edu', ['cadre']),
    account('commander', 'commander@x.edu', ['commander']),
    account('admin', 'admin@x.edu', ['admin']),
    account('teach', 'teach@x.edu', ['instructor']),
  ];
  for (let i = 0; i < cadets; i++) {
    people.push(account(cadet(i), `cadet${i}@x.edu`, ['student']));
  }

  const tokens = {};
  for (const person of people) tokens[`tok-${person.username}`] = validToken(person.email);

  const proxy = createProxy({ tokens });
  seedRoster(proxy.root, people);
  proxy.root.put(['requests'], 'req_llab.json', {
    id: 'req_llab', formId: 'form_1', title: 'LLab 3 — Drill Block', status: 'open',
    asClass: 'AS200', anonymous: true, space: 'shared', assignedUsernames: [],
  });
  proxy.root.put(['forms'], 'form_1.json', { id: 'form_1', name: 'Drill Block', sections: [] });
  return proxy;
}

const cadet = (i) => `cadet${String(i).padStart(2, '0')}`;
const as = (username) => `tok-${username}`;

const submit = (proxy, username) => proxy.post({
  action: 'submit', idToken: as(username),
  requestId: 'req_llab', formId: 'form_1', answers: { q1: 7 },
});

/* ---------- correctness at volume ---------- */

check('forty-five cadets submit, and forty-five submissions survive', () => {
  const proxy = detachment();
  let accepted = 0;
  for (let i = 0; i < 45; i++) if (submit(proxy, cadet(i)).ok) accepted += 1;
  if (accepted !== 45) throw new Error(`${accepted}/45 were accepted`);

  // Counted from the store rather than from the answers, because the failure
  // this is really watching for is two cadets being handed the same filename.
  // That is not hypothetical: it is what this harness did until the fake
  // getUuid was given its counter in the leading characters, and at eight
  // cadets it looked exactly like success.
  const files = proxy.root.snapshot();
  const responses = Object.keys(files).filter((p) => p.startsWith('responses/'));
  const receipts = Object.keys(files).filter((p) => p.startsWith('receipts/'));
  if (responses.length !== 45) throw new Error(`${responses.length} response files, not 45`);
  if (receipts.length !== 45) throw new Error(`${receipts.length} receipt files, not 45`);

  const ids = new Set(responses.map((p) => files[p].id));
  if (ids.size !== 45) throw new Error(`${ids.size} distinct response ids among 45 responses`);
});

check('a cadet who submits twice is refused the second time', () => {
  const proxy = detachment();
  if (!submit(proxy, cadet(0)).ok) throw new Error('the first submission was refused');
  const second = submit(proxy, cadet(0));
  if (second.ok) throw new Error('the second submission was accepted');
  if (!/already submitted/i.test(second.error)) throw new Error(second.error);
});

/**
 * The property that licenses retrying a busy submission on the client.
 *
 * A retry is normally the wrong answer for a submission: an attempt that
 * succeeded but whose answer was lost comes back as "you have already
 * submitted", which tells a cadet their feedback failed when it is already
 * filed. That reasoning is in `data-source.js`, and it holds.
 *
 * It does not hold for *this* refusal. Failing to take the lock happens before
 * anything is written, so there is provably nothing to duplicate — and the
 * client may therefore retry this one message and no other. This test is what
 * makes that claim true rather than assumed, so it guards a client behaviour
 * from the server side.
 */
check('a submission refused for a busy lock writes absolutely nothing', () => {
  const proxy = detachment();
  const before = JSON.stringify(proxy.root.snapshot());

  proxy.holdLock();
  const refused = submit(proxy, cadet(0));
  proxy.releaseLock();

  if (refused.ok) throw new Error('the submission went through while the lock was held');
  if (!/busy/i.test(refused.error)) throw new Error(`refused for another reason: ${refused.error}`);

  const after = JSON.stringify(proxy.root.snapshot());
  if (before !== after) throw new Error('a refused submission left something behind');

  // And the cadet is still able to submit once the lock frees, which is the
  // other half of what a retry needs.
  if (!submit(proxy, cadet(0)).ok) throw new Error('the retry after the lock freed was refused');
});

/* ---------- what it costs ---------- */

check('the submit critical section stays small enough to let a flight through', () => {
  const proxy = detachment();
  submit(proxy, cadet(0));
  const held = proxy.lockedOps.at(-1);

  // Every submission in the detachment queues behind this. Thirteen Drive round
  // trips is roughly a second and a half on a real deployment, which is about
  // as much as a forty-five-cadet flight can absorb inside waitLock's twenty.
  if (held > 16) throw new Error(`${held} Drive operations under the lock, budget 16`);
  console.log(`       submit holds the lock for ${held} Drive operations`);
});

check('one cadet’s whole drill night is two posts and one token verification', () => {
  const proxy = detachment();
  resetOps();
  proxy.fetches.length = 0;

  // The sequence the client sends: read what I have been assigned, then answer
  // it. Anything more is a simultaneous-execution slot taken from someone else.
  proxy.post({ action: 'bundle', idToken: as(cadet(1)) });
  submit(proxy, cadet(1));

  // Raised from 40 to 44 on 11 Dec 2026, when the sign-in record landed at the
  // identity gate. The whole increase is the first `bundle` and it is spent
  // once: 8 operations to write the marker and the one `account.first_signin`
  // entry this account will ever produce, plus 4 more here because this
  // fixture is also the first sign-in the *detachment* has ever had and
  // creates `activity/seen/` and the audit month folder on the way through.
  // Every call this cadet makes after it pays nothing — the script cache
  // answers, and `submit` is deliberately not a sign-in-shaped action, so the
  // half of this sequence that holds the lock is untouched. Measured, not
  // estimated: see the sign-in check below for the split.
  const cost = ops();
  if (cost > 44) throw new Error(`${cost} Drive operations for one cadet, budget 44`);

  // One verification, not two: the script caches a verified token by its own
  // digest, and that cache is the only thing standing between a public endpoint
  // and a detachment's daily UrlFetch quota.
  if (proxy.fetches.length !== 1) {
    throw new Error(`${proxy.fetches.length} tokeninfo calls for one cadet's session`);
  }
  console.log(`       one cadet: ${cost} Drive operations, ${proxy.fetches.length} token verification`);
});

/*
 * The baseline stage 2 will be judged against, recorded before it is moved.
 *
 * Stage 2 replaces sequential `getFilesByName` reads with batched Drive REST
 * calls over `UrlFetchApp`. That will make `ops()` fall sharply, and `ops()`
 * alone cannot tell a genuine saving from the same work relocated onto a
 * surface it does not count. So both numbers are pinned here while the old
 * implementation is still the one running: afterwards, a drop in operations is
 * only real if these have not blown up to pay for it.
 *
 * The assertions are ceilings rather than equalities. An exact count would fail
 * on every unrelated change and be relaxed until it meant nothing.
 */
/*
 * The cost stage 2 moved, held to a shape rather than a number.
 *
 * Before stage 2 this asserted one outbound request per cadet, because every
 * read was Apps Script's own Drive binding and the only thing leaving the
 * script was one tokeninfo verification. Stage 2 reads through Drive REST, so
 * outbound calls are now the main cost and an exact count would be rewritten
 * every time a folder is added — until it meant nothing.
 *
 * What matters is that a cadet's outbound cost is **flat in the size of the
 * detachment**. One list call plus one fetchAll per folder read is O(folders);
 * a regression to one call per document would be O(responses), invisible in
 * ops() and fatal at a real detachment's scale. So the test grows the data and
 * asserts the call count does not follow.
 */
check('reading every response is a fixed number of outbound calls, not one per document', () => {
  // THE stage 2 invariant, and the only one ops() cannot see.
  //
  // allResponses is the screen that took 49.1s client-side on 15 Oct and ~50s
  // measured server-side against real Drive on 28 Oct. Stage 2 makes it one
  // list call plus one fetchAll per folder, so the outbound cost is O(folders)
  // and flat in the amount of feedback. A regression to one fetch per document
  // is O(responses) — identical in ops(), identical in behaviour, and fatal at
  // a detachment's real size.
  //
  // An earlier version of this test used a cadet's bundle and proved nothing:
  // a cadet bundle deliberately carries no responses, so growing the response
  // count could not move the number either way. It passed against a
  // deliberately regressed build, which is the only reason it was caught.
  const cost = (responses) => {
    const proxy = detachment(responses + 2);
    for (let i = 0; i < responses; i++) submit(proxy, cadet(i));
    resetOps();
    const out = proxy.post({ action: 'allResponses', idToken: as('instructor') });
    if (!out.ok) throw new Error(`allResponses was refused: ${out.error}`);
    const n = net();
    return { batches: n.batches, calls: n.calls, ops: ops(), rows: (out.responses || []).length };
  };

  const small = cost(5);
  const large = cost(40);

  if (large.rows <= small.rows) {
    throw new Error(`the larger detachment returned ${large.rows} responses, not more than ${small.rows} `
      + '— the test is not reading what it thinks it is');
  }

  // Batches flat: one list plus one fetchAll per folder, whatever is in them.
  if (large.batches > small.batches) {
    throw new Error(`round trips grew with the data: ${small.batches} at ${small.rows} responses `
      + `-> ${large.batches} at ${large.rows}. That is a per-document loop, and ops() cannot see it.`);
  }

  // Requests do grow, and that is the quota cost stage 2 moved onto UrlFetch.
  // Asserted as a shape, not a budget: roughly one per document, never more.
  if (large.calls > large.rows * 2 + 20) {
    throw new Error(`${large.calls} requests for ${large.rows} responses — more than one per document`);
  }

  console.log(`       allResponses: ${small.batches} round trips at ${small.rows} responses, `
    + `${large.batches} at ${large.rows} — flat; requests ${small.calls} -> ${large.calls}`);
});

/*
 * Stage 2c, held to the shape it fixed.
 *
 * readFolderDocs resolves a path from the root with one DriveApp lookup per
 * segment. Called once per request folder, that made path-walking 43% of
 * allResponses and — worse — made it grow with the number of requests a
 * detachment accumulates over a term: 15 lookups at 6 requests, 43 at 20.
 *
 * The callers already held those folders. Now they pass them. The assertion is
 * that the Apps Script surface stays flat as requests multiply, because that is
 * the property that was missing, not the absolute number.
 */
check('reading every response does not walk more paths as requests accumulate', () => {
  const cost = (requests) => {
    const proxy = detachment(12);
    for (let r = 0; r < requests; r++) {
      proxy.root.put(['requests'], `req_${r}.json`, {
        id: `req_${r}`, formId: 'form_1', title: `R${r}`, status: 'open',
        asClass: 'AS200', anonymous: true, space: 'shared', assignedUsernames: [],
      });
      proxy.root.put(['responses', `req_${r}`], 'cadet00.json',
        { id: `resp_${r}`, requestId: `req_${r}`, answers: { q1: 7 } });
    }
    resetOps();
    const out = proxy.post({ action: 'allResponses', idToken: as('instructor') });
    if (!out.ok) throw new Error(`allResponses was refused: ${out.error}`);
    return ops();
  };

  const [six, twenty] = [cost(6), cost(20)];
  if (twenty > six) {
    throw new Error(`Apps Script calls grew with requests: ${six} at 6 -> ${twenty} at 20. `
      + 'That is readFolderDocs re-resolving a path its caller already holds.');
  }
  console.log(`       allResponses: ${six} Apps Script calls at 6 requests, ${twenty} at 20 — flat`);
});

check('a whole flight submitting costs what forty-five of one cadet costs', () => {
  const proxy = detachment();
  resetOps();
  for (let i = 0; i < 45; i++) submit(proxy, cadet(i));
  const cost = ops();

  // Linear, not quadratic. A shared index or a counter updated per submission
  // would show up here as a cost that climbs with the number already filed, and
  // the storage layer deliberately has neither.
  if (cost > 45 * 20) throw new Error(`${cost} operations for 45 submissions — worse than linear`);
  console.log(`       45 submissions: ${cost} Drive operations, ${Math.round(cost / 45)} each`);
});

/* ---------- two costs that are higher than they should be ---------- */

/**
 * Pinned at today's number rather than at a good one.
 *
 * `doPost` reads the roster to find the caller before it checks whether the
 * caller may do anything, so an action refused on role still costs a full
 * `users.json` download. It cannot simply be reordered — the role check needs
 * the roles, which is what the read returns. The fix is to memoise the read for
 * the life of the execution, and that is a `Code.gs` change, which means every
 * detachment redeploying.
 *
 * Worth knowing it is cheap in absolute terms: three operations. It is here so
 * that if a refusal ever starts costing more, somebody finds out.
 */
check('a refused action costs one roster read and no more', () => {
  const proxy = detachment();
  resetOps();
  const refused = proxy.post({ action: 'roster', idToken: as(cadet(0)) });
  if (refused.ok) throw new Error('a cadet was allowed to read the roster');
  const cost = ops();
  if (cost > 4) throw new Error(`${cost} operations to refuse one cadet, budget 4`);
  console.log(`       a refusal costs ${cost} operations — a full users.json read`);
});

/*
 * By-instructor, which used to be the expensive one.
 *
 * This check previously asserted that the cost grew *linearly* with requests
 * and watched for it growing faster. That was the right test for a known
 * inefficiency being tolerated: `requestInPeopleScope` called `findByUsername`
 * per request and each one re-read the whole roster, and the per-request forms
 * read did the same, so twenty requests meant twenty downloads of users.json
 * and twenty form lookups inside one execution.
 *
 * Stages 2b and 2c removed both. The roster is read once and passed down, the
 * per-request response folders are read in a single query across all of them,
 * and a space's forms are read in one pass. So the assertion changes from
 * "linear, and no worse" to **flat**, which is a stronger claim and the one
 * worth defending: a regression to per-request work would be invisible in
 * behaviour and would only show up at a detachment with a term's worth of
 * requests behind it.
 */
check('By-instructor costs the same whether a term holds five requests or twenty', () => {
  const cost = (requests) => {
    const proxy = detachment(1);
    for (let i = 0; i < requests; i++) {
      proxy.root.put(['requests'], `req_${i}.json`, {
        id: `req_${i}`, formId: `form_${i}`, title: `R${i}`, status: 'open',
        asClass: 'AS200', anonymous: false, space: 'shared',
        assignedUsernames: [], subject: 'teach',
      });
      // A form each, not one shared form. The old fixture reused `form_1` and
      // so could not see the per-form read at all.
      proxy.root.put(['forms'], `form_${i}.json`, { id: `form_${i}`, name: `F${i}`, sections: [] });
      // Responses too. Without them `responsesHome` has no subfolders, the
      // per-request read never runs, and this check measures a path it is not
      // about — which is exactly how an earlier draft passed against a
      // deliberately reverted build.
      proxy.root.put(['responses', `req_${i}`], 'cadet00.json',
        { id: `resp_${i}`, requestId: `req_${i}`, answers: { q1: 7 } });
    }
    resetOps();
    const out = proxy.post({ action: 'people', idToken: as('cadre') });
    if (!out.ok) throw new Error(`the people action was refused: ${out.error}`);
    return { ops: ops(), batches: net().batches };
  };

  const five = cost(5);
  const twenty = cost(20);

  if (twenty.ops > five.ops) {
    throw new Error(`Apps Script calls grew with requests: ${five.ops} at 5 -> ${twenty.ops} at 20 `
      + '— something is reading per request again');
  }
  if (twenty.batches > five.batches) {
    throw new Error(`round trips grew with requests: ${five.batches} at 5 -> ${twenty.batches} at 20 `
      + '— the per-folder read is back');
  }
  console.log(`       By-instructor: ${five.ops} Apps Script calls and ${five.batches} round trips `
    + `at 5 requests, ${twenty.ops} and ${twenty.batches} at 20 — flat`);
});

/*
 * The audit read, which was the slowest round trip Det 752 ever reported.
 *
 * The 7 Dec 2026 diagnostics file measured it from the outside: six `audit`
 * round trips of 16.1, 19.2, 19.9, 23.2, 25.1 and **39.0 s** against a 60 s
 * client timeout — for a *three* month read of 249 entries. The Activity panel
 * asks for twelve months and the CSV export for twenty-four, so the deployed
 * 1.4.0 was inside a factor of two of a screen that could not load at all.
 *
 * The cost was one path walk, one listing and one batched read **per month**,
 * and half of it was re-resolving `root -> audit` for a folder the loop had
 * just had in its hand. Flat in months now, which is the claim worth
 * defending: a regression to per-month work is invisible in behaviour and
 * shows up only at a detachment with a year of history.
 */
check('the audit read costs the same for three months as for twenty-four', () => {
  const build = () => {
    const proxy = detachment(1);
    // Det 752's real shape on 7 Dec 2026: 249 entries, October heaviest.
    const seed = (back, count) => {
      const now = new Date();
      const key = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1))
        .toISOString().slice(0, 7);
      for (let i = 0; i < count; i++) {
        proxy.root.put(['audit', key], `aud_${key}_${i}.json`, {
          id: `aud_${key}_${i}`, action: 'account.created', at: `${key}-15T12:00:00.000Z`,
          actor: { username: 'admin' }, summary: 'x', severe: false,
        });
      }
    };
    seed(0, 24);
    seed(1, 60);
    seed(2, 165);
    return proxy;
  };

  const cost = (months) => {
    const proxy = build();
    resetOps();
    const out = proxy.post({ action: 'audit', idToken: as('admin'), months });
    if (!out.ok) throw new Error(`the audit read was refused: ${out.error}`);
    if (out.entries.length !== 249) {
      throw new Error(`read ${out.entries.length} of 249 seeded entries, so this measures nothing`);
    }
    return { ops: ops(), batches: net().batches };
  };

  const three = cost(3);
  const twentyFour = cost(24);

  if (twentyFour.ops > three.ops || twentyFour.batches > three.batches) {
    throw new Error(`24 months cost ${twentyFour.ops} calls and ${twentyFour.batches} round trips `
      + `against ${three.ops} and ${three.batches} for 3 — the per-month walk is back`);
  }
  // A ceiling as well as a comparison: flat and expensive would pass the test
  // above. Three months of entries should be one enumeration, one listing and
  // one batched read, plus the roster read doPost makes to find the caller.
  if (three.batches > 4) {
    throw new Error(`${three.batches} round trips for the whole audit read, budget 4`);
  }
  console.log(`       audit: ${three.ops} Apps Script calls and ${three.batches} round trips `
    + `for 249 entries, the same at 24 months as at 3`);
});

/*
 * The overview, which every staff member loads on the Home screen.
 *
 * 1.5.0 added four counts to it, one of which walks every request's responses
 * folder. That is affordable only because `countDocsInFolders_` lists names and
 * never fetches a body — so the cost has to stay flat in the amount of feedback
 * collected, not merely small today.
 */
check('the overview costs the same whether a term holds ten answers or four hundred', () => {
  const cost = (perRequest) => {
    const proxy = detachment(1);
    for (let r = 0; r < 20; r++) {
      proxy.root.put(['requests'], `req_${r}.json`, {
        id: `req_${r}`, formId: 'form_1', title: `R${r}`, status: 'open',
        asClass: 'AS200', space: 'shared', assignedUsernames: [],
      });
      for (let i = 0; i < perRequest; i++) {
        proxy.root.put(['responses', `req_${r}`], `res_${i}.json`,
          { id: `res_${r}_${i}`, requestId: `req_${r}`, answers: { q1: 7 } });
      }
    }
    resetOps();
    const out = proxy.post({ action: 'overview', idToken: as('admin') });
    if (!out.ok) throw new Error(`the overview was refused: ${out.error}`);
    if (out.stats.responses !== 20 * perRequest) {
      throw new Error(`counted ${out.stats.responses} of ${20 * perRequest}`);
    }
    return { ops: ops(), batches: net().batches, calls: net().calls, bytes: net().bytes };
  };

  const light = cost(1);
  const heavy = cost(20);

  if (heavy.batches > light.batches) {
    throw new Error(`round trips grew with answers: ${light.batches} at 20 answers -> `
      + `${heavy.batches} at 400 — something is reading response bodies`);
  }

  // **Outbound calls, not bytes, and the first draft of this check got it
  // wrong.** Bytes grow either way: a listing of 400 names is twenty times the
  // listing of 20, measured at 23,085 against 4,645 here, so a byte ceiling
  // fails against a correct implementation. What separates counting from
  // reading is the call count — `fetchAll` is one round trip but Apps Script
  // charges quota per request inside it, so reading 400 documents is 400
  // outbound calls where counting them is one listing.
  if (heavy.calls > light.calls) {
    throw new Error(`outbound calls grew with answers: ${light.calls} at 20 answers -> `
      + `${heavy.calls} at 400 — the count is fetching document bodies`);
  }
  // **An absolute ceiling as well as a comparison, and this is the assertion
  // that was missing.** The first version of this check asserted only that the
  // cost was flat in the number of answers — which was true, and which let a
  // real regression through: adding the response count took `overview` from 12
  // round trips to 13 and from 17 Apps Script calls to 25, flat in answers the
  // whole way. Flatness is the growth shape; it says nothing about the level.
  // Stages 2b and 2c applied to `readStats` brought it below the deployed
  // 1.4.0's 12. It measures 4 here and the ceiling is 4: the figure of 3 this
  // comment used to quote was from the six-request profile run, not from this
  // check, and a ceiling has to be justified by the thing that enforces it.
  //
  // Twenty requests here, so the ceiling is a claim about a term's worth of
  // folders and not about today: one listing and one batched read across every
  // requests and forms folder, one listing for the response count, and nothing
  // per folder.
  if (light.batches > 4) {
    throw new Error(`${light.batches} round trips for the overview, budget 4 — the deployed `
      + '1.4.0 spent one listing and one batched read per folder, and that is what this '
      + 'ceiling exists to stop coming back');
  }
  console.log(`       overview: ${light.batches} round trips and ${light.calls} outbound calls at `
    + `20 answers, ${heavy.batches} and ${heavy.calls} at 400`);
});

check('asking who has signed in costs one listing, whatever the roster size', () => {
  // The account-usage read. Two things to hold here, and the second is the one
  // that matters: the cost must not grow with the roster, and the plain roster
  // read — which is also a sign-in-shaped action — must not get more expensive
  // for clients that never ask.
  const measure = (cadets, activity) => {
    const proxy = detachment(cadets);
    // Everyone has signed in, which is the expensive end: the listing returns
    // a name per account.
    for (let i = 0; i < cadets; i++) {
      proxy.root.put(['activity', 'seen'], `usr_${cadet(i)}.json`, {});
    }
    proxy.post({ action: 'roster', idToken: as('commander'), activity: true });  // warm the token cache
    resetOps();
    const body = { action: 'roster', idToken: as('commander') };
    if (activity) body.activity = true;
    const out = proxy.post(body);
    if (!out.ok) throw new Error(out.error);
    return { ops: ops(), ...net() };
  };

  const plain = measure(45, false);
  const small = measure(45, true);
  const large = measure(450, true);

  if (plain.batches !== 0 || plain.calls !== 0) {
    throw new Error(`the plain roster read now spends ${plain.batches} REST round trips — `
      + 'it is a sign-in-shaped action and asking for activity is supposed to be opt-in');
  }
  if (large.batches !== small.batches) {
    throw new Error(`round trips grew with the roster: ${small.batches} at 45 accounts -> `
      + `${large.batches} at 450 — the marker names are being read as documents`);
  }
  if (small.batches > 1) {
    throw new Error(`${small.batches} round trips to answer who has signed in, budget 1 — `
      + 'the whole point of a marker store is that the names are the answer');
  }
  if (small.ops > plain.ops + 2) {
    throw new Error(`${small.ops - plain.ops} Apps Script calls added, budget 2 — that is the `
      + 'two-segment path lookup to activity/seen and nothing else');
  }
  console.log(`       who-has-signed-in: +${small.ops - plain.ops} Apps Script calls and `
    + `${small.batches} REST round trip at 45 accounts, ${large.batches} at 450`);
});

check('recording a sign-in is paid once, holds no lock, and is flat in the roster', () => {
  // New write behaviour on the hottest path there is: the identity gate runs
  // ahead of every action in the app. Three things have to hold.
  //
  //   - **Paid once per account, not once per screen.** A cadet opening the app
  //     makes several calls; a staff member moving between screens makes
  //     dozens. The script cache is what makes that free, and the cache key
  //     carries the Google `sub` as well as the account id — so an imposter
  //     cannot arrive behind the real holder and find the check already done.
  //   - **No lock, ever.** `submit` holds the script lock across all of its
  //     Drive work and that number is how many cadets can submit at once. A
  //     stamp that took the lock would put every sign-in in the detachment into
  //     that queue, on the one night everybody opens the app at the same time.
  //   - **Flat in roster size**, like everything else on this path.
  //
  // The difference between a first call and a second is the stamp exactly:
  // token verification is an outbound call, counted by `net()` rather than by
  // `ops()`, so it does not move this number.
  const measure = (cadets) => {
    const proxy = detachment(cadets);
    resetOps();
    proxy.lockedOps.length = 0;
    proxy.post({ action: 'bundle', idToken: as(cadet(1)) });
    const first = ops();
    const locked = proxy.lockedOps.length;
    resetOps();
    proxy.post({ action: 'bundle', idToken: as(cadet(1)) });
    return { first, later: ops(), locked };
  };

  const small = measure(45);
  const large = measure(450);
  const stamp = small.first - small.later;

  if (stamp <= 0) {
    throw new Error('a first sign-in cost no more than a second one, so nothing was recorded '
      + 'and every assertion below is vacuous');
  }
  if (small.locked !== 0) {
    throw new Error(`the sign-in record took the script lock ${small.locked} time(s) — that is `
      + 'the gate every cadet queues behind to submit');
  }
  if (large.first - large.later !== stamp) {
    throw new Error(`the stamp costs ${stamp} operations at 45 accounts and `
      + `${large.first - large.later} at 450 — it is one file per person and must not read the `
      + 'roster folder to find it');
  }
  // 12 at the worst moment there is, which is what this fixture measures: the
  // first sign-in a detachment ever has creates `activity/seen/` and the audit
  // month folder as well as writing into them. The recurring cost is 8 — two
  // folder lookups and the marker, then the same again for the one
  // `account.first_signin` entry — and it is spent once per account, ever.
  if (stamp > 12) {
    throw new Error(`${stamp} operations to record one sign-in, budget 12 — the marker, the one `
      + 'audit entry that account will ever produce, and the folders they live in');
  }
  if (small.later !== large.later) {
    throw new Error(`a cadet's second call costs ${small.later} operations at 45 accounts and `
      + `${large.later} at 450`);
  }
  if (small.first > 22) {
    throw new Error(`${small.first} operations for a cadet's first call, budget 22`);
  }
  console.log(`       one sign-in: ${stamp} operations once, 0 on every call after it, `
    + `no lock held, flat from 45 accounts to 450`);
});

check('pruning the audit log is one pass, holds no lock, and is flat in the roster', () => {
  // An annual administrator action, so the absolute number barely matters —
  // but two properties do, and both are the kind that only a cost model
  // catches.
  //
  //   - **No lock.** This deletes a year-old records folder. If it took
  //     `submit`'s lock to do it, one administrator tidying up in July would
  //     stand in front of every cadet trying to submit.
  //   - **One pass, not one walk per month.** The months are found by a single
  //     enumeration of `audit`'s children — the same change stage 2c made to
  //     the read — so the cost is one listing plus one trash per month, and a
  //     detachment with ten years of history pays ten years' trashing and not
  //     ten years of folder lookups.
  const measure = (cadets, years = 6) => {
    const proxy = detachment(cadets);
    for (let y = 2015; y < 2015 + years; y++) {
      proxy.root.put(['audit', `${y}-03`], `aud_${y}.json`, {
        schemaVersion: 4, id: `aud_${y}`, action: 'account.created',
        at: `${y}-03-15T00:00:00.000Z`, actor: { username: 'admin' }, severe: false,
      });
    }
    resetOps();
    proxy.lockedOps.length = 0;
    const out = proxy.post({ action: 'auditPrune', idToken: as('admin') });
    if (!out.ok) throw new Error(`the prune was refused: ${out.error}`);
    if (out.months.length !== years) {
      throw new Error(`${out.months.length} months pruned, expected ${years} — the fixture is `
        + 'wrong and every number below is measuring nothing');
    }
    return { ops: ops(), locked: proxy.lockedOps.length };
  };

  const small = measure(45);
  const large = measure(450);

  if (small.locked !== 0) {
    throw new Error(`the prune took the script lock ${small.locked} time(s) — that is the gate `
      + 'every cadet queues behind to submit, held to delete year-old records');
  }
  if (small.ops !== large.ops) {
    throw new Error(`pruning costs ${small.ops} operations at 45 accounts and ${large.ops} at `
      + '450 — it must not touch the roster at all');
  }
  // 16 for six months, measured, and the split is the point: 3 to read the
  // roster for the caller's roles, 2 to find `audit` and enumerate it, 6 to
  // trash the six months, and 5 to write the one entry that records the run
  // (the month folder it lands in has to be created first).
  if (small.ops > 16) {
    throw new Error(`${small.ops} operations to prune six months, budget 16`);
  }
  // The number that actually matters. Each extra month costs exactly one
  // trashing and nothing else — no second lookup, no listing of the folder
  // being deleted. A walk per month would show up here as 2 or 3.
  const perMonth = (measure(45, 10).ops - small.ops) / 4;
  if (perMonth !== 1) {
    throw new Error(`each extra month costs ${perMonth} operations, not 1 — the months are being `
      + 'walked rather than enumerated once');
  }
  console.log(`       pruning six months: ${small.ops} operations, 1 per extra month, `
    + 'no lock held, flat from 45 accounts to 450');
});

check('altering one account costs the same at 45 accounts as at 450', () => {
  // Added 10 Dec 2026, when the staging sitting started exercising account
  // edits and this path turned out to have no ceiling at all.
  //
  // `accountUpdate` goes through `withRoster`, and `withRoster` takes
  // **`LockService.getScriptLock()` — the same lock `submit` holds.** So an
  // administrator changing somebody's class year is not a quiet edit off to
  // one side: it occupies the single gate every cadet's submission queues
  // behind, and what it costs there is paid in refused submissions rather
  // than in a slow screen.
  //
  // Two things to hold, and the second is the one that would bite. The whole
  // roster is one document, so the Drive cost must not follow the number of
  // people on it — and `withRoster` deep-clones every account *inside* the
  // lock, which is exactly where a per-account cost would hide if one were
  // ever introduced.
  const measure = (cadets) => {
    const proxy = detachment(cadets);
    const target = proxy.post({ action: 'roster', idToken: as('admin') })
      .users.find((user) => user.username === cadet(0));
    proxy.post({ action: 'roster', idToken: as('admin') });  // warm the token cache
    resetOps();
    proxy.lockedOps.length = 0;
    const out = proxy.post({
      action: 'accountUpdate', idToken: as('admin'),
      id: target.id, patch: { asClass: 'AS300' },
    });
    if (!out.ok) throw new Error(`the edit was refused: ${out.error}`);
    return { ops: ops(), locked: proxy.lockedOps[proxy.lockedOps.length - 1] };
  };

  const small = measure(45);
  const large = measure(450);

  if (large.ops !== small.ops) {
    throw new Error(`editing one account costs ${small.ops} operations at 45 accounts and `
      + `${large.ops} at 450 — the roster is one document and is read and written once`);
  }
  if (large.locked !== small.locked) {
    throw new Error(`the critical section grew with the roster: ${small.locked} operations at `
      + `45 accounts -> ${large.locked} at 450, and every submitting cadet waits behind it`);
  }
  // Absolute as well as flat. A ceiling on the *difference* between two sizes
  // goes green when both of them regress together, which is how a cost check
  // ends up catching nothing.
  if (small.ops > 16) {
    throw new Error(`${small.ops} operations to edit one account, budget 16`);
  }
  if (small.locked > 13) {
    throw new Error(`${small.locked} operations under the script lock to edit one account, `
      + 'budget 13 — this is submit\'s own lock and submit holds it for eleven');
  }
  console.log(`       one account edit: ${small.ops} operations, ${small.locked} of them under `
    + "submit's lock, flat from 45 to 450 accounts");
});

check('deleting an empty request costs the same whatever a term holds', () => {
  // Added 10 Dec 2026, from a staging sitting where one `deleteRequest` took
  // **24.5 s against the 60 s client timeout** — the slowest accepted call in
  // the whole record — while a second delete in the same sitting took 5.9.
  // Both succeeded, which under `removeRequest` means both held zero responses
  // and so did identical work, making the fourfold spread Apps Script latency
  // rather than a cost that grows. This check is what makes that reading
  // something better than an assumption.
  //
  // The shape worth defending is flatness in **requests**, not responses: a
  // request holding answers is refused outright, so the only delete that ever
  // reaches the work is an empty one, and the quantity a detachment
  // accumulates over a term is its request count. `locateRequest` probes a
  // fixed list of spaces; the rest is three path walks, two folder trashes, a
  // record removal and an audit append. None of it should know how long the
  // catalogue is.
  const measure = (requests) => {
    const proxy = detachment(1);
    for (let i = 0; i < requests; i++) {
      proxy.root.put(['requests'], `req_${i}.json`, {
        id: `req_${i}`, formId: 'form_1', title: `R${i}`, status: 'open',
        asClass: 'AS200', anonymous: true, space: 'shared', assignedUsernames: [],
      });
    }
    proxy.post({ action: 'catalog', idToken: as('cadre') });  // warm the token cache
    resetOps();
    proxy.lockedOps.length = 0;
    const out = proxy.post({ action: 'deleteRequest', idToken: as('cadre'), requestId: 'req_0' });
    if (!out.ok) throw new Error(`the delete was refused: ${out.error}`);
    return { ops: ops(), locked: proxy.lockedOps.length };
  };

  const term = measure(5);
  const year = measure(20);

  if (year.ops !== term.ops) {
    throw new Error(`deleting one request costs ${term.ops} operations in a term of five and `
      + `${year.ops} in a term of twenty — something is walking the catalogue to find it`);
  }
  if (term.ops > 20) {
    throw new Error(`${term.ops} operations to delete an empty request, budget 20`);
  }
  // Recorded because it is the useful half of the 24.5 s answer: a slow delete
  // is slow on its own and holds nothing up. If this ever becomes non-zero,
  // deletes start costing submissions and the budget above is the wrong
  // instrument for it.
  if (term.locked !== 0) {
    throw new Error('deleting a request now takes the script lock — it used to hold nothing, '
      + 'and every submitting cadet queues behind that lock');
  }
  console.log(`       one empty request deleted: ${term.ops} operations, flat from 5 requests to `
    + '20, and no script lock held');
});

check('screening a submission does not make the submission cost more', () => {
  // Stage 4 posts flags with the answers. It must not cost a round trip, and
  // above all it must not lengthen the submit critical section, which is what
  // decides how many cadets can submit at once.
  const bare = (() => {
    const proxy = detachment();
    submit(proxy, cadet(0));
    resetOps();
    submit(proxy, cadet(1));
    return { ops: ops(), locked: proxy.lockedOps[proxy.lockedOps.length - 1] };
  })();

  const screened = (() => {
    const proxy = detachment();
    submit(proxy, cadet(0));
    resetOps();
    proxy.post({
      action: 'submit', idToken: as(cadet(1)), requestId: 'req_llab', formId: 'form_1',
      answers: { q1: 7 },
      flags: { v: 1, categories: ['hazing', 'integrity'], answers: 2 },
    });
    return { ops: ops(), locked: proxy.lockedOps[proxy.lockedOps.length - 1] };
  })();

  if (screened.ops !== bare.ops) {
    throw new Error(`a screened submission costs ${screened.ops} against ${bare.ops} — `
      + 'accepting flags is supposed to be free');
  }
  if (screened.locked !== bare.locked) {
    throw new Error(`the critical section grew from ${bare.locked} to ${screened.locked} `
      + 'operations — every cadet in the detachment serialises behind it');
  }
  // Absolute as well as equal, added 10 Dec 2026. "The same as the other one"
  // stays true while both of them get worse, and this project has already
  // shipped a real regression straight through a flatness assertion. The
  // ceilings are what make the two equalities above mean anything.
  if (bare.ops > 18) {
    throw new Error(`${bare.ops} operations to accept one submission, budget 18`);
  }
  if (bare.locked > 12) {
    throw new Error(`${bare.locked} operations under the lock to accept one submission, `
      + 'budget 12 — every cadet in the detachment serialises behind this');
  }
  console.log(`       one submission: ${bare.ops} operations, ${bare.locked} under the lock, `
    + 'and screening adds neither');
});

console.log(failures
  ? `\n${failures} load check(s) failed.`
  : '\nThe proxy costs what it should at a detachment’s real size.');
process.exit(failures ? 1 : 0);
