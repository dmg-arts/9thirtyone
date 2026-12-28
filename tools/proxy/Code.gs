/**
 * 9ThirtyOne submission proxy.
 *
 * Runs as a Google Apps Script web app inside the detachment's own Google
 * account. Deployment instructions are in README.md next to this file.
 *
 * WHY THIS EXISTS
 *
 * Without it, a cadet's browser writes their response straight into the
 * detachment's Drive folder. Google requires Editor permission to write, and
 * Drive has no write-without-read, so every cadet who can submit can also open
 * the folder and read every response in it, alter them, or delete the audit log.
 * The app's anonymity design is real within its own screens and worth nothing
 * against a cadet who opens Drive directly.
 *
 * This script breaks that chain. The folder is shared with cadre only. A cadet's
 * device sends its answers here instead, along with the Google ID token proving
 * who they are. This script verifies that token *server-side*, checks the
 * roster, and writes the files using the owner's credentials. The cadet never
 * touches Drive and never needs access to it.
 *
 * WHAT GUARDS THIS ENDPOINT
 *
 * It is deployed as "anyone can access", because cadets are not members of any
 * Workspace domain. So the URL is public and the token check is the only thing
 * standing there. Everything it enforces:
 *
 *   - The ID token is verified against Google, not merely decoded. A token this
 *     script cannot verify is refused.
 *   - The token's audience must equal this detachment's own client ID, so a
 *     token minted for some other app is refused.
 *   - The email must be on the roster, active, and hold the student role.
 *   - **Paths are constructed here, never accepted from the caller.** The client
 *     sends a request id, which is pattern-checked; it cannot send a path.
 *   - One submission per cadet per form, enforced under a script lock, so two
 *     taps on a slow connection cannot both land.
 *
 * IT SERVES READS TOO, AND HAS TO
 *
 * A cadet with no Drive access cannot read `requests/` or `forms/` either, so a
 * write-only proxy would leave them staring at an empty app. The `bundle` action
 * returns exactly what one cadet's screens need — their assignments, the forms
 * to render them, and which they have already done. No responses, not even
 * their own.
 *
 * IT SERVES CADRE TOO, NOW
 *
 * An earlier version of this comment said cadre still reached Drive directly.
 * They no longer do. Role checks in a browser cannot lock anything when every
 * cadre member holds Drive access to the same folder, so the cadre and commander
 * spaces are only genuinely separate because this script decides who may open
 * which folder. `SPACE_ACCESS` is where that lives, and it is enforced by never
 * opening the folder rather than by filtering what was read out of it.
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 *
 * It does not re-validate answers against the form definition. The client does
 * that, and duplicating the form engine here would mean maintaining it twice.
 * What this enforces is *who* may write and *how often* — the parts a client
 * cannot be trusted with.
 */

/** Bump when the contract with the app changes. Reported by doGet. */
// 1.2.0 is skipped deliberately: it was deployed, degraded a testbed twice for
// reasons never found, and was withdrawn. No deployment should ever claim it
// again, and a doGet reporting 1.1.0 is how a rollback from here is confirmed.
var PROXY_VERSION = '1.5.0';

/**
 * A content fingerprint of this file, so a redeploy can be confirmed when the
 * version has not moved.
 *
 * `PROXY_VERSION` only changes at release, so during a development cycle every
 * build reports the same version and `doGet` cannot tell a fresh deployment
 * from a stale one. That matters twice: while iterating on staging, and on
 * ship day, when "did the paste actually take" is the question the whole
 * sequence turns on and saving a file is not the same as deploying it.
 *
 * Maintained by `node tools/proxy/stamp.mjs`, and checked by
 * `tests/unit/proxy.test.mjs` — so a Code.gs edited without re-stamping fails
 * the suite rather than deploying a marker that quietly describes the previous
 * build.
 */
var BUILD = '8804a6d5';

/** Refuse anything larger; a submission is a few KB at most. */
var MAX_BODY_BYTES = 96 * 1024;

/** Two, so a change of command overlaps rather than cutting over. */
/**
 * The default commander ceiling. `MAX_COMMANDERS` overrides it.
 *
 * A property because this is a statement about somebody else's command
 * structure, not a safety bound. Two is right for a handover overlap at a
 * detachment shaped like Det 752; a detachment with an acting commander
 * alongside an outgoing and an incoming one is not doing anything wrong, and
 * the app refusing to describe their org chart is the app being wrong.
 */
var MAX_COMMANDERS = 2;

/**
 * Where a request and its responses live.
 *
 * A different folder, not a label on a record — that is what makes "locked"
 * mean locked. `shared` keeps the original paths so nothing already written has
 * to move.
 */
var SPACE_FOLDERS = {
  shared: { requests: ['requests'], responses: ['responses'], receipts: ['receipts'], forms: ['forms'] },
  cadre: { requests: ['cadre', 'requests'], responses: ['cadre', 'responses'], receipts: ['cadre', 'receipts'], forms: ['cadre', 'forms'] },
  commander: { requests: ['commander', 'requests'], responses: ['commander', 'responses'], receipts: ['commander', 'receipts'], forms: ['commander', 'forms'] }
};

/** Which spaces each role may reach. Students are handled separately. */
var SPACE_ACCESS = {
  instructor: ['shared'],
  admin: ['shared'],
  cadre: ['shared', 'cadre'],
  commander: ['shared', 'cadre', 'commander']
};

/**
 * Whose results an account may see in the By-instructor view.
 *
 * `SPACE_ACCESS` above decides which folders an account reads. This decides
 * which *subjects* within them, which is the oversight tier:
 *
 *   own          an instructor sees their own results
 *   instructors  cadre see the instructors they oversee, and themselves
 *   all          a commander sees everyone, cadre included
 *
 * **Held roles, never effective ones.** `effectiveRoles` below makes cadre imply
 * instructor, so running this on the effective set would drop every cadre member
 * into the instructor tier and hand them each other's results — the exact thing
 * the tier exists to prevent. Effective roles answer "may this account call this
 * action"; this answers "whose records come back".
 *
 * WHAT THIS ENFORCES, AND WHAT IT DOES NOT
 *
 * It stops this endpoint serving an instructor a By-instructor view of somebody
 * else. It does not make that data confidential: `allResponses` and `catalog`
 * are still open to `instructor` in ACTIONS above, so an instructor with this
 * URL can fetch every response in the shared space and group it themselves.
 * Narrowing those would also narrow Responses & analysis, which is a separate
 * decision nobody has taken. Do not let a document claim more than this does.
 *
 * **Mirrored in `js/people-scope.js`.** Apps Script cannot import it, the same
 * reason SPACE_ACCESS is declared twice. Change one, change the other.
 */
function peopleTierFor(account) {
  var held = (account && account.roles) || [];
  for (var i = 0; i < held.length; i++) {
    if (held[i] === 'commander') return 'all';
  }
  for (var j = 0; j < held.length; j++) {
    if (held[j] === 'cadre') return 'instructors';
  }
  return 'own';
}

/** An instructor and nothing above it. Admin does not disqualify. */
function isPlainInstructor(user) {
  var held = (user && user.roles) || [];
  var instructor = false;
  for (var i = 0; i < held.length; i++) {
    if (held[i] === 'cadre' || held[i] === 'commander') return false;
    if (held[i] === 'instructor') instructor = true;
  }
  return instructor;
}

/** The person a request reflects on: its subject, or whoever issued it. */
function subjectOfRequest(request) {
  return (request && (request.subject || request.createdBy)) || null;
}

/**
 * Whether one request is in an account's people scope.
 *
 * An instructor keeps what they *issued* as well as what is about them — they
 * built and sent the form, so withholding the answers reads as a fault rather
 * than a policy.
 */
function requestInPeopleScope(root, request, account, tier, users) {
  if (tier === 'all') return true;
  var me = String((account && account.username) || '').toLowerCase();
  if (tier === 'own') {
    return String(request.subject || '').toLowerCase() === me
      || String(request.createdBy || '').toLowerCase() === me;
  }
  var subject = subjectOfRequest(request);
  if (!subject) return false;
  subject = String(subject).toLowerCase();
  if (subject === me) return true;
  // `users` when the caller already read the roster. This is called once per
  // request, and without it each call re-read users.json from Drive — two
  // round trips per request, which profiling found was most of readPeople.
  // Passed explicitly rather than memoised: 1.2.0 was withdrawn over a
  // script-level memo and no mechanism was ever found, so nothing here keeps
  // state between executions.
  return isPlainInstructor(users
    ? findInList_(users, subject)
    : findByUsername(root, subject));
}

/** A roster lookup in a list already held, with no read behind it. */
function findInList_(users, username) {
  var wanted = String(username || '').toLowerCase();
  for (var i = 0; i < users.length; i++) {
    if (String(users[i].username || '').toLowerCase() === wanted) return users[i];
  }
  return null;
}

/** Every space this account may see, combined across the roles it holds. */
function spacesFor(account) {
  var roles = effectiveRoles(account);
  var seen = {};
  for (var i = 0; i < roles.length; i++) {
    var allowed = SPACE_ACCESS[roles[i]] || [];
    for (var j = 0; j < allowed.length; j++) seen[allowed[j]] = true;
  }
  return Object.keys(seen);
}

/** The folder path for one collection in one space, or null if the space is unknown. */
function spacePath(space, collection, requestId) {
  var entry = SPACE_FOLDERS[space];
  if (!entry) return null;
  var base = entry[collection];
  if (!base) return null;
  return requestId ? base.concat([requestId]) : base;
}

/**
 * The space a request belongs to.
 *
 * Read from the record rather than trusted from the caller: a client that could
 * name the space could file a commander's request into the shared folder, or
 * read one out of it.
 */
function spaceOf(request) {
  var space = String((request && request.space) || 'shared');
  return SPACE_FOLDERS[space] ? space : 'shared';
}

/** UTF-8 byte length of a string, without allocating a copy of it. */
function byteLength(text) {
  var bytes = 0;
  for (var i = 0; i < text.length; i++) {
    var code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xD800 && code <= 0xDBFF) { bytes += 4; i++; }   // surrogate pair
    else bytes += 3;
  }
  return bytes;
}

/** Ids come from the client, so they are pattern-checked before use in a path. */
var ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** Identical for every request, so the arrival of the mail discloses nothing. */
var NOTIFY_SUBJECT = 'A feedback request is waiting';

/**
 * The default recipient cap. `NOTIFY_LIMIT` overrides it.
 *
 * **A property because this one fails silently.** `recipientsFor` stops adding
 * recipients at this number and tells nobody: a detachment of ninety addressed
 * cadets would notify the first sixty in roster order and report success, and
 * the thirty who were not mailed are indistinguishable from thirty who ignored
 * the mail. Det 752 is well under it, but the scale target in the plan is 500 —
 * and discovering this after the freeze would mean a detachment whose only
 * remedy is a paste.
 *
 * Still a loop bound rather than a policy: Gmail's own daily recipient quota is
 * the real ceiling, and raising this does not raise that.
 */
var MAX_NOTIFY_RECIPIENTS = 60;

/**
 * Every action this script will perform, and who may perform it.
 *
 * An action not listed here does not exist. That is the whole access model:
 * there is no generic "read a path" call to be talked into handing over the
 * wrong file, because the caller never names a path — it names an intention,
 * and this table decides whether it may.
 *
 * `commander` and `cadre` are accepted already so that rosters written by a
 * newer app do not fail against a proxy deployed slightly earlier.
 */
var ACTIONS = {
  bundle:       ['student'],
  submit:       ['student'],
  catalog:      ['instructor', 'cadre', 'commander', 'admin'],
  responses:    ['instructor', 'cadre', 'commander', 'admin'],
  allResponses: ['instructor', 'cadre', 'commander', 'admin'],
  roster:       ['instructor', 'cadre', 'commander', 'admin'],
  audit:        ['commander', 'admin'],
  overview:     ['instructor', 'cadre', 'commander', 'admin'],
  // Open to every panel role, but what comes back is narrowed by
  // peopleTierFor: an instructor gets their own, cadre get the instructors they
  // oversee, a commander gets everyone. The narrowing is the point of the
  // action — see peopleTierFor for what it does and does not guarantee.
  people:       ['instructor', 'cadre', 'commander', 'admin'],
  // Inert in 1.4.0 — shipped ahead of the client that calls it.
  peopleSummary: ['instructor', 'cadre', 'commander', 'admin'],

  saveForm:       ['instructor', 'cadre', 'commander', 'admin'],
  saveRequest:    ['instructor', 'cadre', 'commander', 'admin'],
  deleteForm:     ['instructor', 'cadre', 'commander', 'admin'],
  deleteRequest:  ['instructor', 'cadre', 'commander', 'admin'],
  // Deleting a response is admin-only here, and always needs a reason. The app
  // alone let an instructor remove an unflagged one, but the server cannot tell
  // flagged from unflagged without carrying the safety lexicon — and the audit
  // trail exists precisely so someone who is the subject of a complaint cannot
  // quietly remove it. Requiring an administrator is the honest way to keep that
  // true without duplicating the lexicon.
  deleteResponse: ['admin', 'commander'],
  accountCreate:  ['admin'],
  accountUpdate:  ['admin'],
  accountDelete:  ['admin'],
  rollover:       ['admin'],
  // Destroys records, so: administrators only, and never reachable from a read
  // path. Nothing in the app calls it yet — the 1.6 staff screens do — and that
  // is deliberate. The capability has to exist before the proxy freezes; the
  // decision to run it does not.
  auditPrune:     ['admin'],
  // Breaking anonymity deliberately. Commander as well as admin because
  // `SPACE_ACCESS` gives an administrator only the shared space, so an
  // admin-only action could not identify the author of a response to a
  // *commander's* request — the space where the need is most likely to be real.
  // `mayReach` still applies, so an administrator is confined to shared.
  identifyRespondent: ['commander', 'admin'],
  recordAudit:    ['instructor', 'cadre', 'commander', 'admin']
};

/**
 * Roles that carry another's access.
 *
 * Cadre is a superset of instructor, commander of cadre. Listed here as well as
 * in the app because the action table names concrete roles, and a cadre-only
 * account must satisfy an instructor-level action without being listed twice on
 * the roster.
 */
var ROLE_IMPLIES = {
  cadre: ['instructor'],
  commander: ['cadre', 'instructor']
};

function effectiveRoles(account) {
  var held = account.roles || [];
  var out = {};
  for (var i = 0; i < held.length; i++) {
    out[held[i]] = true;
    var implied = ROLE_IMPLIES[held[i]] || [];
    for (var j = 0; j < implied.length; j++) out[implied[j]] = true;
  }
  return Object.keys(out);
}

function hasAnyRole(account, allowed) {
  var held = effectiveRoles(account);
  for (var i = 0; i < allowed.length; i++) {
    if (held.indexOf(allowed[i]) !== -1) return true;
  }
  return false;
}

/* ------------------------------------------------------------------ *
 * configuration
 * ------------------------------------------------------------------ */

/**
 * Read from Script Properties rather than hard-coded, so the same script can be
 * pasted into any detachment's account without editing code.
 */
function config() {
  var props = PropertiesService.getScriptProperties();
  return {
    folderId: props.getProperty('FOLDER_ID'),
    clientId: props.getProperty('CLIENT_ID'),
    // Optional. Absent is the normal state and means no mail is ever sent.
    // doPost's configuration guard deliberately does not mention these: a proxy
    // with no mail switch must serve every action exactly as before.
    notifyEmail: props.getProperty('NOTIFY_EMAIL'),
    appUrl: props.getProperty('APP_URL'),
    // Optional, and absent is the normal state. `'refuse'` turns a Google
    // account mismatch on a roster address into a refusal; anything else
    // records it and lets the sign-in through. A Script Property rather than a
    // constant on purpose: this is the one new refusal on the identity gate,
    // the deployment is pasted by hand and is meant to be pasted once, and a
    // detachment that needs it switched either way must not need a developer.
    identityPinning: String(props.getProperty('IDENTITY_PINNING') || '').trim().toLowerCase(),
    // Optional, default 24. The months of audit history `auditPrune` keeps.
    // A property and not a constant for the same reason as the line above: the
    // deployment is pasted by hand and meant to be pasted once, and of
    // everything in this file the retention figure is the most likely to be
    // argued with later — by a detachment, by AFROTC, or by a records
    // schedule. The mechanism belongs in the paste; the number does not.
    auditRetentionMonths: retentionMonths(props.getProperty('AUDIT_RETENTION_MONTHS')),
    // The three numbers from scope item 5's audit of what is hardcoded. Each is
    // here because a detachment could need it different and a paste is the only
    // other way to get there; the note on each constant below says what would
    // go wrong without it.
    notifyLimit: boundedNumber(props.getProperty('NOTIFY_LIMIT'), 60, 1, 500),
    maxCommanders: boundedNumber(props.getProperty('MAX_COMMANDERS'), 2, 1, 6),
    lockSeconds: boundedNumber(props.getProperty('LOCK_SECONDS'), 20, 5, 60),
  };
}

/* ------------------------------------------------------------------ *
 * entry points
 * ------------------------------------------------------------------ */

/**
 * Health check. Deliberately says nothing about the folder or the roster —
 * only whether this deployment is alive and configured, which is what an
 * administrator needs to confirm they pasted the right URL.
 */
function doGet() {
  var cfg = config();
  return json({
    ok: true,
    service: 'nine31-proxy',
    version: PROXY_VERSION,
    build: BUILD,
    configured: Boolean(cfg.folderId && cfg.clientId),
  });
}

/**
 * A cadet submitting one response.
 *
 * The app posts with Content-Type text/plain on purpose. That makes this a CORS
 * "simple request", which skips the preflight — and Apps Script cannot answer a
 * preflight, so an application/json post from a browser fails before it arrives.
 * The body is still JSON; only the header is lying, and it is lying to get past
 * a limitation on Google's side rather than ours.
 */
function doPost(e) {
  try {
    var cfg = config();
    if (!cfg.folderId || !cfg.clientId) {
      return fail('This proxy has not been configured. Set FOLDER_ID and CLIENT_ID in Script Properties.');
    }

    if (!e || !e.postData || !e.postData.contents) return fail('Empty request.');
    // Measured in bytes, not characters. `.length` counts UTF-16 units, so a
    // body of accented or non-Latin text could be several times the intended
    // ceiling and still pass — and free-text feedback is exactly where that
    // shows up.
    if (byteLength(e.postData.contents) > MAX_BODY_BYTES) {
      return fail('That submission is too large.');
    }

    var body;
    try {
      body = JSON.parse(e.postData.contents);
    } catch (err) {
      return fail('That request was not valid JSON.');
    }

    // `hasOwnProperty` rather than a truthiness test on the lookup, because
    // every object in Javascript answers to `constructor`, `toString` and the
    // rest of `Object.prototype`. `ACTIONS['constructor']` is a function, which
    // is truthy, so `action: 'constructor'` used to get past this line and be
    // stopped further down by accident — `hasAnyRole` read the function's arity
    // as a list length and refused for the wrong reason, with the wrong
    // sentence. Harmless, and not worth leaving in a script that is about to be
    // pasted for the last time.
    if (!Object.prototype.hasOwnProperty.call(ACTIONS, body.action)) {
      return fail('Unknown action.');
    }
    var required = ACTIONS[body.action];

    // --- 1. who is this, according to Google ---------------------------
    var identity = verifyIdToken(body.idToken, cfg.clientId);
    if (!identity.ok) return fail(identity.error);

    // --- 2. are they allowed, according to the roster ------------------
    var root = DriveApp.getFolderById(cfg.folderId);
    var account = findAccount(root, identity.email);
    if (!account) {
      return fail(identity.email + ' is not on this detachment\'s roster.');
    }
    if (account.active === false) {
      return fail('That account has been deactivated.');
    }
    if (!hasAnyRole(account, required)) {
      return fail('That account is not allowed to do this.');
    }

    // --- 2b. record that this account has been used --------------------
    // After the role check, so nothing that was refused leaves a mark saying
    // somebody signed in. Returns a refusal only for an identity mismatch with
    // pinning switched on; every other fault inside it is swallowed, because
    // this is the one path where a failure costs the whole detachment its
    // access at once.
    var gate = noteSignIn(root, account, identity.sub, body.action, cfg);
    if (gate) return gate;

    // --- 3. read actions ------------------------------------------------
    // A cadet with no Drive access cannot read the folder to find out what was
    // assigned to them, and once cadre lose Drive access the same is true of
    // them. Every read is a named action with its own role requirement: the
    // caller can never name a path, so it can never reach a file this script
    // did not decide to hand over.
    if (body.action === 'bundle') {
      return json({ ok: true, bundle: buildBundle(root, account) });
    }
    if (body.action === 'catalog') {
      return json({ ok: true, catalog: readCatalog(root, account) });
    }
    if (body.action === 'responses') {
      var forId = String(body.requestId || '');
      if (!ID_PATTERN.test(forId)) return fail('That feedback request id is not valid.');
      var found = readResponses(root, account, forId);
      if (!found) return fail('That feedback is not available to this account.');
      return json({ ok: true, responses: found.responses, receipts: found.receipts });
    }
    if (body.action === 'allResponses') {
      return json({ ok: true, responses: readAllResponses(root, account) });
    }
    if (body.action === 'people') {
      return json({ ok: true, people: readPeople(root, account) });
    }
    if (body.action === 'peopleSummary') {
      return json({ ok: true, summary: readPeopleSummary(root, account, body.spaces) });
    }
    if (body.action === 'roster') {
      // `activity` is opt-in and inert until the 1.6 client asks for it. The
      // marker store it reads is written at the identity gate — see
      // readSeenAccounts for why existence is the whole record.
      var rosterReply = { ok: true, users: readRoster(root) };
      if (body.activity === true) rosterReply.activity = readActivity(root, account);
      return json(rosterReply);
    }
    if (body.action === 'audit') {
      return json({ ok: true, entries: readAudit(root, Number(body.months) || 6) });
    }
    if (body.action === 'overview') {
      return json({ ok: true, org: readJson(root, ['config'], 'org.json'), stats: readStats(root) });
    }

    // --- 4. cadre writes -------------------------------------------------
    // Each takes a record, never a path. Anything that touches a shared
    // document runs under the script lock, which is a stronger guarantee than
    // the client-side compare-and-retry it replaces: two administrators editing
    // the roster at once are serialised here rather than racing and retrying.
    if (body.action === 'saveForm') return saveFormInSpace(root, account, body.form);
    if (body.action === 'saveRequest') return saveRequestInSpace(root, account, body.request);
    if (body.action === 'deleteForm') return removeForm(root, account, body.formId);
    if (body.action === 'deleteRequest') return removeRequest(root, account, body.requestId);
    if (body.action === 'deleteResponse') return removeResponse(root, body, account);
    if (body.action === 'accountCreate') return withRoster(function (users) {
      return addAccount(users, body.account);
    }, account, describeAccountChange);
    if (body.action === 'accountUpdate') return withRoster(function (users) {
      return patchAccount(users, body.id, body.patch);
    }, account, describeAccountChange);
    if (body.action === 'accountDelete') return removeAccount(root, account, body.id);
    if (body.action === 'rollover') return withRoster(function (users) {
      return applyRollover(users, body.moves, body.deactivate);
    }, account, function (before, result) {
      return {
        action: 'roster.rollover',
        summary: 'Advanced the year for ' + result.users.length + ' accounts',
        detail: { moves: body.moves || null, deactivate: body.deactivate !== false },
        severe: true
      };
    });
    if (body.action === 'recordAudit') return appendClientAudit(root, body.entry, account);
    if (body.action === 'auditPrune') return pruneAudit(root, account, body.preview === true);
    if (body.action === 'identifyRespondent') return identifyRespondent(root, account, body);

    // --- 5. the one student write ---------------------------------------
    // Explicit rather than a fall-through: an action added to ACTIONS and not
    // handled above would otherwise drop quietly into the submit path.
    if (body.action !== 'submit') return fail('That action is not implemented.');

    var requestId = String(body.requestId || '');
    if (!ID_PATTERN.test(requestId)) return fail('That feedback request id is not valid.');

    var located = locateRequest(root, requestId);
    if (!located) return fail('That feedback request no longer exists.');
    var request = located.request;
    if (request.status && request.status !== 'open') {
      return fail('That feedback is closed.');
    }
    // The two dates the editor offers and the server never read, added 1.5.0.
    //
    // Both refusals reach a cadet as `Could not submit: <this sentence>` in a
    // toast with no wrapper, so each has to read as a whole thought — the same
    // constraint the answered-request refusal was written to in 1.4.
    //
    // The *actionable* half is taken from `whyClosed` in `js/views/student.js`,
    // so a cadet who meets the refusal and a cadet who reads the card are told
    // to do the same thing. Neither sentence here names a date, and that is the
    // one place the two deliberately part company: `whyClosed` runs in the
    // cadet's own browser and formats the date in the cadet's own timezone,
    // while this script's timezone is the owner's. A date named here could be a
    // day out, so the refusal points at the person who knows instead. Claiming
    // these match "in the same words" is what this comment said until 1.5.0,
    // and it was never true of the first one.
    //
    // These are not theoretical, but they are narrow. The client hides both
    // from the cadet's list, and `buildBundle` no longer sends an unopened
    // request at all, so what is left is a tab opened before the instructor
    // moved the date, a queued submission that drains after the deadline, or a
    // request hand-built against the endpoint. The first two are ordinary.
    if (opensLater(request)) {
      return fail('That feedback has not opened yet. '
        + 'Your instructor can tell you when it opens.');
    }
    if (pastDue(request)) {
      return fail('The deadline for that feedback has passed. '
        + 'Ask your instructor to reopen it if you still need to submit.');
    }
    if (!isAddressedTo(request, account)) {
      return fail('That feedback was not assigned to you.');
    }

    // --- 4. write, once -------------------------------------------------
    // The lock is what makes "one submission per cadet" a rule rather than a
    // convention: without it two taps on a slow connection can both pass the
    // receipt check before either writes one.
    var lock = LockService.getScriptLock();
    try {
      lock.waitLock(lockWaitMs());
    } catch (err) {
      return fail('The server is busy. Try again in a moment.');
    }

    try {
      if (hasReceipt(root, located.space, requestId, account.username)) {
        return fail('You have already submitted this feedback.');
      }

      // The response is filed in the request's own space, so answering a
      // commander's request puts the answer where only a commander can read it.
      var record = buildResponse(body, request, account);
      record.space = located.space;
      writeJson(root, spacePath(located.space, 'responses', requestId), record.id + '.json', record);
      // **No `submittedAt` here, deliberately — see `publicReceipts`.** It used
      // to carry `record.submittedAt`, the *identical* millisecond string the
      // response carries, and `readResponses` hands both sets to any account
      // that may reach the space. That is not timing correlation, it is an
      // equality join on a unique key: one line of JavaScript in a browser
      // console paired every anonymous response in a request with its author,
      // from a screen staff are authorised to open, leaving no trace.
      //
      // `responseId` replaces it. The link is still exact and still kept — the
      // capability is wanted — but it is now recorded once, server-side, and
      // reachable only through `identifyRespondent`, which demands a reason and
      // writes a severe audit row. Nothing in the app ever read a receipt's
      // timestamp; every `.submittedAt` the client touches is a response's.
      writeJson(root, spacePath(located.space, 'receipts', requestId), account.username + '.json', {
        schemaVersion: record.schemaVersion,
        requestId: requestId,
        username: account.username,
        responseId: record.id,
        viaProxy: true
      });

      return json({ ok: true, responseId: record.id, submittedAt: record.submittedAt });
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    // Never leak a stack trace to a public endpoint.
    console.error(err);
    return fail('The submission could not be saved. Tell your cadre if this keeps happening.');
  }
}

/* ------------------------------------------------------------------ *
 * identity
 * ------------------------------------------------------------------ */

/**
 * Verifies a Google ID token by asking Google.
 *
 * Deliberately not a local signature check. Google publishes rotating keys, and
 * a wrong or stale key cache here would either reject everyone or, far worse,
 * accept something it should not. The round trip costs a few hundred
 * milliseconds on a path that runs once per cadet per form.
 */
function verifyIdToken(token, expectedClientId) {
  if (!token || typeof token !== 'string') {
    return { ok: false, error: 'No sign-in was included with that submission.' };
  }

  // --- 1. cheap local checks, before spending a network call -------------
  //
  // This endpoint is public and its URL travels in join links and QR codes, so
  // anyone can post to it. Every post used to cost one UrlFetch to Google
  // regardless of how obviously junk the token was, and Apps Script allows a
  // fixed number of those per day — so a stranger could exhaust a detachment's
  // quota and take the app down for everyone until midnight.
  //
  // These checks cost nothing and reject anything that could never verify. They
  // are **not** a security boundary: the payload is decoded here without
  // checking the signature, so a forged token passes this and is caught by the
  // real check below. Everything asserted here is asserted again against
  // Google's answer, which is the one that counts.
  var local = readClaimsWithoutVerifying(token);
  if (!local) return { ok: false, error: 'Your sign-in could not be read.' };
  if (ISSUERS.indexOf(String(local.iss)) === -1) {
    return { ok: false, error: 'That sign-in was not issued by Google.' };
  }
  if (local.aud !== expectedClientId) {
    return { ok: false, error: 'That sign-in was for a different application.' };
  }
  if (Number(local.exp) * 1000 < Date.now()) {
    return { ok: false, error: 'Your sign-in has expired. Sign in again and resubmit.' };
  }

  // --- 2. already verified this exact token recently? ---------------------
  // A cadet opening the app makes several calls in a row with one token. The
  // key is a digest of the whole token, so a hit cannot be forged without
  // holding the token itself.
  var cache = tokenCache();
  var key = tokenCacheKey(token);
  if (cache) {
    var hit = cache.get(key);
    if (hit) {
      try {
        var cached = JSON.parse(hit);
        return { ok: true, email: cached.email, sub: cached.sub };
      } catch (err) { /* unreadable cache entry; verify properly */ }
    }
  }

  // --- 3. the check that actually decides --------------------------------
  var response;
  try {
    response = UrlFetchApp.fetch(
      'https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(token),
      { muteHttpExceptions: true }
    );
  } catch (err) {
    return { ok: false, error: 'Could not reach Google to check your sign-in.' };
  }

  if (response.getResponseCode() !== 200) {
    return { ok: false, error: 'Your sign-in could not be verified. Sign in again.' };
  }

  var claims;
  try {
    claims = JSON.parse(response.getContentText());
  } catch (err) {
    return { ok: false, error: 'Your sign-in could not be read.' };
  }

  // Re-checked against Google's answer rather than the local decode above.
  // tokeninfo returns every value as a string, including exp and
  // email_verified — comparing them as booleans or numbers silently passes.
  if (claims.aud !== expectedClientId) {
    return { ok: false, error: 'That sign-in was for a different application.' };
  }
  if (Number(claims.exp) * 1000 < Date.now()) {
    return { ok: false, error: 'Your sign-in has expired. Sign in again and resubmit.' };
  }
  if (String(claims.email_verified) !== 'true') {
    return { ok: false, error: 'That Google account has not verified its email address.' };
  }
  if (!claims.email) {
    return { ok: false, error: 'That Google account did not provide an email address.' };
  }

  var verified = {
    email: String(claims.email).trim().toLowerCase(),
    sub: claims.sub
  };

  if (cache) {
    // Never cache past the token's own expiry, and never longer than Apps
    // Script allows.
    var seconds = Math.floor((Number(claims.exp) * 1000 - Date.now()) / 1000);
    var ttl = Math.max(0, Math.min(seconds, 21600));
    if (ttl > 30) {
      try { cache.put(key, JSON.stringify(verified), ttl); } catch (err) { /* cache full */ }
    }
  }

  return { ok: true, email: verified.email, sub: verified.sub };
}

/** Issuers Google mints ID tokens under. */
var ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

/**
 * Decodes a JWT payload **without verifying the signature**.
 *
 * Only ever used to decide whether a token is worth spending a network call on.
 * Nothing it returns is trusted.
 */
function readClaimsWithoutVerifying(token) {
  var parts = String(token).split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    var bytes = Utilities.base64DecodeWebSafe(parts[1]);
    return JSON.parse(Utilities.newBlob(bytes).getDataAsString('UTF-8'));
  } catch (err) {
    return null;
  }
}

/** The script cache, or null where it is unavailable. */
function tokenCache() {
  try {
    return CacheService.getScriptCache();
  } catch (err) {
    return null;
  }
}

/** A digest of the whole token, so a cache hit needs the token itself. */
function tokenCacheKey(token) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, token);
  var hex = '';
  for (var i = 0; i < bytes.length; i++) {
    var b = (bytes[i] + 256) % 256;
    hex += (b < 16 ? '0' : '') + b.toString(16);
  }
  return 'idt_' + hex;
}

/* ------------------------------------------------------------------ *
 * the sign-in record
 *
 * Two things ride the same visit to the same file, because the expensive part
 * is reaching it at all.
 *
 *   1. **Account usage.** The commander asked on 23 Nov 2026 which accounts
 *      have never been used, so he knows which cadets to go and find in
 *      person. The question is binary — ever, or never — and the answer is one
 *      empty-ish document per account whose *existence* is the whole fact. See
 *      `readSeenAccounts` for why that shape and not a `lastSeen` field or a
 *      month-foldered log.
 *   2. **The identity pin.** Until now identity was the verified email address
 *      and nothing else, so a recycled institutional address inherits whatever
 *      the previous holder's account could reach. Google's `sub` is the stable
 *      per-account identifier that address is not; it was being verified and
 *      thrown away. The marker is the only per-account document written on the
 *      sign-in path, so pinning costs one field in a file already being
 *      written rather than a store of its own.
 *
 * **Nothing here may fail the request it describes.** `js/audit.js` states the
 * rule for the log and it is sharper on this path: losing a sign-in record is
 * bad, failing every sign-in in the detachment because Drive hiccupped is
 * worse. Every fault is swallowed; the single exception is a deliberate
 * refusal, which is the one outcome a caller is supposed to see.
 * ------------------------------------------------------------------ */

/**
 * Actions that open a session, and are the only ones that pay for this.
 *
 * A cadet's client always calls `bundle` first; a staff member's lands on
 * `overview` and `catalog`, and administration on `roster`. **`submit` is
 * deliberately absent.** It holds the script lock across every operation it
 * makes, it is the number that decides how many cadets can submit at once, and
 * a cadet cannot reach it without having fetched a bundle moments earlier — so
 * there is nothing to learn there and a real cost to adding.
 */
var SIGN_IN_SHAPED = {
  bundle: true,
  roster: true,
  catalog: true,
  overview: true
};

/** How long a recorded sign-in stays recorded in the cache. Apps Script's max. */
var SEEN_CACHE_SECONDS = 21600;

/**
 * Notes that this account has been used, and checks it is the same person.
 *
 * Returns a refusal to hand straight back to the caller, or null to carry on.
 *
 * **The cache is what makes this affordable.** A hit costs no Drive operation
 * at all, so the price is paid once per account per six hours rather than on
 * every screen — and after the first sign-in there is nothing left to write.
 * **The key includes the Google `sub`**, not just the account id: keyed on the
 * id alone, an imposter signing in behind the real holder would find the work
 * already done and skip the one check that would have caught them.
 */
function noteSignIn(root, account, sub, action, cfg) {
  // Own property only — see the note on the `ACTIONS` lookup in `doPost` for
  // why a plain index would answer yes to `constructor`.
  if (!Object.prototype.hasOwnProperty.call(SIGN_IN_SHAPED, action)) return null;
  if (!SIGN_IN_SHAPED[action]) return null;

  // The id becomes a filename. It reaches the roster from an administrator's
  // client, so it is checked here rather than trusted — the same reason every
  // id taken from a request body is checked.
  var id = String((account && account.id) || '');
  if (!ID_PATTERN.test(id)) return null;

  var cache = tokenCache();
  var key = 'seen_' + id + '_' + (sub ? String(sub) : 'nosub');
  if (cache) {
    try {
      if (cache.get(key)) return null;
    } catch (err) { /* cache unavailable; do the work */ }
  }

  var refusal;
  try {
    refusal = recordSignIn(root, account, id, sub, cfg);
  } catch (err) {
    // Swallowed on purpose, and this is the whole reason the work is in a
    // separate function: a throw anywhere in it must leave the sign-in exactly
    // as it was before this feature existed.
    return null;
  }
  if (refusal) return refusal;

  if (cache) {
    try { cache.put(key, '1', SEEN_CACHE_SECONDS); } catch (err) { /* cache full */ }
  }
  return null;
}

/**
 * The part that touches Drive. Throws freely; `noteSignIn` catches.
 *
 * Three outcomes, and the order matters:
 *
 *   - **No marker.** First sign-in ever. Create it, and write the one audit
 *     entry this account will ever produce here. ~50 entries over the life of
 *     a detachment, the same order as the `account.created` rows already in
 *     the log, and it gives the commander a dated "joined on" line in the
 *     place he is already being sent. The marker, not the log, is what answers
 *     "never": that is an absence across all of history, and a month-bucketed
 *     log read N months back is the worst possible shape for it.
 *   - **A marker with no pin.** Written before this account was pinned —
 *     either by an earlier version or by the sign-in that created it with no
 *     `sub` to hand. Adopt the current one silently. There is nothing to
 *     report: the first Google account to arrive is the only candidate, and
 *     refusing here would lock out every account that predates the pin.
 *   - **A marker whose pin does not match.** Either the address was recycled,
 *     or the same person's Google account was replaced. Both are worth
 *     knowing; only one is an attack, and this code cannot tell them apart.
 *     So the default is to record and carry on, and the refusal is a Script
 *     Property away.
 *
 * **No date is stored, deliberately.** The receipts already carry the time
 * axis, so a date here would buy nothing and add a second place where "this
 * named cadet was present at this moment" is written down — which is the
 * correlation `tools/export-anon.js` exists to defeat.
 */
function recordSignIn(root, account, id, sub, cfg) {
  var folder = ensureFolder(root, ['activity', 'seen']);
  var name = id + '.json';
  var files = folder.getFilesByName(name);
  var who = account.username || account.email || id;

  if (!files.hasNext()) {
    folder.createFile(Utilities.newBlob(
      JSON.stringify(sub ? { sub: String(sub) } : {}), 'application/json', name));
    appendAudit(root, {
      action: 'account.first_signin',
      summary: 'First sign-in by ' + who,
      target: who,
      detail: null,
      severe: false
    }, account);
    return null;
  }

  if (!sub) return null;

  var file = files.next();
  var pinned = null;
  try {
    pinned = JSON.parse(file.getBlob().getDataAsString('UTF-8'));
  } catch (err) {
    pinned = null;
  }
  var known = (pinned && pinned.sub) ? String(pinned.sub) : '';
  if (known === String(sub)) return null;

  if (!known) {
    file.setContent(JSON.stringify({ sub: String(sub) }));
    return null;
  }

  if (cfg && cfg.identityPinning === 'refuse') {
    // Written for the person reading it on a phone, and it names the one thing
    // that actually unblocks them. An administrator changing the account's
    // email address clears the marker (see `withRoster`), which is the same
    // action as handing the account to a different person.
    return fail('This account is already in use by a different Google account. A database '
      + 'administrator has to confirm who it belongs to before you can sign in with this one.');
  }

  // Adopted, then reported. Adopting is what keeps this to one entry per
  // change rather than one per sign-in for as long as the mismatch lasts.
  file.setContent(JSON.stringify({ sub: String(sub) }));
  appendAudit(root, {
    action: 'account.identity.changed',
    summary: 'A different Google account signed in as ' + who
      + ' (the address is the same; the Google account behind it is not)',
    target: who,
    detail: null,
    severe: true
  }, account);
  return null;
}

/**
 * Drops an account's sign-in marker, so the account reads as never used again.
 *
 * Called when the account's email address changes and when it is removed. An
 * email change is the one roster edit that can hand an account to a different
 * person outright — `describeAccountChange` says so, and marks it severe for
 * that reason — and the two things on the marker are "somebody has used this"
 * and "it was this Google account". Neither survives that edit, so keeping
 * either would be keeping a record that is now false, and the pin would lock
 * the new holder out of an account that was deliberately given to them.
 *
 * Also what keeps the folder bounded by roster size rather than by history,
 * which is the property the read depends on.
 */
function forgetSeen(root, id) {
  if (!ID_PATTERN.test(String(id || ''))) return;
  try {
    var folder = findFolder(root, ['activity', 'seen']);
    if (!folder) return;
    var files = folder.getFilesByName(String(id) + '.json');
    if (files.hasNext()) files.next().setTrashed(true);
  } catch (err) { /* never fail a roster edit over a marker */ }
}

/* ------------------------------------------------------------------ *
 * the cadet's view
 * ------------------------------------------------------------------ */

/**
 * Everything one cadet is allowed to see, and nothing else.
 *
 * Note what is absent: no responses, not even their own. A submitted response
 * is not shown back to anyone, and on an anonymous form there is deliberately
 * nothing linking it to them to show. What comes back is the assignment list,
 * the forms needed to render them, and which ones they have already done.
 */
function buildBundle(root, account) {
  var requests = [];
  var formIds = {};

  // Every space, deliberately. A cadet answers a commander's feedback request
  // like any other — the point of the locked space is that they never see
  // anyone's *responses*, not that they are excluded from being asked.
  var spaces = Object.keys(SPACE_FOLDERS);
  for (var s = 0; s < spaces.length; s++) {
    var rows = readFolderDocs(root, spacePath(spaces[s], 'requests'));
    for (var r = 0; r < rows.length; r++) {
      var request = rows[r];
      if (!request || !request.id) continue;
      if (!isAddressedTo(request, account)) continue;
      // Unissued work does not travel, 1.5.0.
      //
      // A draft and a request dated to open later are both dropped by
      // `candidateRequests` in `js/views/student.js`, so the cadet is never
      // shown either one. Sending them anyway put the full question text — and
      // a title that can name the person the feedback is about — into the
      // browser of someone the instructor has not issued it to, where the
      // network tab reads it in a click. Hiding at render was the only control,
      // and a client-side filter is not a control against the person holding
      // the client.
      //
      // Deliberately narrower than "filter the window". A past-due or closed
      // request stays in the bundle: the cadet is meant to see it as a card
      // carrying a reason from `whyClosed`, and dropping it would delete the
      // only explanation they ever get. That is the same asymmetry the submit
      // refusals below follow — `opensAt` hides, `dueAt` shows and blocks —
      // and the reason this filter names two states rather than calling the
      // window helpers as a pair.
      if (String(request.status || '') === 'draft') continue;
      if (opensLater(request)) continue;
      request.space = spaces[s];
      requests.push(request);
      if (request.formId) formIds[request.formId] = true;
    }
  }

  // A cadet is answering requests from several spaces at once, so each form is
  // fetched from wherever its own request lives rather than from one folder.
  var forms = {};
  var wanted = Object.keys(formIds);
  for (var i = 0; i < wanted.length; i++) {
    if (!ID_PATTERN.test(wanted[i])) continue;
    var located = locateForm(root, wanted[i]);
    if (located) forms[wanted[i]] = located.form;
  }

  var submitted = [];
  for (var j = 0; j < requests.length; j++) {
    if (hasReceipt(root, requests[j].space, requests[j].id, account.username)) {
      submitted.push(requests[j].id);
    }
  }

  return {
    account: {
      username: account.username,
      name: account.name,
      email: account.email,
      asClass: account.asClass || '',
      section: account.section || '',
      roles: account.roles || []
    },
    requests: requests,
    forms: forms,
    submitted: submitted
  };
}

/* ------------------------------------------------------------------ *
 * cadre writes
 *
 * The client sends a record, never a path. Ids are generated here when absent
 * and pattern-checked when supplied, so nothing a caller sends can escape the
 * folder it belongs in.
 * ------------------------------------------------------------------ */

/** Writes one record into an explicit folder path. */
function writeRecordAt(root, segments, record, prefix) {
  if (!record || typeof record !== 'object') return fail('That record is missing.');

  var id = String(record.id || '');
  if (!id) {
    id = prefix + Utilities.getUuid().replace(/-/g, '').slice(0, 12);
    record.id = id;
  }
  if (!ID_PATTERN.test(id)) return fail('That record has an invalid id.');

  if (!record.createdAt) record.createdAt = new Date().toISOString();
  record.updatedAt = new Date().toISOString();

  writeJson(root, segments, id + '.json', record);
  return json({ ok: true, record: record });
}

/** Writes one record into a collection, minting an id if it has none. */
function writeRecord(root, collection, record, prefix) {
  if (!record || typeof record !== 'object') return fail('That record is missing.');

  var id = String(record.id || '');
  if (!id) {
    id = prefix + Utilities.getUuid().replace(/-/g, '').slice(0, 12);
    record.id = id;
  }
  if (!ID_PATTERN.test(id)) return fail('That record has an invalid id.');

  if (!record.createdAt) record.createdAt = new Date().toISOString();
  record.updatedAt = new Date().toISOString();

  writeJson(root, [collection], id + '.json', record);
  return json({ ok: true, record: record });
}

function removeRecord(root, segments, id) {
  if (!ID_PATTERN.test(String(id || ''))) return fail('That id is not valid.');
  var folder = findFolder(root, segments);
  if (folder) {
    var files = folder.getFilesByName(id + '.json');
    while (files.hasNext()) files.next().setTrashed(true);
  }
  return json({ ok: true });
}

/**
 * Files a form into a space this account is allowed to write to.
 *
 * Same rule as a request, for the same reason: the caller names the space, the
 * server decides whether they may have it. A form cannot change space once it
 * exists, because the requests pointing at it would then be reading their
 * questions out of a folder their own readers cannot reach.
 */
function saveFormInSpace(root, account, form) {
  if (!form || typeof form !== 'object') return fail('That form is missing.');

  var space = spaceOf(form);
  if (!mayReach(account, space)) {
    return fail('This account cannot save a form in that space.');
  }

  var existing = form.id ? locateForm(root, String(form.id)) : null;
  if (existing && existing.space !== space) {
    return fail('A form cannot be moved between spaces once it exists.');
  }
  if (existing && !mayReach(account, existing.space)) {
    return fail('That form is not available to this account.');
  }
  var formRefusal = refuseCadreOwned(existing && existing.form, account);
  if (formRefusal) return formRefusal;

  // Forms carry no creator at all — unlike a request, nothing here has ever
  // stamped one — so this flag is the only ownership a form can have, and it
  // is the role rather than the person, which is the only question being asked.
  if ((existing && existing.form.cadreOwned === true) || authorsAsCadre(account)) {
    form.cadreOwned = true;
  } else {
    delete form.cadreOwned;
  }

  form.space = space;
  return writeRecordAt(root, spacePath(space, 'forms'), form, 'form_');
}

/** Deletes a form, if this account may reach the space it lives in. */
function removeForm(root, account, formId) {
  if (!ID_PATTERN.test(String(formId || ''))) return fail('That id is not valid.');
  var located = locateForm(root, formId);
  if (!located) return json({ ok: true });
  if (!mayReach(account, located.space)) {
    return fail('That form is not available to this account.');
  }
  var cadreRefusal = refuseCadreOwned(located.form, account);
  if (cadreRefusal) return cadreRefusal;

  return removeRecord(root, spacePath(located.space, 'forms'), formId);
}

/**
 * Files a request into a space this account is allowed to write to.
 *
 * The space is taken from the record but validated against the caller's roles,
 * so an instructor cannot file into the commander's space and a cadre member
 * cannot quietly move an existing request out of one.
 */
/* ------------------------------------------------------------------ *
 * notification on issuance
 *
 * One mail, to the cadets a feedback request is addressed to, saying only that
 * something is waiting. It exists so cadets stop opening the app speculatively
 * to check, which costs an Apps Script execution every time.
 *
 * Off unless an administrator sets NOTIFY_EMAIL to exactly "on" and APP_URL to
 * where the app is served from. Turning it on is a Script Properties edit and
 * needs no redeploy, which is the point: the deployment risk is paid once, with
 * the feature inert, and enabling it afterwards cannot break a detachment.
 * ------------------------------------------------------------------ */

/**
 * Strict on purpose.
 *
 * A loose truthiness test would mail a detachment that typed NOTIFY_EMAIL=false,
 * which is the worst possible way to discover the feature exists.
 */
function notifyEnabled(cfg) {
  return String(cfg.notifyEmail || '').trim().toLowerCase() === 'on'
    && /^https:\/\//.test(String(cfg.appUrl || '').trim());
}

/** The permissive sense of open that the submit path and readStats already use. */
function alreadyOpen(status) {
  return !status || String(status) === 'open';
}

/** True when a request is dated to open later, so there is nothing to answer yet. */
function opensLater(request) {
  if (!request.opensAt) return false;
  var at = new Date(request.opensAt).getTime();
  return !isNaN(at) && at > Date.now();
}

/**
 * True when a request's due date has passed.
 *
 * 1.5.0, and the mirror of `opensLater`. The editor has offered a due date
 * since v4 and the server has never read it, so an instructor who set one
 * believing it stopped submissions was wrong: the client hides a past-due
 * request from the cadet's list, and nothing refused a submission that reached
 * the server anyway. `dueAt` is written by `fromDateInput(value, true)`, which
 * is 23:59:59 local serialised to an absolute instant, so comparing it to
 * `Date.now()` needs no timezone of its own.
 *
 * An unparseable value is deliberately *not* past due. A request nobody can
 * date-check should stay answerable rather than become quietly unanswerable,
 * which is the failure mode an instructor could not diagnose.
 */
function pastDue(request) {
  if (!request.dueAt) return false;
  var at = new Date(request.dueAt).getTime();
  return !isNaN(at) && at < Date.now();
}

/**
 * The cadets a request is addressed to, as deliverable addresses.
 *
 * `isAddressedTo` is reused rather than restated — it is already the one
 * audience rule, mirrored from the client because the client is the thing being
 * guarded against, and a third copy would be a third thing to drift.
 *
 * The student filter is not decoration. An empty assignedUsernames with an empty
 * asClass addresses *everyone on the roster*, cadre and commander included, and
 * the link goes to a cadet screen they cannot use.
 */
function recipientsFor(root, request) {
  var users = readRoster(root);
  var out = [];
  var seen = {};
  var limit = config().notifyLimit || MAX_NOTIFY_RECIPIENTS;
  for (var i = 0; i < users.length && out.length < limit; i++) {
    var user = users[i];
    if (user.active === false) continue;
    if (!hasAnyRole(user, ['student'])) continue;
    if (!isAddressedTo(request, user)) continue;
    // Accounts with no address are legitimate — the v4 migration left them on
    // the roster flagged rather than deleting them. They simply cannot be mailed.
    var email = String(user.email || '').trim().toLowerCase();
    if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) continue;
    if (seen[email]) continue;
    seen[email] = true;
    out.push(email);
  }
  return out;
}

/**
 * The message, built by naming every field that goes into it.
 *
 * Never interpolate the record. The discipline is the one js/export-anon.js and
 * js/diagnostics.js use: a field is in this mail because somebody decided it
 * should be, so a field added to a request later cannot arrive in fifty inboxes.
 *
 * The title and the event name are deliberately absent, and this is the
 * important exclusion: **the wording of a feedback request is the disclosure,
 * not the response to it.** "Describe the complaint against Capt Reyes" sitting
 * in a cadet's personal Gmail — possibly a shared family account, previewed on a
 * lock screen — is exactly what the cadre and commander spaces exist to prevent.
 * A commander-space request that mailed its own title would have routed
 * restricted content out of the restricted folder.
 *
 * The subject line is identical for every request in every detachment, so the
 * arrival of the mail discloses nothing on its own.
 */
function notifyBody(request, cfg) {
  var base = String(cfg.appUrl || '').trim().replace(/\/+$/, '');
  var lines = [];
  lines.push('A feedback request has been issued to you.');
  lines.push('');
  lines.push('Open it here:');
  lines.push(base + '/#/student/fill/' + request.id);
  lines.push('');

  var reference = request.feedbackId ? 'Reference ' + request.feedbackId + '.' : '';
  var due = '';
  if (request.dueAt) {
    var at = new Date(request.dueAt);
    // A date, never a time. A timestamp is a correlation hazard, which is why
    // the anonymised export reduces every date it carries.
    if (!isNaN(at.getTime())) due = 'Due ' + Utilities.formatDate(at, 'UTC', 'd MMMM yyyy') + '.';
  }
  if (reference || due) lines.push([reference, due].join(' ').trim());

  lines.push('');
  lines.push('This message says only that something is waiting. The questions, your');
  lines.push('answers, and who they are about stay inside the app.');
  lines.push('');
  lines.push('If 9ThirtyOne is already set up on your phone, that link opens straight to');
  lines.push('it. If it is not, ask your cadre for your join link first.');
  lines.push('');
  lines.push('You are on your detachment\'s 9ThirtyOne roster. This was sent by your');
  lines.push('detachment\'s own Google account.');
  return lines.join('\n');
}

/**
 * Sends one message per recipient.
 *
 * One address per message rather than one message with fifty addresses: Gmail
 * charges by recipient either way, so the cost is identical, and a shared To
 * line would disclose the whole flight's addresses to every cadet in it.
 *
 * All or nothing on quota. A partial batch is worse than none — it covers part
 * of a flight while cadre believe everyone was told, and nothing in the app
 * would reveal which part.
 */
function notifyAddressed(root, request, cfg) {
  var recipients = recipientsFor(root, request);
  if (!recipients.length) return;

  var remaining = MailApp.getRemainingDailyQuota();
  if (remaining < recipients.length) {
    console.log('notify: skipped for ' + request.id + ' — ' + recipients.length
      + ' recipients, ' + remaining + ' left in today\'s quota');
    return;
  }

  var body = notifyBody(request, cfg);
  var sent = 0;
  for (var i = 0; i < recipients.length; i++) {
    try {
      MailApp.sendEmail({
        to: recipients[i],
        subject: NOTIFY_SUBJECT,
        body: body,
        name: '9ThirtyOne',
      });
      sent++;
    } catch (err) {
      // One bad address must not cost the other forty-four theirs.
      console.warn('notify: one recipient failed for ' + request.id);
    }
  }
  // Counts, never addresses. A log line listing who was mailed is a roster.
  console.log('notify: sent ' + sent + ' of ' + recipients.length + ' for ' + request.id);
}

function saveRequestInSpace(root, account, request) {
  if (!request || typeof request !== 'object') return fail('That request is missing.');

  var space = spaceOf(request);
  if (!mayReach(account, space)) {
    return fail('This account cannot file feedback into that space.');
  }

  // Moving a request between spaces would carry its responses somewhere they
  // were never meant to be readable, so it is refused rather than handled.
  var existing = request.id ? locateRequest(root, String(request.id)) : null;
  if (existing && existing.space !== space) {
    return fail('Feedback cannot be moved between spaces once it exists.');
  }
  if (existing && !mayReach(account, existing.space)) {
    return fail('That feedback is not available to this account.');
  }
  var cadreRefusal = refuseCadreOwned(existing && existing.request, account);
  if (cadreRefusal) return cadreRefusal;

  // Anonymity is a promise to the person answering, so it stops being editable
  // the moment anybody could have answered — and `anonymous` was the one field
  // in this function taken from the body unchecked, while `createdBy`,
  // `notifiedAt` and the space were all guarded.
  //
  // What it cost: the editor renders a live "Keep responses anonymous" checkbox
  // for an existing request, so an instructor could untick it on a request
  // cadets had already answered. Stored responses were safe, because
  // `buildResponse` decides per submission from the request as it stands — but
  // every *later* submission was attributed, while a cadet whose tab had
  // already loaded still saw the promise on screen. They would be identified
  // having been told they would not be, and nothing would ever tell them.
  //
  // "Issued" is `alreadyOpen` or a `notifiedAt` stamp, both already in hand, so
  // this costs no Drive operation. A request still in draft stays freely
  // editable, which is where the choice belongs. Note `alreadyOpen` treats a
  // record with no status as open: for an existing record that is the safe
  // direction.
  //
  // Refused rather than silently carried forward, because an instructor who
  // believes they changed it would otherwise go on believing it. The wording
  // names no version — a converged client shows the same sentence — and reads
  // as a whole thought, since `result.error` reaches the screen verbatim.
  if (existing && (alreadyOpen(existing.request.status) || existing.request.notifiedAt)) {
    var wasAnonymous = existing.request.anonymous !== false;
    if ((request.anonymous !== false) !== wasAnonymous) {
      return fail('Anonymity cannot be changed once a request has been issued, because it is a '
        + 'promise to everyone who has already answered. Close this request and issue a new one '
        + 'instead.');
    }
    request.anonymous = existing.request.anonymous;
  }

  // A window that closes before it opens, refused rather than stored. Found on
  // staging 28 Dec 2026 by dating a request to open tomorrow and close today.
  //
  // Nothing downstream catches it, and the reason it is silent is that the two
  // halves never fail at the same time. Until the open date `opensLater` hides
  // the request and refuses submissions; from that moment `pastDue` refuses
  // them for good. A cadet never sees an answerable form — only, the day after
  // it was already dead, a card saying the deadline has passed. Nor does
  // anybody get told: a request dated to open later is never announced, by
  // design, so the instructor who made the mistake gets no signal from the
  // notification either. It fails completely and quietly, which is the
  // combination worth spending a guard on.
  //
  // `dueAt` is the end of its day and `opensAt` the start of its own, so one
  // date in both fields is a legitimate single-day window and has to stay
  // allowed — only a strictly later open date is a contradiction. An
  // unparseable date is left alone for the same reason `pastDue` leaves one
  // answerable: this refuses a conflict it can prove, not one it cannot read.
  if (request.opensAt && request.dueAt) {
    var opensMs = new Date(request.opensAt).getTime();
    var dueMs = new Date(request.dueAt).getTime();
    if (!isNaN(opensMs) && !isNaN(dueMs) && opensMs > dueMs) {
      return fail('This feedback is set to close before it opens, so nobody could ever answer '
        + 'it. Check the opening and due dates.');
    }
  }

  // Stamped from the token, never accepted from the body — a client that could
  // set this could lock the instructor team out of its own work, which is the
  // same mistake `anonymous` above has just stopped being.
  if ((existing && existing.request.cadreOwned === true) || authorsAsCadre(account)) {
    request.cadreOwned = true;
  } else {
    delete request.cadreOwned;
  }

  // Who issued it comes from the verified token, never from the body — the same
  // rule as the audit actor. A client that could name its own creator could file
  // feedback under another instructor's name, and this record is used to review
  // that instructor.
  request.createdBy = existing ? existing.request.createdBy || account.username : account.username;

  // Who it is *about* is a deliberate choice, so it is taken from the caller —
  // but it must name somebody real, or a commander reviewing by person would
  // find feedback filed against nobody.
  var subject = String(request.subject || '').trim().toLowerCase();
  if (subject) {
    if (!findByUsername(root, subject)) {
      return fail('That feedback names somebody who is not on the roster.');
    }
    request.subject = subject;
  } else {
    request.subject = request.createdBy;
  }

  request.space = space;

  // Is this save an issuance? The server has no "issue" action to watch — the
  // client sends status as a plain field — so it is inferred, and deliberately
  // asymmetrically:
  //
  //   existing   incoming          notify
  //   none       open              yes
  //   none       draft / absent    no
  //   draft      open              yes
  //   open       open (an edit)    no
  //   open       draft             no
  //   absent     open              no    <- a cadet could already submit to it
  //
  // Strict on the way in, because a save carrying no status at all is not an
  // announcement and several callers send none. Permissive on the way out,
  // because a record a cadet could already answer is not news.
  //
  // notifiedAt is carried forward from the stored record and never trusted from
  // the body: the form creator rebuilds its outgoing request from a fixed field
  // list and silently drops anything it does not know about, so a round trip
  // through the browser would otherwise clear it and re-notify on the next edit.
  // The same reason createdBy is stamped above rather than accepted.
  var cfg = config();
  request.notifiedAt = existing ? existing.request.notifiedAt || null : null;
  var issuing = notifyEnabled(cfg)
    && String(request.status || '') === 'open'
    && !(existing && alreadyOpen(existing.request.status))
    && !request.notifiedAt
    && !opensLater(request);

  // Stamped before the write, not after. Fifty sends can outrun the client's
  // thirty-second timeout, and a cadre member who sees a failed save will press
  // the button again; with the stamp already on disk that retry sends nothing.
  // The cost is that a batch which fails outright is never retried, so the
  // guarantee is "notified once, or never" — which is the right way round.
  if (issuing) request.notifiedAt = new Date().toISOString();

  var out = writeRecordAt(root, spacePath(space, 'requests'), request, 'req_');

  if (issuing && ID_PATTERN.test(String(request.id || ''))) {
    try {
      notifyAddressed(root, request, cfg);
    } catch (err) {
      // A notification is a convenience. Failing a cadre member's issuance
      // because Gmail hiccuped would lose the thing that matters and leave the
      // record written but reported as failed. Deliberately not appendAudit,
      // which is unwrapped on purpose so a failed audit fails its action.
      console.error(err);
    }
  }
  return out;
}

/**
 * Removing a request takes its responses and receipts with it.
 *
 * The cascade is deliberate — a request stripped of its answers is wreckage
 * nobody can interpret — but it makes this the widest-reaching delete in the
 * app, and it is reachable by an instructor.
 *
 * So it is recorded here, server-side, from the verified token. `removeResponse`
 * is admin-only and demands a reason precisely because the audit trail exists so
 * that someone who is the subject of a complaint cannot quietly remove it; until
 * this was added, deleting the parent request achieved exactly that and the
 * server wrote nothing. The only account of it came from a second call the
 * client chose to make afterwards, which is not an account at all.
 *
 * No reason is demanded, which is the deliberate difference from
 * `removeResponse`. The confirm dialog does not collect one, and requiring it
 * here would refuse every deletion from an app that cannot yet ask — a worse
 * failure than an unexplained entry. The entry says who, what, and how many
 * answers went with it; the reason can follow when the client can ask for one.
 */
function removeRequest(root, account, requestId) {
  if (!ID_PATTERN.test(String(requestId || ''))) return fail('That id is not valid.');
  var located = locateRequest(root, requestId);
  if (!located) return json({ ok: true });
  if (!mayReach(account, located.space)) {
    return fail('That feedback is not available to this account.');
  }
  // Delete is checked as well as edit. A rule that stopped an instructor
  // changing cadre's request but let them remove it would protect nothing.
  var cadreRefusal = refuseCadreOwned(located.request, account);
  if (cadreRefusal) return cadreRefusal;

  // Counted before anything is trashed, and by listing names rather than reading
  // documents: "deleted a request" and "deleted a request holding forty answers"
  // are different events, and the second one should cost one round trip to say.
  var doomed = countFolderFiles(findFolder(root, spacePath(located.space, 'responses', requestId)));

  // Stage 3b. The one change in 1.4 that makes the server *stricter*, and so
  // the one a 1.3.1 client can visibly trip over in the days between the paste
  // and the client release.
  //
  // THE WORDING IS LOAD-BEARING. A 1.3.1 client puts `result.error` on screen
  // verbatim — no heading, no wrapper, no retry. So this has to read as a
  // whole thought to somebody who has just pressed Delete: what happened, why,
  // that nothing was lost, and what to do instead. It names no version and no
  // upgrade, because the same sentence is what a fully converged client shows
  // six months from now, when there is no release to explain.
  //
  // There is deliberately no override for commanders or administrators. The
  // escape hatch is to delete the responses first — `deleteResponse`, which is
  // theirs alone and audits each one — and then the request. That is several
  // deliberate acts instead of one click, which is the right price for
  // discarding somebody's feedback.
  if (doomed > 0) {
    // Front-loaded on purpose. Observed on staging 30 Oct: a 1.3.1 client has
    // no handler on this path, so the throw reaches the global
    // unhandledrejection listener and becomes a **six-second toast**. The
    // first wording ran to twenty-nine words, which is seven to nine seconds
    // of reading — the most important sentence in the release was one nobody
    // could finish. "Not deleted." is the whole verdict in two words, and it
    // survives being half-read.
    //
    // The user has just clicked through a confirmation saying the responses
    // would go with it, which in 1.3.1 is now false and cannot be corrected
    // from here. That is why "Nothing has been changed" earns its place: it
    // answers the alarm the previous screen just raised.
    return fail('Not deleted. This request has answers and they would go with it. '
      + 'Nothing has been changed — close the request instead to stop new answers.');
  }

  trashFolder(findFolder(root, spacePath(located.space, 'responses', requestId)));
  trashFolder(findFolder(root, spacePath(located.space, 'receipts', requestId)));
  var result = removeRecord(root, spacePath(located.space, 'requests'), requestId);

  appendAudit(root, {
    action: 'request.deleted',
    summary: 'Deleted feedback request ' + requestId + ' and ' + doomed + ' response(s) with it',
    target: requestId,
    // An empty draft is housekeeping. Marking that severe would teach people to
    // scroll past the flag on the day it means something.
    severe: doomed > 0
  }, account);
  return result;
}

/** Names only — a count must not cost one document read per file. */
function countFolderFiles(folder) {
  if (!folder) return 0;
  var files = folder.getFiles();
  var n = 0;
  while (files.hasNext()) { files.next(); n++; }
  return n;
}

function trashFolder(folder) {
  if (folder) folder.setTrashed(true);
}

/**
 * Deletes one response, always with a reason, always recorded.
 *
 * The reason is required rather than optional because this is the operation the
 * audit trail exists for: someone who is the subject of a complaint should not
 * be able to make it disappear without leaving an account of why.
 */
function removeResponse(root, body, account) {
  var requestId = String(body.requestId || '');
  var responseId = String(body.responseId || '');
  var reason = String(body.reason || '').trim();

  if (!ID_PATTERN.test(requestId) || !ID_PATTERN.test(responseId)) {
    return fail('That id is not valid.');
  }
  if (reason.length < 4) return fail('Deleting feedback requires a recorded reason.');

  var located = locateRequest(root, requestId);
  if (!located) return fail('That feedback no longer exists.');
  if (!mayReach(account, located.space)) {
    return fail('That feedback is not available to this account.');
  }

  var result = removeRecord(root, spacePath(located.space, 'responses', requestId), responseId);
  appendAudit(root, {
    action: 'response.deleted',
    summary: 'Deleted a response from ' + requestId,
    target: responseId,
    reason: reason,
    severe: true
  }, account);
  return result;
}

/* ------------------------------------------------------------------ *
 * the roster
 *
 * Every change runs the whole read-modify-write under the script lock. That is
 * stronger than the compare-and-retry it replaces on the client: two
 * administrators editing at once are serialised rather than racing.
 * ------------------------------------------------------------------ */

/**
 * Runs a roster change under the lock, and records it.
 *
 * @param {function} mutate   users -> { users, account } or { error }
 * @param {object} actor      the verified account making the change
 * @param {function} describe (before, result) -> audit entry, or null for none
 *
 * The audit entry is written **here**, server-side, from the token's identity.
 * It used to be written only by the client calling `recordAudit` afterwards,
 * which meant the one operation worth logging above all others — granting
 * somebody the commander role — left no trace at all if the caller simply did
 * not make that second call. The proxy exists because the client is the thing
 * being guarded against, so a log the client can decline to write is not a log.
 */
function withRoster(mutate, actor, describe) {
  var cfg = config();
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(lockWaitMs());
  } catch (err) {
    return fail('The roster is busy. Try again in a moment.');
  }

  try {
    var root = DriveApp.getFolderById(cfg.folderId);
    var users = readRoster(root);
    var before = JSON.parse(JSON.stringify(users));
    var result = mutate(users);
    if (result && result.error) return fail(result.error);

    writeJson(root, ['users'], 'users.json', {
      schemaVersion: 4,
      users: result.users,
      updatedAt: new Date().toISOString()
    });

    if (actor && describe) {
      var entry = describe(before, result);
      if (entry) appendAudit(root, entry, actor);
    }

    // An email change hands the account to a different person — it is the only
    // roster edit that can, which is why `describeAccountChange` marks it
    // severe. Both things the sign-in marker holds stop being true at that
    // moment: somebody has used this account, and it was that Google account.
    // Keeping the marker would keep a record that is now false, and keeping
    // the pin would lock the new holder out of an account deliberately handed
    // to them. Inside the lock, and only on the edit that needs it.
    if (result && result.account && result.account.id) {
      for (var b = 0; b < before.length; b++) {
        if (before[b].id === result.account.id
            && normaliseEmail(before[b].email) !== normaliseEmail(result.account.email)) {
          forgetSeen(root, result.account.id);
        }
      }
    }
    return json({ ok: true, users: result.users, account: result.account || null });
  } finally {
    lock.releaseLock();
  }
}

/** The roles an account holds, as a stable sorted string, for comparison. */
function rolesOf(account) {
  return ((account && account.roles) || []).slice().sort().join(',');
}

/**
 * Describes a roster edit for the log, naming a role change explicitly.
 *
 * A change of roles is marked severe because it is the one edit that changes
 * what somebody can *read* — including, at the top of the range, every
 * restricted space in the detachment.
 */
function describeAccountChange(before, result) {
  var account = result.account;
  if (!account) return null;

  var previous = null;
  for (var i = 0; i < before.length; i++) {
    if (before[i].id === account.id) previous = before[i];
  }

  var who = account.email || account.username || account.id;
  if (!previous) {
    return {
      action: 'account.created',
      summary: 'Added ' + who + ' as ' + (rolesOf(account) || 'no role'),
      target: who,
      detail: { roles: account.roles || [] },
      severe: false
    };
  }

  var wasRoles = rolesOf(previous);
  var nowRoles = rolesOf(account);
  if (wasRoles !== nowRoles) {
    return {
      action: 'account.roles.changed',
      summary: 'Changed ' + who + ' from [' + (wasRoles || 'none') + '] to ['
        + (nowRoles || 'none') + ']',
      target: who,
      detail: { from: previous.roles || [], to: account.roles || [] },
      severe: true
    };
  }

  // Which of the patchable fields actually moved.
  //
  // `'Updated ' + who` was the entire entry for every roster edit that was not
  // a role change, which made the one edit that decides *who can sign in as
  // this account* — the Google address it matches on — read exactly like a
  // corrected spelling. Carried over from 1.4.2: the client used to write its
  // own entry saying "Changed the sign-in email for X to Y", and removing that
  // duplicate was right, but it took the sentence with it. This is the one
  // place the de-duplication made the log less informative.
  //
  // Still `account.updated`, deliberately. A new action id would need a label
  // in `AUDIT_LABELS` and an entry in `SERVER_RECORDED_AUDIT`, both client-side
  // and both shipping on their own schedule — and between the paste and the
  // client release the viewer would render the one row that matters as a raw
  // dotted identifier, which is precisely the defect the `account.roles.changed`
  // label was added to fix. The summary is what the viewer and the CSV export
  // both show in their Detail column, so the sentence is the whole fix.
  var moved = [];
  for (var f = 0; f < PATCHABLE.length; f++) {
    var field = PATCHABLE[f];
    // Roles are handled above and never reach here; `active` is compared by its
    // meaning rather than its value, because absent and `true` both mean active
    // and a record that gains an explicit `active: true` has not changed.
    if (field === 'roles' || field === 'active') continue;
    if (String(previous[field] || '') !== String(account[field] || '')) moved.push(field);
  }
  var wasActive = previous.active !== false;
  var nowActive = account.active !== false;
  if (wasActive !== nowActive) moved.push('active');

  // Who the sentence is about, which is not `who`: on an email change `who` is
  // the *new* address, and naming the account by the thing that just changed
  // makes the entry unreadable against the one before it.
  var person = account.username || account.name || account.id;

  if (moved.indexOf('email') !== -1) {
    return {
      action: 'account.updated',
      summary: 'Changed the sign-in email for ' + person + ' to '
        + (account.email || 'none') + ' (was ' + (previous.email || 'none') + ')'
        + (moved.length > 1 ? '; also ' + withoutField(moved, 'email').join(', ') : ''),
      target: who,
      detail: { fields: moved, emailFrom: previous.email || null, emailTo: account.email || null },
      // Severe for the same reason a role change is: it changes who can read
      // this detachment's feedback, and it is the only edit that can hand an
      // account to a different person outright.
      severe: true
    };
  }

  if (moved.indexOf('active') !== -1) {
    return {
      action: 'account.updated',
      summary: (nowActive ? 'Reactivated ' : 'Deactivated ') + person
        + (moved.length > 1 ? '; also changed ' + withoutField(moved, 'active').join(', ') : ''),
      target: who,
      detail: { fields: moved, active: nowActive },
      // Deactivation is how somebody is denied sign-in without being removed,
      // so it decides access just as directly.
      severe: true
    };
  }

  return {
    action: 'account.updated',
    // An edit that changed nothing still writes an entry, because `patchAccount`
    // always stamps `updatedAt`. Saying so is more use than 'Updated X', which
    // is what such a row looked like before and was indistinguishable from an
    // edit that mattered.
    summary: moved.length
      ? 'Updated ' + who + ': ' + moved.join(', ')
      : 'Updated ' + who + ' (no roster field changed)',
    target: who,
    detail: { fields: moved },
    severe: false
  };
}

/** The moved-field list without one entry, for a summary that already named it. */
function withoutField(fields, skip) {
  var out = [];
  for (var i = 0; i < fields.length; i++) {
    if (fields[i] !== skip) out.push(fields[i]);
  }
  return out;
}

function normaliseEmail(value) {
  return String(value || '').trim().toLowerCase();
}

/**
 * Roles an account may hold.
 *
 * `SPACE_ACCESS` is not this list: students are absent from it on purpose,
 * because a space governs who *reads* responses and the respondents are always
 * cadets. So the roles have to be named once more here, for the one question
 * that needs all of them — is this a role at all.
 */
var KNOWN_ROLES = ['student', 'instructor', 'cadre', 'commander', 'admin'];

/**
 * The shape of a username, mirroring `validateUsername` in `js/auth.js`.
 *
 * **Not `ID_PATTERN`**, and that is the whole reason this constant exists.
 * `ID_PATTERN` rejects a dot, and the client's own `suggestUsername` *generates*
 * `last.first` — so checking a username against it would have refused the
 * default username format the app has always produced, on every account
 * created from here on.
 *
 * The leading-character rule does two jobs. `js/audit.js` reserves a leading
 * underscore for the index files that sit in the same folder as the receipts,
 * and requiring an alphanumeric first character also makes `.` and `..` — the
 * two names that are not names at all — impossible.
 *
 * **Looser than the client in one way, deliberately.** `validateUsername`
 * requires at least three characters; this does not. That minimum is a typing
 * rule for cadets on phones, not a safety rule, and a server that refuses a
 * harmless two-character username is refusing a roster the app could have
 * written. What is enforced here is only what makes a username safe as a
 * filename and unambiguous as a key.
 */
var USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/;

/**
 * The most one account record may weigh.
 *
 * Every account lives in the single `users.json`, which is read on **every
 * authenticated request in the detachment** by `findAccount`. So an oversized
 * record is not a tidiness problem: it is a tax on every sign-in, every screen
 * and every submission, paid by everyone.
 *
 * This is the real bound on what `accountCreate` will store, and it is a cap
 * rather than a field whitelist on purpose. A whitelist that silently dropped
 * anything unrecognised would, at the next client release that adds a roster
 * field, lose it without a word — and this deployment is pasted by hand and
 * meant to be pasted once, so the client would be the only half that could
 * change. A cap bounds the harm without deciding today what the roster is
 * allowed to hold in a year.
 */
var MAX_ACCOUNT_BYTES = 2048;

/**
 * The checks a new account has to pass before it reaches the roster.
 *
 * All three of these were unchecked. `username` is the one that mattered: it
 * becomes a receipt filename (`receipts/<requestId>/<username>.json`) and it is
 * the exact key `anonymiseEverywhere` matches on when somebody is deleted, so
 * a username with a slash or a duplicate of somebody else's shares or orphans
 * records that are supposed to be one person's. `patchAccount` already refuses
 * to *change* a username for that reason; nothing stopped one arriving wrong.
 *
 * Creation only. Deliberately not applied to an edit: a roster loaded before
 * these checks existed may hold a username that would not pass one, and an
 * edit that refuses itself over a field it is not changing would make those
 * accounts unmaintainable.
 */
function checkNewAccount(users, account) {
  var id = String(account.id || '');
  if (!ID_PATTERN.test(id)) {
    return { error: 'That account has no valid id.' };
  }
  var username = String(account.username || '');
  if (!USERNAME_PATTERN.test(username)) {
    return {
      error: 'A username is up to 32 characters of lowercase letters, numbers, dots, dashes '
        + 'or underscores, starting with a letter or a number, because feedback records are '
        + 'filed under it.'
    };
  }
  for (var i = 0; i < users.length; i++) {
    if (String(users[i].id || '') === id) {
      return { error: 'That account id is already on the roster.' };
    }
    if (String(users[i].username || '').toLowerCase() === username.toLowerCase()) {
      return {
        error: username + ' is already somebody\'s username. Feedback is filed under it, '
          + 'so two accounts cannot share one.'
      };
    }
  }
  return null;
}

/** Roles as an array of roles, or a reason it is not one. */
function checkRoles(account) {
  var roles = account.roles;
  if (roles === undefined || roles === null) return null;
  if (!(roles instanceof Array)) return { error: 'That account\'s roles are not a list.' };
  for (var i = 0; i < roles.length; i++) {
    if (KNOWN_ROLES.indexOf(String(roles[i])) === -1) {
      return { error: '\'' + roles[i] + '\' is not a role this detachment has.' };
    }
  }
  return null;
}

/** A record small enough to sit in the roster everybody reads. */
function checkAccountSize(account) {
  var text;
  try {
    text = JSON.stringify(account);
  } catch (err) {
    return { error: 'That account could not be stored.' };
  }
  if (byteLength(text || '') > MAX_ACCOUNT_BYTES) {
    return { error: 'That account record is too large to store.' };
  }
  return null;
}

function addAccount(users, account) {
  if (!account || !normaliseEmail(account.email)) return { error: 'That account has no email address.' };
  var email = normaliseEmail(account.email);
  for (var i = 0; i < users.length; i++) {
    if (normaliseEmail(users[i].email) === email) {
      return { error: email + ' is already on the roster.' };
    }
  }
  var named = checkNewAccount(users, account);
  if (named) return named;
  var roled = checkRoles(account);
  if (roled) return roled;
  var sized = checkAccountSize(account);
  if (sized) return sized;
  account.email = email;
  account.createdAt = account.createdAt || new Date().toISOString();
  account.updatedAt = new Date().toISOString();

  var capped = enforceCommanderCap(users.concat([account]));
  if (capped.error) return capped;
  return { users: capped.users, account: account };
}

/**
 * Fields a roster edit is allowed to touch.
 *
 * The client sends the whole merged account rather than a diff, so this is a
 * filter rather than a schema. What it keeps out matters more than what it lets
 * through: `id` is the record's identity, `createdAt` is history, and anything
 * unrecognised is somebody putting fields into the roster that nothing reads.
 *
 * `username` is absent deliberately — see below.
 */
var PATCHABLE = ['name', 'email', 'roles', 'active', 'asClass', 'section'];

function patchAccount(users, id, patch) {
  if (!patch || typeof patch !== 'object') return { error: 'That change is missing.' };

  // Receipts are filed as `receipts/<requestId>/<username>.json`, and the
  // anonymisation that runs when somebody is removed finds their records the
  // same way. Renaming a username would orphan every receipt they hold: their
  // submissions would stop counting, they could answer the same feedback twice,
  // and a later deletion would leave their records behind. The app never asks
  // for it, so it is refused here rather than half-supported.
  var target = null;
  for (var t = 0; t < users.length; t++) if (users[t].id === id) target = users[t];
  if (!target) return { error: 'That account no longer exists.' };
  if (patch.username !== undefined
      && String(patch.username).toLowerCase() !== String(target.username || '').toLowerCase()) {
    return {
      error: 'A username cannot be changed once feedback has been filed under it. '
        + 'Remove the account and add it again if it really has to change.'
    };
  }

  var found = null;
  var next = users.map(function (user) {
    if (user.id !== id) return user;
    found = {};
    for (var key in user) found[key] = user[key];
    for (var f = 0; f < PATCHABLE.length; f++) {
      var field = PATCHABLE[f];
      if (patch[field] !== undefined) found[field] = patch[field];
    }
    if (patch.email) found.email = normaliseEmail(patch.email);
    found.updatedAt = new Date().toISOString();
    return found;
  });
  if (!found) return { error: 'That account no longer exists.' };

  // Checked on the merged record rather than on the patch, because `roles` is
  // replaced wholesale and the result is what everybody reads. Deliberately
  // only these two of the three creation checks: a username or an id that
  // would not pass today's rule may already be on the roster, and an edit that
  // refused itself over a field it is not touching would strand that account.
  var roled = checkRoles(found);
  if (roled) return roled;
  var sized = checkAccountSize(found);
  if (sized) return sized;

  var email = normaliseEmail(found.email);
  for (var i = 0; i < next.length; i++) {
    if (next[i].id !== id && normaliseEmail(next[i].email) === email) {
      return { error: 'That email is already on the roster.' };
    }
  }
  var capped = enforceCommanderCap(next);
  if (capped.error) return capped;
  var floored = enforceAdminFloor(capped.users);
  if (floored.error) return floored;
  return { users: floored.users, account: found };
}

/**
 * At most two commanders, ever.
 *
 * Two rather than one so a change of command overlaps: the outgoing and
 * incoming commander both hold it during the handover. Enforced here rather
 * than in the app because the app is the thing being guarded against — and
 * because the roster is the only place the count can be known for certain.
 */
function enforceCommanderCap(users) {
  var cap = config().maxCommanders || MAX_COMMANDERS;
  var commanders = users.filter(function (user) {
    return user.active !== false && (user.roles || []).indexOf('commander') !== -1;
  });
  if (commanders.length > cap) {
    return {
      error: 'Only ' + cap + ' commanders are allowed at once. Remove the '
        + 'designation from someone before granting it, so a handover overlaps rather '
        + 'than a third person appearing.'
    };
  }
  return { users: users };
}

/**
 * A detachment always has at least one administrator.
 *
 * Here for the same reason as the cap above: the app is the thing being guarded
 * against. The console already refuses to delete or demote the last admin, and
 * that refusal is worth exactly as much as the client honouring it — which is
 * nothing, for a public endpoint anybody can post to.
 *
 * The consequence of losing the last one is not theoretical. An empty roster is
 * claimed by the first account to sign in, but a roster with people and no
 * administrator is claimed by nobody: Database Administration becomes
 * unreachable, and the only way back is editing users.json by hand in Drive,
 * which only the folder's owner can do.
 */
function enforceAdminFloor(users) {
  var admins = users.filter(function (user) {
    return user.active !== false && (user.roles || []).indexOf('admin') !== -1;
  });
  if (!admins.length) {
    return {
      error: 'That would leave the detachment with no administrator, and nobody '
        + 'could add one back. Give another account the administrator role first.'
    };
  }
  return { users: users };
}

function dropAccount(users, id) {
  return {
    users: users.filter(function (user) { return user.id !== id; })
  };
}

/**
 * Removes someone from the roster and permanently anonymises what they left.
 *
 * Deleting the roster entry alone would leave their name on every attributed
 * response and their username on every receipt — so "delete this person" would
 * mean "stop them signing in" and nothing more. Worse, a backup export would
 * still carry all of it out of the folder on somebody's laptop.
 *
 * So the records stay and the person is removed *from* them. Responses lose
 * their respondent and become genuinely anonymous. Receipts keep their existence
 * — completion counts must still add up — but are renamed away from the
 * username and emptied of it.
 *
 * This is irreversible on purpose. That is what makes it worth anything.
 */
function removeAccount(root, actor, id) {
  var lock = LockService.getScriptLock();
  try {
    // Deliberately longer than `lockWaitMs()` and deliberately not configurable:
    // this one walks every space scrubbing records, so a caller who gives up
    // early leaves a deletion half-done. Waiting is the cheaper failure.
    lock.waitLock(30000);
  } catch (err) {
    return fail('The roster is busy. Try again in a moment.');
  }

  try {
    var users = readRoster(root);
    var target = null;
    for (var i = 0; i < users.length; i++) {
      if (users[i].id === id) target = users[i];
    }
    if (!target) return fail('That account no longer exists.');

    // Checked before the sweep, not after: anonymiseEverywhere rewrites the
    // folder, and there is no undo for it. A deletion that must be refused has
    // to be refused while the records are still intact.
    var remaining = users.filter(function (user) { return user.id !== id; });
    var floored = enforceAdminFloor(remaining);
    if (floored.error) return fail(floored.error);

    var scrubbed = anonymiseEverywhere(root, target.username);

    writeJson(root, ['users'], 'users.json', {
      schemaVersion: 4,
      users: remaining,
      updatedAt: new Date().toISOString()
    });

    appendAudit(root, {
      action: 'account.deleted',
      summary: 'Removed ' + (target.email || target.username)
        + ' and permanently anonymised their records',
      target: target.email || target.username,
      detail: {
        responsesAnonymised: scrubbed.responses,
        receiptsAnonymised: scrubbed.receipts
      },
      severe: true
    }, actor);

    // The account is gone, so its sign-in marker is a record of somebody who
    // is not on the roster. Dropped for the same reason the deletion
    // anonymises their records, and it is also what keeps the marker folder
    // bounded by roster size rather than by everyone who has ever been on it.
    forgetSeen(root, id);

    return json({ ok: true, anonymised: scrubbed });
  } finally {
    lock.releaseLock();
  }
}

/**
 * Strips one username out of every response and receipt, in every space.
 *
 * Walks all spaces rather than only the ones the caller can read: a person's
 * records must not survive in a space the administrator happens not to have
 * access to.
 */
function anonymiseEverywhere(root, username) {
  var spaces = Object.keys(SPACE_FOLDERS);
  var counts = { responses: 0, receipts: 0 };
  var at = new Date().toISOString();

  for (var s = 0; s < spaces.length; s++) {
    // --- responses: drop the respondent, and say so ---
    var responsesRoot = findFolder(root, spacePath(spaces[s], 'responses'));
    if (responsesRoot) {
      var requestFolders = responsesRoot.getFolders();
      while (requestFolders.hasNext()) {
        var folder = requestFolders.next();
        var files = folder.getFiles();
        while (files.hasNext()) {
          var file = files.next();
          var record;
          try {
            record = JSON.parse(file.getBlob().getDataAsString('UTF-8'));
          } catch (err) {
            continue;
          }
          if (!record.respondent || record.respondent.username !== username) continue;

          record.respondent = null;
          // It really is anonymous now, and the analysis screens must treat it
          // that way — including withholding it below the disclosure threshold.
          record.anonymous = true;
          record.anonymisedAt = at;
          file.setContent(JSON.stringify(record, null, 2));
          counts.responses++;
        }
      }
    }

    // --- receipts: keep the count, lose the name ---
    var receiptsRoot = findFolder(root, spacePath(spaces[s], 'receipts'));
    if (receiptsRoot) {
      var receiptFolders = receiptsRoot.getFolders();
      while (receiptFolders.hasNext()) {
        var rFolder = receiptFolders.next();
        var existing = rFolder.getFilesByName(username + '.json');
        while (existing.hasNext()) {
          var receipt = existing.next();
          var parsed;
          try {
            parsed = JSON.parse(receipt.getBlob().getDataAsString('UTF-8'));
          } catch (err) {
            parsed = {};
          }
          // A new file under a name that identifies nobody; the old one goes.
          var replacement = 'removed-' + Utilities.getUuid().replace(/-/g, '').slice(0, 12) + '.json';
          // **Neither `submittedAt` nor `responseId` is carried forward**, and
          // that is the same decision as the one `publicReceipts` enforces:
          // between them they are an exact link back to one response, and this
          // record exists to prove a submission happened while identifying
          // nobody. `anonymisedAt` is the time of the *deletion*, which points
          // at no submission. Deletion is irreversible on purpose, so the link
          // goes with it — `identifyRespondent` says so when asked.
          rFolder.createFile(Utilities.newBlob(JSON.stringify({
            schemaVersion: parsed.schemaVersion || 4,
            requestId: parsed.requestId || null,
            username: null,
            removed: true,
            anonymisedAt: at
          }, null, 2), 'application/json', replacement));
          receipt.setTrashed(true);
          counts.receipts++;
        }
      }
    }
  }
  return counts;
}

function applyRollover(users, moves, deactivate) {
  var map = moves || {};
  return {
    users: users.map(function (user) {
      if (!user.roles || user.roles.indexOf('student') === -1) return user;
      var to = map[user.asClass];
      if (to === undefined) return user;
      var copy = {};
      for (var key in user) copy[key] = user[key];
      if (to === null) {
        // Graduating: the level is kept so past feedback still reads sensibly.
        if (deactivate !== false) copy.active = false;
      } else {
        copy.asClass = to;
      }
      copy.updatedAt = new Date().toISOString();
      return copy;
    })
  };
}

/* ------------------------------------------------------------------ *
 * audit
 * ------------------------------------------------------------------ */

/**
 * Appends one audit entry.
 *
 * The actor is taken from the verified token, never from the request body. A
 * client that could name its own actor could write someone else's name against
 * its own deletion, which would make the log worse than not having one.
 */
function appendAudit(root, entry, account) {
  if (!entry || typeof entry !== 'object') return fail('That audit entry is missing.');
  var at = new Date().toISOString();
  var id = 'aud_' + Utilities.getUuid().replace(/-/g, '').slice(0, 12);

  var record = {
    schemaVersion: 4,
    id: id,
    action: String(entry.action || 'unknown'),
    at: at,
    actor: { username: account.username, name: account.name, roles: account.roles || [] },
    summary: String(entry.summary || ''),
    target: entry.target || null,
    reason: entry.reason || null,
    detail: entry.detail || null,
    severe: Boolean(entry.severe),
    viaProxy: true
  };
  // Set only by `appendClientAudit`, and only for an action this build of the
  // proxy did not recognise. Absent on every entry the script writes itself.
  if (entry.unrecognised === true) record.unrecognised = true;

  writeJson(root, ['audit', at.slice(0, 7)], id + '.json', record);
  return json({ ok: true, id: id });
}

/**
 * Actions a client may ask to have recorded, and whether each is severe.
 *
 * Severity is taken from here rather than from the request. A caller that can
 * choose its own severity can file a deletion as routine, and the viewer's
 * highlighting is the thing a commander scans.
 *
 * All four are maintenance actions, reachable in the app only when
 * `canDoMaintenance()` is true, which is `!usingProxy()` — so in the mode every
 * install actually runs, **nothing legitimately posts `recordAudit` at all.**
 * That is why this table looks so short, and it is the reason the action needed
 * a guard: the one write surface with no honest caller was accepting any action
 * name, any summary and any detail from any instructor.
 */
var CLIENT_AUDIT_ACTIONS = {
  'database.exported_anonymised': false,
  'database.imported': true,
  'database.wiped': true,
  'database.reindexed': false
};

/**
 * Actions this script writes itself, which a client may therefore never claim.
 *
 * Without this, an instructor could post a `response.deleted` entry for a
 * response nobody touched, or an `account.roles.changed` for a grant that never
 * happened. The actor is stamped from the token so the row would carry their
 * own name — but the log is read to establish what happened, not only who was
 * there, and rows that describe events that did not occur are worse than a
 * missing row.
 *
 * `tests/unit/proxy.test.mjs` checks this list against the script's own
 * `appendAudit` call sites in both directions, so it cannot drift from them.
 */
var SERVER_AUDIT_ACTIONS = {
  'response.deleted': true,
  'request.deleted': true,
  'account.created': true,
  'account.updated': true,
  'account.roles.changed': true,
  'account.deleted': true,
  'account.first_signin': true,
  'account.identity.changed': true,
  'roster.rollover': true,
  'audit.pruned': true,
  'response.identified': true
};

/** The shape of an action name: lowercase dotted segments, two to four deep. */
var AUDIT_ACTION_SHAPE = /^[a-z][a-z0-9]*(\.[a-z0-9_]+){1,3}$/;

/**
 * One audit entry, as asked for by a client.
 *
 * **Why an unrecognised action is accepted rather than refused.** A strict
 * allowlist would freeze the audit vocabulary at this paste. The client ships
 * whenever it likes and the proxy is pasted by hand; a 1.6 release that adds a
 * recorded action would find its entries rejected by a server nobody can
 * conveniently update, and the failure would look like the log working. So a
 * well-formed unknown action is written, marked `unrecognised: true`, and
 * cannot claim severity. That marker is the difference between "the log has a
 * row this build did not know about" and "the log has whatever an instructor
 * felt like putting in it".
 *
 * What is refused outright: a malformed action name, and any action the script
 * writes itself. What is clamped: every free-text field, and the detail object,
 * which is the one field with no shape at all. The body cap in `doPost` already
 * bounds a single post; these bound what reaches the log, which is read back
 * one document at a time.
 */
function appendClientAudit(root, entry, account) {
  if (!entry || typeof entry !== 'object') return fail('That audit entry is missing.');

  var action = String(entry.action || '');
  if (!AUDIT_ACTION_SHAPE.test(action)) return fail('That is not an audit action.');
  if (SERVER_AUDIT_ACTIONS[action] === true) {
    return fail('That kind of entry is recorded by this proxy, not by the app.');
  }

  var known = Object.prototype.hasOwnProperty.call(CLIENT_AUDIT_ACTIONS, action);
  return appendAudit(root, {
    action: action,
    summary: clampText(entry.summary, 500),
    target: entry.target ? clampText(entry.target, 200) : null,
    reason: entry.reason ? clampText(entry.reason, 500) : null,
    detail: smallDetail(entry.detail),
    severe: known ? CLIENT_AUDIT_ACTIONS[action] : false,
    unrecognised: known ? false : true
  }, account);
}

/** Text as the log will hold it: a string, and not an unbounded one. */
function clampText(value, max) {
  var text = String(value === null || value === undefined ? '' : value);
  return text.length > max ? text.slice(0, max) + '\u2026' : text;
}

/**
 * A detail object small enough to keep, or a note that there was one.
 *
 * Dropped rather than truncated, because half a JSON object in a log field
 * reads as data and is not. The replacement says why the field is empty, which
 * is the thing somebody reading the row needs to know.
 */
function smallDetail(detail) {
  if (!detail || typeof detail !== 'object') return null;
  try {
    var text = JSON.stringify(detail);
    if (!text) return null;
    if (text.length > 2000) return { omitted: 'the detail was too large to record' };
    return JSON.parse(text);
  } catch (err) {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * audit retention
 *
 * Decided with the user 14 Dec 2026: **24 months, pruned once a year at the
 * academic-year boundary.** Both halves of that matter, and for different
 * reasons.
 *
 * **Why 24 months.** It is how long someone is an instructor here, and how long
 * cadre are actively teaching. So the log covers the whole of a current staff
 * member's time at the detachment — which is the question the log is actually
 * read to answer, since every severe row names a person and the point of
 * keeping it is being able to go back over what that person did. A shorter
 * window starts losing the beginning of a tenure that has not ended.
 *
 * **Why the number is a floor and not an average.** An annual prune cutting at
 * "two academic years" would leave exactly 12 months on the day it ran, so for
 * most of the year the log would hold less than a tenure. The cut therefore
 * goes back one further: the July on or before 24 months ago. Retention is
 * 24 months at its thinnest, ~36 at its fullest, and never under 24.
 *
 * **Why the boundary is July and not the day the prune runs.** A rolling
 * month-exact cut falls mid-year and takes the previous summer's rollover and
 * end-of-year role grants with it — the period an inspection asks about. The
 * academic year is also the only retention rule a staff member can picture;
 * nobody can picture a rolling 24-month window. `currentSchoolYear` in
 * js/config.js starts the year on 1 July, and this matches it.
 *
 * **What pruning is not: the fix for a slow audit read.** Stage 2c made
 * `readAudit` flat in the number of months — the same two round trips for three
 * months or twenty-four — so an unread old month now costs one entry in a map
 * and nothing else. The read cost is entries inside the window the client asks
 * for, at ~67 ms each, and that lever is `loadAudit(12)` / `loadAudit(24)` in
 * js/views/admin.js, which ships freely with a cache bump. Pruning is a records
 * decision. If it ever gets described as a performance fix, the performance
 * problem will go unfixed.
 * ------------------------------------------------------------------ */

/** The retention floor, in months. Below this the log stops covering a tenure. */
var MIN_RETENTION_MONTHS = 12;
var DEFAULT_RETENTION_MONTHS = 24;
var MAX_RETENTION_MONTHS = 120;

/**
 * Months trashed in one call.
 *
 * A bound on the call, not a policy: a detachment arriving at this after years
 * with no pruning should not discover the ceiling by timing out halfway
 * through. What is left over is reported, and running it again finishes the
 * job.
 */
var MAX_PRUNED_MONTHS = 36;

/** A month folder, exactly as `appendAudit` names them. */
var AUDIT_MONTH_SHAPE = /^\d{4}-(0[1-9]|1[0-2])$/;

/**
 * A Script Property as a number, with a default and hard bounds.
 *
 * Bounded rather than trusted, because a property is typed by hand into a
 * console by somebody who may be reading a different version of the setup
 * guide. Out of range is treated as not set: a detachment that types `0` into
 * `NOTIFY_LIMIT` gets the default, not a proxy that notifies nobody and says
 * nothing.
 */
/**
 * How long to wait for the script lock, in milliseconds. `LOCK_SECONDS` sets it.
 *
 * A property because the failure it governs is the one a detachment actually
 * meets: `submit` holds this lock for its whole write, so on a drill night the
 * cadet at the back of the queue is the one who sees "The server is busy".
 * Whether twenty seconds is enough depends on how slow that detachment's Drive
 * is on that evening, which is not knowable from here — and the alternative to
 * a property is telling them to paste a new proxy.
 */
function lockWaitMs() {
  return config().lockSeconds * 1000;
}

function boundedNumber(raw, fallback, min, max) {
  var value = Math.floor(Number(raw));
  if (!isFinite(value) || value < min || value > max) return fallback;
  return value;
}

function retentionMonths(raw) {
  var months = Math.floor(Number(raw));
  if (!isFinite(months) || months <= 0) return DEFAULT_RETENTION_MONTHS;
  if (months < MIN_RETENTION_MONTHS) return MIN_RETENTION_MONTHS;
  if (months > MAX_RETENTION_MONTHS) return MAX_RETENTION_MONTHS;
  return months;
}

/**
 * The oldest month to keep, as a `yyyy-MM` key. Everything before it goes.
 *
 * Integer arithmetic on a month counter rather than `setMonth` on a Date, for
 * the reason spelled out on `auditMonthKeys`: stepping a Date back by months
 * repeats a month and drops one whenever a shorter month cannot hold the day,
 * and here that error would delete a month it was asked to keep.
 *
 * UTC, because `appendAudit` files under `at.slice(0, 7)` of an ISO timestamp.
 * `currentSchoolYear` in js/config.js is local time, so the two disagree for a
 * few hours around 1 July. That is harmless in this direction — the cut is a
 * whole year away from anything a staff screen is reasoning about — and the
 * alternative is a proxy whose idea of a month differs from the folder names it
 * is reading.
 *
 * `from` exists only so this is testable on a fixed date, the same way
 * `auditMonthKeys` takes one.
 */
function auditCutMonth(months, from) {
  var now = from || new Date();
  var counter = now.getUTCFullYear() * 12 + now.getUTCMonth() - months;
  var year = Math.floor(counter / 12);
  var month = counter - year * 12;
  // Round down to the academic-year boundary. July is month 6.
  if (month < 6) year -= 1;
  return year + '-07';
}

/**
 * Trashes audit months outside the retention window. Administrators only.
 *
 * **Trashed, not deleted.** Drive keeps a trashed folder for 30 days, so a
 * prune run against the wrong retention figure is recoverable by the one person
 * who holds the account. Permanent deletion is not something this script should
 * be able to do at all.
 *
 * **The entry is written after the trashing, not before.** If the write fails,
 * the log is missing a row describing a prune that happened — bad. If the order
 * were reversed and the trashing failed, the log would hold a row describing a
 * prune that did not — worse, and the thing `SERVER_AUDIT_ACTIONS` exists to
 * prevent a client doing deliberately. So the entry names the months that were
 * really trashed, counted after the fact.
 *
 * **No lock.** Nothing here touches a shared document: the current month is
 * never inside the window, so a concurrent `appendAudit` cannot collide with
 * it, and two administrators pruning at once trash the same folders
 * idempotently. Taking submit's lock to delete year-old records would be a cost
 * with no guarantee attached.
 */
function pruneAudit(root, account, preview) {
  var cfg = config();
  var cut = auditCutMonth(cfg.auditRetentionMonths);
  var home = findFolder(root, ['audit']);
  if (!home) return json({ ok: true, before: cut, months: [], remaining: 0 });

  var doomed = [];
  var children = home.getFolders();
  while (children.hasNext()) {
    var child = children.next();
    var name = child.getName();
    // Anything not shaped like a month is left alone. A folder in here that
    // this script did not create is somebody else's, and a prune is not the
    // place to find out what it was.
    if (!AUDIT_MONTH_SHAPE.test(name)) continue;
    if (name >= cut) continue;
    doomed.push(child);
  }
  doomed.sort(function (a, b) { return a.getName() < b.getName() ? -1 : 1; });

  var names = [];
  for (var i = 0; i < doomed.length; i++) names.push(doomed[i].getName());

  // The same answer without the consequences, so a screen can say what a prune
  // would take before anybody presses it. Deliberately counts months and not
  // entries: counting entries means listing every folder it is about to
  // delete, which is the one read nobody needs.
  if (preview) {
    return json({
      ok: true, preview: true, before: cut, months: names,
      retentionMonths: cfg.auditRetentionMonths
    });
  }

  var pruned = [];
  for (var p = 0; p < doomed.length && pruned.length < MAX_PRUNED_MONTHS; p++) {
    doomed[p].setTrashed(true);
    pruned.push(doomed[p].getName());
  }

  // Nothing to do is the normal outcome, eleven years out of twelve. It must
  // not leave a row: an audit log that records every time somebody looked at
  // the audit log buries the rows that matter.
  if (!pruned.length) return json({ ok: true, before: cut, months: [], remaining: 0 });

  appendAudit(root, {
    action: 'audit.pruned',
    summary: 'Removed ' + pruned.length + ' month' + (pruned.length === 1 ? '' : 's')
      + ' of audit history, everything before ' + cut,
    target: null,
    detail: { before: cut, months: pruned, retentionMonths: cfg.auditRetentionMonths },
    severe: true
  }, account);

  return json({
    ok: true, before: cut, months: pruned,
    remaining: doomed.length - pruned.length
  });
}

/* ------------------------------------------------------------------ *
 * cadre reads
 *
 * Every one of these returns records the caller was already entitled to read
 * from Drive directly. Moving them here changes who holds the Drive permission,
 * not who may see what — that comes later, when the cadre and commander spaces
 * arrive and these functions start filtering by folder.
 * ------------------------------------------------------------------ */

var DRIVE_API = 'https://www.googleapis.com/drive/v3/';

/**
 * Appended to every Drive REST call.
 *
 * DriveApp resolves Shared Drives on its own; the REST API does not unless
 * asked, and an unasked listing of a Shared Drive folder comes back **empty
 * rather than failing**. Det 752 runs in a personal My Drive inside a
 * Workspace, so this changes nothing for them — E13 of the fidelity pass
 * confirmed identical results with and without, against real Drive — but a
 * detachment that puts its folder in a Shared Drive would see every staff
 * screen silently show nothing at all.
 *
 * Free insurance against the one failure mode that converting the enumeration
 * from DriveApp to REST actually introduced.
 */
var DRIVE_SCOPE_FLAGS = '&supportsAllDrives=true&includeItemsFromAllDrives=true';


/**
 * Lists the JSON records in a folder, by id, through Drive REST.
 *
 * One request per thousand children rather than one Apps Script call per file.
 * `pageSize` is capped at 1000 by the API — measured, not assumed: 2000 is a
 * 400 naming the range.
 */
function listRecordIds_(folderId) {
  var token = ScriptApp.getOAuthToken();
  var out = [];
  var page = '';
  var guard = 0;
  do {
    var url = DRIVE_API + 'files?q='
      + encodeURIComponent("'" + folderId + "' in parents and trashed=false")
      + '&pageSize=1000&fields=' + encodeURIComponent('files(id,name),nextPageToken')
      + DRIVE_SCOPE_FLAGS
      + (page ? '&pageToken=' + encodeURIComponent(page) : '');
    var res = UrlFetchApp.fetch(url, {
      headers: { Authorization: 'Bearer ' + token },
      muteHttpExceptions: true
    });
    if (res.getResponseCode() !== 200) {
      throw new Error('Drive list failed (' + res.getResponseCode() + ')');
    }
    var body = JSON.parse(res.getContentText());
    var rows = body.files || [];
    for (var i = 0; i < rows.length; i++) {
      var name = rows[i].name;
      // Files beginning with an underscore are caches the app rebuilds for
      // itself; sending them would only invite the client to trust them.
      if (name.indexOf('_') === 0 || name.slice(-5) !== '.json') continue;
      out.push(rows[i]);
    }
    page = body.nextPageToken || '';
  } while (page && guard++ < 50);
  return out;
}

/**
 * Fetches record bodies concurrently, with one retry for rate limiting.
 *
 * **The retry accepts 429 AND 403-with-reason on purpose.** Rate limiting never
 * triggered against real Drive, even at 107 concurrent requests, so which shape
 * it arrives in is the one thing the fidelity pass could not settle. Handling
 * only one of them would be indistinguishable from not retrying at all, and
 * would only show up under exactly the load nobody can reproduce.
 *
 * Returns bodies positionally; a slot that could not be read is null, because
 * one unreadable record must not take a whole listing down.
 */
function fetchRecordBodies_(items) {
  if (!items.length) return [];
  var token = ScriptApp.getOAuthToken();

  function requestsFor(list) {
    var reqs = [];
    for (var i = 0; i < list.length; i++) {
      reqs.push({
        url: DRIVE_API + 'files/' + list[i].id + '?alt=media' + DRIVE_SCOPE_FLAGS,
        headers: { Authorization: 'Bearer ' + token },
        // Without this UrlFetchApp throws on any non-2xx, and every line of
        // error handling below becomes unreachable. Measured, not assumed.
        muteHttpExceptions: true
      });
    }
    return reqs;
  }

  function isThrottled(res) {
    var code = res.getResponseCode();
    if (code === 429) return true;
    if (code !== 403) return false;
    try {
      var errs = JSON.parse(res.getContentText()).error.errors || [];
      for (var i = 0; i < errs.length; i++) {
        if (errs[i].reason === 'rateLimitExceeded'
          || errs[i].reason === 'userRateLimitExceeded') return true;
      }
    } catch (err) { /* not a JSON error body */ }
    return false;
  }

  var out = new Array(items.length);
  var responses = UrlFetchApp.fetchAll(requestsFor(items));

  var retryAt = [];
  for (var i = 0; i < responses.length; i++) {
    if (responses[i].getResponseCode() === 200) out[i] = responses[i].getContentText();
    else if (isThrottled(responses[i])) retryAt.push(i);
    else out[i] = null;
  }

  if (retryAt.length) {
    Utilities.sleep(1200);
    var again = [];
    for (var r = 0; r < retryAt.length; r++) again.push(items[retryAt[r]]);
    var second = UrlFetchApp.fetchAll(requestsFor(again));
    for (var k = 0; k < second.length; k++) {
      out[retryAt[k]] = second[k].getResponseCode() === 200 ? second[k].getContentText() : null;
    }
  }
  return out;
}

/**
 * Reads every JSON file in a folder, skipping the roll-up index files.
 *
 * **The single chokepoint for every expensive read in this file** — requests,
 * forms, responses, receipts, audit and the overview counts all arrive here, so
 * this is the only place stage 2 had to change.
 *
 * Measured on staging, 28 Oct 2026, against 107 real documents: 468 ms per
 * sequential read against 67 ms per document through fetchAll, a 7.0x
 * improvement that takes `allResponses` from ~50 s against a 60 s timeout to
 * ~7 s of reads. The sequential figure independently reproduces the 49.1 s
 * measured client-side on 15 Oct, which is what makes the projection credible.
 *
 * **There is deliberately no fallback to the old sequential path.** A silent
 * fallback would mean a detachment running 1.4.0 at 1.3.1 speed with nothing
 * to say so — and the 1.2.0 withdrawal is already one unexplained degradation
 * too many. If this breaks it must break loudly: the rollback is a deployment
 * version revert, two clicks, exactly the bytes that were running.
 */
function readFolderDocs(root, segments) {
  var folder = findFolder(root, segments);
  if (!folder) return [];
  return readDocsInFolder(folder, segments.join('/'));
}

/**
 * How many folders go into one `files.list` query.
 *
 * Drive's `q` has a length limit and the exact ceiling is not published, so
 * this is deliberately conservative: twenty parents is roughly 700 characters
 * of query, well inside anything plausible, and a detachment with more
 * requests than that simply takes a second chunk. Chunking is not a fallback
 * path that might rot — a 25-request term exercises it every time.
 */
var PARENTS_PER_QUERY = 20;

/**
 * Reads many folders in one round trip each, instead of one round trip each.
 *
 * Stage 2b. Measured on staging 29 Oct: after stage 2c, `allResponses` spent
 * **88% of its 8.7 s** in per-request REST pairs — one list and one fetchAll
 * for every request folder, at about 1.28 s a folder. Six requests, six pairs.
 * The cost grew one pair per request, so a spring term heading for twenty
 * requests was heading for ~27 s.
 *
 * Drive answers a query naming several parents at once, and returns each file's
 * parent alongside it, so one list covers every folder and one `fetchAll`
 * covers every document. The result is flat in the number of folders rather
 * than linear: the same two round trips for six requests or sixty.
 *
 * Returns `{ folderId: [parsed, ...] }`. A folder with nothing in it is absent
 * rather than empty, which callers must tolerate.
 */
function readDocsInFolders_(folderIds) {
  var out = {};
  if (!folderIds || !folderIds.length) return out;

  var token = ScriptApp.getOAuthToken();
  var wanted = [];

  for (var start = 0; start < folderIds.length; start += PARENTS_PER_QUERY) {
    var chunk = folderIds.slice(start, start + PARENTS_PER_QUERY);
    var clauses = [];
    for (var c = 0; c < chunk.length; c++) clauses.push("'" + chunk[c] + "' in parents");

    var page = '';
    var guard = 0;
    do {
      var url = DRIVE_API + 'files?q='
        + encodeURIComponent('(' + clauses.join(' or ') + ') and trashed=false')
        + '&pageSize=1000&fields='
        + encodeURIComponent('files(id,name,parents),nextPageToken')
        + DRIVE_SCOPE_FLAGS
        + (page ? '&pageToken=' + encodeURIComponent(page) : '');
      var res = UrlFetchApp.fetch(url, {
        headers: { Authorization: 'Bearer ' + token },
        muteHttpExceptions: true
      });
      if (res.getResponseCode() !== 200) {
        throw new Error('Drive list failed (' + res.getResponseCode() + ')');
      }
      var body = JSON.parse(res.getContentText());
      var rows = body.files || [];
      for (var i = 0; i < rows.length; i++) {
        var name = rows[i].name;
        if (name.indexOf('_') === 0 || name.slice(-5) !== '.json') continue;
        var owner = (rows[i].parents && rows[i].parents[0]) || '';
        if (!owner) continue;
        wanted.push({ id: rows[i].id, name: name, parent: owner });
      }
      page = body.nextPageToken || '';
    } while (page && guard++ < 50);
  }

  if (!wanted.length) return out;

  var bodies = fetchRecordBodies_(wanted);
  for (var b = 0; b < bodies.length; b++) {
    if (bodies[b] === null) {
      console.warn('unreadable: ' + wanted[b].name);
      continue;
    }
    try {
      var parsed = JSON.parse(bodies[b]);
      if (!out[wanted[b].parent]) out[wanted[b].parent] = [];
      out[wanted[b].parent].push(parsed);
    } catch (err) {
      console.warn('unreadable: ' + wanted[b].name);
    }
  }
  return out;
}

/**
 * The same read, for a caller that already holds the folder.
 *
 * `readFolderDocs` resolves a path from the root with one DriveApp lookup per
 * segment, every time it is called. Profiling on 29 Oct found that re-walking
 * was **43% of allResponses** — more than the batched document reads it was
 * fetching — because `readAllResponses` iterates folder objects and then threw
 * them away to pass a path instead.
 *
 * `label` is for the unreadable-record warning only. It is never a lookup.
 */
function readDocsInFolder(folder, label) {
  var out = [];
  if (!folder) return out;

  var items = listRecordIds_(folder.getId());
  var bodies = fetchRecordBodies_(items);
  for (var i = 0; i < bodies.length; i++) {
    if (bodies[i] === null) {
      console.warn('unreadable: ' + label + '/' + items[i].name);
      continue;
    }
    try {
      out.push(JSON.parse(bodies[i]));
    } catch (err) {
      // One unreadable record must not take the whole listing down.
      console.warn('unreadable: ' + label + '/' + items[i].name);
    }
  }
  return out;
}

/**
 * Forms and requests, from the spaces this account may see.
 *
 * A request in a space this account cannot reach is not filtered out of a
 * larger result — it is never read at all. There is nothing here for a client
 * to sift through, because the folder was never opened.
 */
function readCatalog(root, account) {
  var spaces = spacesFor(account);
  var requests = [];
  var forms = [];
  for (var i = 0; i < spaces.length; i++) {
    var rows = readFolderDocs(root, spacePath(spaces[i], 'requests'));
    for (var j = 0; j < rows.length; j++) {
      rows[j].space = spaces[i];
      requests.push(rows[j]);
    }
    // Forms are read per space too. A form in a space this account cannot
    // reach is not filtered out of a larger list — its folder is never opened.
    var formRows = readFolderDocs(root, spacePath(spaces[i], 'forms'));
    for (var k = 0; k < formRows.length; k++) {
      formRows[k].space = spaces[i];
      forms.push(formRows[k]);
    }
  }
  return { forms: forms, requests: requests };
}

/**
 * Responses for one request, if this account may reach the space it lives in.
 *
 * The space comes from the request record, so a caller naming a request it
 * cannot see gets nothing rather than a redirect to somewhere it can.
 */
function readResponses(root, account, requestId) {
  var located = locateRequest(root, requestId);
  if (!located || !mayReach(account, located.space)) return null;
  return {
    responses: readFolderDocs(root, spacePath(located.space, 'responses', requestId)),
    receipts: publicReceipts(readFolderDocs(root, spacePath(located.space, 'receipts', requestId)))
  };
}

/**
 * Receipts as a caller may see them: who submitted, and nothing else.
 *
 * **This projection is the whole of the fix, and it covers records already
 * written.** Dropping `submittedAt` from new receipts does nothing for the ones
 * Det 752 and staging have already stored, which still carry the exact
 * timestamp; stripping the field on the way out closes both at once. The new
 * `responseId` is stripped here for the same reason — it is a deliberate link
 * for `identifyRespondent` to follow, not a field to hand to every instructor.
 *
 * The client needs `username` and nothing more: `js/views/analysis.js` builds
 * Completion from `receipts.map((r) => r.username)`, `hasReceipt` matches on
 * the filename, and no server path reads a receipt body at all. `requestId` is
 * kept only because the caller passed it in and its absence would be a shape
 * change for no gain.
 */
function publicReceipts(rows) {
  var out = [];
  for (var i = 0; i < rows.length; i++) {
    var row = rows[i];
    if (!row || typeof row !== 'object') continue;
    // **Every row survives, including one with no username.** `removeAccount`
    // replaces a deleted person's receipt with `username: null` precisely so
    // the completion counts still add up — dropping those here would quietly
    // reduce "responses received" on any request a departed cadet answered.
    out.push({ username: row.username || null, requestId: row.requestId || null });
  }
  return out;
}

function mayReach(account, space) {
  return spacesFor(account).indexOf(space) !== -1;
}

/* ------------------------------------------------------------------ *
 * identifying the author of an anonymous response
 *
 * **This capability is intentional and is kept on purpose.** It exists so that
 * a respondent can be identified when identification is legally required, in
 * support of a legitimate law-enforcement investigation. It is not a bug and it
 * is not to be removed. What changed on 14 Dec 2026 is only *how* it is
 * reached.
 *
 * **Before: ambient, exact, and invisible.** A receipt carried the identical
 * millisecond timestamp as the response it belonged to, and `readResponses`
 * returns responses and receipts together to any account with reach to the
 * space — instructor and up. Pairing every anonymous response in a request with
 * its author was an equality join on a unique key, available from a screen
 * staff are authorised to open, requiring no Drive access, no privileged role
 * and no tooling beyond a browser's own inspector, and leaving no record that
 * anybody had done it.
 *
 * **After: deliberate, narrow, and attributable.** The link is stored once as
 * `responseId` on the receipt, stripped on the way out by `publicReceipts`, and
 * followed only here — by a commander or an administrator, with a written
 * reason, against one named response at a time, and with a severe audit row
 * written before the answer is returned.
 *
 * **The audit row does not name the respondent.** It records that an
 * identification happened, who did it, which response, and why. Naming the
 * person in the log would put the answer permanently in front of everybody who
 * can read the log — which is every commander and administrator, for as long as
 * retention keeps it — and that is a wider disclosure than the act being
 * recorded. The answer goes to the caller and nowhere else.
 * ------------------------------------------------------------------ */

/**
 * Long enough that "because" is not a reason.
 *
 * Not a validation rule so much as a speed bump: the field exists to make
 * somebody state a purpose they are willing to have read back to them. A
 * length check cannot test sincerity, and does not pretend to.
 */
var MIN_IDENTIFY_REASON = 12;

function identifyRespondent(root, account, body) {
  var responseId = String(body.responseId || '');
  var requestId = String(body.requestId || '');
  if (!ID_PATTERN.test(responseId)) return fail('That response id is not valid.');
  if (!ID_PATTERN.test(requestId)) return fail('That feedback request id is not valid.');

  var reason = clampText(body.reason, 500).trim();
  if (reason.length < MIN_IDENTIFY_REASON) {
    return fail('Identifying the author of anonymous feedback needs a written reason. '
      + 'Say why it is being done and who asked for it — the reason is recorded.');
  }

  var located = locateRequest(root, requestId);
  // Same wording as a missing request, and on purpose: an account without reach
  // to a space learns nothing about what is in it, including whether the id it
  // guessed exists.
  if (!located || !mayReach(account, located.space)) {
    return fail('That feedback request no longer exists.');
  }

  var responses = readFolderDocs(root, spacePath(located.space, 'responses', requestId));
  var response = null;
  for (var i = 0; i < responses.length; i++) {
    if (responses[i] && responses[i].id === responseId) response = responses[i];
  }
  if (!response) return fail('That response is not part of that feedback request.');

  // A named response carries its author already, so answering costs no
  // disclosure and leaves no row. Recording an identification that revealed
  // nothing would put noise in the one log that must stay scannable.
  if (response.anonymous === false && response.respondent) {
    return json({
      ok: true, method: 'named',
      username: response.respondent.username || null,
      name: response.respondent.name || null
    });
  }

  var receipts = readFolderDocs(root, spacePath(located.space, 'receipts', requestId));
  var method = 'link';
  var matches = [];
  for (var r = 0; r < receipts.length; r++) {
    if (receipts[r] && receipts[r].responseId === responseId) matches.push(receipts[r]);
  }

  if (!matches.length) {
    // Receipts written before 1.5.0 carry no link — only the identical
    // timestamp, which is the correlation this action replaces. Historical
    // records are precisely why the fallback has to exist: Det 752's entire
    // existing history is in that shape, and a capability that only works for
    // feedback submitted after today would not serve the purpose it is kept
    // for.
    method = 'timestamp';
    for (var t = 0; t < receipts.length; t++) {
      if (receipts[t] && receipts[t].submittedAt
          && receipts[t].submittedAt === response.submittedAt) {
        matches.push(receipts[t]);
      }
    }
  }

  if (!matches.length) {
    return fail('There is no submission receipt for that response, so its author cannot be '
      + 'established. A response submitted before receipts were kept, or one whose receipt '
      + 'was removed with the account, cannot be traced from here.');
  }
  if (matches.length > 1) {
    // Two submissions inside the same millisecond. Vanishingly unlikely and
    // deliberately refused rather than guessed: naming one of two people is
    // worse than naming neither.
    return fail('More than one submission matches that response, so the author cannot be '
      + 'established with certainty.');
  }

  var username = String(matches[0].username || '');
  var name = null;
  var users = readRoster(root);
  for (var u = 0; u < users.length; u++) {
    if (String(users[u].username || '') === username) name = users[u].name || null;
  }

  // **Written before the answer is returned, and not wrapped.** If the log
  // cannot be written the disclosure does not happen — the opposite order from
  // `pruneAudit`, where the deletion has already occurred by the time the row
  // is written and a missing row is the lesser of the two wrongs. Here nothing
  // has happened yet, so an unrecordable identification is one that must not
  // take place.
  appendAudit(root, {
    action: 'response.identified',
    summary: 'Identified the author of one anonymous response',
    target: responseId,
    reason: reason,
    detail: { requestId: requestId, space: located.space, method: method },
    severe: true
  }, account);

  return json({ ok: true, method: method, username: username, name: name });
}

/**
 * Whether this account authors on cadre's behalf.
 *
 * `cadre` through `ROLE_IMPLIES`, so a commander satisfies it and an instructor
 * does not. **`admin` deliberately does not either** — `SPACE_ACCESS` gives an
 * administrator only the shared space, so they are a database role rather than
 * a senior one, and nothing about holding it should let them rewrite a cadre
 * member's work.
 */
function authorsAsCadre(account) {
  return hasAnyRole(account, ['cadre']);
}

/**
 * Refuses an instructor changing something cadre created.
 *
 * `SPACE_ACCESS` already keeps instructors out of the cadre space entirely, and
 * that covers most of this. What it cannot express is the other case: cadre
 * filing into the **shared** space on purpose, because every instructor should
 * *see* it, while none of them should be able to change it. Space conflates
 * visibility with the right to modify, so this is the one rule that has to be
 * separate from reach.
 *
 * Instructors editing each other's work is left alone on purpose. They work as
 * a team against shared objectives and hand things off, so creator-level
 * ownership between them would be friction with nothing behind it. The line is
 * the oversight relationship, not authorship.
 *
 * **Returns a refusal or null**, so a caller reads as
 * `var refusal = refuseCadreOwned(...); if (refusal) return refusal;`
 *
 * Tested with `=== true` rather than for truthiness: a record written before
 * this existed has no such field, and absence has to mean "not cadre's" —
 * there is no way to recover who authored an old record, since forms carry no
 * creator at all. A cadre member re-saving one stamps it, so the gap closes by
 * use rather than by a migration.
 */
function refuseCadreOwned(record, account) {
  if (!record || record.cadreOwned !== true) return null;
  if (authorsAsCadre(account)) return null;
  return fail('This was created by cadre, so instructors can read it but not change it. '
    + 'Ask a cadre member to make the change.');
}

/**
 * Finds a form across every space, returning it with the space it was in.
 *
 * Forms used to live in one flat `forms/` folder while requests were already
 * separated, which meant a commander-only request kept its *questions* in a
 * folder every instructor could read — and the questions are where the
 * sensitive wording lives. "Describe the complaint against Capt Reyes" is the
 * disclosure, not the response to it.
 */
function locateForm(root, formId) {
  var spaces = Object.keys(SPACE_FOLDERS);
  for (var i = 0; i < spaces.length; i++) {
    var doc = readJson(root, spacePath(spaces[i], 'forms'), formId + '.json');
    if (doc) return { form: doc, space: spaces[i] };
  }
  return null;
}

/** Finds a request across every space, returning it with the space it was in. */
function locateRequest(root, requestId) {
  var spaces = Object.keys(SPACE_FOLDERS);
  for (var i = 0; i < spaces.length; i++) {
    var doc = readJson(root, spacePath(spaces[i], 'requests'), requestId + '.json');
    if (doc) return { request: doc, space: spaces[i] };
  }
  return null;
}

/**
 * Every response across every request, for cross-form analysis.
 *
 * Deliberately the one call that can get large. A detachment with a term of
 * feedback is comfortably inside Apps Script's response limit, but this is the
 * first thing that will need paging if a detachment runs for years.
 */

/**
 * Lists the record names in many folders without reading any of them.
 *
 * The same OR-query `readDocsInFolders_` uses, stopping after the listing.
 * Names are cheap and bodies are not — about 67 ms per document against
 * roughly 500 ms for a whole listing — which is what lets `peopleSummary`
 * answer in a couple of round trips where `people` takes sixteen.
 *
 * Returns `{ folderId: [name, ...] }`, absent rather than empty for a folder
 * with nothing in it.
 *
 * Two callers want two different things from one query, so the query lives
 * here once: `countDocsInFolders_` wants the lengths, and `readSeenAccounts`
 * wants the names themselves, because there the name *is* the record.
 */
function listNamesInFolders_(folderIds) {
  var out = {};
  if (!folderIds || !folderIds.length) return out;
  var token = ScriptApp.getOAuthToken();

  for (var start = 0; start < folderIds.length; start += PARENTS_PER_QUERY) {
    var chunk = folderIds.slice(start, start + PARENTS_PER_QUERY);
    var clauses = [];
    for (var c = 0; c < chunk.length; c++) clauses.push("'" + chunk[c] + "' in parents");

    var page = '';
    var guard = 0;
    do {
      var url = DRIVE_API + 'files?q='
        + encodeURIComponent('(' + clauses.join(' or ') + ') and trashed=false')
        + '&pageSize=1000&fields='
        + encodeURIComponent('files(name,parents),nextPageToken')
        + DRIVE_SCOPE_FLAGS
        + (page ? '&pageToken=' + encodeURIComponent(page) : '');
      var res = UrlFetchApp.fetch(url, {
        headers: { Authorization: 'Bearer ' + token },
        muteHttpExceptions: true
      });
      if (res.getResponseCode() !== 200) {
        throw new Error('Drive listing failed (' + res.getResponseCode() + ')');
      }
      var body = JSON.parse(res.getContentText());
      var rows = body.files || [];
      for (var i = 0; i < rows.length; i++) {
        var name = rows[i].name;
        if (name.indexOf('_') === 0 || name.slice(-5) !== '.json') continue;
        var owner = (rows[i].parents && rows[i].parents[0]) || '';
        if (!owner) continue;
        if (!out[owner]) out[owner] = [];
        out[owner].push(name);
      }
      page = body.nextPageToken || '';
    } while (page && guard++ < 50);
  }
  return out;
}

/** The same listing, as counts. Returns `{ folderId: n }`. */
function countDocsInFolders_(folderIds) {
  var names = listNamesInFolders_(folderIds);
  var out = {};
  var keys = Object.keys(names);
  for (var i = 0; i < keys.length; i++) out[keys[i]] = names[keys[i]].length;
  return out;
}

/**
 * The By-instructor landing: who is in scope, and how much there is of each.
 *
 * **Inert in 1.4.0.** No client calls it until stage 5 ships in the client
 * release. It is here early so the server can go first on the day: a 1.4
 * client reaching a 1.3.1 server would get "That action is not implemented",
 * and the window between the paste and the client rollout is measured in days.
 *
 * It answers the question `people` answers, at a fraction of the cost, by not
 * reading a single response. Opening the screen becomes two or three round
 * trips; the full read happens when somebody picks an instructor.
 *
 * **Built by whitelist, never by deletion.** Every field below is named. A
 * roster record carries an email and whatever an administrator typed into it,
 * and a summary that spread the record and removed a few keys would leak the
 * next field somebody adds. Compare `readRoster`, which returns records whole
 * to screens that are entitled to them.
 */
function readPeopleSummary(root, account, wanted) {
  var tier = peopleTierFor(account);
  var spaces = spacesFor(account);

  // Narrowed to the panel that asked, because a count cannot be narrowed
  // afterwards the way a list can: `people` returns records the client filters
  // by space, and this returns totals, which are already summed by the time
  // they arrive. A cadre panel showing detachment counts would be quietly
  // wrong rather than visibly wrong.
  //
  // **Intersected, never trusted.** The client names which of its spaces it
  // wants; anything outside what this account may see is dropped. An empty or
  // absent list means all of them, which is what the deployed 1.4.0 did before
  // this parameter existed.
  if (wanted && wanted.length) {
    var allowed = [];
    for (var w = 0; w < wanted.length; w++) {
      for (var a = 0; a < spaces.length; a++) {
        if (spaces[a] === wanted[w]) allowed.push(spaces[a]);
      }
    }
    spaces = allowed;
  }

  var roster = readRoster(root);

  var subjects = {};
  var folderIds = [];
  var folderOwner = {};

  for (var s = 0; s < spaces.length; s++) {
    var rows = readFolderDocs(root, spacePath(spaces[s], 'requests'));
    var receiptsHome = findFolder(root, spacePath(spaces[s], 'responses'));
    var byRequest = {};
    if (receiptsHome) {
      var all = receiptsHome.getFolders();
      while (all.hasNext()) {
        var child = all.next();
        byRequest[child.getName()] = child.getId();
      }
    }
    for (var i = 0; i < rows.length; i++) {
      if (!requestInPeopleScope(root, rows[i], account, tier, roster)) continue;
      var who = String(subjectOfRequest(rows[i]) || '').toLowerCase();
      if (!who) continue;
      if (!subjects[who]) subjects[who] = { requests: 0, responses: 0 };
      subjects[who].requests += 1;
      var fid = byRequest[rows[i].id];
      if (fid) {
        folderIds.push(fid);
        folderOwner[fid] = who;
      }
    }
  }

  var counts = countDocsInFolders_(folderIds);
  for (var f = 0; f < folderIds.length; f++) {
    var owner = folderOwner[folderIds[f]];
    subjects[owner].responses += counts[folderIds[f]] || 0;
  }

  // The staff this tier may see, named field by field.
  var staff = [];
  var me = String((account && account.username) || '').toLowerCase();
  for (var u = 0; u < roster.length; u++) {
    var user = roster[u];
    var name = String(user.username || '').toLowerCase();
    var held = user.roles || [];
    var isStaff = false;
    for (var h = 0; h < held.length; h++) if (held[h] !== 'student') isStaff = true;
    if (!isStaff) continue;
    if (tier !== 'all' && name !== me && !(tier === 'instructors' && isPlainInstructor(user))) continue;
    staff.push({
      username: user.username,
      name: user.name,
      roles: user.roles,
      requests: (subjects[name] && subjects[name].requests) || 0,
      responses: (subjects[name] && subjects[name].responses) || 0
    });
  }

  return { tier: tier, staff: staff };
}

/**
 * The By-instructor view: requests, their forms, their responses, and the staff
 * they are about — all narrowed to this account's people tier.
 *
 * **The narrowing happens here, before anything is returned.** A client-side
 * filter over `catalog` and `allResponses` would put every instructor's records
 * in every instructor's browser and hide them with a predicate, which is not a
 * boundary at all. Responses are gathered per surviving request rather than
 * read wholesale and filtered, so a request out of scope is never opened.
 *
 * `staff` is narrowed the same way, because the view lists people who have no
 * feedback yet — "nobody has asked about this instructor" is worth seeing, and
 * it must not become a way to enumerate people the tier excludes.
 */
function readPeople(root, account) {
  var tier = peopleTierFor(account);
  var spaces = spacesFor(account);
  var me = String((account && account.username) || '').toLowerCase();

  var requests = [];
  var forms = [];
  var responses = [];
  var formIds = {};

  // Once, at the top. Every scope decision below needs it and there is one
  // roster.
  var roster = readRoster(root);

  for (var s = 0; s < spaces.length; s++) {
    var rows = readFolderDocs(root, spacePath(spaces[s], 'requests'));
    // The parent of every per-request responses folder in this space. Resolved
    // once so each request below is a single lookup inside it rather than a
    // walk from the root.
    var responsesHome = findFolder(root, spacePath(spaces[s], 'responses'));
    // Two passes: decide which requests are in scope, then read all of their
    // responses together. The single-pass version looked up and read one
    // folder per request, which is the cost stage 2b exists to remove.
    var inScope = [];
    for (var i = 0; i < rows.length; i++) {
      if (!requestInPeopleScope(root, rows[i], account, tier, roster)) continue;
      rows[i].space = spaces[s];
      requests.push(rows[i]);
      formIds[rows[i].formId] = spaces[s];
      inScope.push(rows[i]);
    }

    if (responsesHome && inScope.length) {
      var folderIds = [];
      var subsByRequest = {};
      var all = responsesHome.getFolders();
      while (all.hasNext()) {
        var child = all.next();
        subsByRequest[child.getName()] = child.getId();
      }
      for (var q = 0; q < inScope.length; q++) {
        var fid = subsByRequest[inScope[q].id];
        if (fid) folderIds.push(fid);
      }

      var grouped = readDocsInFolders_(folderIds);
      for (var g = 0; g < folderIds.length; g++) {
        var found = grouped[folderIds[g]] || [];
        for (var r = 0; r < found.length; r++) {
          found[r].space = spaces[s];
          responses.push(found[r]);
        }
      }
    }
  }

  // Only the forms the surviving requests actually render with — but read a
  // space's forms folder once rather than one readJson per form.
  //
  // Each readJson was a path walk plus a lookup plus a download, about three
  // round trips, once per distinct form. That grew with the term exactly as
  // the responses did, and the profiler missed it because its fixture gave
  // every request the same form. Reading the folder fetches forms that are not
  // needed, which is the right trade: an unwanted document costs bytes inside
  // a batch, a wanted one costs a round trip of its own.
  var spacesWithForms = {};
  for (var fid in formIds) {
    if (!Object.prototype.hasOwnProperty.call(formIds, fid)) continue;
    spacesWithForms[formIds[fid]] = true;
  }
  for (var space in spacesWithForms) {
    if (!Object.prototype.hasOwnProperty.call(spacesWithForms, space)) continue;
    var available = readFolderDocs(root, spacePath(space, 'forms'));
    for (var a = 0; a < available.length; a++) {
      var candidate = available[a];
      if (formIds[candidate.id] !== space) continue;
      candidate.space = space;
      forms.push(candidate);
    }
  }

  var users = roster;
  var staff = [];
  for (var u = 0; u < users.length; u++) {
    var user = users[u];
    var name = String(user.username || '').toLowerCase();
    var isStaff = false;
    var held = user.roles || [];
    for (var h = 0; h < held.length; h++) {
      if (held[h] !== 'student') isStaff = true;
    }
    if (!isStaff) continue;
    if (tier === 'all' || name === me
        || (tier === 'instructors' && isPlainInstructor(user))) {
      staff.push(user);
    }
  }

  return { requests: requests, forms: forms, responses: responses, staff: staff, tier: tier };
}

function readAllResponses(root, account) {
  var spaces = spacesFor(account);
  var out = [];
  for (var s = 0; s < spaces.length; s++) {
    var parent = findFolder(root, spacePath(spaces[s], 'responses'));
    if (!parent) continue;
    // Collect the folders first, then read them all in one pass. Reading them
    // as they are enumerated cost one list and one fetchAll each — 88% of this
    // function's time, and growing with every request a term adds.
    var ids = [];
    var subs = parent.getFolders();
    while (subs.hasNext()) ids.push(subs.next().getId());
    if (!ids.length) continue;

    var byFolder = readDocsInFolders_(ids);
    for (var f = 0; f < ids.length; f++) {
      var rows = byFolder[ids[f]] || [];
      for (var i = 0; i < rows.length; i++) {
        rows[i].space = spaces[s];
        out.push(rows[i]);
      }
    }
  }
  return out;
}

function readRoster(root) {
  var doc = readJson(root, ['users'], 'users.json');
  return (doc && doc.users) || [];
}

/**
 * Which accounts have ever been used, as a list of account ids.
 *
 * The store is one empty document per account — `activity/seen/<id>.json` —
 * and its *existence* is the entire fact. No date inside it, no count, nothing
 * worth opening. That shape is doing four things at once:
 *
 *   - **No contention.** One file per person, so there is no document two
 *     people can clobber and no lock is needed on the write. A `lastSeen`
 *     field on the shared `users.json` would put ~50 writes through
 *     `withRoster` during a join wave, and a cadet whose first ever sign-in
 *     waited 20 s for the roster lock would be told "the roster is busy" at
 *     the worst available moment.
 *   - **It never grows.** Bounded by roster size rather than by usage or by
 *     time: ~50 documents forever, and ~50 writes over the life of the
 *     detachment, because after the first sign-in the marker already exists.
 *     The month-foldered version considered first grew with every month of
 *     use, which is the shape that made the audit read slow.
 *   - **The read is one listing with no bodies.** The question is "who has
 *     never signed in", which is an absence across all of history — the one
 *     shape a time-ordered log is worst at answering. Here it is a `files.list`
 *     subtracted from the roster, and it costs the same in year three as in
 *     week one.
 *   - **There is no timing to correlate.** A dated store would be the first
 *     thing this app recorded about when a named cadet was present, beside
 *     response timestamps. Dateless, it says "this account has been used" and
 *     nothing else. The time axis the commander's question actually needs is
 *     already in the receipts.
 *
 * **The marker is named `<id>.json`, and that is a contract with the write.**
 * One listing implementation serves this and the document counts, and it
 * returns records only — `listNamesInFolders_` drops any name that does not end
 * in `.json`, the same way it drops `_counts.json`. So a write that created a
 * bare `activity/seen/usr_x` would be invisible here, every account would read
 * as never seen, and nothing would error. `tests/proxy/behaviour.test.mjs`
 * pins the convention for exactly that reason.
 */
function readSeenAccounts(root) {
  var folder = findFolder(root, ['activity', 'seen']);
  if (!folder) return [];
  var byFolder = listNamesInFolders_([folder.getId()]);
  var names = byFolder[folder.getId()] || [];
  var out = [];
  for (var i = 0; i < names.length; i++) {
    var id = String(names[i]).replace(/\.json$/, '');
    if (ID_PATTERN.test(id)) out.push(id);
  }
  return out;
}

/**
 * The account-usage answer, shaped so that nothing it omits is ambiguous.
 *
 * Three states have to be distinguishable by a client, and two of them look
 * identical if the only signal is a missing field — the mistake `scale.accounts`
 * and `build` both made:
 *
 *   - this server does not do this at all  ->  no `activity` key in the reply
 *   - it does, and you may not see it      ->  `{known: true, visible: false}`
 *   - it does, and here it is              ->  `{known: true, visible: true, seen: [...]}`
 *
 * **Cadre and above**, per the request behind it: the commander and the cadre
 * run onboarding, and a database administrator maintains the roster. An
 * instructor gets `visible: false` rather than silence, so the client can tell
 * "not for you" from "ask again after the paste". The roles overlap completely
 * at Det 752, so this only bites at a larger detachment.
 *
 * **Opt-in**, because `roster` is also a sign-in-shaped action. Asking for it
 * adds one round trip; not asking leaves the sign-in path exactly as cheap as
 * it was. It rides `roster` rather than becoming an action of its own so that
 * the screens which need both halves — the roster count and the Completion
 * split between "never signed in" and "signed in, did not respond" — get them
 * in one call instead of two.
 *
 * **It must never reach the diagnostics file or the anonymised export.** A
 * listing of `activity/seen/` is a list of account ids, which is exactly why
 * receipt listings are banned from that file. Checked when this was written:
 * `js/diagnostics.js` excludes the roster by construction and
 * `js/export-anon.js` touches responses only, so neither has a path in. Both
 * have tests that seed a value and search the serialised text for it; keep it
 * that way.
 */
function readActivity(root, account) {
  if (!hasAnyRole(account, ['cadre', 'commander', 'admin'])) {
    return { known: true, visible: false };
  }
  return { known: true, visible: true, seen: readSeenAccounts(root) };
}

/**
 * The months to look in, newest first, as `yyyy-MM` keys.
 *
 * Arithmetic on integers rather than on a Date, and that is the whole point.
 * The old walk was `cursor.setMonth(cursor.getMonth() - 1)` from today, which
 * **repeats a month and drops one** on any day a shorter month cannot hold: on
 * 31 March, stepping back a month lands on 31 February, which Date normalises
 * to 3 March — so the sequence reads March, March, February and January is
 * never visited. A repeated month is read twice and its entries appear twice,
 * which is exactly the ambiguity the 1.4.2 de-duplication was fixing, arriving
 * by a different route. The same pattern is in `recent()` in `js/audit.js`.
 *
 * Months are UTC, matching `appendAudit`, which files under `at.slice(0, 7)`
 * of an ISO timestamp.
 *
 * `from` exists only so this is testable. The bug above appears on three days
 * of the month and on none of the others, so a check that calls this with
 * today's date is a check that passes for 28 days and then does not — which is
 * the same as no check at all. `tests/proxy/behaviour.test.mjs` pins 31 March.
 */
function auditMonthKeys(months, from) {
  var now = from || new Date();
  var year = now.getUTCFullYear();
  var month = now.getUTCMonth();
  var keys = [];
  for (var i = 0; i < Math.min(months, 24); i++) {
    keys.push(year + '-' + (month < 9 ? '0' : '') + (month + 1));
    month -= 1;
    if (month < 0) { month = 11; year -= 1; }
  }
  return keys;
}

/**
 * Audit entries, newest month first, walking back from today.
 *
 * **Stage 2b and 2c together, 1.5.0.** The old version called
 * `readFolderDocs(root, ['audit', key])` once per month, and that resolves the
 * path from the root every time — two DriveApp lookups to re-find a folder the
 * loop had already found on its previous pass — and then spent its own listing
 * and its own batched read per month. So a three-month read was six round
 * trips and a 24-month CSV export was forty-eight, of which half were
 * re-walking `root → audit`.
 *
 * Det 752's 7 Dec 2026 diagnostics measured the cost from the outside: six
 * `audit` round trips of 16.1, 19.2, 19.9, 23.2, 25.1 and **39.0 s** — the
 * slowest round trip in the file, against a 60 s client timeout, for a *three*
 * month read. The Activity panel asks for twelve and the CSV export for
 * twenty-four.
 *
 * Now: one enumeration of `audit`'s children, which also answers which months
 * exist, then one `readDocsInFolders_` across all of them. Flat in the number
 * of months rather than linear — the same two round trips for three months or
 * twenty-four — and a detachment's empty months cost nothing at all instead of
 * a full lookup-and-list each.
 *
 * Order is preserved: months are visited newest first and a month's entries are
 * pushed together, exactly as before. Nothing here sorts within a month, and
 * nothing did before either — `js/views/admin.js` takes the first 60 rows as
 * they arrive and `recent()` sorts its own.
 */
function readAudit(root, months) {
  var home = findFolder(root, ['audit']);
  if (!home) return [];

  // One enumeration, serving two purposes: the folder ids to read, and the
  // answer to "which months exist", which is what lets an empty month cost
  // nothing rather than a lookup and a listing.
  var byMonth = {};
  var children = home.getFolders();
  while (children.hasNext()) {
    var child = children.next();
    byMonth[child.getName()] = child.getId();
  }

  var keys = auditMonthKeys(months);
  var wanted = [];
  for (var k = 0; k < keys.length; k++) {
    if (byMonth[keys[k]]) wanted.push(byMonth[keys[k]]);
  }
  if (!wanted.length) return [];

  var grouped = readDocsInFolders_(wanted);
  var out = [];
  for (var w = 0; w < wanted.length; w++) {
    var rows = grouped[wanted[w]] || [];
    for (var j = 0; j < rows.length; j++) out.push(rows[j]);
  }
  return out;
}

/**
 * Counts only — enough for a summary without shipping records.
 *
 * Counted across every space, because an overview that silently omits the
 * restricted spaces tells a commander their detachment is quieter than it is.
 *
 * **1.5.0 adds the four counts proxy mode never had**, and the reason they
 * matter is not the Home screen. `db.stats()` in `js/storage/index.js` has
 * always returned `responses`, `students`, `instructors` and `admins`; this
 * returned none of them, so every one came back `undefined` in proxy mode —
 * and because `JSON.stringify` drops an undefined value, a diagnostics file
 * from a detachment simply had no such field. The beta is counted as a testing
 * tier and the diagnostics file is that tier's assertion mechanism, so these
 * were a hole in the harness: on 23 Nov 2026, with a request open at Det 752,
 * two diagnostics files could not establish whether a single cadet had
 * responded, and inferring it from round-trip latency failed because Apps
 * Script variance (median 6.5 s, fastest 1.2 s, slowest 60.8 s) swamps the
 * document-count signal.
 *
 * **`responses` is counted, never read.** `countDocsInFolders_` lists names and
 * stops — about 500 ms for a whole listing against ~67 ms per document body —
 * so the count costs one listing per chunk of twenty folders no matter how much
 * feedback a term holds. That is the only reason this is affordable on a screen
 * every staff member loads.
 *
 * **The three population counts are of literal roles, not effective ones.**
 * `db.stats()` tests `roles.includes('instructor')`, and these match it
 * deliberately: the two modes must mean the same thing or a figure cannot be
 * compared across a backend change. It also makes the more useful count. Cadre
 * and commanders inherit instructor access through `effectiveRoles` without
 * holding the role, so an effective count would say how many accounts can read
 * feedback, while this says how many were explicitly marked as instructors —
 * which is the step a detachment has to perform by hand after an import, and
 * the one Det 752's install guide never told anybody to do.
 */
function readStats(root) {
  var spaces = Object.keys(SPACE_FOLDERS);

  // **Stages 2b and 2c, applied here too — and the measurement is why.**
  // Adding the response count cost `overview` 8 Apps Script calls and a round
  // trip, measured in the harness at staging's real shape, on the screen a
  // diagnostics file from 9 Dec 2026 shows being loaded nine times in five
  // minutes. That is not a price worth paying for a count, so the walk it was
  // added to got the treatment the rest of the file already had.
  //
  // What was wrong: `readFolderDocs` resolves its path from the root on every
  // call, so this re-resolved `root -> cadre` for requests, again for forms and
  // again for responses, and then spent its own listing *and* its own batched
  // read per folder. Six folders, twelve round trips. Now each space's home
  // folder is resolved once and its collections are addressed inside it, and
  // every requests and forms folder is read in one pass.
  //
  // The home path is derived from `spacePath` rather than from the space's name,
  // so a change to `SPACE_FOLDERS` flows through here instead of silently
  // disagreeing with it.
  var requestFolders = [];
  var formFolders = [];
  var responseFolders = [];

  for (var s = 0; s < spaces.length; s++) {
    var declared = spacePath(spaces[s], 'requests');
    var home = declared.length > 1 ? findFolder(root, declared.slice(0, -1)) : root;
    if (!home) continue;

    var requests = findFolder(home, ['requests']);
    if (requests) requestFolders.push(requests.getId());
    var formsHome = findFolder(home, ['forms']);
    if (formsHome) formFolders.push(formsHome.getId());

    // One folder per request that has ever been answered, gathered here and
    // counted in a single listing below rather than one listing per space.
    var answers = findFolder(home, ['responses']);
    if (answers) {
      var subs = answers.getFolders();
      while (subs.hasNext()) responseFolders.push(subs.next().getId());
    }
  }

  var docs = readDocsInFolders_(requestFolders.concat(formFolders));

  var total = 0;
  var open = 0;
  for (var r = 0; r < requestFolders.length; r++) {
    var rows = docs[requestFolders[r]] || [];
    for (var i = 0; i < rows.length; i++) {
      total++;
      // `alreadyOpen` rather than a fourth copy of the rule. Its own comment
      // claimed this function used it, and until now that was not true.
      if (alreadyOpen(rows[i].status)) open++;
    }
  }

  var forms = 0;
  for (var f = 0; f < formFolders.length; f++) {
    forms += (docs[formFolders[f]] || []).length;
  }

  var responses = 0;
  if (responseFolders.length) {
    var counts = countDocsInFolders_(responseFolders);
    for (var c = 0; c < responseFolders.length; c++) {
      responses += counts[responseFolders[c]] || 0;
    }
  }

  var roster = readRoster(root);
  var students = 0;
  var instructors = 0;
  var admins = 0;
  for (var u = 0; u < roster.length; u++) {
    var user = roster[u];
    if (user.active === false) continue;
    var held = user.roles || [];
    for (var h = 0; h < held.length; h++) {
      if (held[h] === 'student') students++;
      else if (held[h] === 'instructor') instructors++;
      else if (held[h] === 'admin') admins++;
    }
  }

  return {
    requests: total,
    openRequests: open,
    forms: forms,
    accounts: roster.length,
    responses: responses,
    students: students,
    instructors: instructors,
    admins: admins
  };
}

/* ------------------------------------------------------------------ *
 * roster and addressing
 * ------------------------------------------------------------------ */

function findByUsername(root, username) {
  var users = readRoster(root);
  for (var i = 0; i < users.length; i++) {
    if (String(users[i].username || '').toLowerCase() === username) return users[i];
  }
  return null;
}

function findAccount(root, email) {
  var doc = readJson(root, ['users'], 'users.json');
  var users = (doc && doc.users) || [];
  for (var i = 0; i < users.length; i++) {
    if (String(users[i].email || '').trim().toLowerCase() === email) return users[i];
  }
  return null;
}

/**
 * Mirrors the client's audience rule: a named list wins, otherwise the AS level.
 * Checked here as well as there, because the client is the thing being guarded
 * against.
 */
function isAddressedTo(request, account) {
  var named = request.assignedUsernames || [];
  if (named.length) return named.indexOf(account.username) !== -1;
  if (!request.asClass) return true;
  return String(request.asClass) === String(account.asClass || '');
}

function hasReceipt(root, space, requestId, username) {
  var folder = findFolder(root, spacePath(space, 'receipts', requestId));
  if (!folder) return false;
  return folder.getFilesByName(username + '.json').hasNext();
}

/**
 * Builds the stored record.
 *
 * The identity decision happens here rather than being taken from the client: an
 * anonymous form stores no respondent, full stop. A client that asked to be
 * attributed on an anonymous form would be ignored, and vice versa.
 */
function buildResponse(body, request, account) {
  var anonymous = request.anonymous !== false;
  var record = {
    schemaVersion: Number(body.schemaVersion) || 4,
    id: 'res_' + Utilities.getUuid().replace(/-/g, '').slice(0, 14),
    requestId: request.id,
    formId: request.formId || body.formId || null,
    anonymous: anonymous,
    asClass: request.asClass || account.asClass || '',
    schoolYear: request.schoolYear || '',
    semester: request.semester || '',
    answers: sanitizeAnswers(body.answers),
    respondent: anonymous ? null : {
      username: account.username,
      name: account.name,
      asClass: account.asClass || ''
    },
    submittedAt: new Date().toISOString(),
    viaProxy: true
  };

  // Stage 4's screening result, if this client screens. Assigned here rather
  // than named in the literal above, because the field has to be *absent* when
  // the client sent nothing — see sanitizeFlags.
  var flags = sanitizeFlags(body.flags);
  if (flags) record.flags = flags;

  return record;
}

/**
 * Keeps answers to flat scalars.
 *
 * Not form validation — the client does that, and duplicating the form engine
 * here would mean maintaining it twice. This only ensures nothing structural
 * gets stored that the reading code would choke on.
 */
function sanitizeAnswers(answers) {
  var clean = {};
  if (!answers || typeof answers !== 'object') return clean;
  var keys = Object.keys(answers);
  for (var i = 0; i < keys.length && i < 200; i++) {
    var key = keys[i];
    if (!ID_PATTERN.test(key)) continue;
    var value = answers[key];
    if (typeof value === 'number' && isFinite(value)) clean[key] = value;
    else if (typeof value === 'string') clean[key] = value.slice(0, 8000);
    else if (typeof value === 'boolean') clean[key] = value;
  }
  return clean;
}

/**
 * Accepts the submit-time screening result, and refuses to interpret it.
 *
 * Stage 4 screens a cadet's answers in their own browser at submit and sends
 * the categories it matched plus how many answers matched. Never the text,
 * never an excerpt, never a term. This stores that and nothing else.
 *
 * **Absence is a value here, which is why the caller assigns the field
 * conditionally.** A stored record with no `flags` means "written before
 * screening existed, screen the body the old way". A record carrying
 * `{v: 1, categories: [], answers: 0}` means "screened, and clean". If those
 * two were indistinguishable, lazy analysis would go blind on exactly the
 * historical data a disclosure is most likely to sit in, and there is no safe
 * backfill: screening server-side would mean the lexicon in this file, and
 * screening client-side would mean a write action letting one account set
 * flags on a response it does not own — which hands the subject of a complaint
 * the means to clear the flag that stops them deleting it.
 *
 * Returning null for "the client said nothing" rather than an empty object is
 * the whole mechanism. Leaving `flags: undefined` in the literal would produce
 * the same bytes today, because JSON.stringify drops undefined — and that
 * implicit drop is what hid `scale.accounts` in every proxy response for six
 * weeks and `build` for a day. It is not relied on again.
 *
 * **Category ids are pattern-checked, not checked against the lexicon.**
 * Carrying SAFETY_CATEGORIES here would mean maintaining it in two places,
 * which this file already refuses to do for form validation. An id the screens
 * do not recognise is stored and ignored; a client that invents one has
 * achieved nothing.
 *
 * **A cadet can forge this, and that is acceptable.** The only account that can
 * send flags for a piece of text is the one writing it, and a cadet who wants
 * their disclosure unread can simply not write it. The guarantee worth holding
 * is the other direction: nobody can set flags on somebody else's response,
 * because this runs only on the submit path and only from the author.
 */
function sanitizeFlags(flags) {
  if (!flags || typeof flags !== 'object') return null;

  var categories = [];
  var listed = flags.categories;
  var already = {};
  // The lexicon carries seven categories; the cap is headroom, not a limit
  // anybody should reach, and it is here because this is caller-supplied.
  if (listed && typeof listed.length === 'number') {
    for (var i = 0; i < listed.length && categories.length < 20; i++) {
      var id = String(listed[i] || '');
      if (!ID_PATTERN.test(id) || already[id]) continue;
      already[id] = true;
      categories.push(id);
    }
  }

  var answers = Math.floor(Number(flags.answers));
  if (!isFinite(answers) || answers < 0) answers = 0;

  return { v: 1, categories: categories, answers: Math.min(answers, 200) };
}

/* ------------------------------------------------------------------ *
 * Drive helpers
 *
 * Paths are always built from literal segment names plus pattern-checked ids.
 * No caller-supplied string ever reaches Drive as a path.
 * ------------------------------------------------------------------ */

function findFolder(root, segments) {
  var current = root;
  for (var i = 0; i < segments.length; i++) {
    var children = current.getFoldersByName(segments[i]);
    if (!children.hasNext()) return null;
    current = children.next();
  }
  return current;
}

function ensureFolder(root, segments) {
  var current = root;
  for (var i = 0; i < segments.length; i++) {
    var children = current.getFoldersByName(segments[i]);
    current = children.hasNext() ? children.next() : current.createFolder(segments[i]);
  }
  return current;
}

function readJson(root, segments, name) {
  var folder = findFolder(root, segments);
  if (!folder) return null;
  var files = folder.getFilesByName(name);
  if (!files.hasNext()) return null;
  try {
    return JSON.parse(files.next().getBlob().getDataAsString('UTF-8'));
  } catch (err) {
    return null;
  }
}

function writeJson(root, segments, name, value) {
  var folder = ensureFolder(root, segments);
  var blob = Utilities.newBlob(JSON.stringify(value, null, 2), 'application/json', name);
  var existing = folder.getFilesByName(name);
  if (existing.hasNext()) {
    existing.next().setContent(JSON.stringify(value, null, 2));
    return;
  }
  folder.createFile(blob);
}

/* ------------------------------------------------------------------ *
 * responses
 * ------------------------------------------------------------------ */

function json(payload) {
  return ContentService
    .createTextOutput(JSON.stringify(payload))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * A refusal.
 *
 * Always HTTP 200 with `ok: false`, because Apps Script turns a thrown error
 * into an HTML page the app cannot parse, and a cadet would see "something went
 * wrong" instead of the reason. The message is written to be read by a
 * nineteen-year-old on a phone, not by a developer.
 */
function fail(message) {
  return json({ ok: false, error: message });
}

/* ------------------------------------------------------------------ *
 * setup check
 * ------------------------------------------------------------------ */

/**
 * Optional, and worth the thirty seconds.
 *
 * Configuration is two entries under **Project Settings -> Script Properties**,
 * `FOLDER_ID` and `CLIENT_ID`. This function does not set them; the editor's own
 * UI does that, and it does it without anyone having to edit code, save the file,
 * find the function selector, or remember to clear values out afterwards.
 *
 * This replaced a `setUp()` that took the values as literals and stored them.
 * That version failed silently in a way nobody could see: Run executes the last
 * *saved* file, so pasting values and pressing Run without saving threw on the
 * guard and wrote nothing, and the endpoint kept reporting "not configured" with
 * no clue why. An hour went into that once. The properties UI cannot fail that
 * way.
 *
 * What the UI cannot do is make Google ask for the Drive permission this script
 * needs. Only running code that touches Drive does that — so that is what this
 * is for. Without it the first cadet submission is where the missing
 * authorisation surfaces.
 */
function checkSetUp() {
  var cfg = config();
  if (!cfg.folderId || !cfg.clientId) {
    throw new Error(
      'Not configured. Project Settings -> Script Properties, add FOLDER_ID and '
      + 'CLIENT_ID, then run this again.');
  }
  // Reaching Drive is the point: it validates the id *and* triggers the
  // authorisation prompt, at a moment someone is watching.
  var name = DriveApp.getFolderById(cfg.folderId).getName();
  console.log('Configured and authorised. Folder: ' + name);
  console.log('Deploy as a web app: execute as me, access to anyone.');

  // The mail switch, reported here for the same reason Drive is touched here.
  var switchedOn = String(cfg.notifyEmail || '').trim().toLowerCase() === 'on';
  if (!switchedOn) {
    console.log('Email notification: off. NOTIFY_EMAIL is not set to "on".');
    return;
  }
  if (!/^https:\/\//.test(String(cfg.appUrl || '').trim())) {
    throw new Error(
      'NOTIFY_EMAIL is on but APP_URL is missing or is not an https:// address. '
      + 'Cadets would be mailed a link to nowhere, so nothing will be sent until '
      + 'this is fixed.');
  }
  // The only mail call outside a send, and that is deliberate: it is what makes
  // Google ask for the mail authorisation here, with somebody watching, rather
  // than silently failing the first time a request is issued.
  //
  // It also answers a question nobody can answer by looking: a hundred means
  // this is a consumer Gmail account, fifteen hundred means Workspace. On a
  // consumer account one all-cadets issuance is the whole day's allowance.
  console.log('Email notification: ON. Links point at ' + cfg.appUrl);
  console.log('Recipients remaining today: ' + MailApp.getRemainingDailyQuota());
}
