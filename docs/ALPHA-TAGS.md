# Release provenance

Every tagged release, alpha and beta. Twelve annotated tags marked the alpha releases
between 21 and 24 August 2026, and the betas since are listed at the end of this file.
All of them are on the remote.

This file is not a rescue: nothing here is at risk. It exists because a tag is a poor place
to record *why* a release mattered. `git tag -l` gives twelve names and a one-line message
each; it does not tell you that four of them are a single movement, or what that movement
was for. The table below does.

**The commit SHAs are the durable part.** Every one is reachable from `main`, so
`git show <sha>` works whether or not a tag still exists anywhere.

## The releases

| Tag | Date | Commit | What shipped |
|---|---|---|---|
| `v0.4.0-alpha` | 2026-08-21 | `4639ec4` | First verified live installation; setup guide reworked from what it found |
| `v0.4.1-alpha` | 2026-08-23 | `29ad1b9` | Join links — cadets stop running the setup wizard |
| `v0.5.0-alpha` | 2026-08-23 | `3b7cea8` | The submission proxy — cadets stop needing Drive access |
| `v0.6.0-alpha` | 2026-08-23 | `3019acd` | Join QR code |
| `v0.6.1-alpha` | 2026-08-24 | `5a5796a` | "Check for updates" reports what it found |
| `v0.6.2-alpha` | 2026-08-24 | `6b103c5` | Dead code removed; Content Security Policy added |
| `v0.7.0-alpha` | 2026-08-24 | `05b7165` | Cadre **reads** move behind the proxy |
| `v0.8.0-alpha` | 2026-08-24 | `74084eb` | Cadre **writes** move behind the proxy, and Drive leaves the app |
| `v0.9.0-alpha` | 2026-08-24 | `7bc7a0c` | The cadre panel, and locked areas that are actually locked |
| `v0.9.1-alpha` | 2026-08-24 | `6678766` | Proxy executed in tests; records anonymised on deletion |
| `v0.10.0-alpha` | 2026-08-24 | `030a496` | Anonymised export |
| `v0.11.0-alpha` | 2026-08-24 | `2ae3aec` | Feedback reviewed by the person it reflects on |

## What the arc was

Four days, and one argument running through them. `0.4.0` was the first time the code
touched real Google Drive, and it exposed that every device ran the full setup wizard —
a cadet would have had to paste an OAuth Client ID on a phone before answering a form.
`0.4.1` answered that with join links.

`0.5.0` through `0.8.0` are one movement: the submission proxy arrives for cadets, then
takes over cadre reads, then cadre writes, until Drive access leaves the app entirely.
That was not tidying. Role checks in a browser cannot lock anything while every cadre
member holds Drive access to the same folder, so `0.9.0`'s locked areas were only
possible once the proxy owned the boundary — and narrowing the scope to `drive.file` as a
side effect removed Google verification and CASA from the cost sheet — see
[README.md](../README.md), under *Verification and the Client ID*.

Full SHAs, if the short ones ever collide:

```
4639ec449c30e3d8b44676eb4046a05274d3cf91  v0.4.0-alpha
29ad1b9dc76d005383b419588b22fd9015b5593b  v0.4.1-alpha
3b7cea8e74d48e6da1b259fc6afd627d79e81279  v0.5.0-alpha
3019acdd1adeb5d9d869ad1f96e7b8a99c16a3ac  v0.6.0-alpha
5a5796ac0c9cd716970275ec464d3a3b8eb6d0b0  v0.6.1-alpha
6b103c5a3445b8cadb902788b668d33a733e46e1  v0.6.2-alpha
05b716558ed7fcad94f99486ff93567feac219dd  v0.7.0-alpha
74084eb1b003984d3d73cebf3ef51b6757f4f3bd  v0.8.0-alpha
7bc7a0c4e161cb9a63b73be2f7170972627f7b42  v0.9.0-alpha
667876678d1fb06b2d802319e78a2c7cd7a02c64  v0.9.1-alpha
030a496f66304e21639559c06200c75fa9a08b4e  v0.10.0-alpha
2ae3aec45312474a6e18615f4ba73ab01ea86ce2  v0.11.0-alpha
```

## Recreating them, if the tags are ever lost

```bash
# one of them
git tag -a v0.9.0-alpha 7bc7a0c -m "Cadre panel and locked areas"

# all twelve, from the table above
git tag -a v0.4.0-alpha  4639ec4 -m "Alpha 0.4 — first verified live installation"
git tag -a v0.4.1-alpha  29ad1b9 -m "Join links"
git tag -a v0.5.0-alpha  3b7cea8 -m "Submission proxy"
git tag -a v0.6.0-alpha  3019acd -m "Join QR code"
git tag -a v0.6.1-alpha  5a5796a -m "Update check reports its outcome"
git tag -a v0.6.2-alpha  6b103c5 -m "Dead code removal and CSP"
git tag -a v0.7.0-alpha  05b7165 -m "Cadre reads through the proxy"
git tag -a v0.8.0-alpha  74084eb -m "Cadre writes through the proxy"
git tag -a v0.9.0-alpha  7bc7a0c -m "Cadre panel and locked areas"
git tag -a v0.9.1-alpha  6678766 -m "Proxy executed in tests; anonymise on deletion"
git tag -a v0.10.0-alpha 030a496 -m "Anonymised export"
git tag -a v0.11.0-alpha 2ae3aec -m "By-instructor review"
```

All twelve exist as real tags locally and on the remote at the time of writing. If they
are ever pruned from both, this file is what they were.

---

## The beta releases

Tagged as they shipped, except 1.0.3 to 1.0.5, and then 1.0.6 and 1.0.12 to 1.0.15 —
all of which went out as commits and were tagged afterwards, once the gap was noticed.
A file whose purpose is release provenance stopping three releases short is the kind of
thing that only shows up when someone goes looking.

It happened again, and worse. On 15 Oct 2026 this table still ended at 1.0.5 while the
app was on 1.0.15: **ten releases unrecorded**, in the file whose entire job is to record
them. Five of them had no tag either. Both were fixed in the same pass, which is why the
retroactive list above is longer than it was. The lesson the first gap was supposed to
teach did not take, because nothing enforces this file — no test reads it, and the version
check in `tests/unit/docs.test.mjs` ties `package.json` to `js/config.js` and stops there.
Treat a release as unfinished until it appears below.

| Tag | Commit | What it was |
|---|---|---|
| `v1.0.0-beta.1` | — | First beta: brand verified, in production, one shared Client ID for every detachment. |
| `v1.0.1-beta.1` | — | The setup wizard matched to the written instructions. |
| `v1.0.2-beta.1` | — | Proxy configured through Script Properties rather than by editing code. |
| `v1.0.3-beta.1` | `86ac7a8` | Proxy mode could never sign anybody in — the roster read needed a session that sign-in had not yet created. |
| `v1.0.4-beta.1` | `49c5e92` | Roster import reads the columns the export writes, instead of demoting every staff member to cadet. |
| `v1.0.5-beta.1` | `37da2aa` | Setup looks for an existing folder before making another. |
| `v1.0.6-beta.1` | `ce4f3b8` | The documents reconciled with the app and with each other, by hand. |
| `v1.0.7-beta.1` | `9c8bc75` | A second rollover, a button that could not work, and two clocks disagreeing. |
| `v1.0.8-beta.1` | `6d162e5` | The sign-in screen says what it is waiting for instead of sitting blank. |
| `v1.0.9-beta.1` | `388bc22` | Stopped telling cadets to click past an unverified-app warning that no longer appears. |
| `v1.0.10-beta.1` | `4411703` | A test for documents that had stopped being true, and the drift it immediately found. |
| `v1.0.11-beta.1` | `11897f4` | Measured the proxy's cold start, then hid it behind the sign-in popup. |
| `v1.0.12-beta.1` | `8654995` | Counted what a drill night costs in Apps Script executions, then spent less of it. |
| `v1.0.13-beta.1` | `1f27c4a` | A diagnostics file that describes the installation rather than the browser, because no detachment's Drive is reachable from here. |
| `v1.0.14-beta.1` | `ce63db8` | A real measurement, and the four things it said were wrong — including a consent dialog on a cadre member's own panel. |
| `v1.0.15-beta.1` | `e097391` | A 60-second client timeout, which moved the usable ceiling on the two staff analysis screens from roughly **sixty** stored responses to roughly **130**. Runway, not a fix — the reads still grow with the data. Measured against it on 15 Oct: `allResponses` took 49.1s at about 110 responses. |
| `v1.0.16-beta.1` | `2c543bf` | The cold-start retry gets the full timeout it already claimed — 1.0.15 raised the transport ceiling and left a second copy of the old number behind. |

---

## 1.1 and 1.2 do not exist, and that is deliberate

The app goes **1.0.16 straight to 1.3.0**. Nothing was lost; the two numbers were
never used.

There are two version lines in this project and they had drifted apart. The app was
on 1.0.16 while `PROXY_VERSION` in `tools/proxy/Code.gs` was on 1.3.0, so a
diagnostics file showed two unrelated numbers side by side and every conversation
about "1.3.0" had to say which one it meant. From the Det 752 deployment they are
aligned on purpose:

> **The minor version is shared and means "these were designed together".
> Either side may patch on its own.** App 1.4.x expects proxy 1.4.x.

Corrected 18 Oct, three days after it was written. The first draft said the patch
belonged to the app alone, which the very next server change broke: `PROXY_VERSION`
went to 1.3.1 by itself for the W9 audit fix, because `doGet` reporting the version
is how a paste is confirmed and a rollback proven, and a server fix that cannot be
confirmed is worse than no convention. A rule that forbids the thing you do next is
not a rule.

That matters because the analysis work is **one** proxy deployment lighting up
**three** client releases: the app will run 1.4.0, then 1.4.1, then 1.4.2 against a
proxy that stays at 1.4.0. The minors matching is the claim; the patch drifting is
normal and expected.

**The one legitimate divergence**, recorded so nobody chases it as a fault: a client
rollback without a server rollback is supported by design — the old `people` action
is kept alive across the analysis release precisely so that rolling back static
files needs no re-paste of `Code.gs`. When that happens the app returns to 1.3.x
while the proxy stays 1.4.0. That is the system working, not a mismatch.

## The deployment releases

| Tag | Commit | What it was |
|---|---|---|
| `v1.3.0-beta.1` | `3b22678` | **The build Det 752 installs, 23 Oct 2026.** Identical code to 1.0.16; the number is a release designation, not a change. Paired with `PROXY_VERSION 1.3.0`, which carries the email notification shipped dark. |
| `v1.4.0-beta.1` | `0941169` | **The staff-screen upgrade, fielded at Det 752 on 9 Nov 2026.** `(CACHE_VERSION v57, PROXY_VERSION 1.4.0)`. Batched Drive reads through `UrlFetchApp.fetchAll` and stopped re-walking folder paths: `allResponses` 34.0s to 7.1s and `people` 40.0s to 13.6s on the same install. Carries the join-path fixes and the cadet-on-Home repair, hours before the first mass onboarding. |
| `v1.4.1-beta.1` | `ad03aca` | **The expired-token deadlock.** `(CACHE_VERSION v58, PROXY_VERSION 1.4.0)` — client only, no paste. A Google ID token lasts an hour and the session claimed eight, so in proxy mode a staff member spent the other seven being shown as signed in while every read threw "Your sign-in has expired" and no screen offered a sign-in. The session is now capped at the credential it needs. The first divergence of the kind this page predicted: the app moves to 1.4.1 while the proxy stays 1.4.0. |
| `v1.4.2-beta.1` | `8ba9650` | **The audit log, and the numbers staff read.** `(CACHE_VERSION v59, PROXY_VERSION 1.4.0)` — client only, no paste. From Det 752's 23 Nov 2026 diagnostics: the proxy already wrote each audit entry itself and the client wrote a second one, so every roster change and deletion appeared **twice** in the accountability log and cost an extra round trip (117 `account.created` for ~58 accounts). Concurrent identical proxy reads now share one Apps Script execution — the admin screen was firing two `audit` calls 1ms apart, 15-32s each. The Completion panel's audience rule was a fourth paraphrase of the server's and counted cadets with a blank AS level as outstanding on requests they were never sent. Home no longer renders `undefined responses · undefined cadets` in proxy mode, and `account.roles.changed` finally has a label instead of showing as a raw dotted string. |
| `v1.4.3-beta.1` | `092ba80` | **Instrumentation, after a fault the file could not describe.** `(CACHE_VERSION v60, PROXY_VERSION 1.4.0)` — client only, no paste. Det 752 reported staff refused at the instructor and cadre gates while the database administrator gate let them through, and no diagnostics field could say what roles those accounts held. The report now carries the signed-in roles **both as stored and as expanded by `effectiveRoles`**, because a disagreement between those two is exactly how an account passes one gate and is refused at another. Uncaught client errors and unhandled rejections are counted for the first time — previously an exception left no trace at all, which is the shape of the silent 'it isn't logging in' that prompted this. Failure counters now record the **route patterns** they occurred on, never the path. Role ids, codes and patterns only: no message, no stack, no name. |
| `v1.4.4-beta.1` | `62a4a0a` | **The sign-in gate did not imply what every other gate implies.** `(CACHE_VERSION v61, PROXY_VERSION 1.4.0)` — client only, no paste. Det 752's entire staff could sign in at Database Administration and nowhere else: `signInWithGoogle` compared the roster's **literal** role list, while `hasRole`, `activeRoles`, `canOpenPanel` and `doorFor` all resolve the same question through `effectiveRoles`, where cadre implies instructor and commander implies both. So a cadre member or a commander was refused at the Instructor and Cadre doors although every other gate in the app agreed they held the role — and `admin`, deliberately absent from `ROLE_IMPLIES`, is only ever held literally, which is why that one door kept working and why this was reported as a fault in two panels rather than in one shared gate. The 1 Dec diagnostics file reported `signedIn: false`, so 1.4.3's role pair was empty; the round trips carried it instead — six identities resolved against the roster inside 77 seconds with no panel read following any of them, and no client error counter at all, which is a handled refusal rather than a crash. No test caught it because the browser suite only ever signed in as the founder, who holds `admin, instructor` literally: the one branch where the literal list and `effectiveRoles` disagree is the branch every member of staff at a real detachment is on. |
| `v1.4.5-beta.1` | `a0f9811` | **A count the server always sent, and the roster step nobody was told to do.** `(CACHE_VERSION v62, PROXY_VERSION 1.4.0)` — client and documents, no paste. `Code.gs readStats` has returned `accounts` since proxy mode shipped, and the `scale` block in `js/diagnostics.js` — deliberately *named rather than spread*, so a new server field cannot arrive by default — never named it. The roster headcount was in every proxy response and in no diagnostics file, while the beta plan was written as though `scale.accounts` existed. It failed in the worst available way: `JSON.stringify` drops an undefined value, so a field nobody named is indistinguishable from one the server declined to send, which is why proxy mode read as answering almost nothing when one of its four missing counts was never missing. The new check is a contract test across the two files, not an assertion about `accounts`: it reads `readStats`'s return and fails if the block omits any key. Found from a signed-in file that could not say whether 117 `account.created` entries meant duplicates on the roster or re-imports. Second fix: the Setup Guide ran Part 7 straight from the bulk import to sending join links, never saying that **nobody arrives as an instructor** — a roster is cadets and cadre, so somebody must promote the teaching cadets by hand, and the step had only ever been performed because the author knew to. A detachment that misses it sees nothing wrong, because cadre imply instructor and every panel opens; there are simply no instructors to be the subject of anything. The new step carries its consequence, since the promotion is also read access to responses, held by the respondents' own upperclassmen — which `js/people-scope.js` has said should be stated plainly since 23 Oct and which nothing said anywhere a reader would meet it. |
| `v1.4.6-beta.1` | `b12868a` | **The form creator, from the commander's end-of-semester requests.** `(CACHE_VERSION v63, PROXY_VERSION 1.4.0)` — client only, no paste. Cherry-picked from `1d4b191` on `v1.5` because the two reports behind it came from the commander and bore on work being done that day. **The page never jumped**: measured against the unfixed code, adding a question moves the viewport 1511px to 1479px. Both Add buttons sit in the *header* of the Questions card, so the click leaves the writer at the header while the new row is appended below every question already written — on a six-question form that is most of a screen below the fold, which reads as being thrown back to the top. The new question now takes focus and is centred. **The instructions were two defects stacked**, which is why they presented as one: a template had always stored them — `toFormRecord()` writes `description`, and the proxy keeps the whole record with no field whitelist — but "Start from" copied `flattenQuestions(source)` and nothing else, so every reuse silently dropped the sentence telling cadets how to read the questions. Behind that, the larger and unreported one: `el()` wrote `value` on a `<textarea>` as an **attribute**, which a textarea ignores because its text is its content — so the Instructions field has *never* displayed a stored value, not from a template and not when opening an existing request to edit, and it blanked on every redraw while the draft quietly kept the text. A display bug that behaves exactly like data loss. Fixed in `el()` rather than at the call site; `js/forms.js` already set `node.value` by hand in its text-answer branch, which is why the cadet submit path was never affected. Four checks, each watched failing first — except the one asserting the view does not scroll to the top, which **passes on the unfixed code** and is labelled a regression guard rather than evidence. Only Chromium is installed here, so a genuine jump on WebKit would be a separate cause. |
