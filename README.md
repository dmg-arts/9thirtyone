# 9ThirtyOne

A progressive web app for the cadet ↔ instructor feedback cycle, built for
AFROTC detachments. Every organisation owns its own data: the app has no server
and no shared database, and writes only to storage the detachment controls.

- **Cadet** — signs in with their Google account, then sees the feedback
  assigned to them, filtered by school year, semester, class and due date.
- **Instructor Panel** — behind an instructor sign-in. **Create Feedback**
  builds a standardised form; **Feedback Response and Analysis** filters
  responses, runs statistics on the ratings, reads the written answers, and
  screens everything for safety concerns.
- **Cadre Panel** — the same screen, pointed at the restricted folders. Cadre
  see feedback instructors cannot; a commander also sees their own space inside
  it. Not a filtered list: the folders are separate, and the detachment's own
  server decides who may open which.
- **By instructor** — the same records grouped by the person they reflect on, in
  either panel. An instructor sees their own results, cadre see the instructors
  they oversee, a commander sees everyone. `js/people-scope.js` holds the rule
  and is explicit about where it stops being a boundary.
- **Database Administration** — behind an admin sign-in. Keeps the roster of
  Google accounts that may use the app, and what each one is allowed to do.
- **Settings** — where the database lives, plus light/dark, colour-vision
  palettes, contrast and text size.

---

## Documentation

`docs/` holds twelve things. Start with `WHY.md` — everything else assumes it.

| File | For | Contents |
|---|---|---|
| `WHY.md` | Cadre and commanders | Why this exists: the centralised detachment model and what it costs, the cadet-instructor gap, how the app works in plain English, and the guarantees with their limits. **The argument the other documents are built on.** |
| `STYLE.md` | Anyone writing copy | The content lexicon — terminology, object definitions, voice, and the claims that must not be softened. Applied by hand; there is no build step that reads it. |
| `9ThirtyOne-Setup-Guide.pdf` | Whoever installs it | 29 pages: creating the detachment's Google account, opening the app, the wizard, the submission server, the roster, identifying the instructors, join links, a verification checklist, and troubleshooting. There is no Cloud setup any more. |
| `9ThirtyOne-User-Introduction.pdf` | **Frozen at Beta 1.3.0 — not maintained.** Superseded by the demo deck | 8 slides: why and how on one slide, then what instructors, cadre and commanders do, what a cadet sees, and a diagram of where an answer actually goes. |
| `9ThirtyOne-Overview.pdf` | **Frozen — not maintained.** Superseded by the demo deck | The same argument on one landscape page — why, how, both sides of the app, and the data-flow diagram. |
| `9ThirtyOne-How-To-Guide.pdf` | Anyone using it | 22 pages, a chapter per role, every screen with its screenshot, and a closing matrix of what each role cannot reach. |
| `ALPHA-TAGS.md` | The maintainer | Every release so far: the twelve alphas of 21–24 Aug 2026 and the betas since, with their commit SHAs and what each shipped. The tags themselves say a name and a line; this says why four of the alphas are one movement, and which releases were tagged only in hindsight. |
| `9ThirtyOne-Introduction.pdf` | **Frozen at 31 Aug 2026 — not maintained, and do not hand it out.** It still describes a hand-made folder and a Cloud project, neither of which exists | 22 slides with speaker notes: why it exists, what it does, how each role uses it, and the anonymity and safety design. |
| `9ThirtyOne USER Installation Guide.pdf` | A cadet or cadre member installing the app on their own device | 3 pages: the join link, content blockers, and adding the app to a home screen on each platform, with a troubleshooting table. Built from `tools/docs/user-install-guide.html` since 20 Oct &mdash; it used to be hand-made in Pages and was the one document nothing could rebuild or grep. |
| `SETUP-VALUES.md` | Whoever installs it, **reading on GitHub** | Every string the setup procedure asks you to paste — the shared Client ID, the Script Properties, the Raw link to `Code.gs`, the two deployment settings — as selectable text. GitHub's viewer renders PDF pages as images, so the Setup Guide's *"copy it from here"* does not work in a browser and the Client ID was being retyped by hand. The guide is still the procedure; this is only the strings. Pinned to `js/config.js` by `tests/unit/docs.test.mjs`. |
| `ROSTER-FORMAT.md` | Whoever builds the roster | The CSV the roster importer accepts, column by column, with a prompt written to be handed to an assistant along with the detachment's existing list. |
| `roster-template.csv` | The same person | A worked example of that format, staff and cadets, to attach alongside the prompt. |
| `graphics/` | Briefing slides | The request-flow diagram, as a still and a looping GIF, built by `tools/docs/build-flow-gif.mjs`. Explains why a busy screen takes a few seconds: the device is never given Drive access, so the server makes the round trip for it. |

`privacy.html` ships alongside the app and deploys to the same domain, which is
where Google's OAuth verification requires it to be.

All six PDFs are rebuilt by the scripts in `tools/docs/` — see the README there.
The USER Installation Guide was the last exception; it was written by hand in
Pages until 20 Oct, which meant nothing could grep it, diff it or check it
against the app.
Every screenshot in them is the live app with seeded data, nothing mocked up, so
the documents cannot quietly drift from what the app does.

---

## Tests

```bash
node tests/unit/analysis.test.mjs   # ~1s, no browser
npm install && npm test             # unit + full browser suite
```

`package.json` exists **only** to pin test tooling and name the commands — the
app itself still has no dependencies and no build step, and nothing in `js/`
imports from `node_modules`. See `tests/README.md` for what is covered and why
those particular things.

The suite is weighted toward guarantees that fail *silently*: anonymity,
one-submission-per-cadet, the disclosure threshold, concurrent writes, schema
migrations and access control. A broken button announces itself; a lost receipt
does not.

---

## Running it

There is no build step and no dependencies — a folder of static files, which is
why one published copy can serve every detachment.

```bash
python3 serve.py            # http://localhost:8000
python3 serve.py --https    # self-signed TLS, for testing on a phone
npm run icons               # regenerate the PNG icon set
```

A service worker, the folder picker, and Google sign-in all require a **secure
context**. `localhost` counts; a bare LAN IP over http does not — hence
`--https` for phone testing.

**Deployment is this repository.** Pushing to `main` publishes
<https://9thirtyone.app/> through GitHub Pages, and that one address is what
every detachment opens. Nothing else to run. `CNAME` at the repo root is what
points Pages at the domain; the apex carries A records and `www` is a CNAME that
redirects to it.

Detachments are not asked to host their own copy. A second copy would mean
another OAuth origin to register with Google and another thing to keep patched,
for no gain — the app holds no data, so a shared address costs a detachment
nothing in privacy or control. The setup guide gives them the address and says
nothing about hosting; keep it that way.

---

## Where the data lives

The app talks to a storage adapter, chosen once during setup. All three present
the identical interface, so the rest of the app does not know which is in use.

| Backend | How it works | Works on |
|---|---|---|
| **Google Drive** *(recommended)* | Drive REST API + OAuth against the detachment's own Google account | Phones, tablets, computers |
| **Synced folder** | File System Access API pointed at the Google Drive for Desktop folder | Desktop Chrome / Edge only |
| **This device only** | IndexedDB in the browser | Anywhere, but nothing syncs |

> **A browser cannot be handed a filesystem path to Google Drive.** There is no
> path to give it on a phone, and web pages have no filesystem access on any
> platform. The Drive backend is therefore the real answer for multi-device use;
> the synced-folder backend is the closest thing to "point it at the folder" and
> works well on a detachment's desktop machines. Start on **This device only** if
> you want to try the app before setting up the Google account — export a backup
> and import it once you connect to Drive, and nothing is lost.

### Folder layout

The chosen folder becomes the database. Each record is one JSON document.

```
9ThirtyOne/
├── config/      org profile and shared settings
├── users/       accounts — cadets, instructors, admins
├── roster/      legacy roster (migrated into users/ automatically)
├── forms/       feedback form definitions
├── requests/    feedback issued to cadets, each with a feedback ID
├── responses/   submitted feedback, one folder per request
├── receipts/    who submitted (kept apart from what they said)
├── audit/       who deleted or changed what, and when
├── reports/     exported reports
└── archive/     closed terms retained for the record
```

### Two things that make this scale

**Roll-up indexes.** Reading a term of feedback one file at a time would mean
thousands of Drive API calls on the landing page. Each form keeps a
`_index.json` of its responses and there is a global `_counts.json`, so the home
screen costs a fixed ~6 reads no matter how much feedback exists. Rebuild them
from Database Administration if a restore ever leaves them stale.

**An offline write queue, in both modes.** Cadets fill these out on classroom
wifi. A submission that cannot reach its destination is stored in IndexedDB,
shown as pending in the header, and replayed automatically on reconnect.

**Proxy mode reaches it through `runSubmit`, not `runWrite`**, because a proxy
submission is an action rather than a document write — there is no `writeDoc` to
replay it with and no document for the pending overlay to serve a reader.

The rule that makes queueing a submission safe at all: *"you have already
submitted this feedback"* is **success on a replay and a refusal on a first
attempt**. A queued attempt may have reached the server and lost its answer on
the way back, so reporting that refusal as a failure would tell a cadet to redo
work already filed; a first attempt refused the same way is a true answer they
should see. The data is safe either way — the server dedupes under the lock,
with `hasReceipt` as the guard — so the only thing at stake is which of two true
things the cadet is told. The client recognises that refusal by matching prose,
because `fail()` sends no code, so the pattern and the script's sentence are
pinned against each other in `tests/unit/proxy.test.mjs`.

**Two caveats.** The replay needs a live signed-in session, because the ID token
is fetched fresh rather than stored with the queued item — a stored one would be
expired by the time the device reconnected, and worth more to whoever picked the
laptop up than the submission it would send. A cadet whose session lapsed while
offline signs in again and the queue drains then. And a submission the server
refuses permanently is discarded rather than left to wedge the queue; that now
raises a toast, having previously been silent.

Until 1 Jan 2027 the queue covered direct mode only, which is the mode no
detachment with cadets runs. Measured on staging 23 Dec 2026; see Known limits.

**Writes that cannot collide.** A submission writes exactly two files, both on
paths nobody else touches: its own response, and its own receipt at
`receipts/<requestId>/<username>.json`. Indexes are never written on the
submission path — they are caches, rebuilt on read when a folder listing shows
they have drifted. A whole flight submitting at once therefore cannot lose
anyone's response or receipt.

Because records are plain JSON in your own Drive, they are readable, greppable,
backed up by Google, and recoverable from the Drive trash for 30 days.

---

## One-time Google setup (Drive backend)

Done once by the detachment, on the account the detachment owns:

1. **Create a Google account for the detachment**, if it does not have one.
   Name it for the unit, not for a person: this account owns every record, and on
   somebody's own account the folder leaves with them — the next person has to
   export and rebuild every few years, and the receipts and audit trail do not
   survive the move. An account issued by the school, where one is available, is
   better still. The setup guide's Part 2a is the long version.
2. **Open the app and run the setup wizard.** Choose Google Drive, sign in as that
   account, and grant access. The app creates its own `9ThirtyOne` folder.
3. **Deploy the submission server** (below) — it is required, and without it a
   join link cannot set up anyone else's device —
   without it every cadet needs Editor access to the folder, which also lets them
   read every response in it.

That is the whole of it. There is no Cloud project, no consent screen, no OAuth
client to create and no Client ID to paste: the app is registered with Google once
for the whole programme, published and brand verified, and ships that registration
in `js/config.js`.

**Do not create the Drive folder by hand.** The app holds the `drive.file` scope,
which reaches only files it created itself — a folder you made is invisible to it,
however plainly it exists in the next browser tab. This is also why there is no
folder link to paste.

> **This section used to describe the opposite.** Until the move to `drive.file` it
> listed six steps: a Cloud project, the Drive API, a consent screen, an OAuth
> client, a hand-made folder, and a Client ID and folder link to paste. All six are
> gone. It is recorded here because the instructions outlived the product by
> several releases, and a reader who followed them would have spent twenty minutes
> on work that cannot succeed.

The OAuth client ID is public by design — it identifies the app, it is not a
password. Who can read the data is governed by Google sign-in and the roster.
The folder itself is shared with nobody: with the submission server mandatory,
nobody but the owner needs Drive access, and sharing it would hand out raw
read access to every response rather than access to the app.

---

## The submission server

**Required**, and the setting that decides whether "anonymous" means anonymous
from *other cadets*. Deployment instructions are in `tools/proxy/README.md`.

It used to be optional. Without it a cadet's phone wrote its own response into
Drive, which required Editor on the folder, which also granted read — so any
cadet could open Drive and read every response. That fallback is gone: under
`drive.file` a device that did not create the folder cannot reach it, so without
the server a join link cannot set up anyone else's device at all.

With it, cadets have no Drive access at all: their device posts to a Google
Apps Script running in the detachment's own account, which verifies their
Google ID token **server-side**, checks the roster, and writes the files as the
folder's owner.

That closes the loop `js/google-identity.js` describes — the browser-side token
check "stops mistakes, not attackers", and this is the server-side check it
defers to.

A write-only proxy would not have worked. A cadet with no Drive access cannot
read `requests/` or `forms/` either, so the script also serves a **bundle**:
that cadet's assignments, the forms to render them, and which they have already
answered. No responses, not even their own. One round trip, which matters on a
phone with two bars.

Two further gains that fall out of it:

- **One submission per cadet becomes a rule, not a convention.** The receipt
  check and the write happen under an Apps Script lock, so two taps on a slow
  connection cannot both land. The client alone could never guarantee that.
- **Cadets never see the full-Drive consent screen**, because they are never
  asked for Drive access. The join screen skips the OAuth step entirely when a
  proxy is configured.

Cadre still read Drive directly — analysing responses needs exactly the access
this removes from cadets — so instructors remain inside the trust boundary.
Removing that would need a real backend, which is not what this is.

`js/storage/proxy.js` is the client. Two things in it look wrong and are not:
requests go out as `text/plain` so they stay CORS-simple, because Apps Script
cannot answer a preflight; and refusals arrive as HTTP 200 with `ok: false`,
because Apps Script renders thrown errors as HTML a fetch cannot parse.

---

## Join links

Only the person who sets a detachment up runs the setup wizard. Everyone else
gets a **join link** from Database Administration → *Invite people*:

```
https://det.example.org/app/#/join?c=<client>&f=<folder>&n=<name>
```

**Database Administration → Show QR code** puts the same link on a full screen
as a QR code, for handing out to a room at once — a laptop on a projector, or a
phone held up. `js/qr.js` is a from-scratch encoder (byte mode, error correction
level M, versions 1–20); a CDN script would break offline use and vendoring a
minified library would put unreadable code in a dependency-free codebase.

Its unit tests compare the module matrix against **python-qrcode** for ten
inputs at all eight masks — 80 matrices, bit for bit — because the failure mode
here is a code that looks perfect and does not scan. Masks are forced rather
than auto-chosen: mask *selection* legitimately differs between implementations
and only changes which of eight valid codes you get.

It carries the Google Client ID, the Drive folder and the submission server — so
a cadet taps it, signs in once, and lands on their feedback with nothing typed. The proxy travels in the link because a cadet in
proxy mode has no Drive access and therefore cannot read a shared setting to
discover it. The admin
console offers it three ways: copy, a native share sheet on phones, and a
pre-written mail draft. The draft used to warn cadets to expect an
unverified-app screen and choose *Advanced*; the app is published and brand
verified, so it now tells them the opposite — that seeing such a warning means
they are not on the real address.

**A join link is not a credential**, and the UI says so. The Client ID is public
by design, the folder ID is an address rather than a key, and connecting grants
nothing on its own — the roster still decides who may sign in, and an unknown
email is turned away. It is safe to post wherever the detachment already talks.

Link building and parsing live in `js/join.js`, deliberately DOM-free so the
format is unit-testable and so a QR renderer can consume `buildJoinLink()`
without pulling in a view. The client ID's fixed
`.apps.googleusercontent.com` suffix is stripped in transit, which keeps a
typical link inside 152 characters.

The join screen never calls `db.initialize()`. The wizard does, because the
wizard creates a detachment; a joining device is arriving at a folder that
already exists, and a cadet's phone has no business creating folder structure.
If `config/org.json` is missing, the screen says no administrator has set the
folder up yet rather than quietly repairing it.

---

## Accounts and sign-in

**Everyone signs in with their Google account. This app issues no passwords and
stores no credentials.**

That suits a regional detachment better than anything this app could invent.
Cadets travel in from several affiliated schools, so there is no single
institutional domain to key on — but every cadet already has a Google account,
because that is where the det mails them, whatever their school address says.
The det's drives are already shared to those accounts.

`users/users.json` is therefore a **roster**, not a credential store: email,
name, roles, AS level, section. Nothing in it is secret. Signing in with Google
proves who you are; being on the roster with the right role is what grants
access, and that is an administrator's decision.

Two jobs disappear with the passwords: handing a generated one to every cadet,
and resetting the ones they forget.

### Claiming a new folder

A folder with an empty roster is claimed by **the first Google account to sign
in**, which becomes an administrator and an instructor. After that the roster is
closed and an unknown account is turned away. This is the recovery path that the
old shared built-in credential used to be — a detachment cannot lock itself out,
because `users/users.json` can also be edited directly in Drive by the
folder is shared with.

### Adding people

Database Administration → **Add person** takes a name and the Google account
email. **Import roster CSV** takes the same list the det already uses to mail
cadets: a `name` column and an `email` column, optionally `class`.

Each account also carries a lowercase **username** (`alvarez.mia`), derived from
the name. It is internal: submission receipts are filed under it, so it stays
fixed when someone's email changes and their submission history survives a move
between schools.

### Running without Google

The local and folder storage backends have no Google account behind them, and
Google will not issue a token to a page served from a random port. With
**developer mode** on (Settings → Access) *and* no Client ID configured, the
sign-in screen offers a box that takes an email and trusts it. It says so on the
screen. It disappears the moment a Client ID is set, so it cannot be present in a
Drive-backed installation.

---

## Schema migrations

A detachment's records outlive any single release. `APP.schemaVersion` is the
version this build expects; the version a folder is actually at is stored in
`config/org.json`.

When a device opens a folder written by an older release, the pending migrations
run automatically before any view reads the data, and a toast reports the
upgrade. Database Administration → Schema version shows both numbers and can
re-run them by hand after restoring an old backup.

Migrations are forward-only and idempotent, and a folder written by a *newer*
build refuses to load rather than being silently downgraded. Add one in
`js/migrations.js` alongside every change to a record shape.

---

## Security model — read this

- **Sign-in gates the UI on a shared device. It is not encryption.** Anyone who
  can open the Drive folder can read every record directly, whatever the app
  shows them. That is the Det Google Account alone — the folder is shared with
  nobody — so the control is how few people hold it.
- **No credentials are stored at all.** `users/users.json` holds emails and
  roles, nothing secret. The identity check itself is Google's.
- **The ID token is validated in the browser, which stops mistakes, not
  attackers.** A browser is under the control of whoever is sitting at it. The
  boundary that actually holds is server-side: a cadet's device has no Drive
  access at all, and the submission server verifies the Google ID token and
  checks the roster before it writes anything. For the one account that does hold
  Drive access, Google enforces it.
- **Anonymous feedback is anonymous in the data.** The sign-in identifies the
  cadet well enough to write a *receipt*, then is discarded. The response record
  carries no name, and taking part is recorded separately from what was said —
  receipts live in `receipts/`, a different folder from `responses/`. What this
  does **not** mean is that identification is impossible: a commander or
  administrator can run `identifyRespondent`, an audited action that links a
  response to its author. See *Anonymity and disclosure control* below.
- **Cadet identity is authenticated.** Cadets sign in, so a submission receipt
  records a verified person rather than a typed claim, and nobody can burn a
  classmate's single submission.
- **No device-local flag grants access.** There used to be one — development
  mode made every role check pass, so a box ticked on a page that needs no
  sign-in opened the admin console. It is gone. What remains under Settings →
  Access enables an *email sign-in* for installations with no Google Client ID,
  and that goes through the roster like any other: an address nobody added is
  refused, and the roles are the real ones.
- **Two-factor authentication on the Det Google Account is a requirement, not
  advice.** Every statement above reduces to "one account holds the data and
  nobody else can get into it." A password alone does not make the second half
  true, and that account holds the folder, the script and the deployment at
  once. A detachment fielding this without 2FA has a different security model
  from the one documented here.
- **The folder stays shared with nobody, permanently.** Not a setup step — the
  standing configuration. A single Editor added for convenience reads every
  space, including the commander's, with nothing recording it.
- **Direct mode is closed to a detachment with cadets.** Running without the
  proxy requires every cadet to hold Editor access on the folder, which hands
  every cadet everyone else's feedback. It is for a single-owner install with no
  cadet accounts, and for development. Proxy mode is load-bearing security, not
  a performance choice.
- **The app records that an account signed in.** On first sign-in it writes one
  audit entry and a dateless per-account marker carrying the Google `sub`, which
  pins the roster entry to a specific Google identity. It records *that* someone
  signed in, never what they looked at.
- Nothing is transmitted anywhere except the detachment's own Google Drive.

---

## Anonymity and disclosure control

Anonymity has a hard floor. With *n* responses from a known set of *n*
submitters, the best anyone can do is a 1-in-*n* guess — and at *n*=1 that is a
certainty. Receipts make the submitters known by design, so a single anonymous
response shown beside a completion list identifies its author by elimination.

So **anonymous results are withheld until 3 people have responded**
(`PRIVACY.minResponsesToShow` in `js/config.js`). Below that, the form is
excluded from the statistics, the comments, the individual responses *and the
CSV export* — while the counts stay visible so cadre can still chase the people
who owe feedback. The form creator warns at build time if an anonymous form is
going to fewer people than the threshold, since such a form could never show
results.

The threshold is applied **per form**, not to the running total: a form is the
unit an author can be identified within, and pooling a thin form into a larger
total would not protect it anyway, because the feedback-ID filter can isolate it
again in one click.

Attributed (non-anonymous) feedback is never withheld — the names are already
attached, so withholding would cost visibility and buy nothing.

### Deliberate identification

A detachment can be legally obliged to identify the author of an anonymous
response — a disclosure that triggers a reporting duty, or a law-enforcement
request it cannot refuse. `identifyRespondent` is the controlled way to do that.
The alternative is not that it never happens; it is somebody performing the same
join by hand in Drive, where nothing records that it happened.

- **Commander or administrator only.** Commander as well as administrator
  because `SPACE_ACCESS` gives an admin only the shared space, so an admin-only
  action could not identify the author of a response to a *commander's* request
  — the case where the need is most likely to be real. `mayReach` still applies,
  so an administrator stays confined to shared.
- **Every call is audited, including the ones that find nothing.** The actor
  comes from the verified token, not from anything the browser sent.
- **Nothing reaches it while browsing.** No screen calls it to render a page; it
  is an action somebody takes on purpose.

**It is possible because receipts exist at all.** A receipt and its response
share a moment in time, and that is the unavoidable cost of being able to say who
still owes feedback. Removing the capability would not remove the join — it would
only remove the record of anyone making it.

**What to tell cadets.** That their answers are not attributed and are not read
back to their name in the ordinary course of using the app. Not that
identification is impossible: a detachment that promises that has promised
something no software held in somebody's custody can deliver, and the promise is
worse than the capability.

### How long the audit trail lives

Audit entries are kept **24 months**, then removed by `auditPrune` — about the
length of an instructor's tenure, so the log outlives the people it records.
Pruning runs at the July boundary, which makes 24 months a floor rather than an
average. Nothing prunes automatically; an administrator has to run it.

---

## Concurrent edits

Three different problems, handled three different ways.

**Submissions cannot collide at all.** Each writes only its own response file
and its own receipt file. This is why receipts are one file per cadet rather
than one array per form: a shared array meant read-modify-write races that could
silently drop a receipt, letting that cadet submit twice while showing as
outstanding — and a lost receipt is the one loss nothing can rebuild, because an
anonymous response carries no name to reconstruct it from.

**Indexes repair themselves.** `listResponses()` costs a folder listing plus an
index read; if the counts disagree the index is stale and gets rebuilt from the
response files. Rebuilds are idempotent, so two readers repairing the same index
produce identical content. `responses/_counts.json` is best-effort and can lag
briefly after a burst of submissions — it drives a badge, and a stale badge is a
far better trade than a lost response.

**Records people edit carry a `rev`.** A save states the revision it started
from; if storage has moved on, the write is refused and the form creator shows
both versions with an explicit choice — discard yours, or overwrite theirs.
Account edits use the same revision but retry automatically, expressing the
change rather than a precomputed list, so two admins editing *different*
cadets both succeed instead of one erasing the other.

A per-path lock serialises all of this within one browser tab. That matters more
than it sounds: without it, two operations in the same tab both read the old
revision, both pass the check, and the second overwrites the first — not a rare
window but the normal interleaving, since both reads resolve before either write
starts. Across devices the revision check narrows the window to a single network
round trip, which catches two people editing the same form minutes apart. It
remains a check, not a guarantee: no backend here offers a true
compare-and-swap, which is also why Drive's `If-Match` was not used — it would
not work on the synced-folder or local backends, and cannot help the offline
queue, where a replayed write is stale by construction.

---

## Reuse, rollover and the audit trail

**Question templates.** Save a set of questions from the form creator, then
start any new form from it. Asking the *same* questions each term is the only
thing that makes results comparable across events and years — retyping them
guarantees drift, and drift is invisible until a comparison quietly stops
meaning anything. Copies are independent; editing one never touches the
original.

**Academic year rollover.** Database Administration → *Academic year rollover*
advances every cadet one AS level and deactivates the graduating year in one
step, after showing you exactly who moves where. Graduating cadets are
**deactivated, never deleted** — their feedback stays part of the record and the
account can be reactivated. Done by hand across 150 accounts this is a morning's
work that eventually gets skipped, and once the levels are stale every class
filter is wrong for a year.

**Audit trail.** `audit/` records who deleted, changed or reset what, one file
per entry. Nothing in the app removes an entry — the module exposes no delete,
and a test asserts it never gains one.

**Flagged feedback cannot be casually deleted.** If a response matches the
safety screen, an instructor cannot remove it at all; a database administrator
can, and must give a reason that is recorded against their name. This is a
client-side app, so someone determined could bypass the UI through the browser
console — what it guarantees is that destroying a disclosure takes a deliberate
act rather than an idle click, and that the ordinary path always leaves a
record.

---

## Analysis

Two halves, both running entirely on the device.

### Ratings

Per question: mean, median, mode, range, standard deviation, and a distribution
histogram across every scale point. Plus three things a mean alone hides:

- **Agreement** — an ordinal consensus score (Tastle & Wierman) from 0 to 1.
  Chosen over standard deviation because it is defined for ordinal scales and
  answers the question cadre actually ask: *do they agree?*
- **Split opinion** — 1-D k-means looking for two genuine groups. A mean of 5
  can mean everyone shrugged, or that half the flight thought it was outstanding
  and half thought it was harmful. Same number, opposite situations, and only
  the second needs acting on. When a split is found the app says so and tells
  you the mean describes nobody.
- **Outliers** — by modified z-score against the median and MAD, not the mean
  and standard deviation, because with six responses one extreme rating drags
  the mean toward itself and hides what you are looking for. Also flags
  *respondents* who rate consistently apart from the group, which is usually
  more useful than a single odd answer.

Plus breakdowns by AS level, term or form, with cohorts below the disclosure
threshold suppressed.

**Every routine states its minimum and returns nothing rather than guessing.**
Dispersion needs 5 responses, outliers need 6. A confident-looking number
computed from four data points is worse than no number.

### Written answers

- **Sentiment** — a lexicon with negation, intensifiers and clause breaks, so
  "not helpful" and "extremely helpful" score correctly. Answers are ranked
  most-negative-first, since that is what an instructor should read first.
  Answers the lexicon cannot read are still shown, labelled *Not scored* — never
  hidden.
- **Word cloud** — sized by how many *people* used a word, not how often it
  appears, so one long answer cannot dominate. Backed by a ranked table that
  carries the real numbers and is what a screen reader gets. Select any word to
  read the answers containing it.
- **Safety screen** — every written answer is checked against word lists for
  hazing, sexual harassment, discrimination, violence, self-harm, substance
  concerns and integrity. Matches are shown highlighted, in context.

> **The safety screen is a prompt to read a response, never a finding.** It
> matches words, not meaning — it cannot tell "we discussed hazing prevention"
> from "I was hazed". Equally, a clear screen is not proof that nothing was
> reported; it only means no listed phrase appeared. The lists live in
> `js/analysis/lexicon.js` and are meant to be edited.

**Safety screening deliberately overrides the disclosure threshold.** A
disclosure of hazing or a cadet in crisis cannot wait for a third response to
arrive. On a withheld form the app says a flagged answer exists but keeps the
content behind a click that states plainly that opening it may identify the
author — the privacy cost is made explicit rather than either hidden or
silently paid.

There is no sentiment API, no cloud NLP and no telemetry. That is a deliberate
constraint, not an omission: the feedback must never leave the detachment's own
Drive, which rules out a large model and makes a curated lexicon the honest
choice. The trade is accuracy, and every output is labelled accordingly.

---

## Known limits

Installed and run end to end against real Google Drive on **macOS, iPhone and
Windows**, on the current release. The Drive setup path has been exercised
repeatedly since — it is how the live testbed folder was created, and an external
person has been walked through from a join link on their own device.
`tests/e2e/drive.test.mjs` covers the same path against an intercepted Drive,
including the case where setup finds a folder it made earlier rather than creating
another.

This paragraph used to carry a caveat that the only live test was Alpha 0.4 and
predated the `drive.file` change in 0.15. That stopped being true some releases
ago and the caveat outlived it, which is worth noting here because a stale
disclaimer costs the same credibility as a stale claim.

**A submission could not be made offline in proxy mode, and five documents said
it could — fixed 1 Jan 2027.** The write queue was real and worked in direct
mode; the proxy path bypassed it entirely. Measured on staging 23 Dec 2026 — two
submissions attempted with the connection down failed in 4 ms and 6 ms, with
`queue.pending: 0`. The documentation was corrected first, because the claim was
live and the fix was client work. Both halves are now closed: drafts preserve
what a cadet types as they type it, and `runSubmit` queues and replays a
submission the proxy could not be reached with. Kept here because the shape of
the mistake is worth remembering — the suite was green throughout, having never
exercised proxy mode at all.

What follows is what the app genuinely does not do, or does imperfectly.

- **The submission server is required for anyone but the folder's owner.** The
  app holds `drive.file`, so a device can only reach files *it* created. The
  owner's browser created the folder; nobody else's did. Without the server
  deployed, join links cannot set up a cadet's device at all — the join screen
  says so rather than failing obscurely. Earlier versions fell back to giving
  every cadet Editor access to the whole folder, which is how a cadet could read
  every response; that fallback is gone.
- **Everyone still meets a Google permission prompt.** The app is published to
  Production and brand verified, so the consent screen carries the 9ThirtyOne
  name — the 100-account cap and the unverified-app screen no longer apply, and
  the test-user list that once refused two ordinary Gmail accounts is gone. What
  remains is Google asking the person to grant what the app asked for, which is
  the system working rather than a fault. A cadet routed through the submission
  server grants no Drive access at all. The detail is under *Google verification*
  below.
- **Receipt timing can correlate.** For anonymous feedback, a receipt and a
  response are written seconds apart, the response ID encodes its creation time,
  and both index arrays are in submission order — so someone reading the **raw
  Drive files** could line them up. The disclosure threshold above does not
  address this; it defends the app's own screens. Anyone with raw folder access
  is already inside your trust boundary — which, with the folder shared with
  nobody, means whoever can sign in to the Det Google Account.
- **The first sign-in claims an unclaimed folder.** By design — it is how a new
  detachment gets in without a shared credential. It is only as controlled as the
  Det Google Account itself, so claim it in the same sitting as the wizard.
- **Concurrent edits are checked, not locked.** See below.
- **No self-service enrolment.** Somebody not on the roster is added by an admin
  rather than requesting access. The one message this app can send is a
  notification that a feedback request is waiting — from the detachment's own
  Google account, to addresses already on its roster, and only if an
  administrator switched it on. There is no route in.
- **Sentiment reads words, not meaning.** Sarcasm, quotation and context all
  defeat it. It is a triage aid for deciding what to read first.
- **The safety lexicon is English-only and literal.** It will miss disclosures
  phrased in ways no list anticipates.

---

## Project layout

```
index.html              app shell; resolves theme before first paint
manifest.json           PWA manifest
service-worker.js       precached shell, network-first navigation, never caches Drive
serve.py                dev server (http, or --https for phones)
tools/make_icons.mjs    icon generator, no dependencies
tools/docs/             regenerates five of the six PDFs from the running app
tools/demo/             the demo detachment, as an importable backup bundle
tools/tuning/           the 600-item synthetic corpus the lexicons were tuned on
docs/                   the six PDFs, WHY.md, STYLE.md, ALPHA-TAGS.md,
                        ROSTER-FORMAT.md and its CSV template
css/styles.css          design system: tokens, themes, colour-vision palettes
js/
  app.js                bootstrap, routes, app bar, PWA plumbing
  config.js             constants + the shape of every record
  router.js             hash router with per-route guards
  state.js              device-local settings, connection, cadre session
  util.js               DOM helpers, formatting, stats, crypto, modals, toasts
  forms.js              renders form templates and collects answers
  storage/
    index.js            facade — every view talks to this
    proxy.js            the submission server client
    queue.js            offline write queue, replayed on reconnect
    drive.js            Google Drive REST + OAuth
    folder.js           File System Access API
    local.js            IndexedDB
    idb.js              IndexedDB wrapper
  auth.js               the roster, sessions, roles, sign-in
  google-identity.js    Google Identity Services: the button and the token check
  join.js               join-link building and parsing; DOM-free, unit-tested
  qr.js                 QR encoder and SVG renderer, no dependencies
  data-source.js        one place that decides: proxy bundle, or read Drive direct
  panels.js             the two panels, and which folders each one shows
  people-scope.js       who appears in By instructor, and whose results they see
  spaces.js             how the restricted spaces are described to people
  session.js            the signed-in session and the token proving it
  export-anon.js        the anonymised backup export
  diagnostics.js        the technical report a detachment sends back; carries no
                        roster, no feedback and no time finer than a month
  failures.js           counts what has gone wrong, by category, never by event
  drafts.js             a cadet's unsent answers, kept on their own device so a
                        failed submit does not destroy them; never sent anywhere
  audit.js              the activity log, append-only from the app's side
  audience.js           who a feedback request is addressed to; the client's single
                        copy of the rule the proxy enforces
  migrations.js         forward-only schema upgrades, one entry per version
  analysis/
    stats.js            descriptive stats, agreement, clustering, outliers
    text.js             sentiment, word frequency, safety screening
    lexicon.js          the word lists — meant to be edited
    wordcloud.js        SVG cloud plus its accessible table
  views/
    setup.js            first-run wizard, for whoever creates the detachment
    join-card.js        the join-link paste box, shared by setup and by the
                        error a wrongly-configured device is already showing
    join.js             the join-link screen everyone else gets instead
    invite.js           the full-screen join QR code
    sign-in.js          the Google sign-in gate, shared by all three roles
    home.js             the three entry points + settings
    student.js          username filter, fill-out, one-submission guard
    instructor.js       panel shell (both panels), forms, cadets, database
    formCreator.js      the standardised form builder
    analysis.js         filtering, statistics, completion tracking
    people.js           the commander's review, grouped by person
    admin.js            roster maintenance, invite links, audit, rollover
    settings.js         storage, appearance, accessibility, access, about
about.html              what the app is, for anyone who lands on it cold
privacy.html            the privacy policy, deployed with the app
terms.html              terms of service
tools/proxy/Code.gs     the submission server each detachment deploys
tests/                  unit, proxy-behaviour, end-to-end, memory and layout suites
```

---

## Accessibility

Both colour-vision palettes and status colours are handled together: every status
carries an **icon and a text label** as well as a hue, so no meaning depends on
colour alone. Palettes for deuteranopia, protanopia, tritanopia and monochrome
remap the status hues to separable pairs. Also: full keyboard operation, visible
focus rings, a skip link, `prefers-reduced-motion` support, 2.75rem touch
targets, and heading focus on navigation.

---

## Where this is going

Currently shipped: the complete shell and a working end-to-end cycle — issue a
request, fill it out, read it, report on it, back it up.

### The road to beta

**Beta is one detachment, not many: AFROTC Det 752 at Wilkes University.** There
will be no parallel pilots. 145 detachments is the market, not the test. The path
is a successful beta at 752, then a pitch to AFROTC HQ, positioned alongside a
partner's teaching system as a way to train cadet instructors.

Roughly in dependency order. The first item gates several of the others.

1. **Move to a clean GitHub account or organisation**, off the current personal
   one, **and rename the app.** **The rename shipped** — the app is 9ThirtyOne,
   on `9thirtyone.app`, and the repository is already under the `dmg-arts`
   organisation. What remains of this item is only the account tidy-up below.
   Renaming touches the manifest, `APP.name`, cache keys, both generated
   documents and the deck — mechanical, but wide, which is another reason to do
   it in the same pass. This changes the origin, which
   is load-bearing: the OAuth authorised JavaScript origin has to follow it, and
   **every join link and QR code already handed out stops working**, because the
   origin is encoded in them. Regenerate and redistribute after the move.
   - **Settled ahead of the move: the custom domain.** `9thirtyone.app` is live,
     so the origin is now fixed independently of where it is hosted — an account
     move no longer changes it, and this whole item shrinks to moving the repo.
     It does **not** buy `frame-ancestors`: that needs a host which can set
     response headers, and Pages still cannot, custom domain or not. What the
     domain buys is that such a move becomes possible without breaking the
     origin a second time.
   - Also the moment to replace the branch-build deploy with a GitHub Actions
     workflow. Branch builds have silently failed to trigger twice.

2. **Privacy policy. Shipped** — `privacy.html`, served from the app's own
   domain and linked from every page, along with `terms.html` and `about.html`.
   The document carries its own date; this file deliberately does not restate it,
   having already got it wrong once. Kept here because the data model below is the commitment it
   makes, and that is worth being able to point at.

   The data model behind it is settled, and it is deliberately tiny. **Nothing
   is transmitted: the app reports no deployment at all.** The only record that
   exists is the one an administrator supplies by contacting support — their
   name and email, and the organisation's name. Nothing else — no Drive URLs,
   no folder IDs, no access to any detachment's data. The detachment owns its
   Drive and owns its records; the maintainer's role is the source code and
   updating it. No back doors, and nothing retained beyond that one line.

   Still open: whether that record is supplied **manually** by an administrator
   or reported **automatically** by the app. The second would be the first time
   anything left a detachment's own Drive and would contradict the claim made in
   this README, the setup guide and the deck that nothing is transmitted
   anywhere else — so it would need consent at setup and those documents
   rewritten, not just a line in the policy.

   Cadre access disclosure is handled by the cadre panel (item 3), not here.

3. **Cadre panel, and with it the move to proxy-enforced access.** Specified;
   this is the largest change the project has had, and it is deliberately its
   own release. Two roles above instructor:

   - **Cadre** — everything the Instructor Panel does, plus a cadre-only space
     instructors cannot see. A superset of instructor. Not automatically a
     Database admin; the two are separate and may be held together.
   - **Commander** — a superuser with no separate panel, but a locked space
     holding the feedback requests it creates and the responses to them, plus
     visibility into everything else. **Capped at two at any time**, so command
     transitions overlap. The space belongs to the detachment and the
     designation rotates, so a handover moves a role and migrates no data.

   Database admins grant both. Cadre cannot see commander requests; commanders
   see everything; audit log and roster go to Database admins and commanders.

   Commanders also get a **By instructor** tab: the same records, grouped by the
   person they reflect on. Feedback carries `createdBy`, stamped from the
   verified token so nobody can file results under another instructor's name,
   and `subject` — who it is *about* — which defaults to the issuer and can be
   changed when somebody else ran the event.

   The disclosure threshold applies to **each person's total**, not only to each
   form: an instructor with two anonymous responses across two forms has two
   identifiable cadets, and an average would expose them as surely as the
   responses would. An individual form stays withheld below the threshold even
   when the person's total clears it.

   **Enforcement is server-side, through the proxy.** App-level role checks were
   rejected outright: every cadre member needs Drive access today, so anything
   the UI hides is readable by opening Drive — worthless for commander feedback
   about instructors, and unsellable as a security feature. Making it real means
   moving *all* Drive access behind the Apps Script, which also removes
   verification, CASA and the unverified-app warning. Sequenced as three
   landable steps, each leaving a working app:

   1. Proxy serves cadre **reads**. Nothing user-visible; the foundation.
   2. Proxy serves cadre **writes** — at which point Drive OAuth leaves the app
      entirely and the verification problem goes with it.
   3. Roles and locked folders — cadre space, commander space, the cap of two.

   **All three shipped** as 0.7.0, 0.8.0 and 0.9.0.

4. **After-thoughts.** A standing topic rather than a task: the answers to the
   open questions listed below, to be worked through together. Items graduate
   out of here into real work once decided.

5. **Trends and per-instructor baselines**, described below.

### Verification and the Client ID — settled

**One verified Client ID, shared by every detachment.** Decided 24 Aug, reversed,
and reinstated on 3 Sep once brand verification came through. `GOOGLE_CLIENT_ID`
in `js/config.js` is the whole of it: a detachment supplies a Google account and
a Drive folder, and touches the Cloud console not at all.

The app is **published and brand-verified**, so there is no test-user list, no
hundred-account cap, and no unverified-app screen for anyone. Setup dropped from
about 45 minutes to about 25, and Part 2b of the guide — a Cloud project, the
Drive API, a consent screen, every cadet added by hand, a Client ID copied out —
is gone rather than shortened.

The cost is the one the earlier reversal named and it has not gone away: this puts
the maintainer inside the auth path, and a problem with that one registration
reaches every detachment at once where per-detachment clients failed
independently. That is now an accepted risk rather than an open question. A stored
`clientId` still overrides the default, so a detachment that set one up before the
change keeps working and can move when it likes.

**Capacity is gated on publishing status, not on verification.** This was
misunderstood here for a while, so it is worth stating precisely:

- `drive.file` is **non-sensitive** ([Google's Drive scope list][s]), as are
  `openid`, `email` and `profile`. Those are the only scopes this app requests.
- An app using only non-sensitive scopes **does not need verification**
  ([verification help][v]).
- The 100-user cap applies to apps that **present the unverified-app screen**,
  and that screen fires only on sensitive or restricted scopes
  ([Manage App Audience][a]).

So a detachment with several hundred cadets does not need a review. It needs its
project published to Production, which is a switch in the console with nothing
behind it. Google calls the resulting state *Unverified Published*: any Google
user can access, and the only cost is that the consent screen does not show an
app name or logo until **brand verification** — a 2–3 day review that is optional
and buys branding, not capacity.

[s]: https://developers.google.com/workspace/drive/api/guides/api-specific-auth
[v]: https://support.google.com/cloud/answer/13463073?hl=en
[a]: https://support.google.com/cloud/answer/15549945?hl=en

**The test-user list is what refused two ordinary Gmail accounts** during the
first live install. Publishing removed the list, and with it that whole class of
failure — those two accounts would sign in today without anyone doing anything.

### Removing the verification burden — done

**Decided and implemented.** Both halves of this shipped: all cadre and cadet
Drive access moved behind the proxy, and the scope narrowed to `drive.file`.
What follows is the reasoning, kept because it explains why setup creates the
folder.

The submission server already proved the pattern: Apps Script runs as the folder's
owner, so cadets need no Drive access — only `openid email profile`, which is
non-sensitive. **If cadre reads and writes also went through the proxy, nobody
would need Drive OAuth at all**, and the app would request non-sensitive scopes
only.

That would mean Production, free, uncapped, **no verification, no CASA, and no
unverified-app warning for anyone** — including the accounts that refuse
unverified apps — at any number of detachments. Quota scales, because each
detachment runs its own Apps Script under its own account.

The costs are real: considerably more proxy surface (cadre read *and* write —
forms, requests, roster, rollover, deletions), offline reads get harder because
the Drive adapter currently caches them, and the Drive adapter would survive only
for the self-hosted path. This supersedes the earlier split-client-ID idea rather
than complementing it.

### Known risks, reviewed 11 Sep 2026

Ranked by what would actually hurt, not by how alarming they sound.

1. ~~**Nothing in the proxy has ever executed.**~~ **Addressed.**
   `tests/proxy/behaviour.test.mjs` runs the real `Code.gs` unmodified against an
   in-memory Drive, and `npm run test:proxy` is part of `npm test`: role gating,
   space isolation, the commander cap, the admin floor, the submission lock, the
   anonymisation sweep and the token cache are all pinned as behaviour now. The
   proxy has also been deployed against a real folder and used.

   What that still cannot check is the environment — quotas, lock contention
   across genuinely concurrent executions, and a deployment misconfigured in the
   console. The last of those is the one that has actually bitten: access set to
   anything but *Anyone* answers a sign-in page, which the client now names
   explicitly.

2. ~~**The backup export is where anonymity ends.**~~ **Partly addressed.**
   Deleting an account now permanently anonymises everything that person left:
   responses keep their content and lose their respondent, receipts keep their
   existence — completion counts must still add up — and lose the name. So a
   departed cadet leaves nothing identifying in a backup.

   **And addressed for everyone else by a second export.** *Database → Export
   anonymised* produces a file with no roster, no respondents, no receipt names
   and no detachment name, with timestamps reduced to the month — because a
   receipt written seconds before a response identifies its author by
   elimination, and that survives having the names removed. It is the version to
   keep off-site.

   It is also the file to hand over when the analysis needs improving: the
   sentiment lexicon and safety phrase lists were written by guesswork and need
   real language. Responses the safety screen flags are **excluded by default**,
   since they are the most likely to describe a real incident and to identify
   people by circumstance; including them takes a deliberate tick and is recorded
   in the file.

   What no export can strip is what someone wrote. A cadet who says they are the
   only AS400 in their flight has identified themselves. The file says so in its
   own header rather than relying on the reader remembering.

3. **A whole flight submitting at once queues behind one lock.** `submit` takes a
   script-wide `LockService` lock and holds it across its Drive work, so every
   submission in the detachment is serialised. `waitLock` gives up at twenty
   seconds, and Apps Script allows thirty *simultaneous executions* across the
   account, which a queue of waiting submissions fills. Forty-five cadets told to
   submit in the same five minutes is the shape that finds this.

   **How expensive a Drive call actually is was measured on 25 Sep 2026**, from a
   diagnostics file sent back by the testbed: roughly **two seconds fixed per
   Apps Script invocation plus 0.4–0.6s per document read**. That is four times
   the figure this section previously assumed, and it moved the lock from an
   estimated one-and-a-half seconds to five or more — about three concurrent
   submitters before the twenty-second wait runs out, not the ten to twenty-eight
   guessed at. The same file showed `allResponses` taking 28s against what was
   then a 30s client timeout, and `people` timing out outright, at only 63
   responses.

   **The client timeout is now 60s** (`TIMEOUT_MS` in `js/storage/proxy.js`).
   That is runway, not a fix: aborting in the browser does not cancel the Apps
   Script execution, which runs to completion and holds one of the account's
   thirty slots regardless — so a short timeout only discarded an answer the
   server was always going to produce. Sixty seconds moves the point at which
   Responses & analysis and By instructor stop working from roughly sixty stored
   responses to roughly a hundred and thirty. Both screens read every response
   file, so the real fix is making those reads cheaper, and until that lands the
   two screens are **slow by design** rather than fast.

   **Partly addressed, by spending less rather than by raising the ceiling.** A
   cadet's arrival is one round trip instead of three, the connection pill no
   longer re-asks on every navigation, and a submission refused for a busy lock
   is now retried once with jitter instead of being handed back to the cadet,
   whose only move was to press Submit again and lengthen the queue that refused
   them. `tests/proxy/load.test.mjs` and `tests/e2e/volume.test.mjs` hold those
   counts in place, and the lock's own cost is budgeted so it cannot quietly
   grow.

   What none of that proves is the ceiling itself. Real contention across
   concurrent executions cannot be reproduced offline — the in-memory Drive says
   so in its own header — so **the remaining check is a live rehearsal**: ten to
   fifteen people submitting at once against the real deployment, once, before
   the first drill night. Two known inefficiencies are documented and not fixed,
   both in `Code.gs` and both needing every detachment to redeploy: a refused
   action still reads the whole roster first, and By-instructor re-reads it once
   per request it evaluates.

   **A fix for both was written, deployed and withdrawn on 27 Sep 2026**, and the
   next person to attempt it should read this first. `PROXY_VERSION 1.2.0`
   memoised resolved folders and the roster for the life of one execution and
   moved the submit path's folder lookups outside the lock — thirteen operations
   under the lock down to five, By-instructor from five Drive operations per
   request to two, all of it green across ninety-three proxy checks.

   It was deployed to the testbed twice and service degraded both times, and both
   times rolling back restored it. **No mechanism was ever found.** Four were
   proposed and all four were disproved — including, twice, by measurements that
   contradicted them outright. The code parses, passes its tests through a shared
   warm instance, and answered in 1.18 seconds immediately after deploy. What is
   left is a correlation with no explanation, which was enough to withdraw it and
   not enough to call it faulty. The attempt is in git history at `ce63db8`.

4. **One hosted copy is a supply-chain target.** With per-detachment deployments,
   compromising one account reached one detachment. With a single hosted copy and
   a single Client ID, compromising the hosting account — or a maintainer's
   laptop — serves JavaScript to every cadet in the programme, in an app that
   legitimately holds their Google ID token. This risk arrived *with* the
   centralisation decision. Hardware-key 2FA, branch protection and never
   deploying from an unattended machine are the controls that matter.

5. **The legal question has a working position, which is not the same as a
   ruling.** FERPA governs education records at US universities. Feedback by a
   student *about an instructor* is unlikely to be one: it is not held by the
   institution, it lives in the detachment's own Google account rather than any
   university system, and it is attached to nobody's academic standing. The
   Privacy Act attaches to federal agency systems of records, which a
   detachment-run consumer account fits awkwardly at best.

   **Working position for the beta, 18 Oct 2026: these are not expected to
   apply.** Written as a position and not a determination, deliberately — nobody
   on this project is qualified to make one, and asserting a conclusion would
   take on an obligation that has not been accepted. If whoever advises AFROTC
   says otherwise, that governs, and the answer could still change retention or
   hosting.

   **What does not change either way: the roster is personal data.**
   `users/users.json` holds names and email addresses, attributed feedback
   carries a respondent's name, and the activity log retains a removed person's
   address on purpose (`privacy.html`, "One deliberate exception"). *"The app
   holds no PII"* is not an available claim — one file disproves it — and the
   case above does not need it. The argument is that this is not an education
   record, not that there is nothing personal in it.

   The grey area is genuine and predates the app: a detachment already asks
   cadets for information at private email addresses and then moves it through
   USAF channels under different handling rules. Nothing here creates that
   tension or resolves it.

6. **There is no way to delete one person's data.** Removing an account
   anonymises their responses — attribution and receipts are rewritten to name
   nobody — but the answers themselves stay, and cannot be picked out again
   afterwards. That is the design, not a gap: once a response is genuinely
   anonymous there is no "one person" left to delete it for.

7. **A rostered cadet can deny service to the detachment** by looping the bundle
   call. Apps Script allows **thirty simultaneous executions** across the whole
   account, and every read and every submission takes one of them, so a loop can
   hold the pool open and refuse everybody else while it runs. No rate limiting
   and no detection. Trivial to do, unlikely to happen, cheap to add later.

   **This entry used to say the attack drained "roughly 90 minutes of runtime a
   day, shared by everyone." That was wrong**, and it was wrong in a way worth
   recording, because the same mistake was made twice. Google's 90-minute figure
   is the *triggers* total runtime for a consumer account. A web app request is
   not a trigger execution and is not charged against it; there is no published
   daily runtime allowance for web apps at all. What bounds this app is the
   thirty simultaneous executions above and six minutes per execution.

8. **The audit trail protects against everyone except the folder owner**, who is
   now the only account with Drive access. Always true; sharper now.

9. **Sessions last eight hours.** They die with the tab, so a closed browser is
   safe, but a tab left open in a shared office stays signed in all day.

10. **An instructor's counts include spaces they cannot read.** `overview` is open
   to instructors and `readStats` deliberately counts across every space, so the
   totals on an instructor's panel include cadre and commander requests. Counts
   only, never content — but it means an instructor can tell that the commander
   has filed something. Undecided rather than broken: narrowing it costs the
   detachment-wide totals that make the number useful.

11. **An unrecognised space is filed as `shared`.** `spaceOf` falls back to the
    least restricted space when a request names one it does not know. Safe for
    reads, and the wrong direction for writes: a request meant for the
    commander's space, with its space mistyped, lands where every instructor can
    read it. Refusing would be the safer default; changing it needs a check that
    no fielded record relies on the fallback.

Checked and clean: the proxy logs no personal data, there are no runtime
dependencies, hash fragments are not sent in `Referer` so join links do not leak
through it, and the roll-up index files — which do duplicate response content —
are filtered out of every proxy read.

### Carried forward from the pre-review pass, 11 Sep 2026

Found and deliberately not taken. None blocks the beta.

- **The three public pages do not use the design system.** `about.html`,
  `privacy.html` and `terms.html` each carry the same 85 lines of inline CSS,
  byte for byte, and none links `css/styles.css`. Three copies to keep in step by
  hand, in the pages a stranger sees first.
- **The clone is 44 MB** for a project with no build step and no dependencies,
  because fifty-odd PDF revisions and five `.pptx` blobs are in history. Only a
  history rewrite fixes it, which is not worth doing before a review.
- **There is no CI.** Deployment is a push to `main`, and the README notes branch
  builds have silently failed to trigger twice. Nothing in the repository shows
  how the site is published, and nothing runs `npm test` but a person choosing to.
- **Coverage still thin in four places**: the cadet's submission path *through the
  proxy* has no client-side test, no browser test signs in as a genuinely rostered
  cadre account (they edit `sessionStorage.roles` instead, which skips the whole
  roster→session seam), `anonymiseInDrive` — direct mode's deletion sweep — has
  none at all while its proxy twin has seven, and `js/storage/folder.js` has none.
- **The join journey is untested end to end.** Every station on it is covered —
  the link builds and parses, the join screen renders on a device that has never
  been set up, a truncated link is refused, an added account signs in and gets
  its role — but nothing drives the whole road: open a link on an unconfigured
  device, apply it, sign in, see assigned feedback. Found by walking an external
  person through it by hand, which is the only thing that has exercised it.
- **Several unit checks are regexes over source** where the behaviour harness
  could now run the thing instead. `tests/unit/scope.test.mjs` also asserts that
  setup no longer takes a pasted folder link by grepping only `setup.js` — the
  input still exists in `settings.js`, so the guarantee it is named for holds in
  one file rather than across the app.

### Open questions, awaiting decisions

These are the ones actually blocking or shaping work, not idle curiosities.

- **Privacy policy specifics:** contact address, retention period, and how cadre
  access is disclosed to cadets.
- **What the company is called.** No longer blocks anything technical: the
  domain is bought and the privacy policy and terms are published under it. It
  remains open for the publisher line in `NOTICE` and `privacy.html`.
- ~~**Whether the deployment record is collected manually or by the app.**~~
  **Settled: neither.** Nothing is transmitted. The only record is what an
  administrator supplies by contacting support.
- ~~**Why Google refuses to add some accounts as test users.**~~ **Answered:**
  some Google accounts do not permit unverified apps at all. A standing
  limitation, not a fault to chase.
- ~~**Whether all Drive access moves behind the proxy.**~~ **Done.** Cadre and
  cadets reach nothing in Drive; only the folder's owner holds a token, and only
  for files this app created.
- ~~**Whether `drive.file` is non-sensitive or sensitive.**~~ **Answered:
  non-sensitive**, per [Google's Drive scope list][s]. No verification is
  required to publish, at any number of users.

Not yet built:

- **Trends across terms.** Everything today analyses one filtered slice. Asking
  "is this instructor improving year on year" needs a time series the app does
  not yet assemble.
- **Per-instructor baselines.** Comparing a score against that instructor's own
  history, rather than against the flight, needs the trend work first.

### Where the loop closes, and why it is not a feature

Response rates in a second term depend on whether cadets believe the first term
mattered. It would be easy to read that as a missing feature — a "you said, we
did" screen — and to log it as the highest-value thing the app does not do.

**That reading is wrong, and this section exists to stop it being reintroduced.**

A cadet learns their feedback was used by watching the instructor teach
differently. The brief is tighter, the drill sequence changed, the thing that was
confusing last block is explained first this time. That is the loop closing, and
it closes in the room, in front of them, without software involved. No
notification asserting that a change was made carries the same weight as
observing one — and an app that claimed credit for a change it cannot verify
would be worse than silent.

So this is **out of scope by nature rather than deferred by schedule**. The app's
job is to collect feedback honestly, analyse it usefully, and put it in front of
the person who can act on it, to the standard academic feedback practice expects.
It does that. What happens next is instruction, not technology, and the
detachment already has the people for it.

Anyone picking this up should not build a "you said, we did" feature here.

### The rating scale

**Cadets pick a word. The number behind it is what gets averaged, and they
never see it.** `SCALE_ANCHORS` in `js/config.js` defines both at once:

```
1 Detrimental   2 Alarming      3 Unfavorable   4 Minor        5 Neutral
6 Slight        7 Favorable     8 Major         9 Outstanding
```

All nine points are named, so the full 1-9 resolution is actually reachable.
The vocabulary alternates by design: **odd points carry the direction**
(Detrimental → Unfavorable → Neutral → Favorable → Outstanding) and **even
points carry the magnitude** of the step either side of centre: Minor (4)
mirrors Slight (6), and Major (8) is the strong step on the favourable side.

Point 2 deliberately breaks that symmetry. It was "Significant", the mirror of
Major (8), and out of context that word reads as neutral or even positive - a
cadet scanning the row had only the position to tell them it was the
second-worst option available. **"Alarming" carries its own direction**, so the
harshest end of the scale cannot be picked by mistake. Losing the 2/8 pairing is
the price, and it is worth paying at the end where a misread matters most.

Position in the row supplies direction for the remaining magnitude words: "Major"
between Favorable and Outstanding reads as a large positive. The options are
therefore always rendered in numeric order and never re-sorted, and on a narrow
screen they stack in a single column rather than a grid, so "the next step up"
stays unambiguous.

A visible number would invite people to average it in their heads while
answering, so cadets never see one. Instructors see both: the response viewer
shows the word and its value, the mean is captioned with the word it reads as, and
CSV export emits a numeric column and a word column per question.

This object **drives the UI directly** - one option per entry, so changing the
vocabulary or the number of points needs no code change. Every form records the
anchor set it was built with, so changing the wording later leaves issued
feedback untouched: old responses keep their original words and numbers and stay
comparable among themselves. Forms created before the word scale existed still
render as numbers.

`nearestAnchor()` maps a computed score back to a word for reporting. Ties round
**down**, so a mean is never described more favourably than it earned: a mean of
6.5 reads as "Slight", not "Favorable".

---

## How this was built

Direction, product decisions and the AFROTC domain knowledge are the author's.
The implementation - code, tests, and most of the documentation - was written
with Claude (Anthropic) working from that direction, decision by decision. Most
commits carry a `Co-Authored-By: Claude` trailer, so which changes were written
that way is visible in the history rather than summarised here.

Recorded because it is true and checkable, and because a detachment's IT
reviewer reading this code is entitled to know how it was produced. Copyright
and responsibility sit with the author either way - see [NOTICE](NOTICE).

## Licence

Apache License 2.0 - see [LICENSE](LICENSE) and [NOTICE](NOTICE).

Permissive, with an explicit patent grant. A detachment may deploy it, modify
it, and keep running its own copy indefinitely with no obligation back. That is
the point: the software exists to fix a specific problem for AFROTC units, not
to be sold, and a unit should never be in a position where its feedback records
depend on the goodwill of whoever maintains this.

There are no runtime dependencies to license around - no libraries, no
frameworks, no CDN. The only external code loaded at runtime is Google Identity
Services, which is not distributed here.
