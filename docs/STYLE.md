# 9ThirtyOne Content Lexicon

*Source of truth for terminology and voice: what the setup guide, README, `privacy.html`, the introduction deck and the app's own screens are checked against, so they stop independently rewording the same facts. This file is meant to be read mechanically, not argued with.*

*Applied by hand. There is no build step that reads it and no shared copy module — if the same wording drifts apart again in more than a couple of places, that is the argument for building one, and `ROLE_LABELS` in `js/config.js` is where it would start.*

*Why the app exists, and for whom, is `WHY.md`. This file governs the words; that one governs the argument.*

---

## 1. Term table

| Preferred | Never use | Scope |
|---|---|---|
| Cadet | "Student" | Visible text only³ |
| Submission server | "Submission proxy" | Visible text only¹ |
| Cadre | "Instructor" as a stand-in for cadre; any cadet described as cadre | Visible text only |
| AS / Aerospace Studies | — | Visible text only |
| LLAB / Leadership Laboratory | — | Visible text only |
| Crosstown universities | "Affiliated schools" | Visible text only |
| Det Google Account | "The detachment's account" (ambiguous with a personal one) | Visible text only |
| Space | "Area," "folder," for what a role can or can't reach | Visible text only |
| Panel | "Dashboard" — and never for what should say *space* | Visible text only |
| Roster | "User list" | Identifiers too² |
| Disclosure threshold | "Privacy threshold," "anonymity cutoff" | Visible text only |
| Anonymised export | "The archive" — different object, see §2 | Visible text only |
| Join link | "Invite link" | Visible text only |
| Username | "Handle" | Already consistent⁴ |
| Feedback request | "Form," when what's meant is one issued instance rather than the template | Visible text only |
| Teaching on Purpose | — | Visible text only; pitch-level material only, see §5 |

¹ `proxy.js` and other code identifiers may keep "proxy" — this row governs what a person reads, not the file that implements it.
² "Roster" the term maps to the `users/` folder, which holds the live data. `roster/` is the legacy folder migrated into `users/` on setup — a consistency pass should not rename `users/` toward `roster/`; that direction is backwards.
³ AFROTC's own word, and the one the beta detachment uses. Visible text only: `ROLES.student`, the `/student` route, `students.json`, `js/views/student.js` and `nine31.student.prefs.v1` are stored or addressed identifiers and do not move — only `ROLE_LABELS.student` changes, which is the seam that exists for exactly this. The gap between the id and the label is deliberate; there is a comment in `js/config.js` saying so.
⁴ This row previously ran the other way — "Handle" preferred, "Username" banned — on the reasoning that username is ambiguous with the sign-in identity. Reversed by decision: the sign-in identity is the *email*, and the app, the roster, the setup guide and the on-disk field have all said `username` from the beginning. Keeping "handle" would have meant a migration across ~344 sites to introduce an ambiguity nobody had reported. The few identity-sense uses of "handle" that existed were changed to username instead.


### Spelling

**en-GB, everywhere a person reads it** — *anonymised*, *organisation*, *authorised*,
*recognise*. The app's own strings already are (`js/views/instructor.js` "Export anonymised
records", `js/export-anon.js` `nine31-anonymised`), as are `privacy.html`, `terms.html`,
`about.html` and all four documents in `tools/docs/`.

Recorded because this file itself drifted: it prescribed *"Anonymized export"* while
everything it governs said *anonymised*. Code identifiers are exempt — they are addressed,
not read.

**"Centralised", not "centralized"** — settled Oct 2026 against the en-GB rule below. The phrase "centralised detachment model" in `about.html` is *our* description of how AFROTC organises detachments, not a doctrinal term being quoted: "Crosstown universities" in the same sentence is capitalised because it is AFROTC's, and this is not. If anyone finds it in an AFROTC publication spelled with a *z*, quote it and capitalise it like Crosstown.

**The nine rating anchors are exempt, and stay US-spelled.** `SCALE_ANCHORS` in
`js/config.js` reads *Unfavorable* (3) and *Favorable* (7). The reason is not cost:
`drawCreator` in `js/views/formCreator.js` builds every scale question with
`anchors: { ...SCALE_ANCHORS }`, so
the vocabulary is **snapshotted into each form** and old responses keep the wording they
were collected under. Changing a label therefore forks the corpus instead of migrating it —
one detachment would hold forms spelled both ways, and no amount of care fixes the ones
already stored. That makes these values closer to a data schema than to copy, the same
reasoning that exempts `js/analysis/lexicon.js`.

The consequence worth stating, because it looks like a mistake and is not: **prose about
the scale is still en-GB, while the labels are quoted verbatim.** The comment above
`SCALE_ANCHORS` does both in one sentence — it lists *"Detrimental, Unfavorable, Neutral,
Favorable, Outstanding"* as labels, then calls 8 "the strong step on the *favourable*
side" as ordinary prose. That is correct. Do not reconcile them.

---

## 2. Object definitions

**Cadet** — A member of the detachment, from any of the schools it serves, who answers feedback requests. The word for a person; the stored role id behind them is still `student` and does not move (§1, note 3). An upperclassman cadet may also instruct, which is a job rather than a different kind of account.

**Detachment** — An AFROTC unit at a host institution, serving cadets from that school and its Crosstown affiliates. The organisational and Drive-ownership boundary the whole app is scoped to: one detachment, one Det Google Account, one 9ThirtyOne folder.

**Space** — A restricted area of the detachment's data that only certain roles can reach. The cadre space and the commander space are separate folders, not filtered views, enforced by the submission server rather than by what a screen chooses to show.

**Panel** — The screen a role works from: the Instructor Panel (detachment-wide feedback) and the Cadre Panel (the same screen, pointed at the restricted spaces). A panel is what you're looking at; a space is what it's showing you.

**Form** — A reusable template of questions an instructor builds once and can issue again without retyping it, so results stay comparable across terms and years.

**Feedback request** — One instance of a form issued to a specific cadet or group, carrying its own ID and due date. This is what a cadet actually opens and fills out.

**Response** — What a cadet submits against a feedback request: ratings and written answers, stored as its own file.

**Receipt** — The record that a specific cadet submitted, kept in a file separate from what they said. This is what lets completion be tracked without attributing content to a person.

**Roster** — The list of who may sign in and what they're allowed to do. Not a credential store — nothing in it is secret — and edited by an administrator, never by the person it describes.

**Safety screen** — The automatic check of every written answer against word lists for hazing, harassment, discrimination, violence, self-harm, and substance and integrity concerns. It matches words, never meaning.

**Disclosure threshold** — The minimum number of responses (3) required before anonymous results become visible at all. Below it, only the completion count shows.

**Join link** — The link that sets up a new device without running the setup wizard. It carries the Client ID, the folder, and the submission server, so a cadet signs in once and lands on their feedback with nothing typed.

**Submission server** — The Apps Script running inside the detachment's own Google account that files a cadet's feedback for them, so their device never needs its own Drive access. Called "proxy" only in code and developer-facing text describing the technical pattern — see §1.

---

## 3. Voice rules — before / after

> A rewritten sentence teaches more than a paragraph of adjectives.

- **Before:** "Cadet/Student feedback is fully anonymized."
**After:** "Anonymous results are held back until enough people have answered that no one response can be picked out — below that line, only the completion count shows."

- **Before:** "9ThirtyOne does not collect user data, nor is it stored on the user's device."
**After:** "The app collects no data from individual users — cadets, instructors, cadre. What briefly touches the device is only what's needed to work offline, queued locally and cleared once it syncs."

- **Before:** "Works for detachments with affiliated schools."
**After:** "Built for a detachment answering to several Crosstown universities, with no single school's IT system to rely on."

- **Before:** "The submission proxy keeps things anonymous."
**After:** "The submission server is what makes 'anonymous' mean anonymous from other cadets, not just from the screen you're looking at."

- **Before:** "Feedback is collected safely and securely."
**After:** "Every written answer is checked against word lists for hazing, harassment, and other safety concerns — a match is flagged for cadre to read now, even before enough responses exist to normally show anything."

- **Before:** "This app has no vendor and no server."
**After:** "There's no vendor to depend on and no server of ours — everything runs inside the Google account the detachment already owns."

---

## 4. Non-negotiable claims

**Locked — from the repo, do not soften:**

1. **The safety screen matches words, not meaning.** A clear screen is never proof nothing was reported; a match is never proof something was.
2. **There is no channel by which individual user data reaches the app's publisher.** Never hedge this to "we try not to collect data" or similar — it's a property of the design, not a policy.
3. **Anonymous results are withheld below exactly three responses.** Not "enough," not "several" — the number is a verifiable engineering guarantee, and vaguing it up loses the thing that makes it checkable.

4. **Removing names cannot change what someone wrote.** (`privacy.html`, "What anonymity cannot do") — distinct from claim 3; worth protecting separately because it is the caveat that keeps claim 3 honest.
5. **The app can only reach files it created itself.** The `drive.file` scope — the `SCOPE` constant in `js/storage/drive.js`. A specific, checkable security claim — generalising it to "the app only accesses what it needs" quietly loses the thing that makes it verifiable. Note it is *narrower* than "only the Drive owner can see the folder" — but as of the mandatory submission server (setup guide Part 6) that broader claim is also true: the folder is shared with nobody, and cadre and instructors reach it through the server rather than holding Drive access of their own. Do not merge the two. The `drive.file` claim is about what the browser app *could* reach and is pinned to a constant; the sharing claim is about how one install happens to be configured, and an administrator can change it by hand in Drive.

6. **The notification says that a request exists and nothing about what it asks.** Added Oct 2026 with the optional email feature. The message carries a reference, a due date and a link — never the title, the event name, the questions, or who the feedback is about, because *the wording of a feedback request is the disclosure, not the response to it.* A commander-space request that mailed its own title would carry restricted content into a personal inbox. Pinned by a source check in `tests/unit/proxy.test.mjs` and a seeded search in `tests/proxy/behaviour.test.mjs`.

**Two locked claims that the email feature does *not* break, written down so nobody softens them out of caution:**

- **Claim 2 survives.** The mail goes from the detachment's own Google account to a cadet on its own roster. Nothing reaches the publisher, who still has no copy of any address.
- **Claim 5 survives.** `script.send_mail` is a scope on the Apps Script project, which is a different OAuth client from the browser app. The `drive.file` claim is about what the app in the browser can reach, and that has not moved.

**Overclaim guard — the one place our copy has been wrong rather than vague:**

7. **"No external dependencies" needs its exception stated.** The app bundles nothing: no third-party script tags, no build step, nothing in `js/` imported from `node_modules` (`package.json` pins test tooling only). But it injects Google's Identity Services script at runtime from `https://accounts.google.com/gsi/client` (`GIS_SRC` in `js/google-identity.js`, loaded for the Drive adapter too), because Google sign-in requires it.

   > Say: no third-party dependencies, no build step, no vendor libraries — the only external code is Google's own sign-in script, loaded from Google.

   Never say "no outside libraries" flat. A detachment's IT reviewer disproves it in five minutes and then has reason to doubt claims 1–5, which are true and matter far more.

7b. **"Works offline" is now true in both modes — reverted 1 Jan 2027, and the history is the point.** A cadet's answers are saved as they type (`js/drafts.js`) and a submission the proxy cannot be reached with is queued and replayed (`runSubmit` in `js/storage/queue.js`). Restored in `README.md`, `docs/WHY.md` (twice), `privacy.html`, `user-introduction.html` and `overview.html` — the same five the 23 Dec 2026 correction had touched.

   > Say: it works offline, answers are saved as you type, and a submission made with no signal is held and sent on its own. To a cadet, add that there is nothing to redo.

   **Two things that are still not true, so do not say them.** A replay needs a live signed-in session — a cadet whose session lapsed while offline must sign in again before the queue drains, so never promise the send happens with no further action ever. And a submission the server refuses outright is discarded, with a toast; "nothing is ever lost" overstates it.

   **Why this entry is kept rather than deleted.** For nine days five documents including the privacy policy and the cadet-facing introduction claimed a feature that did not exist, disproved by turning off wifi, and the cadet it misled lost their answers finding out. The full suite was green the whole time — it had never exercised proxy mode. A claim in a document is not evidence, and neither is a passing test that does not run the path. Before restoring a claim this guard has retracted, check that something red went green.

8. **Instructors read the whole shared space, and copy must not imply otherwise.** `allResponses` and `catalog` are open to the instructor role (`ACTIONS` in `tools/proxy/Code.gs`); only the By-instructor view is narrowed, server-side in `readPeople`. Confirmed open by decision on 23 Oct 2026, because a detachment's instructors are cadet upperclassmen teaching lowerclassmen and analysis is what the role is for — see the header of `js/people-scope.js`.

   > Say: every instructor can read the detachment's shared feedback, and By instructor shows them their own results.

   Never say an instructor sees "only the feedback they created", "only their own", or anything else that draws a wall between instructors. The cadre demo deck said "results for the feedback they created" on 22 Oct, which is how this guard came to be written: cadre would have repeated it to twelve cadet-instructors, and the first one to open Responses & analysis would have found it untrue. This is an overclaim of *confidentiality*, which is the expensive kind — a cadet who was told their words stayed with cadre has been misled about who reads them, and no later correction unreads it.

9. **Anonymity is not attribution-proof, and copy must not imply it is.** `identifyRespondent` in `ACTIONS` (`tools/proxy/Code.gs`) lets a commander or database administrator link an anonymous response to its author. Disclosed from 22 Dec 2026 by decision, after `how-to-guide.html` was found asserting that "no role anywhere in the app can reveal who wrote an anonymous answer" — which was false.

   > Say: an answer is not attributed, and nobody reads it back to a name in the ordinary course of using the app. The exception is a deliberate, role-restricted, always-logged action that exists for the cases where a detachment is legally obliged to identify an author.

   Never say *cannot be traced*, *impossible to identify*, *no one can tell who wrote it*, or *the link does not exist*. The stored record genuinely carries no name — that part is true and worth saying — but a receipt and its response share a moment in time, which is the unavoidable cost of being able to say who still owes feedback. **This is an overclaim of confidentiality, the expensive kind**, for the same reason as claim 8: a cadet told their answer could never be traced has been misled about something no software in somebody's Google account can deliver, and no later correction unreads it.

10. **Two-factor authentication on the Det Google Account is a requirement of fielding the app, not advice.** One account holds the folder, the submission server and every response, so every other access claim in the documentation reduces to "nobody else can sign into that account."

    > Say: a requirement. Hardware security keys, more than one enrolled, because a shared unit account whose second factor is one person's phone locks the detachment out the term they leave.

    Never soften it to "recommended", "strongly encouraged", or "best practice".

    **Do not go looking for a DoDI or DAFI to cite — the search was done on 22 Dec 2026 and came back empty.** Every DoD and Air Force issuance on authentication is scoped to DoD networks and DoD information systems, and this app is neither. Citing one anyway is the failure in guard 7: a reviewer disproves it by reading the issuance's own scope paragraph, and then has reason to doubt claims 1–5. Say instead that no such issuance requires it, that the requirement is ours, and that it rests on the architecture — one account holds everything, so a password alone does not make "only that account can read it" true. The only authority likely to actually bind is the **institution's** own rule for accounts handling student records, and copy should point the reader at that rather than assert one.

    A further reason not to reach for DoD policy here: the nearest issuances that *do* mention personal accounts are about not conducting official business in them. Raising that thread in an install guide invites "why is detachment feedback in a Gmail account?" — a question already answered by the data-residency reasoning, and reframing a settled decision as a doubt costs more than the citation would buy.

11. **Audit entries are kept for 24 months.** A specific number, protected for the same reason as claim 3: it is checkable. Pruning is an administrator action at a yearly boundary, so 24 months is a **floor, not an average**, and nothing happens automatically.

    > Say: kept 24 months, then removed by an administrator; roughly an instructor's tenure, so the log outlives the people it records.

    Never say "about two years", "indefinitely", or "until deleted".

12. **A cadet's device receives only issued feedback.** `buildBundle` (`tools/proxy/Code.gs`) drops drafts, and requests dated to open later, before the response is built — so an unissued form's questions and title never reach the browser. Added 28 Dec 2026, when the filter was found missing: the client hid both states at render and nothing stopped the device from holding them.

    > Say: a form that has not been issued is not sent to the device, so there is nothing on it to find early.

    Never extend the promise to *past-due* or *closed* feedback. Those are still sent, deliberately, so the cadet can read a card explaining why they cannot answer — a blanket "your device only holds what you can answer right now" is false, and the asymmetry is the design rather than an oversight. Never describe the old behaviour as harmless on the grounds that the list hid it: hiding at render is not a control against the person holding the browser, and saying so invites a reviewer to check.

---

## 5. Out of scope

- **README's own developer-facing rationale.** Written for future maintainers; not a target for voice-matching against user-facing copy. Its job is precision for engineers, not warmth for cadre.
- **Teaching on Purpose / the seminar business.** Belongs in pitch-level material only — the intro deck, a cadre/commander briefing, an eventual AFROTC HQ conversation. Never the setup guide, README, or privacy.html.
- **The maintainer receiving anything about a deployment.** No longer an open question: **nothing is transmitted.** The app reports no deployment, and the only record that exists is what an administrator supplies by contacting support, which `privacy.html` §5 already describes. Copy may state this flatly — it is a property of the design, not a policy. Do not reintroduce it as a trade-off to be weighed.
- **The engineering constants themselves** (the "3" in the disclosure threshold, the `drive.file` scope, the safety-screen word lists). This lexicon governs how they're described, never what they are.
- **The safety-screen patterns.** `js/analysis/lexicon.js` uses "cadet" *inside* its matching regexes and stopword list. Those were tuned to 100% precision and 80% holdout recall against a 600-sample corpus; rewording them changes what the screen detects and invalidates the results in `tools/tuning/README.md`. The `note:` fields in that file *are* in scope — they render to whoever reviews a flag.
- **The company name**, which is still open — it is the publisher line in `NOTICE` and `privacy.html`. **The product name is settled:** the app is 9ThirtyOne, on `9thirtyone.app`, and the rename has shipped. Earlier drafts of this file expected a second rename; it is not coming.
