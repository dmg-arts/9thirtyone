# The submission server

A small Google Apps Script that runs inside your detachment's own Google account
and files cadets' feedback for them.

**About 15 minutes to deploy. Required &mdash; the app cannot field without it.**

---

## Why bother

This used to be a choice, and the choice is gone: under `drive.file` a cadet's
device cannot reach a folder it did not create, so without this script a join
link cannot set up anyone else's device at all.

It is worth knowing what the old arrangement cost, because it is why the script
exists. A cadet's phone wrote their response straight into your Drive folder.
Google requires **Editor** permission to write, and Drive has no
write-without-read. So every cadet who could submit could also:

- open the folder and read **every response to every form**, including anonymous ones
- line up receipt and response timestamps to work out **who wrote what**
- **alter or delete** other cadets' feedback
- **delete the audit log**, which exists specifically so deletions leave a trace

The app's anonymity design is real inside its own screens and would be worth
nothing against a cadet who opened Drive directly.

With the proxy, cadets need **no Drive access at all**. They never see the
folder, and they are never asked to approve access to their own Google Drive —
which also means they never meet the alarming full-Drive consent screen.

**Nobody but the folder's owner needs Drive access.** Cadre reads *and* writes
come through this script now, which means nobody but the folder's owner is asked for Drive access
at all
in proxy mode — no verification, no annual assessment, and no unverified-app
warning for anyone.

---

## Before you start

You need the two values from your existing setup:

| Value | Where it is |
|---|---|
| **Folder ID** | The long string in your Drive folder's URL, after `/folders/` |
| **Client ID** | Settings → Storage, or Google Cloud → Credentials. Ends `.apps.googleusercontent.com` |

**And one requirement, not a value: two-factor authentication must be switched on
for the account that will hold this script.** That account holds the Drive
folder, the script and the deployment — which means it holds every cadet's
feedback. Everything in this document about who can read what assumes exactly one
account has that access and that nobody else can get into it. A password alone
does not make that true. Set it up before step 1, not afterwards.

**No DoD or Air Force issuance requires this, and that is not a gap.** The
DoDIs and DAFMANs on authentication are scoped to DoD networks and DoD
information systems, and this is neither — it is a detachment's own Google
account holding feedback from students who are not DoD employees. The
requirement here is ours. It rests on the paragraph above rather than on a
citation, which is the stronger position: the reader can verify it by looking at
the account they just created.

The policy that may genuinely bind is the institution's, not the Department's. A
university with rules for accounts that handle student records may already
require multi-factor authentication on this one. That is worth checking, and it
is the only authority likely to apply.

---

## 1. Create the script

1. Go to **[script.google.com](https://script.google.com)**, signed in as the
   account that **owns the Drive folder**. This matters: the script writes files
   as whoever owns it.
2. **New project**. Name it `9ThirtyOne Server` — the same name the setup guide
   uses, and the term the style guide prefers over "proxy" in anything a
   detachment reads.
3. Delete the contents of `Code.gs` and paste in this folder's `Code.gs`.
4. Save.

## 2. Configure it

1. **Project Settings** (gear, left sidebar) → **Script Properties** → **Add
   script property**, twice. Names are case-sensitive:

   | Property | Value |
   |---|---|
   | `FOLDER_ID` | the detachment's 9ThirtyOne folder id — in Drive's URL after `/folders/` |
   | `CLIENT_ID` | `536562746421-uf9hu736m0bq0t41s0ck8h9fmu9ggkos.apps.googleusercontent.com` — the same for every detachment |

2. **Save script properties.**
3. Open `Code.gs`, choose `checkSetUp` in the function dropdown, and **Run** once.
4. Google will ask you to authorise the script — your own script asking for your
   own Drive. Review and allow.
5. The log should say `Configured and authorised.` with the folder's name. If it
   throws, the folder id is wrong or this account does not own that folder.

> Configuration is done in the properties UI rather than by editing code, because
> editing code failed silently: **Run executes the last _saved_ file**, so pasting
> values and pressing Run without saving threw on a guard and stored nothing,
> while the endpoint went on reporting "not configured" with no clue why.
>
> `checkSetUp` does not configure anything. It exists because the properties UI
> cannot trigger Google's Drive authorisation prompt, and only running code that
> touches Drive can. Skip it and the missing permission surfaces at the first
> cadet submission instead.

## 3. Deploy it

1. **Deploy → New deployment**.
2. Click the gear beside *Select type* and choose **Web app**.
3. Set:
   - **Execute as: Me** — the whole point; files are written with your access
   - **Who has access: Anyone** — cadets are not in a Workspace domain, so there
     is no narrower option that works
4. **Deploy**, authorise if asked, and copy the **Web app URL**. It ends in
   `/exec`.

> **"Anyone" sounds wrong. It is not.** The URL is public, and the script refuses
> everything that does not carry a valid Google ID token for an account on your
> roster. It verifies that token with Google on every request. Access is decided
> by your roster, not by the obscurity of the URL.

> **Use the `/exec` URL, not `/dev`.** The `/dev` one only works for you and will
> fail for every cadet. The app refuses it with an explanation if you paste it.

## 4. Point the app at it

1. In 9ThirtyOne: **Settings → Submission server**.
2. Paste the `/exec` URL and press **Save and test**. It checks the deployment is
   reachable, is the right script, and is configured — so you find out now rather
   than when a cadet cannot submit.
3. Go to **Database Administration → Invite people** and send the new join link.
   It now carries the proxy, so anyone who joins with it submits through the
   script and is never asked for Drive access.

## 5. Folder access — take back what nobody needs, and keep it that way

> **Only if you are upgrading an install from before 0.8.** A fresh install has
> never shared the folder with anyone, so there is nothing here to take back.

The proxy stops *new* exposure. It does not revoke what you already granted.

1. Open the Drive folder → **Share**.
2. Remove **everyone except yourself**. Cadets and cadre both reach their data
   through this script now, so nobody else needs the folder at all.
3. Re-send the join link to anyone already set up, so their device switches to
   the proxy. Until they open it, their app still tries to reach Drive directly
   and will simply stop working once you remove their access — which is safe, but
   confusing if nobody warned them.

**And then it stays that way. The folder is shared with nobody, permanently.**
This is the standing configuration, not a step you complete once. Every claim in
this document and in the security model rests on it: the proxy decides who may
read what, and it can only decide that if there is no second path to the files.
One Editor added for convenience — to let somebody "just grab the responses" —
retires the whole access model, because that person then reads every space,
including the commander's, with nothing recording that they did.

**Direct mode is not an option for a detachment with cadets.** Running without the
proxy requires giving every cadet Editor access to the folder, which means giving
every cadet every other cadet's feedback. It exists for a single-owner install
with no cadet accounts and for development. If you have cadets, you run the
proxy; that is what makes proxy mode load-bearing security rather than a
performance choice.

---

## After you change the script

Apps Script keeps serving the *deployed* version, not the saved one. After
editing, go to **Deploy → Manage deployments**, click the pencil, set **Version**
to *New version*, and **Deploy**. The URL stays the same.

Editing and forgetting to redeploy is the most common reason a fix appears to do
nothing.

**Check which version a detachment is actually running.** The script reports
`PROXY_VERSION` over `doGet`, so there are two ways to read it back: in Settings,
paste the proxy URL and press **Save and test** — the confirmation names the
version — or, for a detachment you cannot reach, ask them for
**Settings → Download diagnostics**, where it appears as `proxy.deployment.version`.
Either way it is what distinguishes a detachment that redeployed from one that
pasted the file and stopped.

---

## If the account changes hands

A detachment outlives whoever set it up, so the folder and the script eventually
move to the next person. Measured, not assumed:

- **The `/exec` URL survives a transfer** — but only if the new owner opens
  **Deploy → Manage deployments** and re-deploys *in place*. The deployment id
  stays the same, so every installed device and every unredeemed join link keeps
  working.
- **What must not happen is *New deployment*.** That mints a different id, which
  strands every device already set up and every join link already handed out.
  There is no way to move them back; everyone has to be re-joined.
- **The script keeps running as the original account** until that re-deploy. So a
  handover that stops at "I transferred the folder" leaves the proxy reaching
  Drive as somebody who may no longer be at the detachment.

Take the outgoing owner's roster account to `active: false` rather than deleting
it, so the audit trail still resolves the entries they wrote.

Two cautions. A **Workspace** account (a `.edu` or organisational one) may refuse
to transfer ownership outside its own domain at all, which is a decision for that
university's administrators and not something this app can work around. And
**verify the handover by opening the Drive folder as the new owner**, not just by
loading the app — `doGet` answers happily from a deployment whose Drive access
has quietly gone.

---

## Email notification (optional, off by default)

When a cadre member issues a feedback request, the script can email the cadets it
is addressed to, saying only that something is waiting. It exists so cadets stop
opening the app to check, which costs an execution every time.

**It is off unless two Script Properties are set**, and setting them needs **no
redeploy** — properties are read on every execution:

| Property | Value |
|---|---|
| `NOTIFY_EMAIL` | exactly `on`. Anything else, including `true` or `yes`, is off. |
| `APP_URL` | where the app is served from, e.g. `https://9thirtyone.app/`. Must start `https://`. |

Then run `checkSetUp` once from the editor. That is where Google asks for the mail
authorisation, with somebody watching, and where the log tells you how many
recipients the account has left today — **100 means consumer Gmail, 1,500 means
Workspace**.

**What the message contains:** that a request was issued, its reference, a due
date if it has one, and a link. **What it never contains:** the title, the event
name, the questions, who the feedback is about, the detachment's name, or any
other cadet's address. The subject line is identical for every request in every
detachment, so the arrival of the message discloses nothing on its own. The
reason is that the wording of a feedback request is the disclosure, not the
response to it — a commander-space request that mailed its own title would carry
restricted content into a personal inbox.

**When it sends:** once per request, when it first becomes open. Saving a draft
sends nothing, editing an open request sends nothing, and closing and reopening
sends nothing. A request dated to open later is never announced, because nothing
re-examines it — issue it on the day if cadets should be told.

**When it does not send:** the switch is off, `APP_URL` is unset or not `https://`,
the remaining daily quota will not cover everyone addressed, or nobody addressed
has a usable address on the roster. In every case the issuance itself still
succeeds — a notification is a convenience and must never cost a cadre member
their feedback request.

| Symptom | Likely cause |
|---|---|
| No cadet got anything | `NOTIFY_EMAIL` is not exactly `on`, or `APP_URL` is unset |
| Some got it, some did not | The others have no address on the roster, or are deactivated |
| Nobody got it and the log mentions quota | The day's recipients are spent; it sends all or nothing |
| Nothing for a request issued days early | Post-dated requests are not announced; re-issue on the day |
| An edit sent nothing | By design — only the first open sends |

The scope this adds is `script.send_mail`, which is send-only. `GmailApp` is
deliberately not used: it would need full access to the owner's mailbox.

---

## What it serves

Every action is named and carries its own role requirement. **The caller never
names a file** — it names an intention, and the script decides whether this
account may have it. That is the whole access model: a generic "read this path"
call would put the decision back in the browser, which is the arrangement being
replaced.

| Action | Who | What comes back |
|---|---|---|
| `bundle` | student | Their assignments, the forms to render them, what they have already answered. Issued work only — a draft, or a request dated to open later, is not sent to the device at all |
| `submit` | student | Writes one response and its receipt, under a lock |
| `catalog` | instructor and above | Forms and requests |
| `responses` | instructor and above | Responses and receipts for one request |
| `allResponses` | instructor and above | Every response, for analysis across forms |
| `roster` | instructor and above | The roster |
| `overview` | instructor and above | Org record and headline counts |
| `people` | instructor and above | Feedback grouped by the person it reflects on, **narrowed by role before it is sent** — an instructor gets their own, cadre the instructors they oversee, a commander everyone |
| `peopleSummary` | instructor and above | A cheap landing summary for that same view |
| `saveForm` `saveRequest` | instructor and above | Writes one record |
| `deleteForm` `deleteRequest` | instructor and above | Removes one, with its responses |
| `recordAudit` | instructor and above | Appends an entry; the actor comes from the token |
| `audit` | commander, admin | Audit entries, newest first |
| `identifyRespondent` | commander, admin | **Links an anonymous response to the cadet who wrote it.** Always audited — see *Breaking anonymity* below |
| `deleteResponse` | admin, commander | Removes one response, **reason required** |
| `accountCreate` `accountUpdate` `accountDelete` | admin | Roster changes, under a lock |
| `rollover` | admin | Advances the whole roster in one call |
| `auditPrune` | admin | Deletes audit entries past the retention window |

No action is reachable without roster membership. The script verifies the Google
ID token, finds the caller in `users/users.json`, checks the account is active
and then checks the role — in that order, before any action runs. An address
nobody added gets nothing, whatever it asks for.

### Locked spaces

Feedback lives in one of three spaces, and a space is a **separate folder**, not a
label on a record — which is what makes locked mean locked rather than hidden.

| Space | Folder | Who can read it |
|---|---|---|
| Detachment | `requests/` `responses/` | Instructors, cadre, the commander |
| Cadre only | `cadre/…` | Cadre and the commander |
| Commander only | `commander/…` | The commander alone |

A read is *scoped* to the caller rather than filtered afterwards: a folder this
account cannot reach is never opened, so there is nothing to sift. The space comes
from the stored request, never from the request body, so naming a request you
cannot see returns nothing rather than redirecting you somewhere you can. And
feedback cannot be moved between spaces once it exists, because moving it would
carry its responses somewhere they were never meant to be readable.

Cadets are offered requests from **every** space — a commander's feedback request
is still meant to be answered — and their answer is filed in that request's own
space. What a cadet never receives is anyone's responses, so being asked never
leaks what was said.

**At most two commanders**, enforced here under the lock rather than in the app.
Two so a change of command overlaps: the outgoing and incoming commander both
hold it during the handover. The space belongs to the detachment, so the
designation moves and the records stay.

**A detachment always keeps one administrator.** Deleting the last admin account,
or taking the role off the last account holding it, is refused here for the same
reason as the cap above: the app is the thing being guarded against. The console
refuses it too, and that refusal is worth exactly what a public endpoint chooses
to honour. It matters more than the cap because it cannot be undone from inside
the app at all — an empty roster is claimed by the first person to sign in, but a
roster with people and no administrator is claimed by nobody, and the only way
back is editing `users/users.json` by hand in Drive.

Roll-up index files (names beginning `_`) are never served. They are caches the
app rebuilds for itself, and handing them over would invite the client to trust
them as though the server had vouched for them.

`allResponses` is the one call that can get large. A detachment with a term of
feedback is comfortably inside Apps Script's limits; it is the first thing that
will need paging if one runs for years.

### Breaking anonymity, deliberately

`identifyRespondent` links an anonymous response to the cadet who wrote it. It
exists because a detachment can be legally obliged to identify an author — a
disclosure that triggers a reporting duty, or a law-enforcement request it cannot
refuse — and the alternative to a controlled, audited action is somebody doing
the same join by hand in Drive, where nothing records that it happened.

What constrains it:

- **Commander or administrator only.** Commander as well as admin because an
  administrator reaches only the shared space, so an admin-only action could not
  identify the author of a response to a *commander's* request — the case where
  the need is most likely to be real.
- **Space access still applies.** `mayReach` is checked like any other read, so
  an administrator stays confined to the shared space.
- **Every call is audited**, including the ones that find nothing. The audit
  entry names the actor from their token, not from anything the browser sent.
- **It is a deliberate action, never a side effect.** No screen reaches it while
  browsing responses; nothing calls it to render a page.

What it does not do: it does not weaken the three-response threshold, change what
is stored, or make any other read identify anyone. The response record still
carries no name. The join is possible because a receipt and a response from the
same submission share a moment in time, which is the unavoidable cost of being
able to say who still owes feedback.

**Be straight with cadets about this.** The honest claim is that their answers are
not attributed and cannot be read back to their name in the ordinary course of
using the app, not that identification is impossible. A detachment that promises
the second has promised something no software in anyone's custody can deliver.

### Audit retention

Audit entries are kept for **24 months**, then pruned by `auditPrune`. Twenty-four
months because that is about the length of an instructor's tenure, so the log
outlives the people it records. Pruning happens at the July boundary, which makes
24 months a floor rather than an average — an entry written in August survives
nearly three years.

Nothing prunes automatically. `auditPrune` is an administrator action and has to
be run.


## Limits

- **Quota.** The ceilings that apply here are **thirty simultaneous executions**
  across the account and **six minutes per execution**. Every read and every
  submission takes one of those slots for as long as it runs, so what matters is
  how many calls each person makes and how long each one holds a slot — not a
  daily total. A detachment of fifty is nowhere near either limit.

  Google publishes a 90-minute-a-day runtime figure for consumer accounts and an
  earlier version of this section quoted it. **It does not apply to this script.**
  That quota covers *triggers* — scheduled and event-driven runs — and this script
  has none; a web app request is not charged against it. The daily limit that does
  apply is 20,000 UrlFetch calls, spent one per sign-in token and cached for the
  life of the token, which is why a stranger cannot drain it by shouting at the
  endpoint.

  **One daily total does apply, once notification is switched on:** Google allows
  **100 email recipients a day** on a consumer Gmail account and **1,500** on a
  Workspace one. Fifty cadets is **two** all-cadets issuances per day on a
  consumer account, and the script sends nothing at all rather than part of a
  flight when the remaining quota will not cover everybody.
- **Folder maintenance is not offered here.** Backup, restore, wipe, reindex and
  migrate act on the whole folder, and an endpoint that could empty a
  detachment's records on request is not one worth having. They stay with
  whoever owns the folder — which is the account this script runs as, so
  someone always can.
- **It does not re-validate answers** against the form definition — the app does
  that. What the script enforces is *who* may write and *how often*, which is the
  part a browser cannot be trusted with.
- **One submission per cadet per form** is enforced here under a script lock,
  which makes it a genuine rule rather than a convention. This is stricter than
  the app alone can be.

## Troubleshooting

| What you see | What it means |
|---|---|
| "returned a sign-in page instead of an answer" | Deployment access is not set to **Anyone**. Fix and redeploy. |
| "That is the test URL" | You copied the `/dev` address. Use `/exec`. |
| "deployed but not configured" | `FOLDER_ID` / `CLIENT_ID` are not set in Project Settings → Script Properties, or are set on a *different* script project than the one this URL deploys. |
| "is not on this detachment's roster" | Correct behaviour — add the address in Database Administration. |
| Cadets see an empty feedback list | Their join link predates the proxy. Re-send it. |
| A change to the script did nothing | You saved but did not redeploy a new version. |
