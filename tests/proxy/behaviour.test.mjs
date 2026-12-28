/**
 * The proxy, executed.
 *
 *     npm run test:proxy
 *
 * `tests/unit/proxy.test.mjs` reads the script and checks the shape of its
 * access model. This runs it. The distinction matters: source checks catch a
 * missing guard, and miss a wrong argument order, an id that escapes its folder,
 * or a role that reaches a space through a path nobody thought about.
 *
 * The real `tools/proxy/Code.gs` runs unmodified against an in-memory Drive.
 * What this cannot check is the environment — quotas, real lock contention
 * across concurrent executions, a deployment misconfigured in the console. A
 * real deployment still has to happen; this means it will be checking those
 * rather than discovering the logic was wrong.
 */

import { createProxy, validToken, seedRoster, account, ops, resetOps, net } from './harness.mjs';

const CID = 'test-client.apps.googleusercontent.com';

let failures = 0;
const check = (label, fn) => {
  try { fn(); console.log(`  ok   ${label}`); }
  catch (err) { console.log(`  FAIL ${label}: ${err.message}`); failures++; }
};

/** A detachment with one of everything, and a token per person. */
function detachment(extraAccounts = [], properties = {}) {
  const people = [
    account('cadet', 'cadet@x.edu', ['student']),
    account('instructor', 'instructor@x.edu', ['instructor']),
    account('cadre', 'cadre@x.edu', ['cadre']),
    account('commander', 'commander@x.edu', ['commander']),
    account('admin', 'admin@x.edu', ['admin']),
    ...extraAccounts,
  ];
  const tokens = {};
  for (const person of people) tokens[`tok-${person.username}`] = validToken(person.email);

  const proxy = createProxy({ tokens, properties });
  seedRoster(proxy.root, people);

  // One request in each space, all addressed to every AS200 cadet.
  for (const [space, segments] of [
    ['shared', ['requests']],
    ['cadre', ['cadre', 'requests']],
    ['commander', ['commander', 'requests']],
  ]) {
    proxy.root.put(segments, `req_${space}.json`, {
      id: `req_${space}`, formId: 'form_1', title: `${space} feedback`,
      status: 'open', asClass: 'AS200', anonymous: true, space,
      assignedUsernames: [],
    });
  }
  proxy.root.put(['forms'], 'form_1.json', { id: 'form_1', name: 'Form', sections: [] });
  return proxy;
}

const as = (person) => `tok-${person}`;
const ids = (result) => (result.catalog?.requests || []).map((r) => r.id).sort();

/* ------------------------------------------------------------------ *
 * identity
 * ------------------------------------------------------------------ */

check('a request with no token is refused', () => {
  const proxy = detachment();
  const out = proxy.post({ action: 'catalog' });
  if (out.ok) throw new Error('accepted');
  if (!/sign-in/i.test(out.error)) throw new Error(out.error);
});

check('a token Google will not verify is refused', () => {
  const proxy = detachment();
  const out = proxy.post({ action: 'catalog', idToken: 'made-up' });
  if (out.ok) throw new Error('accepted an unverifiable token');
});

check('a token for another application is refused', () => {
  const proxy = createProxy({ tokens: { bad: { ...validToken('x@x.edu'), aud: 'someone-else' } } });
  seedRoster(proxy.root, [account('x', 'x@x.edu', ['admin'])]);
  const out = proxy.post({ action: 'catalog', idToken: 'bad' });
  if (out.ok) throw new Error('accepted a token minted for a different client');
  if (!/different application/i.test(out.error)) throw new Error(out.error);
});

check('an expired token is refused', () => {
  const expired = { ...validToken('x@x.edu'), exp: String(Math.floor(Date.now() / 1000) - 60) };
  const proxy = createProxy({ tokens: { old: expired } });
  seedRoster(proxy.root, [account('x', 'x@x.edu', ['admin'])]);
  const out = proxy.post({ action: 'catalog', idToken: 'old' });
  if (out.ok) throw new Error('accepted an expired token');
  if (!/expired/i.test(out.error)) throw new Error(out.error);
});

check('an unverified email is refused', () => {
  const unverified = { ...validToken('x@x.edu'), email_verified: 'false' };
  const proxy = createProxy({ tokens: { u: unverified } });
  seedRoster(proxy.root, [account('x', 'x@x.edu', ['admin'])]);
  const out = proxy.post({ action: 'catalog', idToken: 'u' });
  if (out.ok) throw new Error('accepted an unverified address');
});

check('an address not on the roster is refused', () => {
  const proxy = createProxy({ tokens: { ghost: validToken('ghost@x.edu') } });
  seedRoster(proxy.root, [account('x', 'x@x.edu', ['admin'])]);
  const out = proxy.post({ action: 'catalog', idToken: 'ghost' });
  if (out.ok) throw new Error('accepted someone not on the roster');
  if (!/roster/i.test(out.error)) throw new Error(out.error);
});

check('a deactivated account is refused', () => {
  const proxy = createProxy({ tokens: { off: validToken('off@x.edu') } });
  seedRoster(proxy.root, [account('off', 'off@x.edu', ['admin'], { active: false })]);
  const out = proxy.post({ action: 'catalog', idToken: 'off' });
  if (out.ok) throw new Error('accepted a deactivated account');
  if (!/deactivated/i.test(out.error)) throw new Error(out.error);
});

/* ------------------------------------------------------------------ *
 * role gating
 * ------------------------------------------------------------------ */

check('a cadet cannot read the catalogue', () => {
  const proxy = detachment();
  if (proxy.post({ action: 'catalog', idToken: as('cadet') }).ok) {
    throw new Error('a cadet read the instructor catalogue');
  }
});

check('a cadet cannot read anyone\'s responses', () => {
  const proxy = detachment();
  for (const action of ['responses', 'allResponses']) {
    if (proxy.post({ action, idToken: as('cadet'), requestId: 'req_shared' }).ok) {
      throw new Error(`a cadet called ${action}`);
    }
  }
});

check('an instructor cannot read the audit log', () => {
  const proxy = detachment();
  if (proxy.post({ action: 'audit', idToken: as('instructor') }).ok) {
    throw new Error('an instructor read the audit log');
  }
});

check('an instructor cannot change the roster', () => {
  const proxy = detachment();
  for (const action of ['accountCreate', 'accountUpdate', 'accountDelete', 'rollover']) {
    if (proxy.post({ action, idToken: as('instructor'), account: {}, id: 'x' }).ok) {
      throw new Error(`an instructor called ${action}`);
    }
  }
});

check('cadre inherit instructor access without holding the role', () => {
  const proxy = detachment();
  if (!proxy.post({ action: 'catalog', idToken: as('cadre') }).ok) {
    throw new Error('a cadre-only account could not read the catalogue');
  }
});

check('an unknown action is refused', () => {
  const proxy = detachment();
  if (proxy.post({ action: 'dropDatabase', idToken: as('admin') }).ok) {
    throw new Error('an unknown action was accepted');
  }
});

/* ------------------------------------------------------------------ *
 * locked spaces
 * ------------------------------------------------------------------ */

check('an instructor sees only shared feedback', () => {
  const proxy = detachment();
  const seen = ids(proxy.post({ action: 'catalog', idToken: as('instructor') }));
  if (seen.join() !== 'req_shared') throw new Error(`saw ${seen.join(', ')}`);
});

check('cadre see shared and cadre feedback, not the commander\'s', () => {
  const proxy = detachment();
  const seen = ids(proxy.post({ action: 'catalog', idToken: as('cadre') }));
  if (seen.join() !== 'req_cadre,req_shared') throw new Error(`saw ${seen.join(', ')}`);
});

check('the commander sees everything', () => {
  const proxy = detachment();
  const seen = ids(proxy.post({ action: 'catalog', idToken: as('commander') }));
  if (seen.join() !== 'req_cadre,req_commander,req_shared') throw new Error(`saw ${seen.join(', ')}`);
});

check('an instructor naming a commander request gets nothing', () => {
  // Naming an id you cannot see must not reach past the space check.
  const proxy = detachment();
  const out = proxy.post({ action: 'responses', idToken: as('instructor'), requestId: 'req_commander' });
  if (out.ok) throw new Error('an instructor read commander responses');
  if (!/not available/i.test(out.error)) throw new Error(out.error);
});

check('an instructor cannot delete a commander request', () => {
  const proxy = detachment();
  const out = proxy.post({ action: 'deleteRequest', idToken: as('instructor'), requestId: 'req_commander' });
  if (out.ok) throw new Error('an instructor deleted a commander request');
  if (proxy.root.read(['commander', 'requests'], 'req_commander.json') === null) {
    throw new Error('the commander request was removed anyway');
  }
});

check('an instructor cannot file feedback into a locked space', () => {
  const proxy = detachment();
  const out = proxy.post({
    action: 'saveRequest', idToken: as('instructor'),
    request: { id: 'req_sneak', formId: 'form_1', space: 'commander' },
  });
  if (out.ok) throw new Error('an instructor filed into the commander space');
  if (proxy.root.read(['commander', 'requests'], 'req_sneak.json')) {
    throw new Error('the request landed in the commander space anyway');
  }
});

check('feedback cannot be moved between spaces once it exists', () => {
  // Moving it would carry its responses somewhere they were never readable.
  const proxy = detachment();
  const out = proxy.post({
    action: 'saveRequest', idToken: as('commander'),
    request: { id: 'req_shared', formId: 'form_1', space: 'commander' },
  });
  if (out.ok) throw new Error('a request was moved between spaces');
  if (!/cannot be moved/i.test(out.error)) throw new Error(out.error);
});

check('an unknown space falls back to shared rather than creating one', () => {
  const proxy = detachment();
  proxy.post({
    action: 'saveRequest', idToken: as('commander'),
    request: { id: 'req_odd', formId: 'form_1', space: 'nonsense' },
  });
  if (!proxy.root.read(['requests'], 'req_odd.json')) {
    throw new Error('it did not land in the shared space');
  }
  if (proxy.root.read(['nonsense', 'requests'], 'req_odd.json')) {
    throw new Error('a folder was created from a made-up space name');
  }
});

/* ------------------------------------------------------------------ *
 * cadets and the spaces
 * ------------------------------------------------------------------ */

check('a cadet is offered requests from every space', () => {
  // A commander's request is still meant to be answered.
  const proxy = detachment();
  const bundle = proxy.post({ action: 'bundle', idToken: as('cadet') }).bundle;
  const seen = bundle.requests.map((r) => r.id).sort();
  if (seen.join() !== 'req_cadre,req_commander,req_shared') throw new Error(`saw ${seen.join(', ')}`);
});

check('a cadet bundle carries no responses at all', () => {
  const proxy = detachment();
  proxy.post({ action: 'submit', idToken: as('cadet'), requestId: 'req_shared', answers: { q1: 5 } });
  const bundle = proxy.post({ action: 'bundle', idToken: as('cadet') }).bundle;
  if ('responses' in bundle) throw new Error('the bundle contains a responses key');
  if (JSON.stringify(bundle).includes('res_')) throw new Error('a response id leaked into the bundle');
});

check('an answer is filed in its request\'s own space', () => {
  const proxy = detachment();
  proxy.post({ action: 'submit', idToken: as('cadet'), requestId: 'req_commander', answers: { q1: 9 } });
  const shared = proxy.root.snapshot();
  const inCommander = Object.keys(shared).some((k) => k.startsWith('commander/responses/'));
  const inShared = Object.keys(shared).some((k) => /^responses\//.test(k));
  if (!inCommander) throw new Error('the answer did not land in the commander space');
  if (inShared) throw new Error('the answer also landed in the shared space');
});

check('an instructor cannot read a cadet\'s answer to a commander request', () => {
  const proxy = detachment();
  proxy.post({ action: 'submit', idToken: as('cadet'), requestId: 'req_commander', answers: { q1: 9 } });
  const out = proxy.post({ action: 'allResponses', idToken: as('instructor') });
  if (!out.ok) throw new Error(out.error);
  if (out.responses.length) throw new Error(`instructor received ${out.responses.length} responses`);
});

check('the commander can read it', () => {
  const proxy = detachment();
  proxy.post({ action: 'submit', idToken: as('cadet'), requestId: 'req_commander', answers: { q1: 9 } });
  const out = proxy.post({ action: 'allResponses', idToken: as('commander') });
  if (out.responses.length !== 1) throw new Error(`commander received ${out.responses.length}`);
});

/* ------------------------------------------------------------------ *
 * submissions
 * ------------------------------------------------------------------ */

check('one submission per cadet per form', () => {
  const proxy = detachment();
  const first = proxy.post({ action: 'submit', idToken: as('cadet'), requestId: 'req_shared', answers: { q1: 5 } });
  const second = proxy.post({ action: 'submit', idToken: as('cadet'), requestId: 'req_shared', answers: { q1: 1 } });
  if (!first.ok) throw new Error(first.error);
  if (second.ok) throw new Error('a second submission was accepted');
});

check('an anonymous form stores no respondent, whatever the client sends', () => {
  const proxy = detachment();
  proxy.post({
    action: 'submit', idToken: as('cadet'), requestId: 'req_shared',
    answers: { q1: 5 },
    respondent: { username: 'cadet', name: 'Cadet' },   // ignored on purpose
  });
  const stored = Object.entries(proxy.root.snapshot())
    .find(([k]) => k.startsWith('responses/req_shared/'))[1];
  if (stored.respondent !== null) throw new Error('a respondent was stored on an anonymous form');
  if (JSON.stringify(stored).includes('cadet')) throw new Error('the cadet is identifiable in the record');
});

check('an attributed form does store the respondent', () => {
  const proxy = detachment();
  proxy.root.put(['requests'], 'req_named.json', {
    id: 'req_named', formId: 'form_1', status: 'open', asClass: 'AS200',
    anonymous: false, space: 'shared', assignedUsernames: [],
  });
  proxy.post({ action: 'submit', idToken: as('cadet'), requestId: 'req_named', answers: { q1: 5 } });
  const stored = Object.entries(proxy.root.snapshot())
    .find(([k]) => k.startsWith('responses/req_named/'))[1];
  if (stored.respondent?.username !== 'cadet') throw new Error('no respondent recorded');
});

check('a closed request refuses submissions', () => {
  const proxy = detachment();
  proxy.root.put(['requests'], 'req_shut.json', {
    id: 'req_shut', formId: 'form_1', status: 'closed', asClass: 'AS200', space: 'shared',
  });
  const out = proxy.post({ action: 'submit', idToken: as('cadet'), requestId: 'req_shut', answers: {} });
  if (out.ok) throw new Error('a closed request accepted a submission');
});

check('a cadet cannot answer a request addressed to someone else', () => {
  const proxy = detachment();
  proxy.root.put(['requests'], 'req_other.json', {
    id: 'req_other', formId: 'form_1', status: 'open', space: 'shared',
    assignedUsernames: ['somebody-else'],
  });
  const out = proxy.post({ action: 'submit', idToken: as('cadet'), requestId: 'req_other', answers: {} });
  if (out.ok) throw new Error('answered a request assigned to somebody else');
});

/* ------------------------------------------------------------------ *
 * ids that try to escape
 * ------------------------------------------------------------------ */

check('an id containing a path is refused', () => {
  const proxy = detachment();
  for (const bad of ['../users', 'a/b', '../../users/users', './x', 'x\\y']) {
    const out = proxy.post({ action: 'responses', idToken: as('admin'), requestId: bad });
    if (out.ok) throw new Error(`accepted the id ${JSON.stringify(bad)}`);
  }
});

check('a record id containing a path is refused', () => {
  const proxy = detachment();
  const out = proxy.post({
    action: 'saveForm', idToken: as('instructor'),
    form: { id: '../users/users', name: 'escape' },
  });
  if (out.ok) throw new Error('accepted a form id containing a path');
  const roster = proxy.root.read(['users'], 'users.json');
  if (!roster?.users?.length) throw new Error('the roster was overwritten');
});

check('an over-long id is refused', () => {
  const proxy = detachment();
  const out = proxy.post({ action: 'responses', idToken: as('admin'), requestId: 'a'.repeat(200) });
  if (out.ok) throw new Error('accepted a 200-character id');
});

/* ------------------------------------------------------------------ *
 * deletions and the audit trail
 * ------------------------------------------------------------------ */

check('deleting a response needs an administrator', () => {
  const proxy = detachment();
  proxy.post({ action: 'submit', idToken: as('cadet'), requestId: 'req_shared', answers: { q1: 5 } });
  const id = Object.keys(proxy.root.snapshot())
    .find((k) => k.startsWith('responses/req_shared/')).split('/').pop().replace('.json', '');

  const out = proxy.post({
    action: 'deleteResponse', idToken: as('instructor'),
    requestId: 'req_shared', responseId: id, reason: 'tidying up',
  });
  if (out.ok) throw new Error('an instructor deleted a response');
});

check('deleting a response needs a recorded reason', () => {
  const proxy = detachment();
  proxy.post({ action: 'submit', idToken: as('cadet'), requestId: 'req_shared', answers: { q1: 5 } });
  const id = Object.keys(proxy.root.snapshot())
    .find((k) => k.startsWith('responses/req_shared/')).split('/').pop().replace('.json', '');

  const out = proxy.post({
    action: 'deleteResponse', idToken: as('admin'),
    requestId: 'req_shared', responseId: id, reason: '',
  });
  if (out.ok) throw new Error('deleted without a reason');
  if (!/reason/i.test(out.error)) throw new Error(out.error);
});

check('a recorded deletion names the account that did it, from the token', () => {
  const proxy = detachment();
  proxy.post({ action: 'submit', idToken: as('cadet'), requestId: 'req_shared', answers: { q1: 5 } });
  const id = Object.keys(proxy.root.snapshot())
    .find((k) => k.startsWith('responses/req_shared/')).split('/').pop().replace('.json', '');

  proxy.post({
    action: 'deleteResponse', idToken: as('admin'),
    requestId: 'req_shared', responseId: id, reason: 'duplicate submission',
  });
  const entry = Object.entries(proxy.root.snapshot()).find(([k]) => k.startsWith('audit/'))?.[1];
  if (!entry) throw new Error('nothing was written to the audit trail');
  if (entry.actor?.username !== 'admin') throw new Error(`actor recorded as ${entry.actor?.username}`);
  if (entry.reason !== 'duplicate submission') throw new Error('the reason was not recorded');
});

/*
 * What W9 recorded, 3b now prevents.
 *
 * The original hole: `deleteResponse` is admin-only, demands a reason and
 * writes its own audit entry — because, as its comment says, that trail exists
 * so somebody who is the subject of a complaint cannot quietly remove it. But
 * `deleteRequest` was open to an instructor, took every response with it, and
 * the server wrote nothing. The first fix was to make it audit the cascade.
 *
 * Stage 3b removes the cascade instead, which is strictly stronger: there is
 * no longer an act to record, because the act is refused. The audit therefore
 * covers what remains — deleting a request nobody answered.
 *
 * Refusals are deliberately NOT audited. They are rare, they are usually a
 * mis-click, and an audit log that fills with attempts teaches people to
 * scroll past it on the day one means something.
 */
check('a deletion that actually happens is still recorded, with its actor', () => {
  const proxy = detachment();
  const out = proxy.post({ action: 'deleteRequest', idToken: as('instructor'), requestId: 'req_shared' });
  if (!out.ok) throw new Error(`refused: ${out.error}`);

  const entry = Object.entries(proxy.root.snapshot())
    .find(([k]) => k.startsWith('audit/'))?.[1];
  if (!entry) throw new Error('the deletion left no server-side audit entry');
  if (entry.action !== 'request.deleted') throw new Error(`action was ${entry.action}`);
  if (entry.actor?.username !== 'instructor') {
    throw new Error(`actor recorded as ${entry.actor?.username}`);
  }
  if (entry.target !== 'req_shared') throw new Error(`target was ${entry.target}`);
});

check('a refused deletion changes nothing and writes nothing', () => {
  const proxy = detachment();
  proxy.post({ action: 'submit', idToken: as('cadet'), requestId: 'req_shared', answers: { q1: 5 } });
  const before = Object.keys(proxy.root.snapshot()).sort().join('|');
  const out = proxy.post({ action: 'deleteRequest', idToken: as('instructor'), requestId: 'req_shared' });
  if (out.ok) throw new Error('the refusal did not refuse');
  const after = Object.keys(proxy.root.snapshot()).sort().join('|');
  if (before !== after) throw new Error('a refused delete still touched the store');
});

check('deleting an empty request is recorded, but not as severe', () => {
  // A mistaken draft with nobody's answers in it is housekeeping, and marking it
  // severe would train people to ignore the flag that matters.
  const proxy = detachment();
  proxy.post({ action: 'deleteRequest', idToken: as('instructor'), requestId: 'req_shared' });
  const entry = Object.entries(proxy.root.snapshot())
    .find(([k]) => k.startsWith('audit/'))?.[1];
  if (!entry) throw new Error('the deletion left no server-side audit entry');
  if (entry.severe === true) throw new Error('an empty request was marked severe');
});

check('a client cannot forge the actor on an audit entry', () => {
  const proxy = detachment();
  proxy.post({
    action: 'recordAudit', idToken: as('instructor'),
    entry: { action: 'database.reindexed', summary: 'y', actor: { username: 'somebody-else' } },
  });
  const entry = Object.entries(proxy.root.snapshot()).find(([k]) => k.startsWith('audit/'))[1];
  if (entry.actor.username !== 'instructor') {
    throw new Error(`actor recorded as ${entry.actor.username}`);
  }
});

/*
 * Stage 3b changed this, and the old contract is worth stating because it ran
 * at a live detachment for the whole beta: deleting a request used to take
 * every answer in it, in one click, with no confirmation naming the number.
 * An instructor who is the subject of a complaint could remove the complaint.
 *
 * Now an answered request is refused. An empty one still goes, because a draft
 * nobody replied to is housekeeping and making that ceremonious would teach
 * people to click through the ceremony.
 */
check('a request holding answers cannot be deleted', () => {
  const proxy = detachment();
  proxy.post({ action: 'submit', idToken: as('cadet'), requestId: 'req_shared', answers: { q1: 5 } });
  const out = proxy.post({ action: 'deleteRequest', idToken: as('instructor'), requestId: 'req_shared' });

  if (out.ok) throw new Error('an answered request was deleted');

  const left = Object.keys(proxy.root.snapshot());
  if (!left.includes('requests/req_shared.json')) throw new Error('the request was removed anyway');
  if (!left.some((k) => k.startsWith('responses/req_shared/'))) throw new Error('the answers went');
});

check('the refusal reads as a whole thought, because a 1.3.1 client shows it raw', () => {
  // The old client renders result.error verbatim with no heading and no retry,
  // so during the days between the server paste and the client release this
  // sentence IS the entire user interface for this situation.
  const proxy = detachment();
  proxy.post({ action: 'submit', idToken: as('cadet'), requestId: 'req_shared', answers: { q1: 5 } });
  const out = proxy.post({ action: 'deleteRequest', idToken: as('instructor'), requestId: 'req_shared' });

  const text = String(out.error || '');
  if (!/^[A-Z]/.test(text) || !/\.$/.test(text)) {
    throw new Error(`not a sentence: ${text}`);
  }
  if (!/nothing has (been )?changed/i.test(text)) {
    throw new Error('does not say the click did nothing — and the confirmation they just '
      + 'clicked through told them the opposite');
  }
  if (!/close/i.test(text)) throw new Error('does not say what to do instead');

  // It arrives as a six-second toast in a 1.3.1 client, measured on staging.
  // Reading runs about four words a second, so anything past ~24 words cannot
  // be finished before it disappears.
  const words = text.split(/\s+/).length;
  if (words > 26) {
    throw new Error(`${words} words — too long for the six-second toast a 1.3.1 client shows`);
  }
  if (!/^Not deleted\./.test(text)) {
    throw new Error('does not open with the verdict, so a half-read toast says nothing');
  }
  if (/1\.4|version|update|upgrade/i.test(text)) {
    throw new Error(`names a release: "${text}" — this string outlives the convergence window`);
  }
});

check('an empty request is still deleted, with its folders', () => {
  const proxy = detachment();
  const out = proxy.post({ action: 'deleteRequest', idToken: as('instructor'), requestId: 'req_shared' });
  if (!out.ok) throw new Error(`an unanswered request was refused: ${out.error}`);

  const left = Object.keys(proxy.root.snapshot());
  if (left.includes('requests/req_shared.json')) throw new Error('the request survived');
  if (left.some((k) => k.startsWith('responses/req_shared/'))) throw new Error('responses survived');
  if (left.some((k) => k.startsWith('receipts/req_shared/'))) throw new Error('receipts survived');
});

/* ------------------------------------------------------------------ *
 * who feedback is about
 *
 * A commander reviews instructors by this attribution, so it has to mean
 * something. Who *issued* it comes from the verified token; who it is *about* is
 * a deliberate choice, but must name somebody real.
 * ------------------------------------------------------------------ */

check('the creator is taken from the token, not the request body', () => {
  const proxy = detachment();
  proxy.post({
    action: 'saveRequest', idToken: as('instructor'),
    request: { id: 'req_who', formId: 'form_1', createdBy: 'commander' },
  });
  const stored = proxy.root.read(['requests'], 'req_who.json');
  if (stored.createdBy !== 'instructor') {
    throw new Error(`createdBy recorded as ${stored.createdBy}`);
  }
});

check('the subject defaults to whoever issued it', () => {
  const proxy = detachment();
  proxy.post({
    action: 'saveRequest', idToken: as('cadre'),
    request: { id: 'req_default', formId: 'form_1' },
  });
  const stored = proxy.root.read(['requests'], 'req_default.json');
  if (stored.subject !== 'cadre') throw new Error(`subject is ${stored.subject}`);
});

/*
 * Cadre authorship in the shared space, added 11 Dec 2026.
 *
 * `SPACE_ACCESS` keeps instructors out of the cadre space altogether, which
 * covers most of what "instructors cannot change cadre's work" means. The case
 * it cannot express is cadre filing into the **shared** space deliberately,
 * because every instructor should see it while none should be able to change
 * it: space decides visibility and the right to modify together.
 *
 * Instructors editing each other's work is deliberately untouched — they work
 * as a team and hand things off — so every check below contrasts the oversight
 * boundary with instructor-to-instructor freedom rather than asserting
 * ownership in general.
 */
check('cadre filing into the shared space is read-only for an instructor', () => {
  const proxy = detachment();
  const saved = proxy.post({
    action: 'saveRequest', idToken: as('cadre'),
    request: { id: 'req_cadre_shared', formId: 'form_1', space: 'shared', status: 'draft' },
  });
  if (!saved.ok) throw new Error(`cadre could not file into the shared space: ${saved.error}`);
  if (proxy.root.read(['requests'], 'req_cadre_shared.json').cadreOwned !== true) {
    throw new Error('a cadre member filed a shared request and it was not marked as theirs');
  }

  // Visible: the whole point of filing it in the shared space.
  const seen = proxy.post({ action: 'catalog', idToken: as('instructor') });
  if (!JSON.stringify(seen).includes('req_cadre_shared')) {
    throw new Error('an instructor cannot see a shared request cadre filed for them');
  }

  const edit = proxy.post({
    action: 'saveRequest', idToken: as('instructor'),
    request: { id: 'req_cadre_shared', formId: 'form_1', space: 'shared', title: 'rewritten' },
  });
  if (edit.ok) throw new Error('an instructor rewrote a request cadre created');
  if (proxy.root.read(['requests'], 'req_cadre_shared.json').title === 'rewritten') {
    throw new Error('the edit was refused and written anyway');
  }

  // Delete is checked too: a rule that stopped the edit and allowed the
  // removal would protect nothing.
  const gone = proxy.post({
    action: 'deleteRequest', idToken: as('instructor'), requestId: 'req_cadre_shared',
  });
  if (gone.ok) throw new Error('an instructor deleted a request cadre created');
  if (!proxy.root.read(['requests'], 'req_cadre_shared.json')) {
    throw new Error('the delete was refused and happened anyway');
  }

  // And cadre can still change their own.
  const own = proxy.post({
    action: 'saveRequest', idToken: as('cadre'),
    request: { id: 'req_cadre_shared', formId: 'form_1', space: 'shared', title: 'revised' },
  });
  if (!own.ok) throw new Error(`cadre could not edit their own request: ${own.error}`);
});

check('a commander may change what cadre created, an administrator may not', () => {
  // Two role facts in one check. `ROLE_IMPLIES` makes commander imply cadre, so
  // a commander satisfies the rule without being listed. `admin` must not:
  // SPACE_ACCESS gives an administrator the shared space only, so it is a
  // database role rather than a senior one, and holding it should not carry the
  // right to rewrite a cadre member's work.
  const proxy = detachment();
  proxy.post({
    action: 'saveRequest', idToken: as('cadre'),
    request: { id: 'req_owned', formId: 'form_1', space: 'shared', status: 'draft' },
  });

  const byCommander = proxy.post({
    action: 'saveRequest', idToken: as('commander'),
    request: { id: 'req_owned', formId: 'form_1', space: 'shared', title: 'by commander' },
  });
  if (!byCommander.ok) throw new Error(`a commander was refused: ${byCommander.error}`);

  const byAdmin = proxy.post({
    action: 'saveRequest', idToken: as('admin'),
    request: { id: 'req_owned', formId: 'form_1', space: 'shared', title: 'by admin' },
  });
  if (byAdmin.ok) throw new Error('an administrator rewrote a request cadre created');
});

check('a client cannot claim cadre ownership for itself', () => {
  // The `anonymous` mistake, not repeated: a flag that governs who may write
  // must never be accepted from the body. A client that could set this would
  // lock the instructor team out of its own work.
  const proxy = detachment();
  proxy.post({
    action: 'saveRequest', idToken: as('instructor'),
    request: { id: 'req_claimed', formId: 'form_1', space: 'shared', cadreOwned: true },
  });
  const stored = proxy.root.read(['requests'], 'req_claimed.json');
  if (stored.cadreOwned === true) {
    throw new Error('an instructor marked its own request as cadre-owned');
  }

  // And the team can still work on it, which is the thing being protected.
  const other = proxy.post({
    action: 'saveRequest', idToken: as('instructor'),
    request: { id: 'req_claimed', formId: 'form_1', space: 'shared', title: 'handed off' },
  });
  if (!other.ok) throw new Error(`an instructor was locked out of team work: ${other.error}`);
});

check('a cadre form in the shared space cannot be edited or deleted by an instructor', () => {
  // Forms matter more than requests here, because a form carries no creator at
  // all — nothing has ever stamped one — so this flag is the only ownership a
  // form can have. And `removeForm` has no dependency check either, so without
  // this an instructor could delete the form a cadre request renders from.
  const proxy = detachment();
  const made = proxy.post({
    action: 'saveForm', idToken: as('cadre'),
    form: { id: 'form_cadre', name: 'Cadre form', space: 'shared', sections: [] },
  });
  if (!made.ok) throw new Error(`cadre could not save a shared form: ${made.error}`);
  if (proxy.root.read(['forms'], 'form_cadre.json').cadreOwned !== true) {
    throw new Error('a cadre form was not marked as theirs');
  }

  const edit = proxy.post({
    action: 'saveForm', idToken: as('instructor'),
    form: { id: 'form_cadre', name: 'rewritten', space: 'shared', sections: [] },
  });
  if (edit.ok) throw new Error('an instructor rewrote a form cadre created');

  const gone = proxy.post({ action: 'deleteForm', idToken: as('instructor'), formId: 'form_cadre' });
  if (gone.ok) throw new Error('an instructor deleted a form cadre created');
  if (!proxy.root.read(['forms'], 'form_cadre.json')) {
    throw new Error('the delete was refused and happened anyway');
  }
});

check('a record written before the rule stays editable, and a cadre save adopts it', () => {
  // Absence has to mean "not cadre's". There is no way to recover who authored
  // an old record — forms carry no creator, and a request's `createdBy` is a
  // username whose roles may since have changed — so the alternative to this is
  // a migration that guesses. The gap closes by use instead: the next cadre
  // save stamps it.
  const proxy = detachment();
  const before = proxy.post({
    action: 'saveRequest', idToken: as('instructor'),
    request: { id: 'req_shared', formId: 'form_1', space: 'shared', title: 'still editable' },
  });
  if (!before.ok) throw new Error(`a pre-existing shared request was locked: ${before.error}`);

  proxy.post({
    action: 'saveRequest', idToken: as('cadre'),
    request: { id: 'req_shared', formId: 'form_1', space: 'shared', title: 'adopted' },
  });
  if (proxy.root.read(['requests'], 'req_shared.json').cadreOwned !== true) {
    throw new Error('a cadre save did not adopt an unmarked record');
  }
  const after = proxy.post({
    action: 'saveRequest', idToken: as('instructor'),
    request: { id: 'req_shared', formId: 'form_1', space: 'shared', title: 'too late' },
  });
  if (after.ok) throw new Error('the record was adopted and an instructor could still write it');
});

/*
 * Anonymity, which was a body field with no guard until 11 Dec 2026.
 *
 * The editor renders a live "Keep responses anonymous" checkbox for an existing
 * request, so an instructor could untick it on a request cadets had already
 * answered. Stored responses were never at risk — `buildResponse` decides per
 * submission — but every later submission was attributed while a cadet whose
 * tab had already loaded still saw the promise on screen.
 */
check('anonymity cannot be changed once a request has been issued', () => {
  const proxy = detachment();   // req_shared is seeded status: 'open'
  const out = proxy.post({
    action: 'saveRequest', idToken: as('instructor'),
    request: { id: 'req_shared', formId: 'form_1', space: 'shared', anonymous: false },
  });
  if (out.ok) throw new Error('anonymity was switched off on a request cadets could answer');
  if (!/anonymity cannot be changed/i.test(out.error || '')) {
    throw new Error(`refused for the wrong reason: ${out.error}`);
  }
  if (proxy.root.read(['requests'], 'req_shared.json').anonymous !== true) {
    throw new Error('the change was refused and written anyway');
  }
});

check('anonymity is still free to change while a request is a draft', () => {
  // The choice has to live somewhere, and a draft is where it belongs: nobody
  // can have answered yet.
  const proxy = detachment();
  proxy.post({
    action: 'saveRequest', idToken: as('instructor'),
    request: { id: 'req_draft', formId: 'form_1', space: 'shared', status: 'draft', anonymous: true },
  });
  const out = proxy.post({
    action: 'saveRequest', idToken: as('instructor'),
    request: { id: 'req_draft', formId: 'form_1', space: 'shared', status: 'draft', anonymous: false },
  });
  if (!out.ok) throw new Error(`a draft could not be changed: ${out.error}`);
  if (proxy.root.read(['requests'], 'req_draft.json').anonymous !== false) {
    throw new Error('the draft change was accepted and not written');
  }
});

check('omitting the anonymity field cannot flip an attributed request to anonymous', () => {
  // `anonymous !== false` is the effective value, so a *missing* field reads as
  // anonymous. The form creator rebuilds its outgoing request from a fixed
  // field list and drops anything it does not know about — the same mechanism
  // that used to clear `notifiedAt` — so an omission has to be compared on the
  // effective value or this guard would be bypassed by leaving the field out.
  const proxy = detachment();
  proxy.root.put(['requests'], 'req_named.json', {
    id: 'req_named', formId: 'form_1', title: 'attributed', status: 'open',
    asClass: 'AS200', anonymous: false, space: 'shared', assignedUsernames: [],
  });
  const out = proxy.post({
    action: 'saveRequest', idToken: as('instructor'),
    request: { id: 'req_named', formId: 'form_1', space: 'shared', title: 'edited' },
  });
  if (out.ok) throw new Error('an omitted field turned an attributed request anonymous');
  if (proxy.root.read(['requests'], 'req_named.json').anonymous !== false) {
    throw new Error('the request changed anyway');
  }
});

check('an unchanged anonymity field survives an ordinary edit of an issued request', () => {
  // The guard must not make issued requests uneditable. Everything other than
  // anonymity still saves.
  const proxy = detachment();
  const out = proxy.post({
    action: 'saveRequest', idToken: as('instructor'),
    request: {
      id: 'req_shared', formId: 'form_1', space: 'shared',
      title: 'corrected title', anonymous: true,
    },
  });
  if (!out.ok) throw new Error(`an ordinary edit was refused: ${out.error}`);
  const stored = proxy.root.read(['requests'], 'req_shared.json');
  if (stored.title !== 'corrected title') throw new Error('the edit did not land');
  if (stored.anonymous !== true) throw new Error('anonymity moved during an unrelated edit');
});

check('the subject can name somebody else on the roster', () => {
  // An administrator issuing forms for an event somebody else ran.
  const proxy = detachment();
  proxy.post({
    action: 'saveRequest', idToken: as('admin'),
    request: { id: 'req_behalf', formId: 'form_1', subject: 'instructor' },
  });
  const stored = proxy.root.read(['requests'], 'req_behalf.json');
  if (stored.subject !== 'instructor') throw new Error(`subject is ${stored.subject}`);
  if (stored.createdBy !== 'admin') throw new Error('the issuer was not kept separately');
});

check('a subject who is not on the roster is refused', () => {
  const proxy = detachment();
  const out = proxy.post({
    action: 'saveRequest', idToken: as('admin'),
    request: { id: 'req_ghost', formId: 'form_1', subject: 'nobody-at-all' },
  });
  if (out.ok) throw new Error('accepted feedback about somebody who does not exist');
  if (proxy.root.read(['requests'], 'req_ghost.json')) throw new Error('it was written anyway');
});

check('editing a request does not reassign who issued it', () => {
  // Otherwise the last person to touch a form would inherit its results.
  const proxy = detachment();
  proxy.post({
    action: 'saveRequest', idToken: as('instructor'),
    request: { id: 'req_edit', formId: 'form_1' },
  });
  proxy.post({
    action: 'saveRequest', idToken: as('admin'),
    request: { id: 'req_edit', formId: 'form_1', title: 'renamed' },
  });
  const stored = proxy.root.read(['requests'], 'req_edit.json');
  if (stored.createdBy !== 'instructor') {
    throw new Error(`createdBy became ${stored.createdBy} after an edit by somebody else`);
  }
});

/* ------------------------------------------------------------------ *
 * the roster
 * ------------------------------------------------------------------ */

check('an account can be added, and duplicates refused', () => {
  const proxy = detachment();
  const first = proxy.post({
    action: 'accountCreate', idToken: as('admin'),
    account: { id: 'usr_new', username: 'new', email: 'New@X.edu', roles: ['student'] },
  });
  if (!first.ok) throw new Error(first.error);

  const again = proxy.post({
    action: 'accountCreate', idToken: as('admin'),
    account: { id: 'usr_other', username: 'other', email: 'new@x.edu', roles: ['student'] },
  });
  if (again.ok) throw new Error('the same address was added twice');
});

check('an email is stored lowercased so matching is stable', () => {
  const proxy = detachment();
  proxy.post({
    action: 'accountCreate', idToken: as('admin'),
    account: { id: 'usr_c', username: 'c', email: 'MiXeD@Case.EDU', roles: ['student'] },
  });
  const roster = proxy.root.read(['users'], 'users.json').users;
  const stored = roster.find((u) => u.id === 'usr_c');
  if (stored.email !== 'mixed@case.edu') throw new Error(`stored as ${stored.email}`);
});

check('at most two commanders', () => {
  const proxy = detachment([account('second', 'second@x.edu', ['commander'])]);
  const out = proxy.post({
    action: 'accountCreate', idToken: as('admin'),
    account: { id: 'usr_third', username: 'third', email: 'third@x.edu', roles: ['commander'] },
  });
  if (out.ok) throw new Error('a third commander was allowed');
  if (!/2 commanders/i.test(out.error)) throw new Error(out.error);
});

check('promoting a third person to commander is refused too', () => {
  const proxy = detachment([account('second', 'second@x.edu', ['commander'])]);
  const out = proxy.post({
    action: 'accountUpdate', idToken: as('admin'),
    id: 'usr_instructor', patch: { roles: ['commander'] },
  });
  if (out.ok) throw new Error('a third commander was promoted');
});

check('a deactivated commander does not count against the cap', () => {
  // Otherwise a departed commander would block their own replacement.
  const proxy = detachment([
    account('second', 'second@x.edu', ['commander'], { active: false }),
  ]);
  const out = proxy.post({
    action: 'accountCreate', idToken: as('admin'),
    account: { id: 'usr_third', username: 'third', email: 'third@x.edu', roles: ['commander'] },
  });
  if (!out.ok) throw new Error(out.error);
});

check('the rollover advances students and retires the top year', () => {
  const proxy = detachment([
    account('junior', 'junior@x.edu', ['student'], { asClass: 'AS100' }),
    account('senior', 'senior@x.edu', ['student'], { asClass: 'AS400' }),
  ]);
  const out = proxy.post({
    action: 'rollover', idToken: as('admin'),
    moves: { AS100: 'AS200', AS400: null }, deactivate: true,
  });
  if (!out.ok) throw new Error(out.error);

  const roster = proxy.root.read(['users'], 'users.json').users;
  const junior = roster.find((u) => u.username === 'junior');
  const senior = roster.find((u) => u.username === 'senior');
  if (junior.asClass !== 'AS200') throw new Error(`junior is ${junior.asClass}`);
  if (senior.active !== false) throw new Error('the graduating cadet was not deactivated');
  if (senior.asClass !== 'AS400') throw new Error('the graduating cadet lost their level');
});

check('the rollover leaves staff alone', () => {
  const proxy = detachment();
  proxy.post({
    action: 'rollover', idToken: as('admin'),
    moves: { AS200: 'AS300' }, deactivate: true,
  });
  const roster = proxy.root.read(['users'], 'users.json').users;
  const instructor = roster.find((u) => u.username === 'instructor');
  if (instructor.asClass !== 'AS200') throw new Error('an instructor was advanced');
});

/* ------------------------------------------------------------------ *
 * deletion means permanently anonymised
 *
 * Removing a roster entry alone would leave the person's name on every
 * attributed response and their username on every receipt — so "delete this
 * person" would mean "stop them signing in" and nothing more. And a backup
 * export would carry all of it out of the folder on a laptop.
 * ------------------------------------------------------------------ */

/** A detachment where the cadet has answered an attributed form. */
function withNamedAnswer() {
  const proxy = detachment();
  proxy.root.put(['requests'], 'req_named.json', {
    id: 'req_named', formId: 'form_1', status: 'open', asClass: 'AS200',
    anonymous: false, space: 'shared', assignedUsernames: [],
  });
  proxy.post({ action: 'submit', idToken: as('cadet'), requestId: 'req_named', answers: { q1: 5 } });
  return proxy;
}

check('deleting an account strips the respondent from their answers', () => {
  const proxy = withNamedAnswer();
  const before = Object.entries(proxy.root.snapshot())
    .find(([k]) => k.startsWith('responses/req_named/'))[1];
  if (before.respondent?.username !== 'cadet') throw new Error('the fixture is not attributed');

  const out = proxy.post({ action: 'accountDelete', idToken: as('admin'), id: 'usr_cadet' });
  if (!out.ok) throw new Error(out.error);

  const after = Object.entries(proxy.root.snapshot())
    .find(([k]) => k.startsWith('responses/req_named/'))[1];
  if (after.respondent !== null) throw new Error('the respondent survived');
  if (after.anonymous !== true) throw new Error('the response is not marked anonymous');
  if (!after.anonymisedAt) throw new Error('no record of when it was anonymised');
});

check('the answer itself is kept — this removes the person, not the feedback', () => {
  const proxy = withNamedAnswer();
  proxy.post({ action: 'accountDelete', idToken: as('admin'), id: 'usr_cadet' });
  const after = Object.entries(proxy.root.snapshot())
    .find(([k]) => k.startsWith('responses/req_named/'))[1];
  if (after.answers?.q1 !== 5) throw new Error('the feedback was destroyed');
});

check('the username survives nowhere in the folder afterwards', () => {
  const proxy = withNamedAnswer();
  proxy.post({ action: 'submit', idToken: as('cadet'), requestId: 'req_commander', answers: { q1: 3 } });
  proxy.post({ action: 'accountDelete', idToken: as('admin'), id: 'usr_cadet' });

  const dump = proxy.root.snapshot();
  for (const [path, value] of Object.entries(dump)) {
    if (path.startsWith('audit/')) continue;   // the audit line records the removal on purpose
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    if (/\bcadet\b/.test(text)) throw new Error(`"cadet" still appears in ${path}`);
    if (text.includes('cadet@x.edu')) throw new Error(`their address still appears in ${path}`);
  }
});

check('receipts keep their count but lose the name', () => {
  // Completion tracking must still add up, or removing someone would silently
  // rewrite history about who took part.
  const proxy = withNamedAnswer();
  const before = Object.keys(proxy.root.snapshot()).filter((k) => k.startsWith('receipts/req_named/'));
  if (before.length !== 1) throw new Error(`expected one receipt, found ${before.length}`);

  proxy.post({ action: 'accountDelete', idToken: as('admin'), id: 'usr_cadet' });

  const after = Object.entries(proxy.root.snapshot())
    .filter(([k]) => k.startsWith('receipts/req_named/'));
  if (after.length !== 1) throw new Error(`receipt count changed to ${after.length}`);
  const [name, value] = after[0];
  if (/cadet/.test(name)) throw new Error(`the receipt is still named ${name}`);
  if (value.username !== null) throw new Error('the receipt still carries a username');
  if (value.removed !== true) throw new Error('the receipt is not marked removed');
});

check('records are anonymised in every space, not only reachable ones', () => {
  // An administrator cannot read the commander space, but a person deleted from
  // the roster must not survive in it.
  const proxy = detachment();
  proxy.post({ action: 'submit', idToken: as('cadet'), requestId: 'req_commander', answers: { q1: 8 } });
  proxy.root.put(['commander', 'responses', 'req_commander'], 'res_named.json', {
    id: 'res_named', requestId: 'req_commander', anonymous: false,
    respondent: { username: 'cadet', name: 'cadet' }, answers: { q1: 2 },
  });

  proxy.post({ action: 'accountDelete', idToken: as('admin'), id: 'usr_cadet' });

  const stored = proxy.root.read(['commander', 'responses', 'req_commander'], 'res_named.json');
  if (stored.respondent !== null) throw new Error('a commander-space response kept its respondent');
});

check('the deletion is recorded with what it anonymised', () => {
  const proxy = withNamedAnswer();
  proxy.post({ action: 'accountDelete', idToken: as('admin'), id: 'usr_cadet' });
  const entry = Object.entries(proxy.root.snapshot()).find(([k]) => k.startsWith('audit/'))[1];
  if (entry.actor.username !== 'admin') throw new Error('the wrong actor was recorded');
  if (!entry.detail || entry.detail.responsesAnonymised < 1) {
    throw new Error('the audit entry does not say what was anonymised');
  }
  if (entry.severe !== true) throw new Error('an irreversible deletion is not marked severe');
});

check('deleting a non-existent account is refused rather than silently succeeding', () => {
  const proxy = detachment();
  const out = proxy.post({ action: 'accountDelete', idToken: as('admin'), id: 'usr_nobody' });
  if (out.ok) throw new Error('accepted a deletion of nobody');
});

/**
 * The detachment must always be able to administer itself.
 *
 * The console refuses to remove or demote the last administrator, and for a
 * public endpoint that refusal is worth whatever the client chooses to honour.
 * A roster with people and no admin is not self-healing the way an empty one is:
 * the first-arrival bootstrap only fires on an empty roster, so the only way
 * back is hand-editing users.json in Drive.
 */
check('the last administrator cannot be deleted', () => {
  const proxy = detachment();
  const out = proxy.post({ action: 'accountDelete', idToken: as('admin'), id: 'usr_admin' });
  if (out.ok) throw new Error('the only administrator was deleted');
  if (!/no administrator/i.test(out.error || '')) {
    throw new Error(`refused, but not for that reason: ${out.error}`);
  }
  const roster = proxy.root.read(['users'], 'users.json').users;
  if (!roster.some((u) => u.id === 'usr_admin')) throw new Error('removed anyway');
});

check('the last administrator cannot demote themselves', () => {
  const proxy = detachment();
  const out = proxy.post({
    action: 'accountUpdate', idToken: as('admin'), id: 'usr_admin',
    patch: { roles: ['instructor'] },
  });
  if (out.ok) throw new Error('the only administrator dropped the role');
  const roster = proxy.root.read(['users'], 'users.json').users;
  const admin = roster.find((u) => u.id === 'usr_admin');
  if (!(admin.roles || []).includes('admin')) throw new Error('the role was dropped anyway');
});

check('an administrator can be deleted once another one exists', () => {
  // The floor is one, not "never" — a handover has to be possible.
  const proxy = detachment([account('admin2', 'admin2@x.edu', ['admin'])]);
  const out = proxy.post({ action: 'accountDelete', idToken: as('admin'), id: 'usr_admin' });
  if (!out.ok) throw new Error(`a spare administrator did not permit the deletion: ${out.error}`);
  const roster = proxy.root.read(['users'], 'users.json').users;
  if (roster.some((u) => u.id === 'usr_admin')) throw new Error('not actually removed');
});

check('a refused deletion does not anonymise anything first', () => {
  // The sweep is irreversible, so the refusal has to happen before it. Checking
  // afterwards would leave the records scrubbed and the account still present —
  // the worst of both.
  const proxy = withNamedAnswer();
  const out = proxy.post({ action: 'accountDelete', idToken: as('admin'), id: 'usr_admin' });
  if (out.ok) throw new Error('the only administrator was deleted');

  // The admin's own name is not in the records; the cadet's is. What matters is
  // that the sweep did not run at all, so nothing was rewritten.
  const dump = proxy.root.snapshot();
  const named = Object.entries(dump)
    .filter(([path]) => path.startsWith('responses/'))
    .some(([, value]) => /\bcadet\b/.test(JSON.stringify(value)));
  if (!named) throw new Error('records were anonymised despite the deletion being refused');
});

check('an instructor cannot delete an account', () => {
  const proxy = withNamedAnswer();
  const out = proxy.post({ action: 'accountDelete', idToken: as('instructor'), id: 'usr_cadet' });
  if (out.ok) throw new Error('an instructor deleted an account');
  const roster = proxy.root.read(['users'], 'users.json').users;
  if (!roster.some((u) => u.id === 'usr_cadet')) throw new Error('the account was removed anyway');
});

/* ------------------------------------------------------------------ *
 * failure modes
 * ------------------------------------------------------------------ */

check('an unconfigured deployment says so rather than throwing', () => {
  const proxy = createProxy({ configured: false });
  const out = proxy.post({ action: 'catalog', idToken: 'x' });
  if (out.ok) throw new Error('an unconfigured proxy served a request');
  if (!/not been configured/i.test(out.error)) throw new Error(out.error);
  const health = proxy.get();
  if (health.configured !== false) throw new Error('doGet claims it is configured');
});

check('a body that is not JSON is refused rather than throwing', () => {
  const proxy = detachment();
  for (const junk of ['not json at all', '{"unclosed":', '', '<html></html>']) {
    const out = proxy.postRaw(junk);
    if (out.ok) throw new Error(`accepted ${JSON.stringify(junk)}`);
    if (!/JSON|Empty/i.test(out.error)) throw new Error(`unhelpful message: ${out.error}`);
  }
});

check('a refusal never carries a stack trace', () => {
  // The endpoint is public; an internal error message is an information gift.
  //
  // This used to send one submission with the answers omitted and `return` if it
  // came back ok — which it does, because the script tolerates that. So the
  // assertion below had never once executed. Several refusals are provoked
  // instead, and the test fails if none of them is a refusal, so it cannot go
  // quietly vacuous a second time.
  const proxy = detachment();
  const refusals = [
    proxy.post({ action: 'submit', idToken: as('cadet'), answers: { q1: 1 } }),
    proxy.post({ action: 'submit', idToken: as('cadet'), requestId: 'req_nope', answers: { q1: 1 } }),
    proxy.post({ action: 'nonsense', idToken: as('cadet') }),
    proxy.post({ action: 'roster', idToken: as('cadet') }),
    proxy.post({ action: 'roster', idToken: 'tok-forged' }),
  ];

  const refused = refusals.filter((out) => out && out.ok === false);
  if (refused.length !== refusals.length) {
    throw new Error(`only ${refused.length} of ${refusals.length} were refused — `
      + 'this check is only worth anything if it has refusals to inspect');
  }
  for (const out of refused) {
    if (/\bat \w+ \(|Error:|\.gs:\d/.test(out.error)) {
      throw new Error(`a stack trace reached the caller: ${out.error}`);
    }
    if (!out.error) throw new Error('a refusal came back with no reason at all');
  }
});

check('an oversized body is refused', () => {
  const proxy = detachment();
  const out = proxy.post({
    action: 'submit', idToken: as('cadet'), requestId: 'req_shared',
    answers: { q1: 'x'.repeat(200 * 1024) },
  });
  if (out.ok) throw new Error('accepted a body over the size limit');
  if (!/too large/i.test(out.error)) throw new Error(out.error);
});

check('lock contention is reported, not swallowed', () => {
  const proxy = detachment();
  proxy.holdLock();
  const out = proxy.post({ action: 'submit', idToken: as('cadet'), requestId: 'req_shared', answers: {} });
  proxy.releaseLock();
  if (out.ok) throw new Error('a submission proceeded while the lock was held');
  if (!/busy/i.test(out.error)) throw new Error(out.error);
});

/* ---------- form questions are space-scoped ---------- */

/**
 * Forms lived in one flat folder while requests were already separated, so a
 * commander-only request kept its *questions* somewhere every instructor could
 * read. The questions are the sensitive part: "describe the complaint against
 * Capt Reyes" is the disclosure, not the answer to it.
 */

check('an instructor cannot read a commander-only form', () => {
  const proxy = detachment();
  proxy.post({ action: 'saveForm', idToken: as('commander'), form: {
    id: 'form_locked', name: 'Review', space: 'commander',
    sections: [{ title: 't', items: [{ id: 'q1', type: 'text', label: 'SECRET-QUESTION' }] }] } });

  const seen = proxy.post({ action: 'catalog', idToken: as('instructor') });
  if (JSON.stringify(seen.catalog.forms).includes('SECRET-QUESTION')) {
    throw new Error('the questions of a commander-only form reached an instructor');
  }
});

check('an instructor cannot delete a form they cannot see', () => {
  const proxy = detachment();
  proxy.post({ action: 'saveForm', idToken: as('commander'), form: {
    id: 'form_locked', name: 'Review', space: 'commander', sections: [] } });

  const out = proxy.post({ action: 'deleteForm', idToken: as('instructor'), formId: 'form_locked' });
  if (out.ok) throw new Error('an instructor deleted a commander-only form');

  const still = proxy.post({ action: 'catalog', idToken: as('commander') });
  if (!still.catalog.forms.some((f) => f.id === 'form_locked')) {
    throw new Error('the form went anyway');
  }
});

check('a form cannot be pulled out of its space by overwriting it', () => {
  const proxy = detachment();
  proxy.post({ action: 'saveForm', idToken: as('commander'), form: {
    id: 'form_locked', name: 'Review', space: 'commander', sections: [] } });

  const out = proxy.post({ action: 'saveForm', idToken: as('instructor'), form: {
    id: 'form_locked', name: 'hijacked', space: 'shared', sections: [] } });
  if (out.ok) throw new Error('a form was moved into the shared area by an instructor');
});

check('a cadet still gets the form for a request in any space', () => {
  // The scoping must not break the one reader who legitimately spans spaces.
  const proxy = detachment();
  proxy.post({ action: 'saveForm', idToken: as('commander'), form: {
    id: 'form_c', name: 'Commander form', space: 'commander',
    sections: [{ title: 't', items: [{ id: 'q1', type: 'text', label: 'Q' }] }] } });
  proxy.post({ action: 'saveRequest', idToken: as('commander'), request: {
    id: 'req_c', title: 'Commander ask', space: 'commander', formId: 'form_c',
    status: 'open', asClass: 'AS200' } });

  const bundle = proxy.post({ action: 'bundle', idToken: as('cadet') }).bundle;
  if (!bundle.requests.some((r) => r.id === 'req_c')) throw new Error('the request was not offered');
  if (!bundle.forms.form_c) throw new Error('the cadet was offered a request with no form to answer');
});

/* ---------- roster changes record themselves ---------- */

check('granting a role is recorded by the server, not by the client', () => {
  // The client writes an audit entry too, but the client is the thing being
  // guarded against — an attacker calling the API directly simply would not.
  const proxy = detachment();
  const admin = proxy.post({ action: 'roster', idToken: as('admin') })
    .users.find((u) => u.username === 'admin');

  proxy.post({ action: 'accountUpdate', idToken: as('admin'), id: admin.id,
    patch: { roles: ['admin', 'commander'] } });

  const entries = proxy.post({ action: 'audit', idToken: as('admin'), months: 2 }).entries;
  const logged = entries.find((e) => e.action === 'account.roles.changed');
  if (!logged) throw new Error('a role grant left no server-side trace');
  if (!logged.severe) throw new Error('a role grant was not marked severe');
  if (logged.actor.username !== 'admin') throw new Error('the actor was not taken from the token');
  if (!/commander/.test(logged.summary)) throw new Error(logged.summary);
});

check('creating an account is recorded', () => {
  const proxy = detachment();
  proxy.post({ action: 'accountCreate', idToken: as('admin'),
    account: { id: 'usr_new', username: 'new', email: 'new@det.edu', roles: ['student'] } });
  const entries = proxy.post({ action: 'audit', idToken: as('admin'), months: 2 }).entries;
  if (!entries.some((e) => e.action === 'account.created')) {
    throw new Error('an account appeared on the roster with no record of who added it');
  }
});

/* ---------- the endpoint is public, so junk must be cheap ---------- */

check('a token that cannot be real costs no call to Google', () => {
  // Every post used to spend one UrlFetch whatever it carried, and Apps Script
  // allows a fixed number per day — so a stranger could take a detachment
  // offline until midnight by posting nonsense at the public URL.
  const proxy = detachment();
  const before = proxy.fetches.length;
  for (const junk of ['made-up', '', '...', 'a.b.c', 'x'.repeat(400)]) {
    proxy.post({ action: 'catalog', idToken: junk });
  }
  if (proxy.fetches.length !== before) {
    throw new Error(`${proxy.fetches.length - before} network call(s) spent on unusable tokens`);
  }
});

check('a token for another application costs no call either', () => {
  const proxy = createProxy({ tokens: { other: { ...validToken('x@x.edu'), aud: 'someone-else' } } });
  seedRoster(proxy.root, [account('x', 'x@x.edu', ['instructor'])]);
  const before = proxy.fetches.length;
  const out = proxy.post({ action: 'catalog', idToken: 'other' });
  if (out.ok) throw new Error('accepted a token minted for another client');
  if (proxy.fetches.length !== before) throw new Error('spent a call on a token it could reject locally');
});

check('one token verified repeatedly is verified once', () => {
  const proxy = detachment();
  proxy.post({ action: 'catalog', idToken: as('instructor') });
  const after = proxy.fetches.length;
  for (let i = 0; i < 4; i++) proxy.post({ action: 'catalog', idToken: as('instructor') });
  if (proxy.fetches.length !== after) {
    throw new Error(`re-verified a cached token ${proxy.fetches.length - after} time(s)`);
  }
});

check('the local pre-check never replaces the real one', () => {
  // A token Google has never heard of is well-formed enough to pass every local
  // check. It must still be refused.
  const forged = { ...validToken('ghost@det.edu') };
  const proxy = createProxy({ tokens: {} });   // UrlFetchApp knows no tokens
  seedRoster(proxy.root, [account('ghost', 'ghost@det.edu', ['admin'])]);

  const b64 = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const jwt = `${b64({ alg: 'RS256' })}.${b64(forged)}.${Buffer.from('sig').toString('base64url')}`;

  const out = proxy.post({ action: 'roster', idToken: jwt });
  if (out.ok) throw new Error('a locally well-formed but unverified token was accepted');
});

/* ------------------------------------------------------------------ *
 * the By-instructor tiers
 *
 * An instructor sees their own results, cadre see the instructors they
 * oversee, a commander sees everyone. The narrowing happens in `readPeople`
 * before anything is returned, so these assert the *payload* — a check on what
 * the screen renders would pass just as happily with a client-side filter over
 * everybody's records, which is the thing this must not be.
 * ------------------------------------------------------------------ */

/** Two instructors, a cadre member and a commander, each with feedback about them. */
function oversight(extraAccounts = [], extraRequests = []) {
  const people = [
    account('teachone', 'one@x.edu', ['instructor']),
    account('teachtwo', 'two@x.edu', ['instructor']),
    account('cadre', 'cadre@x.edu', ['cadre']),
    account('commander', 'commander@x.edu', ['commander']),
    ...extraAccounts,
  ];
  const tokens = {};
  for (const person of people) tokens[`tok-${person.username}`] = validToken(person.email);
  const proxy = createProxy({ tokens });
  seedRoster(proxy.root, people);

  // subject is who the feedback is about; createdBy is who issued it.
  for (const [id, subject, createdBy] of [
    ['req_one', 'teachone', 'teachone'],
    ['req_two', 'teachtwo', 'teachtwo'],
    ['req_cadre_subject', 'cadre', 'commander'],
    ['req_issued_by_one', 'teachtwo', 'teachone'],
    ...extraRequests,
  ]) {
    proxy.root.put(['requests'], `${id}.json`, {
      id, formId: 'form_1', title: id, status: 'open', asClass: 'AS200',
      anonymous: true, space: 'shared', subject, createdBy, assignedUsernames: [],
    });
  }
  proxy.root.put(['forms'], 'form_1.json', { id: 'form_1', name: 'Form', sections: [] });
  return proxy;
}

const peopleIds = (proxy, who) =>
  (proxy.post({ action: 'people', idToken: as(who) }).people?.requests || [])
    .map((r) => r.id).sort().join(',');

const peopleStaff = (proxy, who) =>
  (proxy.post({ action: 'people', idToken: as(who) }).people?.staff || [])
    .map((a) => a.username).sort().join(',');

check('an instructor gets only what is about them, or what they issued', () => {
  const seen = peopleIds(oversight(), 'teachone');
  if (seen !== 'req_issued_by_one,req_one') throw new Error(`saw ${seen}`);
});

check('an instructor does not get another instructor\'s results', () => {
  const seen = peopleIds(oversight(), 'teachone');
  if (seen.includes('req_two')) throw new Error('req_two came back');
});

check('cadre get every instructor, and themselves', () => {
  const seen = peopleIds(oversight(), 'cadre');
  // req_cadre_subject is about the cadre member, so it is theirs to see.
  if (seen !== 'req_cadre_subject,req_issued_by_one,req_one,req_two') {
    throw new Error(`saw ${seen}`);
  }
});

check('a commander gets everything, cadre subjects included', () => {
  const seen = peopleIds(oversight(), 'commander');
  if (seen !== 'req_cadre_subject,req_issued_by_one,req_one,req_two') {
    throw new Error(`saw ${seen}`);
  }
});

check('cadre are not treated as instructor subjects by another cadre member', () => {
  // The trap: ROLE_IMPLIES makes cadre imply instructor, so a tier computed on
  // effective roles would hand every cadre member each other's results. Two
  // cadre, and neither may see the other.
  const proxy = oversight(
    [account('cadretwo', 'cadretwo@x.edu', ['cadre'])],
    [['req_cadre_two', 'cadretwo', 'commander']],
  );

  const seen = peopleIds(proxy, 'cadre');
  if (seen.includes('req_cadre_two')) throw new Error('a cadre member saw another cadre member');
});

check('the staff list is narrowed too, so it cannot enumerate the excluded', () => {
  const proxy = oversight();
  if (peopleStaff(proxy, 'teachone') !== 'teachone') {
    throw new Error(`instructor saw staff: ${peopleStaff(proxy, 'teachone')}`);
  }
  if (peopleStaff(proxy, 'cadre') !== 'cadre,teachone,teachtwo') {
    throw new Error(`cadre saw staff: ${peopleStaff(proxy, 'cadre')}`);
  }
  if (peopleStaff(proxy, 'commander') !== 'cadre,commander,teachone,teachtwo') {
    throw new Error(`commander saw staff: ${peopleStaff(proxy, 'commander')}`);
  }
});

check('a cadet cannot call the people action at all', () => {
  const proxy = detachment();
  const out = proxy.post({ action: 'people', idToken: as('cadet') });
  if (out.ok) throw new Error('a cadet reached the By-instructor data');
});

/* ---------- notification on issuance ---------- */

/**
 * The mail a cadet gets when feedback is issued to them.
 *
 * Off unless an administrator sets two script properties, so the first check
 * here is that an untouched detachment never goes near MailApp — and it is
 * proved with the `forbidden` stub rather than by counting messages, because the
 * notify call sits inside a swallowing catch. A stray MailApp reference with the
 * switch off would be eaten silently and a count of zero would still pass.
 */
const ON = { NOTIFY_EMAIL: 'on', APP_URL: 'https://9thirtyone.app/' };

/** A detachment with the mail switch wired however a check needs it. */
function mailDet({ properties = ON, mailQuota = 100, mailApp = 'record', extra = [] } = {}) {
  const people = [
    account('cadet', 'cadet@x.edu', ['student']),
    account('cadre', 'cadre@x.edu', ['cadre']),
    account('commander', 'commander@x.edu', ['commander']),
    ...extra,
  ];
  const tokens = {};
  for (const person of people) tokens[`tok-${person.username}`] = validToken(person.email);
  const proxy = createProxy({ tokens, properties, mailQuota, mailApp });
  seedRoster(proxy.root, people);
  proxy.root.put(['forms'], 'form_1.json', { id: 'form_1', name: 'Form', sections: [] });
  return proxy;
}

/** Files a request and returns the server's answer. Cadre unless told otherwise. */
const file = (proxy, request, actor = 'cadre') => proxy.post({
  action: 'saveRequest', idToken: as(actor), request,
});

/**
 * Every check below that asserts something is *absent* from the mail has to
 * prove mail was sent at all first. The privacy check originally filed into the
 * commander space as cadre, who cannot reach it — so the save was refused, no
 * message existed, and a search for leaked words through an empty list passed
 * while proving nothing.
 */
const sentAtLeast = (proxy, n) => {
  if (proxy.mails.length < n) {
    throw new Error(`only ${proxy.mails.length} messages sent — the check proves nothing`);
  }
};

const issue = (overrides = {}) => ({
  id: 'req_new', formId: 'form_1', title: 'Leadership Lab 3',
  status: 'open', asClass: 'AS200', anonymous: true, space: 'shared',
  assignedUsernames: [], feedbackId: 'FB-2026-0007', ...overrides,
});

check('with the switch untouched, nothing goes near the mail service', () => {
  const proxy = mailDet({ properties: {}, mailApp: 'forbidden' });
  const out = file(proxy, issue());
  if (!out.ok) throw new Error(`the save failed: ${out.error}`);
});

check('issuing a new open request mails the addressed cadet', () => {
  const proxy = mailDet();
  file(proxy, issue());
  if (proxy.mails.length !== 1) throw new Error(`${proxy.mails.length} messages, expected 1`);
  if (proxy.mails[0].to !== 'cadet@x.edu') throw new Error(`addressed to ${proxy.mails[0].to}`);
});

check('saving a draft mails nobody', () => {
  const proxy = mailDet({ mailApp: 'forbidden' });
  const out = file(proxy, issue({ status: 'draft' }));
  if (!out.ok) throw new Error(`the save failed: ${out.error}`);
});

check('a save carrying no status at all mails nobody', () => {
  const proxy = mailDet({ mailApp: 'forbidden' });
  const out = file(proxy, issue({ status: undefined }));
  if (!out.ok) throw new Error(`the save failed: ${out.error}`);
});

check('a draft that becomes open is an issuance', () => {
  const proxy = mailDet();
  file(proxy, issue({ status: 'draft' }));
  file(proxy, issue({ status: 'open' }));
  if (proxy.mails.length !== 1) throw new Error(`${proxy.mails.length} messages, expected 1`);
});

check('editing an already-open request mails nobody again', () => {
  const proxy = mailDet();
  file(proxy, issue());
  file(proxy, issue({ title: 'Leadership Lab 3 — corrected' }));
  if (proxy.mails.length !== 1) throw new Error(`${proxy.mails.length} messages, expected 1`);
});

/**
 * The form creator rebuilds its outgoing request from a fixed field list and
 * drops anything it does not know about, so every edit arrives with notifiedAt
 * missing. If the server trusted the body, reopening would mail the flight twice.
 */
check('notifiedAt survives an edit whose body omits it, so a reopen is silent', () => {
  const proxy = mailDet();
  file(proxy, issue());
  file(proxy, issue({ status: 'closed' }));
  file(proxy, issue({ status: 'open' }));
  if (proxy.mails.length !== 1) throw new Error(`${proxy.mails.length} messages, expected 1`);
  const stored = proxy.root.read(['requests'], 'req_new.json');
  if (!stored.notifiedAt) throw new Error('notifiedAt was lost on the way through');
});

check('a cadet with no address is skipped, and the others still get theirs', () => {
  const proxy = mailDet({ extra: [
    account('noaddress', '', ['student'], { needsEmail: true }),
    account('other', 'other@x.edu', ['student']),
  ] });
  file(proxy, issue());
  const to = proxy.mails.map((m) => m.to).sort();
  if (to.join(',') !== 'cadet@x.edu,other@x.edu') throw new Error(`mailed ${to.join(', ')}`);
});

check('a deactivated cadet is not mailed', () => {
  const proxy = mailDet({ extra: [account('gone', 'gone@x.edu', ['student'], { active: false })] });
  file(proxy, issue());
  sentAtLeast(proxy, 1);
  if (proxy.mails.some((m) => m.to === 'gone@x.edu')) throw new Error('a deactivated account was mailed');
});

/**
 * An empty assignedUsernames with an empty asClass addresses everyone on the
 * roster — cadre and commander included. Without a student filter, issuing to
 * the whole detachment would mail the staff a link to a cadet screen.
 */
check('staff are not mailed by a request addressed to everyone', () => {
  const proxy = mailDet();
  file(proxy, issue({ asClass: '' }));
  sentAtLeast(proxy, 1);
  const to = proxy.mails.map((m) => m.to);
  if (to.includes('cadre@x.edu') || to.includes('commander@x.edu')) {
    throw new Error(`staff were mailed: ${to.join(', ')}`);
  }
});

check('a named audience wins over the AS level', () => {
  const proxy = mailDet({ extra: [account('other', 'other@x.edu', ['student'])] });
  file(proxy, issue({ assignedUsernames: ['other'] }));
  const to = proxy.mails.map((m) => m.to);
  if (to.length !== 1 || to[0] !== 'other@x.edu') throw new Error(`mailed ${to.join(', ')}`);
});

/**
 * The important exclusion. The wording of a feedback request is the disclosure,
 * not the response to it — a commander-space request that mailed its own title
 * would have routed restricted content out of the restricted folder and into a
 * cadet's personal inbox, where it can be previewed on a lock screen.
 */
check('the message carries neither the title nor the space', () => {
  const proxy = mailDet();
  // Filed by the commander: cadre cannot reach that space, and a refused save
  // would leave nothing to search.
  const out = file(proxy, issue({
    id: 'req_secret', space: 'commander', title: 'Complaint against Capt Reyes',
    eventName: 'Board hearing', instructions: 'Describe what you saw.',
  }), 'commander');
  if (!out.ok) throw new Error(`the save was refused: ${out.error}`);
  sentAtLeast(proxy, 1);
  const text = JSON.stringify(proxy.mails);
  for (const leak of ['Capt Reyes', 'Complaint', 'Board hearing', 'Describe what you saw', 'commander']) {
    if (text.includes(leak)) throw new Error(`the mail carried "${leak}"`);
  }
});

check('the message carries the configured link and no other address', () => {
  const proxy = mailDet();
  file(proxy, issue());
  const body = proxy.mails[0].body;
  if (!body.includes('https://9thirtyone.app/#/student/fill/req_new')) {
    throw new Error('the deep link is missing');
  }
  const urls = body.match(/https?:\/\/\S+/g) || [];
  if (urls.length !== 1) throw new Error(`${urls.length} links in the body: ${urls.join(' ')}`);
});

check('the subject is identical whatever the request', () => {
  const proxy = mailDet();
  file(proxy, issue({ id: 'req_a', title: 'One' }));
  file(proxy, issue({ id: 'req_b', title: 'Two' }));
  const subjects = [...new Set(proxy.mails.map((m) => m.subject))];
  if (proxy.mails.length !== 2) throw new Error(`${proxy.mails.length} messages, expected 2`);
  if (subjects.length !== 1) throw new Error(`subjects differ: ${subjects.join(' | ')}`);
});

check('the switch on with no app url sends nothing, and the save still succeeds', () => {
  const proxy = mailDet({ properties: { NOTIFY_EMAIL: 'on' }, mailApp: 'forbidden' });
  const out = file(proxy, issue());
  if (!out.ok) throw new Error(`the save failed: ${out.error}`);
});

/**
 * All or nothing. A partial batch covers part of a flight while cadre believe
 * everyone was told, and nothing in the app would reveal which part.
 */
check('a quota too small for the whole flight sends none of it', () => {
  const proxy = mailDet({
    mailQuota: 1,
    extra: [account('b', 'b@x.edu', ['student']), account('c', 'c@x.edu', ['student'])],
  });
  const out = file(proxy, issue());
  if (!out.ok) throw new Error(`the save failed: ${out.error}`);
  if (proxy.mails.length) throw new Error(`${proxy.mails.length} partial messages went out`);
});

check('one bad address does not cost the others theirs, or fail the save', () => {
  const proxy = mailDet({ mailApp: 'failing' });
  const out = file(proxy, issue());
  if (!out.ok) throw new Error(`a send failure failed the save: ${out.error}`);
  if (!proxy.root.read(['requests'], 'req_new.json')) throw new Error('the request was not written');
});

/**
 * The outer guard, which the check above does not reach: `notifyAddressed`
 * catches each recipient individually, so a failing send never escapes it. What
 * escapes is the service being unavailable before the loop starts — the quota
 * read. If that propagated, a cadre member would be told their issuance failed
 * when it had in fact been written.
 */
check('a mail service that is unreachable does not fail the issuance', () => {
  const proxy = mailDet({ mailApp: 'forbidden' });
  const out = file(proxy, issue());
  if (!out.ok) throw new Error(`an unreachable mail service failed the save: ${out.error}`);
  if (!proxy.root.read(['requests'], 'req_new.json')) throw new Error('the request was not written');
});

check('a request dated to open later is not announced yet', () => {
  const proxy = mailDet({ mailApp: 'forbidden' });
  const later = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  const out = file(proxy, issue({ opensAt: later }));
  if (!out.ok) throw new Error(`the save failed: ${out.error}`);
  const stored = proxy.root.read(['requests'], 'req_new.json');
  if (stored.notifiedAt) throw new Error('it was stamped as notified without being sent');
});


/* ------------------------------------------------------------------ *
 * peopleSummary — inert in 1.4.0
 * ------------------------------------------------------------------ */

check('peopleSummary answers the same scope question as people', () => {
  const proxy = detachment();
  const full = proxy.post({ action: 'people', idToken: as('cadre') });
  const brief = proxy.post({ action: 'peopleSummary', idToken: as('cadre') });
  if (!brief.ok) throw new Error(`refused: ${brief.error}`);
  if (brief.summary.tier !== full.people.tier) {
    throw new Error(`tier disagrees: ${brief.summary.tier} vs ${full.people.tier}`);
  }
  const briefNames = brief.summary.staff.map((p) => p.username).sort().join(',');
  const fullNames = full.people.staff.map((p) => p.username).sort().join(',');
  if (briefNames !== fullNames) {
    throw new Error(`staff disagrees:\n  summary ${briefNames}\n  people  ${fullNames}`);
  }
});

check('peopleSummary counts responses without reading any', () => {
  // The whole point. A count needs names; bodies are ~67ms each and are what
  // makes `people` expensive. If this starts fetching documents, the screen it
  // exists to make instant becomes as slow as the one it replaces.
  const extra = [];
  for (let i = 0; i < 8; i++) extra.push(account(`c${i}`, `c${i}@x.edu`, ['student']));
  const proxy = detachment(extra);
  proxy.root.put(['requests'], 'req_shared.json', {
    id: 'req_shared', formId: 'form_1', title: 'shared feedback', status: 'open',
    asClass: 'AS200', anonymous: true, space: 'shared', assignedUsernames: [],
    subject: 'instructor',
  });
  for (let i = 0; i < 8; i++) {
    proxy.post({ action: 'submit', idToken: as(`c${i}`), requestId: 'req_shared', answers: { q1: 5 } });
  }

  resetOps();
  const out = proxy.post({ action: 'peopleSummary', idToken: as('commander') });
  if (!out.ok) throw new Error(`refused: ${out.error}`);

  const counted = out.summary.staff.reduce((n, p) => n + p.responses, 0);
  if (counted !== 8) throw new Error(`counted ${counted} responses, expected 8`);

  const n = net();
  if (n.batches > 8) {
    throw new Error(`${n.batches} round trips for a summary, budget 8 — it is reading bodies`);
  }
  console.log(`       peopleSummary: ${n.batches} round trips, ${counted} responses counted `
    + `without reading one (people would read all ${counted})`);
});

check('peopleSummary is built by whitelist, so a roster field cannot leak', () => {
  // Roster records carry an email and whatever an administrator typed into
  // them. Constructing by deletion would pass through the next field somebody
  // adds, which is why this project builds outbound records by naming fields.
  const proxy = detachment([
    account('teach', 'teach@x.edu', ['instructor'], {
      privateNote: 'under review', homeAddress: '12 Elm St',
    }),
  ]);
  const out = proxy.post({ action: 'peopleSummary', idToken: as('commander') });
  if (!out.ok) throw new Error(`refused: ${out.error}`);

  const named = out.summary.staff.find((p) => p.username === 'teach');
  if (!named) throw new Error('the instructor is missing from the summary');

  const serialised = JSON.stringify(out.summary);
  for (const leaked of ['privateNote', 'under review', 'homeAddress', '12 Elm St', '@x.edu']) {
    if (serialised.includes(leaked)) throw new Error(`${leaked} reached the client`);
  }
});

check('peopleSummary counts only the spaces the panel asked for', () => {
  // A count cannot be narrowed after the fact the way a list can. `people`
  // returns records and the client filters them by space; this returns totals,
  // already summed. A cadre panel showing detachment numbers would be quietly
  // wrong, which is the worst kind.
  const proxy = detachment();
  // The fixture's requests carry no subject, and readPeopleSummary counts per
  // subject — without these both totals are zero and the check passes against
  // anything. Re-stated rather than assumed.
  for (const [space, segments] of [['shared', ['requests']], ['cadre', ['cadre', 'requests']]]) {
    proxy.root.put(segments, `req_${space}.json`, {
      id: `req_${space}`, formId: 'form_1', title: `${space} feedback`, status: 'open',
      asClass: 'AS200', anonymous: true, space, assignedUsernames: [], subject: 'instructor',
    });
  }
  proxy.post({ action: 'submit', idToken: as('cadet'), requestId: 'req_shared', answers: { q1: 5 } });
  proxy.post({ action: 'submit', idToken: as('cadet'), requestId: 'req_cadre', answers: { q1: 7 } });

  const all = proxy.post({ action: 'peopleSummary', idToken: as('commander') });
  const cadreOnly = proxy.post({ action: 'peopleSummary', idToken: as('commander'), spaces: ['cadre'] });
  if (!all.ok || !cadreOnly.ok) throw new Error('refused');

  const total = (out) => out.summary.staff.reduce((n, p) => n + p.responses, 0);
  if (total(all) <= total(cadreOnly)) {
    throw new Error(`unfiltered counted ${total(all)}, cadre-only ${total(cadreOnly)} — `
      + 'the filter did nothing');
  }
});

check('a client cannot widen its own scope through that filter', () => {
  // The list is intersected with what the account may see, never trusted. An
  // instructor naming the commander space must not be handed it.
  const proxy = detachment();
  proxy.root.put(['commander', 'requests'], 'req_commander.json', {
    id: 'req_commander', formId: 'form_1', title: 'commander feedback', status: 'open',
    asClass: 'AS200', anonymous: true, space: 'commander', assignedUsernames: [],
    subject: 'instructor',
  });
  proxy.post({ action: 'submit', idToken: as('cadet'), requestId: 'req_commander', answers: { q1: 9 } });

  // Proof the fixture works at all: a commander, who may see that space, counts
  // it. Without this the check below passes whether the filter works or not.
  const visible = proxy.post({ action: 'peopleSummary', idToken: as('commander') });
  const seen = visible.summary.staff.reduce((n, p) => n + p.responses, 0);
  if (seen !== 1) throw new Error(`the fixture counted ${seen}, so this proves nothing`);

  const asked = proxy.post({
    action: 'peopleSummary', idToken: as('instructor'),
    spaces: ['shared', 'cadre', 'commander'],
  });
  if (!asked.ok) throw new Error(`refused: ${asked.error}`);
  const counted = asked.summary.staff.reduce((n, p) => n + p.responses, 0);
  if (counted !== 0) {
    throw new Error(`an instructor was given ${counted} response(s) from spaces it cannot see`);
  }
});

check('overview is refused to a cadet — the premise the home screen must respect', () => {
  // Not a new rule; `overview` has always been instructor and above. It is
  // asserted here because the home screen called it for everybody and showed
  // the refusal as "The database could not be read", and nothing anywhere
  // stated the thing that made that inevitable.
  //
  // The browser suite cannot cover it: it runs the local backend, where
  // canDoMaintenance() is true and db.stats() is read straight off the device
  // with no role check. The fault exists only in proxy mode.
  const proxy = detachment();
  const refused = proxy.post({ action: 'overview', idToken: as('cadet') });
  if (refused.ok) throw new Error('a cadet was given the detachment overview');

  const allowed = proxy.post({ action: 'overview', idToken: as('instructor') });
  if (!allowed.ok) throw new Error(`an instructor was refused: ${allowed.error}`);
});

check('peopleSummary is refused to a cadet, like every staff action', () => {
  const proxy = detachment();
  const out = proxy.post({ action: 'peopleSummary', idToken: as('cadet') });
  if (out.ok) throw new Error('a cadet was given the staff summary');
});

/* ------------------------------------------------------------------ *
 * the two dates the server never read — 1.5.0
 *
 * The editor has offered an open date and a due date since v4, and the server
 * read neither. The client hid both cases from the cadet's list, so the gap was
 * invisible: an instructor who set a due date believing it stopped submissions
 * was simply wrong, and nothing in the app or the tests said so.
 * ------------------------------------------------------------------ */

const inDays = (days) => new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();

check('a request past its due date refuses submissions', () => {
  const proxy = detachment();
  proxy.root.put(['requests'], 'req_late.json', {
    id: 'req_late', formId: 'form_1', status: 'open', asClass: 'AS200', space: 'shared',
    assignedUsernames: [], dueAt: inDays(-1),
  });
  const out = proxy.post({ action: 'submit', idToken: as('cadet'), requestId: 'req_late', answers: { q1: 7 } });
  if (out.ok) throw new Error('a request whose deadline had passed accepted a submission');
  if (!/deadline/i.test(out.error)) throw new Error(out.error);
});

check('the deadline refusal reads as a whole thought, because the cadet sees it raw', () => {
  // `js/views/student.js` renders a failed submit as
  // `Could not submit: ${err.message}` in a toast — no wrapper, no heading, no
  // retry affordance. The same constraint the answered-request refusal was
  // written to in 1.4, and the same test shape.
  const proxy = detachment();
  proxy.root.put(['requests'], 'req_late.json', {
    id: 'req_late', formId: 'form_1', status: 'open', asClass: 'AS200', space: 'shared',
    assignedUsernames: [], dueAt: inDays(-1),
  });
  const message = proxy.post({
    action: 'submit', idToken: as('cadet'), requestId: 'req_late', answers: {},
  }).error;
  if (!/\.$/.test(message)) throw new Error(`does not end in a full stop: ${message}`);
  if (message.split('.').filter((part) => part.trim()).length < 2) {
    throw new Error(`states the refusal but not what to do instead: ${message}`);
  }
  if (/\b1\.[0-9]|version|update|upgrade/i.test(message)) {
    throw new Error(`names a version, and this string outlives the release: ${message}`);
  }
});

check('a due date still ahead accepts submissions', () => {
  // The half that makes the check above mean something: enforcement that
  // refused everything would pass a one-sided test.
  const proxy = detachment();
  proxy.root.put(['requests'], 'req_soon.json', {
    id: 'req_soon', formId: 'form_1', status: 'open', asClass: 'AS200', space: 'shared',
    assignedUsernames: [], dueAt: inDays(7),
  });
  const out = proxy.post({ action: 'submit', idToken: as('cadet'), requestId: 'req_soon', answers: { q1: 7 } });
  if (!out.ok) throw new Error(`a request inside its deadline was refused: ${out.error}`);
});

check('a request with no due date is unaffected', () => {
  // Most of Det 752's requests are this. Enforcement must not invent a deadline
  // for a request that never had one.
  const proxy = detachment();
  const out = proxy.post({ action: 'submit', idToken: as('cadet'), requestId: 'req_shared', answers: { q1: 7 } });
  if (!out.ok) throw new Error(`a request with no due date was refused: ${out.error}`);
});

check('an unparseable due date leaves the request answerable', () => {
  // Deliberate: a request nobody can date-check should stay answerable rather
  // than become quietly unanswerable, which is the failure an instructor could
  // not diagnose and could not fix from any screen.
  const proxy = detachment();
  proxy.root.put(['requests'], 'req_odd.json', {
    id: 'req_odd', formId: 'form_1', status: 'open', asClass: 'AS200', space: 'shared',
    assignedUsernames: [], dueAt: 'whenever',
  });
  const out = proxy.post({ action: 'submit', idToken: as('cadet'), requestId: 'req_odd', answers: { q1: 7 } });
  if (!out.ok) throw new Error(`a request with an unreadable due date was refused: ${out.error}`);
});

check('a request dated to open later refuses submissions too', () => {
  // The mirror of the above, and the same hole. `opensLater` already existed
  // for the notification path; the submit path never called it.
  const proxy = detachment();
  proxy.root.put(['requests'], 'req_early.json', {
    id: 'req_early', formId: 'form_1', status: 'open', asClass: 'AS200', space: 'shared',
    assignedUsernames: [], opensAt: inDays(7),
  });
  const out = proxy.post({ action: 'submit', idToken: as('cadet'), requestId: 'req_early', answers: { q1: 7 } });
  if (out.ok) throw new Error('a request that has not opened yet accepted a submission');
  if (!/not opened/i.test(out.error)) throw new Error(out.error);
});

/** The same instant as `d`, spelled with an explicit UTC offset instead of `Z`. */
function offsetSpelling(d, offsetMinutes) {
  const shifted = new Date(d.getTime() + offsetMinutes * 60 * 1000);
  const sign = offsetMinutes < 0 ? '-' : '+';
  const abs = Math.abs(offsetMinutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${shifted.toISOString().replace(/\.\d{3}Z$/, '')}${sign}${hh}:${mm}`;
}

check('the same deadline spelled two ways gets the same verdict', () => {
  // `pastDue` compares `new Date(dueAt).getTime()` against `Date.now()`, and its
  // comment claims that "needs no timezone of its own". That claim is the reason
  // an instructor in one timezone can set a deadline a cadet in another meets
  // correctly, and nothing pinned it. Apps Script runs in the *script's*
  // timezone rather than the machine's, so a regression here would not show up
  // until it was in the field, on one detachment, for one cadet.
  const proxy = detachment();
  // Deliberately close to the boundary, and deliberately a *positive* offset.
  // Thirty minutes past with `+11:00` means a server that ignored the offset
  // would read the same string as ten and a half hours in the *future* and
  // accept the submission — so the two spellings disagree and this goes red. An
  // hour-old instant with `-05:00` would stay past under the same bug, and the
  // test would pass while the thing it guards was broken.
  const instant = new Date(Date.now() - 30 * 60 * 1000);
  const spellings = { req_utc: instant.toISOString(), req_offset: offsetSpelling(instant, 11 * 60) };
  const verdicts = {};
  for (const [id, dueAt] of Object.entries(spellings)) {
    proxy.root.put(['requests'], `${id}.json`, {
      id, formId: 'form_1', status: 'open', asClass: 'AS200', space: 'shared',
      assignedUsernames: [], dueAt,
    });
    verdicts[id] = proxy.post({
      action: 'submit', idToken: as('cadet'), requestId: id, answers: { q1: 7 },
    }).ok;
  }
  if (verdicts.req_utc !== verdicts.req_offset) {
    throw new Error(`one instant, two verdicts — Z=${verdicts.req_utc} offset=${verdicts.req_offset}`);
  }
  if (verdicts.req_utc !== false) {
    throw new Error('a half-hour-old deadline was enforced in neither spelling');
  }
});

check('a deadline that passed a minute ago is already enforced', () => {
  // The day-apart checks above pin the direction but not the tightness: a check
  // comparing calendar days rather than instants would pass every one of them.
  // The case that actually happens is a cadet submitting just after midnight on
  // the due date, which is minutes past, not a day.
  const proxy = detachment();
  const inSeconds = (s) => new Date(Date.now() + s * 1000).toISOString();

  proxy.root.put(['requests'], 'req_justlate.json', {
    id: 'req_justlate', formId: 'form_1', status: 'open', asClass: 'AS200', space: 'shared',
    assignedUsernames: [], dueAt: inSeconds(-60),
  });
  if (proxy.post({
    action: 'submit', idToken: as('cadet'), requestId: 'req_justlate', answers: { q1: 7 },
  }).ok) throw new Error('a deadline sixty seconds past was still accepting submissions');

  // And the half that keeps it honest, at the same granularity.
  proxy.root.put(['requests'], 'req_justsoon.json', {
    id: 'req_justsoon', formId: 'form_1', status: 'open', asClass: 'AS200', space: 'shared',
    assignedUsernames: [], dueAt: inSeconds(600),
  });
  const soon = proxy.post({
    action: 'submit', idToken: as('cadet'), requestId: 'req_justsoon', answers: { q1: 7 },
  });
  if (!soon.ok) throw new Error(`a deadline ten minutes away was refused: ${soon.error}`);
});

check('a closed request says it is closed, not that the deadline passed', () => {
  // Both refusals apply to a request closed after its due date, and the cadet
  // sees exactly one sentence. The order in `doPost` decides which, so pin it:
  // "closed" is the state an instructor acts on, and the deadline message sends
  // the cadet to ask for a reopen that would not help while the status stands.
  const proxy = detachment();
  proxy.root.put(['requests'], 'req_both.json', {
    id: 'req_both', formId: 'form_1', status: 'closed', asClass: 'AS200', space: 'shared',
    assignedUsernames: [], dueAt: inDays(-1),
  });
  const out = proxy.post({
    action: 'submit', idToken: as('cadet'), requestId: 'req_both', answers: { q1: 7 },
  });
  if (out.ok) throw new Error('a closed, past-due request accepted a submission');
  if (!/closed/i.test(out.error)) throw new Error(`leads with the wrong refusal: ${out.error}`);
});

check('a past-due request stays in the cadet bundle, so the client can say why', () => {
  // `buildBundle` filters the opening half of the window and not the closing
  // half, which is the asymmetry worth pinning. The cadet is meant to see a card
  // carrying a reason from `whyClosed`, not a request that silently vanished —
  // and a vanished request is indistinguishable from one that was never issued.
  // Filtering this end of the window would read as tidying up and would delete
  // the only explanation the cadet ever gets.
  //
  // Written on 23 Dec 2026 as "deliberately does not filter the window", which
  // the 1.5.0 draft and `opensAt` filter made half wrong. The three checks
  // below are the other half, and this one is the guard against a later reading
  // of them that filters everything.
  const proxy = detachment();
  proxy.root.put(['requests'], 'req_stale.json', {
    id: 'req_stale', formId: 'form_1', status: 'open', asClass: 'AS200', space: 'shared',
    assignedUsernames: [], dueAt: inDays(-1),
  });
  const bundle = proxy.post({ action: 'bundle', idToken: as('cadet') }).bundle;
  if (!bundle.requests.map((r) => r.id).includes('req_stale')) {
    throw new Error('the bundle dropped a past-due request, so the cadet is told nothing');
  }
  // Offered, and still refused — which is the pair that makes the greyed card
  // honest rather than decorative.
  if (proxy.post({
    action: 'submit', idToken: as('cadet'), requestId: 'req_stale', answers: { q1: 7 },
  }).ok) throw new Error('offered and accepted — the window is not enforced at all');
});

const CANARY = 'ask-about-the-flight-commander';

/**
 * Seeds a request whose form carries a sentence nothing else in the fixture
 * contains, so "did the questions travel" can be asked of the whole bundle
 * rather than of the keys we remembered to look at.
 */
function unissued(proxy, id, extra) {
  proxy.root.put(['forms'], `form_${id}.json`, {
    id: `form_${id}`,
    name: 'Unissued',
    sections: [{ title: 'Section', items: [{ id: 'q1', type: 'text', label: CANARY }] }],
  });
  var record = {
    id: `req_${id}`, formId: `form_${id}`, title: `${CANARY} title`,
    asClass: 'AS200', space: 'shared', assignedUsernames: [],
  };
  for (const key of Object.keys(extra)) record[key] = extra[key];
  proxy.root.put(['requests'], `req_${id}.json`, record);
}

check('a draft never reaches the cadet, questions and title included', () => {
  // The client drops `status === 'draft'` at render. That hid it from the
  // screen and not from the browser, which is a different thing.
  const proxy = detachment();
  unissued(proxy, 'draft', { status: 'draft' });
  const bundle = proxy.post({ action: 'bundle', idToken: as('cadet') }).bundle;
  if (bundle.requests.map((r) => r.id).includes('req_draft')) {
    throw new Error('a draft was sent to a cadet');
  }
  if (bundle.forms.form_draft) throw new Error('a draft form was sent to a cadet');
  if (JSON.stringify(bundle).includes(CANARY)) {
    throw new Error('the draft question text reached the cadet by some other route');
  }
});

check('a request dated to open later never reaches the cadet either', () => {
  const proxy = detachment();
  unissued(proxy, 'early', { status: 'open', opensAt: inDays(7) });
  const bundle = proxy.post({ action: 'bundle', idToken: as('cadet') }).bundle;
  if (bundle.requests.map((r) => r.id).includes('req_early')) {
    throw new Error('an unopened request was sent to a cadet');
  }
  if (bundle.forms.form_early) throw new Error('an unopened form was sent to a cadet');
  if (JSON.stringify(bundle).includes(CANARY)) {
    throw new Error('the unopened question text reached the cadet by some other route');
  }
});

check('a closed request still reaches the cadet, so the card can say why', () => {
  // The over-filtering guard, and the reason the filter names `draft` rather
  // than everything that is not `open`. `whyClosed` has a branch for a closed
  // request and the list has an "include closed" filter, so a cadet who looks
  // for one is meant to find it.
  const proxy = detachment();
  unissued(proxy, 'shut', { status: 'closed' });
  const bundle = proxy.post({ action: 'bundle', idToken: as('cadet') }).bundle;
  if (!bundle.requests.map((r) => r.id).includes('req_shut')) {
    throw new Error('a closed request was filtered out, so the cadet cannot be told why');
  }
});

check('a window that closes before it opens is refused outright', () => {
  // Found on staging 28 Dec 2026. Nothing downstream catches it, because the
  // two halves never fail together: `opensLater` refuses until the open date,
  // `pastDue` refuses from then on, and a request dated to open later is never
  // announced — so it fails completely and tells nobody.
  const proxy = detachment();
  const out = proxy.post({
    action: 'saveRequest', idToken: as('instructor'),
    request: {
      id: 'req_impossible', formId: 'form_1', status: 'open', asClass: 'AS200',
      space: 'shared', assignedUsernames: [], opensAt: inDays(1), dueAt: inDays(-1),
    },
  });
  if (out.ok) throw new Error('a request that closes before it opens was stored');
  if (proxy.root.read(['requests'], 'req_impossible.json')) {
    throw new Error('refused, and written anyway');
  }
  // Cadre read `result.error` verbatim, so it carries the fix as well as the fault.
  if (!/close before it opens/i.test(out.error)) throw new Error(out.error);
  if (out.error.split('.').filter((part) => part.trim()).length < 2) {
    throw new Error(`names the fault but not what to check: ${out.error}`);
  }
});

check('one date in both fields is a legitimate single-day window', () => {
  // The half that keeps the guard from being a blanket refusal. `fromDateInput`
  // gives Opens the start of its day and Due the end of the same one, so the two
  // values sit a full day apart and are not a contradiction.
  //
  // What this pins against is the plausible wrong implementation: comparing the
  // calendar dates rather than the instants. `opensAt.slice(0, 10) >=
  // dueAt.slice(0, 10)` reads as equivalent and refuses every single-day window
  // — verified by mutation, 28 Dec 2026. Switching the real comparison from `>`
  // to `>=` does *not* redden this check, because a start-of-day and an
  // end-of-day instant are never equal; that mutation was tried first and
  // passed, which is why it is named here rather than left as the assumption.
  const proxy = detachment();
  const day = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const out = proxy.post({
    action: 'saveRequest', idToken: as('instructor'),
    request: {
      id: 'req_oneday', formId: 'form_1', status: 'open', asClass: 'AS200',
      space: 'shared', assignedUsernames: [],
      opensAt: `${day}T00:00:00.000Z`, dueAt: `${day}T23:59:59.000Z`,
    },
  });
  if (!out.ok) throw new Error(`a one-day window was refused: ${out.error}`);
});

check('an unreadable date does not trip the window guard', () => {
  // Same reasoning as `pastDue`, which leaves an unparseable due date
  // answerable: refuse a conflict that can be proved, never one that cannot be
  // read. A date this guard cannot parse is a different fault and not this one.
  const proxy = detachment();
  const out = proxy.post({
    action: 'saveRequest', idToken: as('instructor'),
    request: {
      id: 'req_vague', formId: 'form_1', status: 'open', asClass: 'AS200',
      space: 'shared', assignedUsernames: [], opensAt: 'whenever', dueAt: inDays(-1),
    },
  });
  if (!out.ok) throw new Error(`an unreadable opening date was treated as a conflict: ${out.error}`);
});

check('the unopened refusal reads as a whole thought, like the deadline one', () => {
  // The check the 1.5.0 plan found had been applied to one refusal and not its
  // mirror. Same shape as the deadline test above, deliberately.
  const proxy = detachment();
  proxy.root.put(['requests'], 'req_notyet.json', {
    id: 'req_notyet', formId: 'form_1', status: 'open', asClass: 'AS200', space: 'shared',
    assignedUsernames: [], opensAt: inDays(7),
  });
  const message = proxy.post({
    action: 'submit', idToken: as('cadet'), requestId: 'req_notyet', answers: {},
  }).error;
  if (!/\.$/.test(message)) throw new Error(`does not end in a full stop: ${message}`);
  if (message.split('.').filter((part) => part.trim()).length < 2) {
    throw new Error(`states the refusal but not what to do instead: ${message}`);
  }
  if (/\b1\.[0-9]|version|update|upgrade/i.test(message)) {
    throw new Error(`names a version, and this string outlives the release: ${message}`);
  }
});

/* ------------------------------------------------------------------ *
 * the audit read — 1.5.0
 * ------------------------------------------------------------------ */

/** The `yyyy-MM` key for `n` months before this UTC month. */
function monthsBack(n) {
  const now = new Date();
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - n, 1));
  return d.toISOString().slice(0, 7);
}

/** Seeds `count` audit entries into each of the last `months` month folders. */
function seedAudit(proxy, months, count = 3) {
  let total = 0;
  for (let m = 0; m < months; m++) {
    const key = monthsBack(m);
    for (let i = 0; i < count; i++) {
      proxy.root.put(['audit', key], `aud_${key}_${i}.json`, {
        id: `aud_${key}_${i}`, action: 'response.deleted', at: `${key}-15T12:00:00.000Z`,
        actor: { username: 'admin' }, summary: 'x', severe: true,
      });
      total++;
    }
  }
  return total;
}

check('the month walk does not repeat a month, on any day of the month', () => {
  // The bug this replaced, and the reason it needs a fixed date: stepping back
  // with `cursor.setMonth(cursor.getMonth() - 1)` from 31 March lands on 31
  // February, which Date normalises to 3 March. So the walk read March twice
  // and never reached January — every March entry appeared twice in the log,
  // and the oldest month asked for was silently missing. It happens on three
  // days a month and on none of the others, which is why this pins the date
  // instead of using today's.
  const proxy = detachment();
  const keys = proxy.sandbox.auditMonthKeys(3, new Date(Date.UTC(2027, 2, 31, 12)));
  const expected = ['2027-03', '2027-02', '2027-01'];
  if (keys.join(',') !== expected.join(',')) {
    throw new Error(`asked for three months from 31 March and got ${keys.join(', ')}`);
  }
  // And the general property, over every month boundary in a year.
  for (let m = 0; m < 12; m++) {
    const walk = proxy.sandbox.auditMonthKeys(13, new Date(Date.UTC(2027, m, 31, 12)));
    if (new Set(walk).size !== 13) {
      throw new Error(`a month repeats walking back from month ${m + 1}: ${walk.join(', ')}`);
    }
  }
});

check('the audit read returns every entry in the window exactly once', () => {
  const proxy = detachment();
  const total = seedAudit(proxy, 3, 4);
  const out = proxy.post({ action: 'audit', idToken: as('admin'), months: 3 });
  if (!out.ok) throw new Error(out.error);
  if (out.entries.length !== total) {
    throw new Error(`seeded ${total} entries and read back ${out.entries.length}`);
  }
  const ids = new Set(out.entries.map((e) => e.id));
  if (ids.size !== total) throw new Error('an entry came back more than once');
});

check('the audit read is newest month first', () => {
  const proxy = detachment();
  seedAudit(proxy, 3, 1);
  const out = proxy.post({ action: 'audit', idToken: as('admin'), months: 3 });
  const months = out.entries.map((e) => e.at.slice(0, 7));
  const sorted = [...months].sort().reverse();
  if (months.join(',') !== sorted.join(',')) {
    throw new Error(`months came back as ${months.join(', ')}`);
  }
});

check('a window wider than the history costs nothing for the empty months', () => {
  // Every month with no folder used to cost a full path walk plus a listing.
  // Det 752 asks for twelve on the Activity panel and twenty-four on the CSV
  // export, against three months of history.
  const proxy = detachment();
  seedAudit(proxy, 1, 2);
  resetOps();
  const three = proxy.post({ action: 'audit', idToken: as('admin'), months: 3 });
  const narrow = { ops: ops(), batches: net().batches };
  resetOps();
  const twentyFour = proxy.post({ action: 'audit', idToken: as('admin'), months: 24 });
  const wide = { ops: ops(), batches: net().batches };

  if (three.entries.length !== 2 || twentyFour.entries.length !== 2) {
    throw new Error('the fixture did not read back, so this measures nothing');
  }
  if (wide.ops > narrow.ops || wide.batches > narrow.batches) {
    throw new Error(`24 months cost ${wide.ops} calls and ${wide.batches} round trips against `
      + `${narrow.ops} and ${narrow.batches} for 3 — an empty month is being visited`);
  }
});

check('the audit window is still capped at twenty-four months', () => {
  const proxy = detachment();
  if (proxy.sandbox.auditMonthKeys(500).length !== 24) {
    throw new Error('the cap on how far back a caller can ask has gone');
  }
});

/* ------------------------------------------------------------------ *
 * what a roster edit says it did — 1.5.0
 * ------------------------------------------------------------------ */

/** The one audit entry a roster edit wrote, from the store. */
function lastAudit(proxy) {
  const rows = Object.entries(proxy.root.snapshot())
    .filter(([path]) => path.startsWith('audit/'))
    .map(([, doc]) => doc);
  return rows[rows.length - 1] || null;
}

check('changing the sign-in email says so, and names both addresses', () => {
  // Carried over from 1.4.2. The client used to write "Changed the sign-in
  // email for X to Y" and the server's describe said only "Updated X"; removing
  // the client's duplicate write was right and took the sentence with it. The
  // address is what the account matches on at sign-in, so this is the one roster
  // edit that can hand an account to a different person.
  const proxy = detachment();
  const target = proxy.root.read(['users'], 'users.json').users
    .find((u) => u.username === 'instructor');
  const out = proxy.post({
    action: 'accountUpdate', idToken: as('admin'), id: target.id,
    patch: { email: 'someone.else@x.edu' },
  });
  if (!out.ok) throw new Error(out.error);

  const entry = lastAudit(proxy);
  if (!entry) throw new Error('no audit entry was written at all');
  if (!/sign-in email/i.test(entry.summary)) {
    throw new Error(`the log does not say an email changed: "${entry.summary}"`);
  }
  if (!entry.summary.includes('someone.else@x.edu')) {
    throw new Error(`the new address is not named: "${entry.summary}"`);
  }
  if (!entry.summary.includes('instructor@x.edu')) {
    throw new Error(`the old address is not named, so the row cannot be read on its own: `
      + `"${entry.summary}"`);
  }
  if (!entry.severe) throw new Error('an edit that changes who can sign in is not marked severe');
});

check('an email change is still account.updated, so no client label is missing', () => {
  // A new action id would need a label in AUDIT_LABELS and an entry in
  // SERVER_RECORDED_AUDIT, both client-side and both on their own release
  // schedule — and between the paste and the client release the viewer would
  // render the row that matters most as a raw dotted identifier. That is
  // exactly the defect the account.roles.changed label was added to fix.
  const proxy = detachment();
  const target = proxy.root.read(['users'], 'users.json').users
    .find((u) => u.username === 'instructor');
  proxy.post({
    action: 'accountUpdate', idToken: as('admin'), id: target.id,
    patch: { email: 'new@x.edu' },
  });
  const entry = lastAudit(proxy);
  if (entry.action !== 'account.updated') {
    throw new Error(`a new action id (${entry.action}) needs a client label shipped first`);
  }
});

check('deactivating an account says which way it went', () => {
  const proxy = detachment();
  const target = proxy.root.read(['users'], 'users.json').users
    .find((u) => u.username === 'instructor');
  proxy.post({
    action: 'accountUpdate', idToken: as('admin'), id: target.id, patch: { active: false },
  });
  const off = lastAudit(proxy);
  if (!/deactivated/i.test(off.summary)) throw new Error(`"${off.summary}"`);
  if (!off.severe) throw new Error('denying sign-in is not marked severe');

  proxy.post({
    action: 'accountUpdate', idToken: as('admin'), id: target.id, patch: { active: true },
  });
  const on = lastAudit(proxy);
  if (!/reactivated/i.test(on.summary)) throw new Error(`"${on.summary}"`);
});

check('an ordinary edit names the fields it touched', () => {
  const proxy = detachment();
  const target = proxy.root.read(['users'], 'users.json').users
    .find((u) => u.username === 'instructor');
  proxy.post({
    action: 'accountUpdate', idToken: as('admin'), id: target.id,
    patch: { name: 'A Different Name', section: 'B' },
  });
  const entry = lastAudit(proxy);
  if (!/name/.test(entry.summary) || !/section/.test(entry.summary)) {
    throw new Error(`"${entry.summary}" does not say what changed`);
  }
  if (entry.severe) throw new Error('a name correction is not severe');
});

check('an edit that changed nothing says that, rather than looking like one that did', () => {
  const proxy = detachment();
  const target = proxy.root.read(['users'], 'users.json').users
    .find((u) => u.username === 'instructor');
  proxy.post({
    action: 'accountUpdate', idToken: as('admin'), id: target.id,
    patch: { name: target.name },
  });
  const entry = lastAudit(proxy);
  if (!/no roster field changed/i.test(entry.summary)) {
    throw new Error(`"${entry.summary}"`);
  }
});

check('a role change is still reported as a role change, not as a field list', () => {
  // The branch above it must keep winning: roles have their own action id, their
  // own client label, and their own severity.
  const proxy = detachment();
  const target = proxy.root.read(['users'], 'users.json').users
    .find((u) => u.username === 'instructor');
  proxy.post({
    action: 'accountUpdate', idToken: as('admin'), id: target.id,
    patch: { roles: ['instructor', 'cadre'] },
  });
  const entry = lastAudit(proxy);
  if (entry.action !== 'account.roles.changed') throw new Error(entry.action);
});

/* ------------------------------------------------------------------ *
 * the counts proxy mode never had — 1.5.0
 * ------------------------------------------------------------------ */

check('the overview answers every count db.stats() answers', () => {
  // `js/storage/index.js` db.stats() has always returned responses, students,
  // instructors and admins; readStats returned none of them, so each came back
  // undefined in proxy mode — and `JSON.stringify` drops an undefined value, so
  // a diagnostics file simply had no such field and nothing could tell a field
  // nobody asked for from a field the server declined to send.
  const proxy = detachment();
  const out = proxy.post({ action: 'overview', idToken: as('admin') });
  if (!out.ok) throw new Error(out.error);
  for (const key of ['requests', 'openRequests', 'forms', 'accounts',
    'responses', 'students', 'instructors', 'admins']) {
    if (out.stats[key] === undefined) {
      throw new Error(`the overview does not answer ${key}, so no diagnostics file can`);
    }
  }
});

check('the response count counts answers in every space', () => {
  // Counted across every space for the same reason the request count is: an
  // overview that omits the restricted spaces tells a commander their
  // detachment is quieter than it is.
  const proxy = detachment();
  proxy.root.put(['responses', 'req_shared'], 'a.json', { id: 'res_a', requestId: 'req_shared' });
  proxy.root.put(['responses', 'req_shared'], 'b.json', { id: 'res_b', requestId: 'req_shared' });
  proxy.root.put(['cadre', 'responses', 'req_cadre'], 'c.json', { id: 'res_c', requestId: 'req_cadre' });
  proxy.root.put(['commander', 'responses', 'req_commander'], 'd.json', { id: 'res_d' });
  const out = proxy.post({ action: 'overview', idToken: as('admin') });
  if (out.stats.responses !== 4) {
    throw new Error(`four answers across three spaces counted as ${out.stats.responses}`);
  }
});

check('the response count ignores the roll-up index, which is not an answer', () => {
  const proxy = detachment();
  proxy.root.put(['responses', 'req_shared'], 'a.json', { id: 'res_a' });
  proxy.root.put(['responses'], '_counts.json', { total: 99, byRequest: {} });
  const out = proxy.post({ action: 'overview', idToken: as('admin') });
  if (out.stats.responses !== 1) {
    throw new Error(`counted ${out.stats.responses} where one answer and one index exist`);
  }
});

check('the population counts are of literal roles, and exclude the deactivated', () => {
  // Matching db.stats(), which tests `roles.includes('instructor')`. The two
  // modes have to mean the same thing or the figure cannot be compared across a
  // backend change — and the literal count is the more useful one anyway: cadre
  // and commanders inherit instructor access without holding the role, so this
  // says how many accounts were explicitly marked as instructors, which is the
  // step a detachment performs by hand after an import.
  const proxy = detachment([
    account('upper', 'upper@x.edu', ['student', 'instructor']),
    account('gone', 'gone@x.edu', ['student'], { active: false }),
  ]);
  const stats = proxy.post({ action: 'overview', idToken: as('admin') }).stats;
  // cadet + upper, with `gone` deactivated and not counted.
  if (stats.students !== 2) throw new Error(`students: ${stats.students}`);
  // instructor + upper. NOT cadre or commander, who only inherit it.
  if (stats.instructors !== 2) throw new Error(`instructors: ${stats.instructors}`);
  if (stats.admins !== 1) throw new Error(`admins: ${stats.admins}`);
  // `accounts` is the roster headcount and keeps counting everybody on it,
  // including the deactivated — it answers "how long is the roster", which is
  // what the 7 Dec duplicate-accounts question needed.
  if (stats.accounts !== 7) throw new Error(`accounts: ${stats.accounts}`);
});

/* ------------------------------------------------------------------ *
 * submit-time screening (stage 4), accepted here ahead of the client
 *
 * The server half ships first and inert, the `peopleSummary` way. What these
 * checks are really defending is the distinction between a response that was
 * screened and found clean and a response that predates screening — because
 * the plan's own note says there is no safe backfill, so if those two ever
 * become indistinguishable the historical data cannot be recovered.
 * ------------------------------------------------------------------ */

const storedResponse = (proxy, requestId) => Object.entries(proxy.root.snapshot())
  .find(([k]) => k.startsWith(`responses/${requestId}/`))[1];

check('a screened submission stores the categories it matched and how many answers matched', () => {
  const proxy = detachment();
  const out = proxy.post({
    action: 'submit', idToken: as('cadet'), requestId: 'req_shared',
    answers: { q1: 5, q2: 'it was fine' },
    flags: { v: 1, categories: ['hazing', 'integrity'], answers: 2 },
  });
  if (!out.ok) throw new Error(out.error);
  const stored = storedResponse(proxy, 'req_shared');
  if (!stored.flags) throw new Error('the screening result was dropped');
  if (stored.flags.categories.join(',') !== 'hazing,integrity') {
    throw new Error(`categories: ${JSON.stringify(stored.flags.categories)}`);
  }
  if (stored.flags.answers !== 2) throw new Error(`answers: ${stored.flags.answers}`);
  if (stored.flags.v !== 1) throw new Error('no schema marker on the flags');
});

check('a clean screened response stores an EMPTY flags object, not no flags', () => {
  // The whole point. `{categories: [], answers: 0}` means "screened, clean";
  // a missing `flags` means "written before screening existed, read the body
  // the old way". Lazy analysis has to tell them apart or it goes blind on
  // every response written before stage 4, which is all of them today.
  const proxy = detachment();
  proxy.post({
    action: 'submit', idToken: as('cadet'), requestId: 'req_shared',
    answers: { q1: 5 },
    flags: { v: 1, categories: [], answers: 0 },
  });
  const stored = storedResponse(proxy, 'req_shared');
  if (!('flags' in stored)) throw new Error('a clean screening result stored nothing');
  if (stored.flags.categories.length !== 0) throw new Error('categories were invented');
  if (stored.flags.answers !== 0) throw new Error(`answers: ${stored.flags.answers}`);
});

check('a client that does not screen stores no flags field at all', () => {
  const proxy = detachment();
  proxy.post({
    action: 'submit', idToken: as('cadet'), requestId: 'req_shared', answers: { q1: 5 },
  });
  const stored = storedResponse(proxy, 'req_shared');
  if ('flags' in stored) throw new Error('an unscreened response claims to have been screened');
});

check('a flags value that is not an object is treated as no screening, not as clean', () => {
  // A client sending `flags: true` or `flags: "clean"` is a client that is
  // wrong about something. Recording it as a clean screen would be a silent
  // false negative on the one field a disclosure depends on.
  for (const value of [true, 'clean', 7, [], null]) {
    const proxy = detachment();
    proxy.post({
      action: 'submit', idToken: as('cadet'), requestId: 'req_shared',
      answers: { q1: 5 }, flags: value,
    });
    const stored = storedResponse(proxy, 'req_shared');
    // An array is an object, so it is accepted and sanitised to empty — which
    // is the right answer for `[]` only because `categories` is then absent.
    if (Array.isArray(value)) {
      if (stored.flags.categories.length) throw new Error('an array produced categories');
      continue;
    }
    if ('flags' in stored) throw new Error(`flags: ${JSON.stringify(value)} was stored as a screen`);
  }
});

check('nothing a client puts in flags can reach the record as text', () => {
  // The contract is categories and a count. A client sending excerpts — which
  // is what `screenText` actually returns — must not get them stored, because
  // the excerpt is the cadet's own words and the point of screening at submit
  // is that the text does not travel.
  const proxy = detachment();
  proxy.post({
    action: 'submit', idToken: as('cadet'), requestId: 'req_shared',
    answers: { q1: 5 },
    flags: {
      v: 1, categories: ['hazing'], answers: 1,
      matches: [{ matched: 'hazed', excerpt: 'I was hazed by my flight commander' }],
      note: 'Conduct that degrades a cadet',
    },
  });
  const stored = storedResponse(proxy, 'req_shared');
  if (JSON.stringify(stored.flags).includes('hazed by')) {
    throw new Error('an excerpt was stored inside the flags');
  }
  if ('matches' in stored.flags || 'note' in stored.flags) {
    throw new Error(`the flags were spread, not named: ${JSON.stringify(stored.flags)}`);
  }
});

check('flags are capped and deduplicated, and a nonsense count becomes zero', () => {
  const proxy = detachment();
  const many = [];
  for (let i = 0; i < 60; i++) many.push(`cat${i}`);
  proxy.post({
    action: 'submit', idToken: as('cadet'), requestId: 'req_shared',
    answers: { q1: 5 },
    flags: {
      categories: ['hazing', 'hazing', 'not a valid id!', '', ...many],
      answers: 'lots',
    },
  });
  const flags = storedResponse(proxy, 'req_shared').flags;
  if (flags.categories.filter((c) => c === 'hazing').length !== 1) {
    throw new Error('a repeated category was stored twice');
  }
  if (flags.categories.some((c) => c.includes(' '))) throw new Error('an invalid id was stored');
  if (flags.categories.length > 20) throw new Error(`${flags.categories.length} categories stored`);
  if (flags.answers !== 0) throw new Error(`answers: ${flags.answers}`);
});

/* ------------------------------------------------------------------ *
 * account usage — the read half
 *
 * The write lands at the identity gate in the same paste. These checks are
 * about the read being answerable at all, and about the three states a client
 * has to tell apart being genuinely distinguishable.
 * ------------------------------------------------------------------ */

const seeMarker = (proxy, id) => proxy.root.put(['activity', 'seen'], `${id}.json`, {});

/**
 * The marker ids other than the asker's own.
 *
 * Every one of these reads is itself a sign-in-shaped action, so asking the
 * question records the person asking it. That is correct, and it means a test
 * that seeds two markers and expects two is really expecting three.
 */
const seenBesides = (out, asker) => (out.activity.seen || [])
  .filter((id) => id !== asker).sort();

/** Every audit entry in the store, for asserting on what was and was not written. */
const auditEntries = (proxy) => Object.entries(proxy.root.snapshot())
  .filter(([path]) => path.startsWith('audit/'))
  .map(([, entry]) => entry);

check('the roster reply is unchanged unless activity is asked for', () => {
  const proxy = detachment();
  seeMarker(proxy, 'usr_cadet');
  const out = proxy.post({ action: 'roster', idToken: as('commander') });
  if (!out.ok) throw new Error(out.error);
  if ('activity' in out) throw new Error('activity was volunteered to a client that did not ask');
});

check('a commander asking for activity gets the accounts that have ever been used', () => {
  const proxy = detachment();
  seeMarker(proxy, 'usr_cadet');
  seeMarker(proxy, 'usr_cadre');
  const out = proxy.post({ action: 'roster', idToken: as('commander'), activity: true });
  if (!out.activity) throw new Error('no activity block');
  if (out.activity.known !== true || out.activity.visible !== true) {
    throw new Error(JSON.stringify(out.activity));
  }
  if (seenBesides(out, 'usr_commander').join(',') !== 'usr_cadet,usr_cadre') {
    throw new Error(`seen: ${JSON.stringify(out.activity.seen)}`);
  }
  // The commander is in there too, because asking is signing in. Stated rather
  // than filtered away: a reply that left the asker out would be answering
  // "who has signed in" with a list that is wrong about the one person reading
  // it, and the first thing he will do is look for his own name.
  if (!out.activity.seen.includes('usr_commander')) {
    throw new Error('the asker was recorded nowhere, so the write did not run on this path');
  }
  // And the join the client will do actually works against the roster it was
  // handed in the same reply.
  const never = out.users.filter((u) => !out.activity.seen.includes(u.id));
  if (never.length !== out.users.length - 3) throw new Error(`never: ${never.length}`);
});

check('an instructor is told the server knows, and that this is not theirs to see', () => {
  // `visible: false` rather than silence. A missing block has to keep meaning
  // exactly one thing — "this server predates the feature" — or the client
  // cannot tell a role refusal from an unpasted detachment.
  const proxy = detachment();
  seeMarker(proxy, 'usr_cadet');
  const out = proxy.post({ action: 'roster', idToken: as('instructor'), activity: true });
  if (!out.activity) throw new Error('an instructor got no activity block at all');
  if (out.activity.known !== true) throw new Error('known was not asserted');
  if (out.activity.visible !== false) throw new Error('an instructor was shown the list');
  if ('seen' in out.activity) throw new Error('the ids were sent anyway');
});

check('cadre see it, because cadre are who run onboarding', () => {
  const proxy = detachment();
  const out = proxy.post({ action: 'roster', idToken: as('cadre'), activity: true });
  if (out.activity.visible !== true) throw new Error('cadre were refused');
});

check('no activity folder yet reads as nobody seen, never as unsupported', () => {
  // Before the first stamp lands there is no folder at all. That has to answer
  // "nobody has signed in", with `known: true`, rather than looking like a
  // server that cannot answer — otherwise the client shows a blank where it
  // should show the whole roster as outstanding.
  //
  // The asker's own marker is the one thing in it, because the gate writes
  // before the read runs. So the assertion is that the folder's absence is not
  // read as unsupported, and that nothing appears in it that nobody earned.
  const proxy = detachment();
  const out = proxy.post({ action: 'roster', idToken: as('admin'), activity: true });
  if (out.activity.known !== true) throw new Error('an empty store read as unsupported');
  if (seenBesides(out, 'usr_admin').length !== 0) {
    throw new Error(`markers appeared from nowhere: ${JSON.stringify(out.activity.seen)}`);
  }
});

check('a marker must be named <id>.json, which is the contract with the write', () => {
  // The shared listing returns records only, so a write that created a bare
  // `activity/seen/usr_cadet` would be invisible: every account would read as
  // never signed in and nothing would error. This check is here so the write
  // in the same paste cannot get the name wrong quietly.
  const proxy = detachment();
  proxy.root.path(['activity', 'seen']);
  proxy.root.put(['activity', 'seen'], 'usr_cadet', {});
  const bare = proxy.post({ action: 'roster', idToken: as('admin'), activity: true });
  if (bare.activity.seen.includes('usr_cadet')) {
    throw new Error('a bare marker was read, so the listing contract is not what this assumes');
  }
  seeMarker(proxy, 'usr_cadet');
  const proper = proxy.post({ action: 'roster', idToken: as('admin'), activity: true });
  if (seenBesides(proper, 'usr_admin').join(',') !== 'usr_cadet') {
    throw new Error('the record name was not read');
  }
});

check('a marker whose name is not an account id is ignored', () => {
  const proxy = detachment();
  proxy.root.put(['activity', 'seen'], '_notes.json', {});
  seeMarker(proxy, 'usr_cadet');
  const out = proxy.post({ action: 'roster', idToken: as('admin'), activity: true });
  if (seenBesides(out, 'usr_admin').join(',') !== 'usr_cadet') {
    throw new Error(`seen: ${JSON.stringify(out.activity.seen)}`);
  }
});

check('the marker list never carries anything but ids', () => {
  // The store exists because a dateless marker has no timing to correlate
  // against a response timestamp. If a later write ever puts a body in one,
  // this read must not start carrying it.
  const proxy = detachment();
  proxy.root.put(['activity', 'seen'], 'usr_cadet.json', { at: '2026-12-10T14:02:00.000Z' });
  const out = proxy.post({ action: 'roster', idToken: as('admin'), activity: true });
  if (JSON.stringify(out.activity).includes('2026-12-10')) {
    throw new Error('a marker body reached the reply');
  }
});

/* ------------------------------------------------------------------ *
 * account usage — the write half, and the identity pin
 *
 * Two things ride one visit to one document. The marker's existence answers
 * the commander's question — which accounts have never been used — and the
 * `sub` inside it is the first time this app has had any notion of identity
 * beyond "an address on the roster matched".
 *
 * The checks that matter most here are the negative ones. This code runs on
 * the identity gate, ahead of every action in the app, so the question is not
 * only whether it records the right thing: it is whether it can ever stop
 * somebody signing in.
 * ------------------------------------------------------------------ */

/** A detachment where one roster address has two Google accounts behind it. */
const recycled = (properties = {}) => {
  const people = [
    account('cadet', 'cadet@x.edu', ['student']),
    account('admin', 'admin@x.edu', ['admin']),
  ];
  const proxy = createProxy({
    properties,
    tokens: {
      'tok-cadet': validToken('cadet@x.edu'),
      'tok-admin': validToken('admin@x.edu'),
      // The same roster address, a different Google account. What a recycled
      // institutional address looks like from here, and indistinguishable from
      // a person whose own Google account was replaced.
      'tok-new-holder': { ...validToken('cadet@x.edu'), sub: 'sub-somebody-else' },
    },
  });
  seedRoster(proxy.root, people);
  return proxy;
};

check('a cadet fetching their bundle is recorded as having signed in', () => {
  const proxy = detachment();
  const out = proxy.post({ action: 'bundle', idToken: as('cadet') });
  if (!out.ok) throw new Error(out.error);
  if (!proxy.root.read(['activity', 'seen'], 'usr_cadet.json')) {
    throw new Error('no marker was written');
  }
  // End to end, through the action the commander's screen will actually use.
  // The name the write chose and the name the read expects are the one thing
  // that cannot be checked by either half alone.
  const seen = proxy.post({ action: 'roster', idToken: as('admin'), activity: true });
  if (!seen.activity.seen.includes('usr_cadet')) {
    throw new Error('the write and the read disagree about the filename');
  }
});

check('the marker holds the Google account and nothing else', () => {
  // No date, deliberately: the receipts already carry the time axis, and a
  // second record of when a named cadet was present is exactly the
  // correlation `tools/export-anon.js` exists to defeat.
  const proxy = detachment();
  proxy.post({ action: 'bundle', idToken: as('cadet') });
  const marker = proxy.root.read(['activity', 'seen'], 'usr_cadet.json');
  const keys = Object.keys(marker).sort().join(',');
  if (keys !== 'sub') throw new Error(`the marker holds ${keys}`);
  if (marker.sub !== 'sub-cadet@x.edu') throw new Error(`pinned ${marker.sub}`);
});

check('a staff member landing on their own screens is recorded too', () => {
  const proxy = detachment();
  proxy.post({ action: 'overview', idToken: as('instructor') });
  if (!proxy.root.read(['activity', 'seen'], 'usr_instructor.json')) {
    throw new Error('an instructor signing in left no record');
  }
});

check('the first sign-in writes one audit entry, and later ones write none', () => {
  const proxy = detachment();
  proxy.post({ action: 'bundle', idToken: as('cadet') });
  proxy.post({ action: 'bundle', idToken: as('cadet') });
  proxy.post({ action: 'catalog', idToken: as('cadet') });
  const first = auditEntries(proxy).filter((e) => e.action === 'account.first_signin');
  if (first.length !== 1) throw new Error(`${first.length} entries for one account`);
  if (first[0].actor.username !== 'cadet') throw new Error('the entry names somebody else');
  if (first[0].severe !== false) throw new Error('arriving was recorded as severe');
  const changed = auditEntries(proxy).filter((e) => e.action === 'account.identity.changed');
  if (changed.length) throw new Error('signing in twice read as a different Google account');
});

check('submitting is not a sign-in, and does not pay for one', () => {
  // `submit` holds the script lock across every operation it makes, and that
  // number is how many cadets can submit at once. A cadet cannot reach it
  // without having fetched a bundle moments earlier, so there is nothing to
  // learn here and a real cost to adding.
  const proxy = detachment();
  const out = proxy.post({
    action: 'submit', idToken: as('cadet'), requestId: 'req_shared', answers: { q1: 5 },
  });
  if (!out.ok) throw new Error(out.error);
  if (proxy.root.read(['activity', 'seen'], 'usr_cadet.json')) {
    throw new Error('submit stamped a marker, inside the lock every cadet queues behind');
  }
});

check('a sign-in that cannot be recorded still signs in', () => {
  // The rule `js/audit.js` states, sharpened for this path: losing a sign-in
  // record is bad, failing every sign-in in the detachment because Drive had a
  // bad minute is worse.
  //
  // The failure is injected on the marker folder itself rather than on
  // `Utilities.newBlob`, which was the first attempt: Apps Script's JWT decode
  // goes through `newBlob` too, so breaking it refused the token before the
  // gate was ever reached and the test passed for the wrong reason.
  const proxy = detachment();
  const folder = proxy.root.path(['activity', 'seen']);
  folder.createFile = () => { throw new Error('Drive is having a day'); };
  const out = proxy.post({ action: 'bundle', idToken: as('cadet') });
  if (!out.ok) throw new Error(`a cadet was locked out by the stamp: ${out.error}`);
  if (!out.bundle) throw new Error('the bundle did not come back');
  // And the write really did fail, or the check above proves nothing.
  if (proxy.root.read(['activity', 'seen'], 'usr_cadet.json')) {
    throw new Error('the marker was written anyway, so this test is inert');
  }
});

check('a refused caller leaves no record of having signed in', () => {
  const proxy = createProxy({
    tokens: { off: validToken('off@x.edu'), ghost: validToken('ghost@x.edu') },
  });
  seedRoster(proxy.root, [account('off', 'off@x.edu', ['admin'], { active: false })]);
  proxy.post({ action: 'roster', idToken: 'off' });
  proxy.post({ action: 'roster', idToken: 'ghost' });
  if (proxy.root.folders.has('activity')) {
    throw new Error('a refused sign-in was recorded as a sign-in');
  }
});

check('a name every object answers to is not an action', () => {
  // `ACTIONS['constructor']` is a function, so a truthiness test on the lookup
  // said yes. It was then refused further down by accident, with a message
  // about roles rather than about the action.
  const proxy = detachment();
  for (const action of ['constructor', 'toString', 'hasOwnProperty']) {
    const out = proxy.post({ action, idToken: as('admin') });
    if (out.ok) throw new Error(`${action} was accepted as an action`);
    if (!/unknown action/i.test(out.error)) {
      throw new Error(`${action} was refused as "${out.error}"`);
    }
  }
  if (proxy.root.folders.has('activity')) {
    throw new Error('one of them reached the sign-in record');
  }
});

check('a cadet cannot be recorded under an id that is not one', () => {
  // The id becomes a filename, and it reaches the roster from an
  // administrator's client rather than from this script.
  const proxy = createProxy({ tokens: { odd: validToken('odd@x.edu') } });
  seedRoster(proxy.root, [{
    id: '../../escape', username: 'odd', email: 'odd@x.edu', roles: ['admin'], active: true,
  }]);
  const out = proxy.post({ action: 'roster', idToken: 'odd' });
  if (!out.ok) throw new Error(`a valid sign-in was refused over its own id: ${out.error}`);
  const paths = Object.keys(proxy.root.snapshot()).join('|');
  if (paths.includes('escape')) throw new Error(`an id escaped its folder: ${paths}`);
});

check('a marker written before the pin adopts the account that arrives', () => {
  // Nothing to report: the first Google account to turn up is the only
  // candidate, and refusing here would lock out every account that predates
  // the pin — which, on the paste that introduces it, is all of them.
  const proxy = detachment();
  proxy.root.put(['activity', 'seen'], 'usr_cadet.json', {});
  const out = proxy.post({ action: 'bundle', idToken: as('cadet') });
  if (!out.ok) throw new Error(out.error);
  const marker = proxy.root.read(['activity', 'seen'], 'usr_cadet.json');
  if (marker.sub !== 'sub-cadet@x.edu') throw new Error(JSON.stringify(marker));
  const noise = auditEntries(proxy).filter((e) => e.action.indexOf('account.') === 0);
  if (noise.length) throw new Error(`adopting a pin wrote ${noise[0].action}`);
});

check('a different Google account on the same address is recorded, and let through', () => {
  const proxy = recycled();
  proxy.post({ action: 'bundle', idToken: 'tok-cadet' });
  const out = proxy.post({ action: 'bundle', idToken: 'tok-new-holder' });
  if (!out.ok) throw new Error(`refused with pinning off: ${out.error}`);

  const changed = auditEntries(proxy).filter((e) => e.action === 'account.identity.changed');
  if (changed.length !== 1) throw new Error(`${changed.length} entries for one change`);
  if (changed[0].severe !== true) throw new Error('an account changing hands was filed as routine');

  // Adopted as well as reported, which is what keeps it to one entry per
  // change rather than one per sign-in for as long as the mismatch lasts.
  proxy.post({ action: 'bundle', idToken: 'tok-new-holder' });
  const again = auditEntries(proxy).filter((e) => e.action === 'account.identity.changed');
  if (again.length !== 1) throw new Error(`${again.length} entries after a repeat sign-in`);
});

check('with pinning on, a different Google account is refused', () => {
  const proxy = recycled({ IDENTITY_PINNING: 'refuse' });
  proxy.post({ action: 'bundle', idToken: 'tok-cadet' });
  const out = proxy.post({ action: 'bundle', idToken: 'tok-new-holder' });
  if (out.ok) throw new Error('a different Google account signed in on a recycled address');
  if (!/different Google account/i.test(out.error)) throw new Error(out.error);
  // And the holder it belongs to is unaffected, which is the whole reason the
  // refusal is per-account rather than a mode the detachment runs in.
  const fine = proxy.post({ action: 'bundle', idToken: 'tok-cadet' });
  if (!fine.ok) throw new Error(`the real holder was locked out: ${fine.error}`);
});

check('pinning is off unless the deployment says otherwise', () => {
  // The default has to be the safe one. This is the only new refusal on the
  // path where a mistake costs the whole detachment its access at once, and
  // switching it on is a Script Property rather than another paste.
  const proxy = recycled({ IDENTITY_PINNING: 'yes please' });
  proxy.post({ action: 'bundle', idToken: 'tok-cadet' });
  const out = proxy.post({ action: 'bundle', idToken: 'tok-new-holder' });
  if (!out.ok) throw new Error(`an unrecognised setting refused a sign-in: ${out.error}`);
});

check('changing an account email clears its sign-in record', () => {
  // The one roster edit that can hand an account to a different person. Both
  // things the marker holds stop being true: somebody has used this account,
  // and it was that Google account.
  const proxy = detachment();
  proxy.post({ action: 'bundle', idToken: as('cadet') });
  const out = proxy.post({
    action: 'accountUpdate', idToken: as('admin'),
    id: 'usr_cadet', patch: { email: 'someone.else@x.edu' },
  });
  if (!out.ok) throw new Error(out.error);
  if (proxy.root.read(['activity', 'seen'], 'usr_cadet.json')) {
    throw new Error('the new holder inherits a pin they cannot match and a record that is false');
  }
});

check('an edit that leaves the email alone leaves the record alone', () => {
  const proxy = detachment();
  proxy.post({ action: 'bundle', idToken: as('cadet') });
  proxy.post({
    action: 'accountUpdate', idToken: as('admin'), id: 'usr_cadet', patch: { asClass: 'AS300' },
  });
  if (!proxy.root.read(['activity', 'seen'], 'usr_cadet.json')) {
    throw new Error('a class-year correction erased the sign-in record');
  }
});

check('deleting an account clears its sign-in record', () => {
  const proxy = detachment();
  proxy.post({ action: 'bundle', idToken: as('cadet') });
  const out = proxy.post({ action: 'accountDelete', idToken: as('admin'), id: 'usr_cadet' });
  if (!out.ok) throw new Error(out.error);
  if (proxy.root.read(['activity', 'seen'], 'usr_cadet.json')) {
    throw new Error('a marker outlived the account, so the folder grows with history');
  }
});

/* ------------------------------------------------------------------ *
 * the audit log as a write surface
 *
 * `recordAudit` took any action name, any summary, any detail and its own
 * severity from any instructor. The actor was already stamped from the token,
 * so nothing could be filed against somebody else — but the log is read to
 * establish what happened, and a row describing an event that did not occur is
 * worse than a missing row.
 * ------------------------------------------------------------------ */

check('a client cannot file an entry the proxy writes itself', () => {
  const proxy = detachment();
  const out = proxy.post({
    action: 'recordAudit', idToken: as('instructor'),
    entry: { action: 'response.deleted', summary: 'Deleted a response nobody touched' },
  });
  if (out.ok) throw new Error('an instructor filed a deletion that never happened');
  if (auditEntries(proxy).some((e) => e.action === 'response.deleted')) {
    throw new Error('it was refused and written anyway');
  }
});

check('a role grant cannot be invented by the client either', () => {
  const proxy = detachment();
  const out = proxy.post({
    action: 'recordAudit', idToken: as('admin'),
    entry: { action: 'account.roles.changed', summary: 'Made somebody commander' },
  });
  if (out.ok) throw new Error('a role change was filed by the client');
});

check('a malformed audit action is refused', () => {
  const proxy = detachment();
  for (const action of ['x', '', 'Response.Deleted', 'a.b.c.d.e', '../../etc', 'has space.x']) {
    const out = proxy.post({
      action: 'recordAudit', idToken: as('admin'), entry: { action, summary: 'y' },
    });
    if (out.ok) throw new Error(`"${action}" was accepted as an action name`);
  }
});

check('an action this build does not know is kept, and marked as unknown', () => {
  // A strict allowlist would freeze the audit vocabulary at this paste. The
  // client ships whenever it likes; the proxy is pasted by hand and is meant
  // to be pasted once. So a well-formed unknown action is written rather than
  // rejected, and marked, which is the difference between "a row this build
  // did not know about" and "whatever an instructor felt like writing".
  const proxy = detachment();
  const out = proxy.post({
    action: 'recordAudit', idToken: as('admin'),
    entry: { action: 'form.archived', summary: 'Archived a form', severe: true },
  });
  if (!out.ok) throw new Error(`a later client's entry was rejected: ${out.error}`);
  const entry = auditEntries(proxy).find((e) => e.action === 'form.archived');
  if (!entry) throw new Error('accepted, and not written');
  if (entry.unrecognised !== true) throw new Error('an unknown action was not marked as one');
  if (entry.severe !== false) throw new Error('an unknown action claimed severity for itself');
});

check('severity comes from the proxy, never from the body', () => {
  const proxy = detachment();
  proxy.post({
    action: 'recordAudit', idToken: as('admin'),
    entry: { action: 'database.wiped', summary: 'Deleted everything', severe: false },
  });
  const entry = auditEntries(proxy).find((e) => e.action === 'database.wiped');
  if (entry.severe !== true) throw new Error('a wipe was filed as routine because the body said so');
  if ('unrecognised' in entry) throw new Error('a known action was marked unknown');
});

check('an oversized detail is replaced by a note saying so', () => {
  // Dropped rather than truncated: half a JSON object in a log field reads as
  // data and is not. And the log is read back one document at a time, so what
  // goes into it is a cost everybody pays later.
  const proxy = detachment();
  proxy.post({
    action: 'recordAudit', idToken: as('admin'),
    entry: { action: 'database.reindexed', summary: 'Rebuilt', detail: { blob: 'z'.repeat(5000) } },
  });
  const entry = auditEntries(proxy).find((e) => e.action === 'database.reindexed');
  if (JSON.stringify(entry).includes('zzzz')) throw new Error('the blob was stored');
  if (!entry.detail || !entry.detail.omitted) throw new Error('the field went silently empty');
});

check('a long summary is clamped rather than refused', () => {
  const proxy = detachment();
  const out = proxy.post({
    action: 'recordAudit', idToken: as('admin'),
    entry: { action: 'database.imported', summary: 'q'.repeat(4000) },
  });
  if (!out.ok) throw new Error(out.error);
  const entry = auditEntries(proxy).find((e) => e.action === 'database.imported');
  if (entry.summary.length > 501) throw new Error(`stored ${entry.summary.length} characters`);
  if (entry.summary.length < 100) throw new Error('the summary was thrown away rather than clamped');
});

/* ------------------------------------------------------------------ *
 * what may arrive on a new account
 *
 * `addAccount` stored whatever object the client sent. The username is the one
 * that mattered: it becomes a receipt filename and it is the key
 * `anonymiseEverywhere` matches on when somebody is deleted, so a username
 * that is not safe as a filename, or a duplicate of somebody else's, shares or
 * orphans records that are supposed to be one person's.
 * ------------------------------------------------------------------ */

const newAccount = (proxy, extra) => proxy.post({
  action: 'accountCreate', idToken: as('admin'),
  account: {
    id: 'usr_added', username: 'added', email: 'added@x.edu', roles: ['student'], ...extra,
  },
});

check('a username that is not safe as a filename is refused', () => {
  const proxy = detachment();
  for (const username of ['has/slash', 'HasCase', '_index', '..', 'has space', '']) {
    const out = newAccount(proxy, { username });
    if (out.ok) throw new Error(`"${username}" was accepted as a username`);
  }
});

check("the app's own last.first username format is not refused", () => {
  // `suggestUsername` generates `last.first`, so a rule borrowed from
  // `ID_PATTERN` — which rejects a dot — would have refused the default format
  // the app has always produced, on every account created from here on.
  const proxy = detachment();
  const out = newAccount(proxy, { id: 'usr_gd', username: 'gaspar.david', email: 'gd@x.edu' });
  if (!out.ok) throw new Error(out.error);
});

check('two accounts cannot share a username', () => {
  const proxy = detachment();
  const out = newAccount(proxy, { username: 'cadet' });
  if (out.ok) throw new Error('a second account was filed under an existing username');
  if (!/username/i.test(out.error)) throw new Error(out.error);
});

check('two accounts cannot share an id', () => {
  const proxy = detachment();
  const out = newAccount(proxy, { id: 'usr_cadet' });
  if (out.ok) throw new Error('a second account took an existing id');
});

check('an account cannot arrive without a usable id', () => {
  const proxy = detachment();
  for (const id of [undefined, '', 'usr/../escape', 'has space']) {
    const out = newAccount(proxy, { id });
    if (out.ok) throw new Error(`"${id}" was accepted as an id`);
  }
});

check('a role this detachment does not have is refused', () => {
  const proxy = detachment();
  if (newAccount(proxy, { roles: ['superuser'] }).ok) throw new Error('an invented role was stored');
  if (newAccount(proxy, { roles: 'admin' }).ok) throw new Error('roles were accepted as a string');
  const patched = proxy.post({
    action: 'accountUpdate', idToken: as('admin'),
    id: 'usr_instructor', patch: { roles: ['superuser'] },
  });
  if (patched.ok) throw new Error('an invented role was granted by an edit');
});

check('an oversized account record is refused, because everybody reads the roster', () => {
  // `users.json` is one document, read by `findAccount` on every authenticated
  // request in the detachment. An oversized record is a tax on every sign-in,
  // every screen and every submission, paid by everyone.
  const proxy = detachment();
  const out = newAccount(proxy, { notes: 'x'.repeat(4000) });
  if (out.ok) throw new Error('a 4KB account record went into the roster');
  const fine = newAccount(proxy, { section: 'Alpha' });
  if (!fine.ok) throw new Error(`an ordinary account was refused: ${fine.error}`);
});

check('a field this proxy has never heard of is kept, not dropped', () => {
  // A whitelist would silently lose a roster field the next client release
  // adds, and the client is the only half of this pair that can change freely.
  // The size cap above is the bound on harm instead.
  const proxy = detachment();
  const out = newAccount(proxy, { flight: 'Bravo' });
  if (!out.ok) throw new Error(out.error);
  const stored = proxy.root.read(['users'], 'users.json').users.find((u) => u.id === 'usr_added');
  if (stored.flight !== 'Bravo') throw new Error('an unrecognised field was dropped in silence');
});

/* ------------------------------------------------------------------ *
 * audit retention
 *
 * 24 months, pruned once a year at the July boundary. The arithmetic is pinned
 * on fixed dates rather than on today's, for the reason `auditMonthKeys`
 * already records: a date-dependent check passes for most of the year and then
 * does not, which is the same as no check at all.
 * ------------------------------------------------------------------ */

/** The live month folders under `audit`, oldest first. */
const auditMonths = (proxy) => [...proxy.root.path(['audit']).folders.values()]
  .filter((folder) => !folder.trashed).map((folder) => folder.getName()).sort();

const thisMonth = () => new Date().toISOString().slice(0, 7);

/** A detachment with one audit entry in each of the given months. */
function withHistory(months, properties = {}) {
  const proxy = detachment([], properties);
  for (const month of months) {
    proxy.root.put(['audit', month], `aud_${month.replace('-', '')}.json`, {
      schemaVersion: 4, id: `aud_${month}`, action: 'account.created',
      at: `${month}-15T00:00:00.000Z`, actor: { username: 'admin' }, severe: false,
    });
  }
  return proxy;
}

const prune = (proxy, extra = {}) =>
  proxy.post({ action: 'auditPrune', idToken: as('admin'), ...extra });

check('the cut lands on a July and never leaves less than the retention window', () => {
  const proxy = detachment();
  const cut = (months, iso) => proxy.sandbox.auditCutMonth(months, new Date(iso));

  // Thinnest case: pruning in July keeps exactly 24 months.
  if (cut(24, '2028-07-01T00:00:00Z') !== '2026-07') {
    throw new Error(`a July prune cut at ${cut(24, '2028-07-01T00:00:00Z')}, not 2026-07`);
  }
  // Through the rest of the year the cut does not move, so the window is
  // fuller and never thinner.
  for (const [iso, expected] of [
    ['2028-12-31T23:59:59Z', '2026-07'],
    ['2029-03-15T00:00:00Z', '2026-07'],
    ['2029-06-30T00:00:00Z', '2026-07'],
  ]) {
    if (cut(24, iso) !== expected) {
      throw new Error(`${iso} cut at ${cut(24, iso)}, not ${expected}`);
    }
  }
  // Every cut is a July, for any figure — including one that is not a whole
  // number of years, and on the month-ends that break Date arithmetic.
  for (const months of [12, 18, 24, 30, 36, 13]) {
    for (const iso of ['2028-01-31T00:00:00Z', '2028-02-29T00:00:00Z', '2028-07-31T00:00:00Z']) {
      const key = cut(months, iso);
      if (!/^\d{4}-07$/.test(key)) throw new Error(`${months} months from ${iso} cut at ${key}`);
    }
  }
  // And the kept window is never shorter than asked for, in any month.
  for (let m = 0; m < 12; m++) {
    const now = new Date(Date.UTC(2029, m, 15));
    const [year, month] = proxy.sandbox.auditCutMonth(24, now).split('-').map(Number);
    const gap = (now.getUTCFullYear() * 12 + now.getUTCMonth()) - (year * 12 + (month - 1));
    if (gap < 24) throw new Error(`month ${m + 1} kept only ${gap} months`);
    if (gap > 36) throw new Error(`month ${m + 1} kept ${gap} months, over a year of slack`);
  }
});

check('months outside the window go and the rest stay', () => {
  const proxy = withHistory(['2019-01', '2024-03', thisMonth()]);
  const out = prune(proxy);
  if (!out.ok) throw new Error(out.error);
  const left = auditMonths(proxy);
  if (left.includes('2019-01') || left.includes('2024-03')) {
    throw new Error(`history outside the window survived: ${left.join(', ')}`);
  }
  if (!left.includes(thisMonth())) throw new Error('the current month was trashed');
  if (!out.months.includes('2019-01')) throw new Error('the reply did not name what it took');
  if (!/^\d{4}-07$/.test(out.before)) throw new Error(`before was ${out.before}`);
});

check('a preview takes nothing', () => {
  const proxy = withHistory(['2019-01', thisMonth()]);
  const out = prune(proxy, { preview: true });
  if (!out.ok || out.preview !== true) throw new Error('a preview did not answer as one');
  if (!out.months.includes('2019-01')) throw new Error('a preview did not say what it would take');
  if (!auditMonths(proxy).includes('2019-01')) throw new Error('a preview trashed a month');
  if (auditEntries(proxy).some((e) => e.action === 'audit.pruned')) {
    throw new Error('a preview wrote an audit entry');
  }
});

check('a folder that is not a month is never touched', () => {
  // A prune is not the place to find out what somebody else put in here.
  const proxy = withHistory(['2019-01', thisMonth()]);
  proxy.root.put(['audit', 'notes'], 'keep.json', { note: 'not a month' });
  if (!prune(proxy).ok) throw new Error('the prune failed');
  if (!auditMonths(proxy).includes('notes')) throw new Error('an unrecognised folder was trashed');
});

check('nothing to prune leaves no row', () => {
  // The normal outcome, eleven years in twelve. A log that records every time
  // somebody looked at the log buries the rows that matter.
  const proxy = withHistory([thisMonth()]);
  const out = prune(proxy);
  if (!out.ok) throw new Error(out.error);
  if (out.months.length) throw new Error(`it claimed to prune ${out.months.join(', ')}`);
  if (auditEntries(proxy).some((e) => e.action === 'audit.pruned')) {
    throw new Error('an empty prune wrote an entry');
  }
});

check('the prune records what it really trashed, and survives its own run', () => {
  const proxy = withHistory(['2019-01', '2019-02', thisMonth()]);
  const out = prune(proxy);
  if (!out.ok) throw new Error(out.error);
  const entries = auditEntries(proxy).filter((e) => e.action === 'audit.pruned');
  if (entries.length !== 1) throw new Error(`${entries.length} prune entries, expected 1`);
  const [entry] = entries;
  if (!entry.severe) throw new Error('destroying records was filed as routine');
  if (entry.actor.username !== 'admin') throw new Error('the actor was not the caller');
  if (entry.detail.months.length !== 2) throw new Error('the entry miscounted the months');
  if (entry.detail.retentionMonths !== 24) throw new Error('the entry did not say the window');
  // The row lands in the current month, which is never inside the window — so
  // the one entry that explains the gap cannot be taken by the run that made it.
  const paths = Object.keys(proxy.root.snapshot());
  if (!paths.some((path) => path.startsWith(`audit/${thisMonth()}/`))) {
    throw new Error('the prune entry is not in the current month');
  }
});

check('the retention window comes from a Script Property', () => {
  // The point of the property: the number is the part most likely to be argued
  // with later, and the proxy is pasted by hand and meant to be pasted once.
  const wide = withHistory(['2019-01'], { AUDIT_RETENTION_MONTHS: '120' });
  const out = prune(wide);
  if (!out.ok) throw new Error(out.error);
  if (out.months.length) throw new Error('a ten-year window still pruned 2019');
  const tight = withHistory(['2019-01'], { AUDIT_RETENTION_MONTHS: '12' });
  if (!prune(tight).months.length) throw new Error('a twelve-month window pruned nothing');
});

check('a retention figure that would gut the log is refused, not obeyed', () => {
  // Below twelve months the log stops covering the current academic year, and
  // `priorRolloverThisYear` reads twelve months back to stop an administrator
  // running the year rollover twice.
  const proxy = detachment();
  for (const raw of ['0', '-6', '3', 'soon', '', null]) {
    const months = proxy.sandbox.retentionMonths(raw);
    if (months < 12) throw new Error(`"${raw}" became a ${months}-month window`);
  }
  if (proxy.sandbox.retentionMonths('99999') > 120) throw new Error('an unbounded window was taken');
  if (proxy.sandbox.retentionMonths(null) !== 24) throw new Error('the default is not 24 months');
});

check('pruning is refused to everyone but an administrator', () => {
  const proxy = withHistory(['2019-01', thisMonth()]);
  for (const who of ['cadet', 'instructor', 'cadre', 'commander']) {
    const out = proxy.post({ action: 'auditPrune', idToken: as(who) });
    if (out.ok) throw new Error(`${who} pruned the audit log`);
  }
  if (!auditMonths(proxy).includes('2019-01')) {
    throw new Error('a refused prune still trashed a month');
  }
  // And the administrator can, which is what stops this passing against a proxy
  // that simply has no such action — it did, when it was first written.
  if (!prune(proxy).ok) throw new Error('an administrator could not prune either');
});

check('one call is bounded, and says what it did not finish', () => {
  const months = [];
  for (let y = 1980; y < 2024; y++) months.push(`${y}-01`);   // 44, over the 36 ceiling
  const proxy = withHistory(months.concat([thisMonth()]));
  const out = prune(proxy);
  if (!out.ok) throw new Error(out.error);
  if (out.months.length !== 36) throw new Error(`one call took ${out.months.length} months`);
  if (out.remaining !== months.length - 36) throw new Error(`remaining said ${out.remaining}`);
  // Oldest first, so a second run finishes the job rather than starting a
  // different one.
  if (out.months[0] !== '1980-01') throw new Error(`it started at ${out.months[0]}`);
  if (prune(proxy).remaining !== 0) throw new Error('a second run did not finish the job');
});

/* ------------------------------------------------------------------ *
 * identifying the author of an anonymous response
 *
 * The capability is intentional and stays. These checks are about *how* it is
 * reached: that the ambient, exact, untraceable join is gone, and that the
 * deliberate one still works, refuses without a reason, and leaves a row that
 * does not itself name the person.
 * ------------------------------------------------------------------ */

/** One anonymous submission to the shared request, and its response id. */
function answered(proxy = detachment()) {
  const out = proxy.post({
    action: 'submit', idToken: as('cadet'), requestId: 'req_shared', answers: { q1: 5 },
  });
  if (!out.ok) throw new Error(`the fixture could not submit: ${out.error}`);
  return { proxy, responseId: out.responseId, submittedAt: out.submittedAt };
}

const identify = (proxy, extra = {}) => proxy.post({
  action: 'identifyRespondent', idToken: as('admin'), requestId: 'req_shared',
  reason: 'Requested in writing by OSI for case 2026-114.', ...extra,
});

check('a receipt no longer carries the timestamp that paired it to an answer', () => {
  const { proxy } = answered();
  const [[path, receipt]] = Object.entries(proxy.root.snapshot())
    .filter(([k]) => k.startsWith('receipts/req_shared/'));
  if (receipt.submittedAt !== undefined) {
    throw new Error(`${path} still carries submittedAt, which is the exact join key`);
  }
  if (receipt.responseId === undefined) throw new Error('the deliberate link was not stored');
});

check('the response read hands over no way to pair an answer to a person', () => {
  // The whole finding: `responses` returns both sets to any account with reach,
  // and the receipt used to carry the identical millisecond string.
  const { proxy } = answered();
  // A receipt in the old shape, to prove the projection covers records already
  // written rather than only new ones.
  proxy.root.put(['receipts', 'req_shared'], 'legacy.json', {
    schemaVersion: 4, requestId: 'req_shared', username: 'legacy',
    submittedAt: '2026-11-02T18:04:09.441Z', viaProxy: true,
  });
  const out = proxy.post({ action: 'responses', idToken: as('instructor'), requestId: 'req_shared' });
  if (!out.ok) throw new Error(out.error);
  for (const receipt of out.receipts) {
    if (receipt.submittedAt !== undefined) throw new Error('a receipt arrived with a timestamp');
    if (receipt.responseId !== undefined) throw new Error('a receipt arrived with its link');
  }
  // And nothing else in the two payloads lines up either.
  const responseValues = new Set(out.responses.flatMap((r) => Object.values(r).map(String)));
  for (const receipt of out.receipts) {
    for (const [key, value] of Object.entries(receipt)) {
      if (key === 'requestId' || value === null) continue;
      if (responseValues.has(String(value))) {
        throw new Error(`receipt.${key} still appears in a response, so the join survives`);
      }
    }
  }
});

check('a scrubbed receipt still comes back, so completion counts do not move', () => {
  const { proxy } = answered();
  proxy.post({ action: 'accountDelete', idToken: as('admin'), id: 'usr_cadet' });
  const out = proxy.post({ action: 'responses', idToken: as('instructor'), requestId: 'req_shared' });
  if (out.receipts.length !== 1) {
    throw new Error(`${out.receipts.length} receipts after a deletion, expected 1 — dropping `
      + 'username-less rows would quietly reduce "responses received"');
  }
  if (out.receipts[0].username !== null) throw new Error('the deleted name came back');
});

check('a commander or administrator can still identify an author, deliberately', () => {
  const { proxy, responseId } = answered();
  const out = identify(proxy, { responseId });
  if (!out.ok) throw new Error(out.error);
  if (out.username !== 'cadet') throw new Error(`it named ${out.username}`);
  if (out.method !== 'link') throw new Error(`it matched by ${out.method}, expected the stored link`);
  if (out.name !== 'cadet') throw new Error('it did not resolve the display name');
});

check('identifying an author leaves one severe row that does not name them', () => {
  // Naming the respondent in the log would put the answer permanently in front
  // of everybody who can read the log — a wider disclosure than the act.
  const { proxy, responseId } = answered();
  identify(proxy, { responseId });
  const rows = auditEntries(proxy).filter((e) => e.action === 'response.identified');
  if (rows.length !== 1) throw new Error(`${rows.length} rows, expected 1`);
  const [row] = rows;
  if (!row.severe) throw new Error('breaking anonymity was filed as routine');
  if (row.actor.username !== 'admin') throw new Error('the actor was not the caller');
  if (row.target !== responseId) throw new Error('the row does not say which response');
  if (!/OSI/.test(String(row.reason))) throw new Error('the reason was not recorded');
  const text = JSON.stringify(row);
  if (/cadet/.test(text)) throw new Error('the row names the person it identified');
});

check('a reason is required, and "because" is not one', () => {
  const { proxy, responseId } = answered();
  for (const reason of [undefined, '', 'because', '   ', 'asked']) {
    const out = proxy.post({
      action: 'identifyRespondent', idToken: as('admin'), requestId: 'req_shared',
      responseId, reason,
    });
    if (out.ok) throw new Error(`"${reason}" was accepted as a reason`);
  }
  if (auditEntries(proxy).some((e) => e.action === 'response.identified')) {
    throw new Error('a refused identification still wrote a row');
  }
});

check('an instructor cannot identify anybody, whatever they send', () => {
  const { proxy, responseId } = answered();
  for (const who of ['cadet', 'instructor', 'cadre']) {
    const out = proxy.post({
      action: 'identifyRespondent', idToken: as(who), requestId: 'req_shared', responseId,
      reason: 'Requested in writing by OSI for case 2026-114.',
    });
    if (out.ok) throw new Error(`${who} identified an anonymous author`);
  }
  // A commander can, which is what stops this passing against a proxy with no
  // such action at all.
  const allowed = proxy.post({
    action: 'identifyRespondent', idToken: as('commander'), requestId: 'req_shared', responseId,
    reason: 'Requested in writing by OSI for case 2026-114.',
  });
  if (!allowed.ok) throw new Error(`a commander was refused: ${allowed.error}`);
});

check('an administrator cannot identify an author in a space they cannot read', () => {
  // SPACE_ACCESS gives admin the shared space only, and the refusal must not
  // confirm that the request exists.
  const proxy = detachment();
  const out = proxy.post({ action: 'submit', idToken: as('cadet'), requestId: 'req_commander', answers: { q1: 9 } });
  const refused = proxy.post({
    action: 'identifyRespondent', idToken: as('admin'), requestId: 'req_commander',
    responseId: out.responseId, reason: 'Requested in writing by OSI for case 2026-114.',
  });
  if (refused.ok) throw new Error('an administrator reached into the commander space');
  if (!/no longer exists/.test(refused.error)) {
    throw new Error(`the refusal describes the space: ${refused.error}`);
  }
});

check('a response from before the link existed is still traceable, by timestamp', () => {
  // Det 752's whole existing history is in that shape, and a capability that
  // only worked for feedback submitted after today would not serve its purpose.
  const { proxy, responseId, submittedAt } = answered();
  const [[path, receipt]] = Object.entries(proxy.root.snapshot())
    .filter(([k]) => k.startsWith('receipts/req_shared/'));
  delete receipt.responseId;
  receipt.submittedAt = submittedAt;
  proxy.root.put(['receipts', 'req_shared'], path.split('/').pop(), receipt);

  const out = identify(proxy, { responseId });
  if (!out.ok) throw new Error(out.error);
  if (out.username !== 'cadet') throw new Error(`it named ${out.username}`);
  if (out.method !== 'timestamp') throw new Error(`it matched by ${out.method}`);
});

check('two submissions in one millisecond are refused rather than guessed', () => {
  const { proxy, responseId, submittedAt } = answered();
  const [[path, receipt]] = Object.entries(proxy.root.snapshot())
    .filter(([k]) => k.startsWith('receipts/req_shared/'));
  delete receipt.responseId;
  receipt.submittedAt = submittedAt;
  proxy.root.put(['receipts', 'req_shared'], path.split('/').pop(), receipt);
  proxy.root.put(['receipts', 'req_shared'], 'other.json', {
    schemaVersion: 4, requestId: 'req_shared', username: 'other', submittedAt,
  });
  const out = identify(proxy, { responseId });
  if (out.ok) throw new Error(`it named ${out.username} out of two candidates`);
  if (!/certainty/.test(out.error)) throw new Error(`unexpected refusal: ${out.error}`);
});

check('a deleted account cannot be identified back out of its own records', () => {
  // Deletion is irreversible on purpose. The scrub drops both the link and the
  // timestamp, so there is nothing left to follow.
  const { proxy, responseId } = answered();
  proxy.post({ action: 'accountDelete', idToken: as('admin'), id: 'usr_cadet' });
  const out = identify(proxy, { responseId });
  if (out.ok) throw new Error(`a deleted account was identified as ${out.username}`);
  if (!/cannot be established/.test(out.error)) throw new Error(`unexpected refusal: ${out.error}`);
});

check('a named response answers without recording a disclosure', () => {
  // Nothing was revealed that the response did not already carry, so a row
  // would be noise in the one log that has to stay scannable.
  const proxy = detachment();
  proxy.root.put(['requests'], 'req_named.json', {
    id: 'req_named', formId: 'form_1', title: 'named feedback', status: 'open',
    asClass: 'AS200', anonymous: false, space: 'shared', assignedUsernames: [],
  });
  const sent = proxy.post({
    action: 'submit', idToken: as('cadet'), requestId: 'req_named', answers: { q1: 4 },
  });
  const out = proxy.post({
    action: 'identifyRespondent', idToken: as('admin'), requestId: 'req_named',
    responseId: sent.responseId, reason: 'Requested in writing by OSI for case 2026-114.',
  });
  if (!out.ok) throw new Error(out.error);
  if (out.method !== 'named') throw new Error(`method was ${out.method}`);
  if (auditEntries(proxy).some((e) => e.action === 'response.identified')) {
    throw new Error('answering from the record itself was filed as a disclosure');
  }
});

/* ------------------------------------------------------------------ *
 * the three numbers scope item 5 moved into Script Properties
 * ------------------------------------------------------------------ */

check('a detachment can raise the notification cap without a paste', () => {
  // The silent one: `recipientsFor` stops at the cap and tells nobody, so a
  // detachment larger than it mails some of its cadets and reports success.
  const many = [];
  for (let i = 0; i < 8; i++) {
    many.push(account(`extra${i}`, `extra${i}@x.edu`, ['student']));
  }
  const measure = (properties) => {
    const proxy = detachment(many, properties);
    proxy.sandbox.config();
    return proxy.sandbox.recipientsFor(proxy.root, {
      id: 'req_shared', asClass: 'AS200', assignedUsernames: [],
    }).length;
  };
  const capped = measure({ NOTIFY_LIMIT: '3' });
  if (capped !== 3) throw new Error(`the cap was ${capped}, not the 3 the property asked for`);
  const open = measure({ NOTIFY_LIMIT: '500' });
  if (open <= capped) throw new Error('raising the property did not raise the cap');
});

check('a property typed wrong falls back rather than breaking the detachment', () => {
  // Out of range is treated as unset: typing 0 into NOTIFY_LIMIT must not
  // produce a proxy that notifies nobody and says nothing.
  const proxy = detachment();
  const bounded = proxy.sandbox.boundedNumber;
  for (const raw of ['0', '-1', 'lots', '', null, '99999']) {
    if (bounded(raw, 60, 1, 500) !== 60) throw new Error(`"${raw}" was taken as a cap`);
  }
  if (bounded('120', 60, 1, 500) !== 120) throw new Error('a valid value was ignored');
});

check('the commander ceiling is a property, because it describes somebody else', () => {
  const proxy = detachment([], { MAX_COMMANDERS: '3' });
  const third = proxy.post({
    action: 'accountUpdate', idToken: as('admin'), id: 'usr_cadre',
    patch: { roles: ['cadre', 'commander'] },
  });
  if (!third.ok) throw new Error(`a third commander was refused at a cap of 3: ${third.error}`);
  const tight = detachment([], { MAX_COMMANDERS: '1' });
  const second = tight.post({
    action: 'accountUpdate', idToken: as('admin'), id: 'usr_cadre',
    patch: { roles: ['cadre', 'commander'] },
  });
  if (second.ok) throw new Error('a second commander passed a cap of 1');
});

check('the lock wait is a property, and is read rather than hardcoded', () => {
  const proxy = detachment([], { LOCK_SECONDS: '45' });
  if (proxy.sandbox.lockWaitMs() !== 45000) {
    throw new Error(`the lock waits ${proxy.sandbox.lockWaitMs()}ms, not the 45s asked for`);
  }
  const plain = detachment();
  if (plain.sandbox.lockWaitMs() !== 20000) throw new Error('the default is no longer 20 seconds');
});

console.log(failures ? `\n${failures} behaviour check(s) failed.` : '\nAll proxy behaviour checks passed.');
process.exit(failures ? 1 : 0);
