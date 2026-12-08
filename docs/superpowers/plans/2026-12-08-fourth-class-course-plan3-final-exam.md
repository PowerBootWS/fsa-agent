# Fourth Class Course: Plan 3, Final Exam

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** an enrolled student who has passed all 12 unit tests can:
- nominate an invigilator
- book a sitting
- write the in-person final on a fixed form, released by a one-time code the invigilator enters

The invigilator then attests online. If the student fails, they can buy a rewrite (Stripe) and write a different form after 21 days. The instructor (Russ) builds, freezes, prints and retires forms, and approves invigilators and sittings, from simple screens.

**Architecture:**
- **Migration 043** adds three tables (`course_invigilators`, `course_final_sittings`, `course_final_rewrites`) plus form-lifecycle columns on `course_forms`.
- **Services under `server/src/services/course/`** (`forms.js`, `finals.js`, `rewrites.js`) hold all SQL. Two new thin routers call them:
  - `routes/invigilate.js`: public, token-based
  - `routes/courseInternal.js`: webhook-listener, internal secret
- **The final reuses the attempt engine.** `submitAttempt` is extended to `kind='final'`; the final never returns per-question results.
- **Rewrite payment** follows the credit-pack pattern exactly:
  1. fsa-agent creates a Checkout Session with `metadata.purpose='course_final_rewrite'`.
  2. fsa-webhook-listener forwards `checkout.session.completed` to an fsa-agent internal route.

**Tech Stack:** Node/Express + `pg` + Jest/supertest (server); React + Vitest (client-v2); fsa-webhook-listener (Node/Jest); Stripe; fsa-common email + Telegram.

**Spec:** `/home/debian/docs/superpowers/specs/2026-12-07-fourth-class-course-design.md`:
- §5 Assessments and Standardized exam forms
- §6 Final exam delivery
- §7 Rewrites / Records

The course manual's Appendix C (`/home/debian/docs/superpowers/specs/2026-12-07-fourth-class-course-manual-draft.md`) is the invigilator's rulebook.

**Owner decisions (2026-12-08):**
- Rewrite fee via Stripe Checkout now.
- Invigilator works from an emailed link plus code, with no account.
- Simple instructor screens now; the full console stays in Phase 6.
- Form export is a print-ready page.

## Global Constraints

**Branch, tests, safety**
- Branch `feat/fourth-class-course` (worktree `/home/debian/fsa-agent/.worktrees/fourth-class-course`). The webhook-listener change is a branch `feat/course-final-rewrite` in `/home/debian/fsa-webhook-listener`.
- No merge, no deploy, no production DB writes, no Stripe product creation. The apply script in Task 8 is for Russ.
- **Server tests:** `cd server && POSTGRES_PASSWORD=$(grep -m1 '^POSTGRES_PASSWORD=' /home/debian/.env.shared | cut -d= -f2-) npm test -- tests/<file>.test.js`. Apply migration 043 to `fsa_agent_test` only, via `docker exec -i fsa-postgres psql -U postgres -d fsa_agent_test -v ON_ERROR_STOP=1 -q < server/migrations/043_course_final_exam.sql`.
- **Client tests:** `cd client-v2 && npx vitest run src/<path>`.
- **Listener tests:** `cd /home/debian/fsa-webhook-listener && npx jest tests/<file>`.
- **Mail and Telegram are mocked in every test** (`jest.mock('fsa-common', …)`, as existing tests do). Nothing reaches a real person.

**Values**
- **Final rules (spec §5):**
  - `FINAL_PASS_PCT` = `PASS_PCT` = 65.
  - Attempts = 1 + rewrites, where rewrites are paid or instructor-granted.
  - `FINAL_REWRITE_WAIT_DAYS = 21`, counted from the previous final's `submitted_at`, or `started_at` if it was never submitted.
  - A rewrite is allowed whenever the course is not complete (spec: complete needs final ≥ 65 **and** overall ≥ 65).
- **Final score counts only after its sitting is `accepted`.** That happens automatically when the attestation has `idChecked && conditionsMet && !incidents.trim()`; otherwise the sitting is `flagged` for Russ to accept or void. A voided final stays used, with no score.
- **Form assignment:** a random frozen final form of the course whose id this enrollment has never had in any attempt. If none is left, return 503 `'No exam form is available. Your instructor has been notified.'` and send a Telegram alert. **No shuffling** of questions or options.
- **Time limit:** `course_forms.time_limit_minutes`, default **180** (Russ to confirm against the ABSA paper length). Grace on submit is the existing 120 s.
- **Release code:**
  - 8 characters from `ABCDEFGHJKMNPQRSTUVWXYZ23456789`, stored as an sha256 hex hash and compared timing-safe.
  - Valid only on `sitting_date` in Alberta time (UTC-6, no DST: `albertaDate(now) = new Date(now - 6h).toISOString().slice(0,10)`), and only while the sitting is `booked`.
  - 5 wrong codes set the sitting to `locked`, with a Telegram alert. Russ can reissue a code, which emails a new one and resets the count.
- **Attestation token:** 32 random bytes, hex, stored hashed. Valid until 7 days after `sitting_date`, used once.
- **Booking:**
  - `sitting_date` from tomorrow (Alberta) up to and including the Alberta date of `access_expires_at − 1 s`.
  - Only with the student's own `approved` invigilator, and only when `final.state === 'open'`.
  - At most one sitting in `booked`, `in_progress`, `submitted` or `locked`.
  - A `booked` sitting whose date has passed reads as `missed`. It is computed, not stored, is not counted as used, and the student may book again.
- **Exam mode:** while a final attempt is open, every course content code returns 423 `'Course content is closed during your final exam.'`, and `POST /api/chat` returns 423 for **any** lessonId, subscription papers included.
- **Final results to the student:** `{ scorePct, passed, provisional: true }`. **Never** per-question correctness and never correct answers: final forms are reused across students.
- **Stripe:**
  - Price id comes from env `STRIPE_PRICE_COURSE_FINAL_REWRITE_ID`. If it is unset, checkout returns 500 `'Rewrite payment is not available right now.'`, following the credit-pack pattern.
  - Session metadata: `{ purpose: 'course_final_rewrite', userId, enrollmentId }`.
  - The paid route is idempotent on `stripe_session_id` (UNIQUE).
- **Forms (spec §5):**
  - Blueprint `{ units: { "<unitNum>": <count> }, timeLimitMinutes }`.
  - A draft is drawn from approved items whose `use` matches the form kind, per unit. For final forms it excludes items already on 2 or more non-retired final forms of the course.
  - Freeze requires every item approved and of the right use, counts matching the blueprint, at least 1 item, and status `draft`.
  - Frozen and retired forms are immutable: item edits are refused with 409.
  - A new version copies a frozen form's items into a `draft` with version + 1 and a required `change_note`.
  - Retire requires `retire_reason`.
- **Isolation:** add `course_invigilators|course_final_sittings|course_final_rewrites` to the SECURE regex in `server/tests/courseIsolation.test.js`. Only `services/course/` and `routes/course.js` may name them, so the new routers stay SQL-free.
- **Email:** customer mail goes through `services/email.js`. Add `sendCourseInvigilatorRelease`, `sendCourseSittingBooked`, `sendCourseInvigilatorDecision`, all built with `plainMessage`, from support@, Olivia sign-off, no em dashes. Owner alerts use `telegram.notifyOwner`.
- **Do not change:** subscription behaviour, Plan 2's quiz/unit-test rules, and every existing test's expectations except `courseProgress` 'final below 65 is not complete'. That test now expects `payment_required`, per the spec's rewrite rule.

## Review Focus

1. **The rewrite payment's `checkout.session.completed` falls through into the listener's subscription provisioning, affiliate commission or nurture paths.** Expected: the branch returns before any of them. Pinned in Task 5: `course_final_rewrite session grants a rewrite and provisions nothing else`.
2. **Final per-question results or answer keys reach the student** (submit response, `GET attempt`, progress). Expected: score and pass only. Pinned in Task 4: `final submit and reads expose no per-question results`.
3. **A release code is reused, guessed, used on the wrong day or by another student.** Expected: refused; locked after 5 misses. Pinned in Task 4.
4. **A student is given a form they have already seen, or two finals overlap.** Expected: never; 503 when no form is left. Pinned in Task 4.
5. **A frozen form (the one ABSA holds) is changed afterwards.** Expected: 409. Changes go through a new version. Pinned in Task 2.

---

### Task 1: Schema 043 + final state in the gating engine

**Files:**
- Create: `server/migrations/043_course_final_exam.sql`
- Modify: `server/src/config/fourthClassCourse.js`, `server/src/services/course/progress.js`, `server/tests/courseIsolation.test.js`
- Test: `server/tests/courseProgress.test.js` (extend), `server/tests/courseSchema.test.js` (extend)

**Interfaces:**
- **Migration 043** (idempotent, additive):
  - `course_forms` gains:
    - `time_limit_minutes int NOT NULL DEFAULT 180 CHECK (time_limit_minutes BETWEEN 10 AND 600)`
    - `change_note text`, `created_by text`
    - `retired_at timestamptz`, `retired_by text`, `retire_reason text`
  - `course_invigilators`:
    - `id serial PK`, `enrollment_id int NOT NULL REFERENCES course_enrollments ON DELETE CASCADE`
    - `name`, `organization`, `email`, `phone`, `address` (text; `name`/`organization`/`email` NOT NULL)
    - `status text NOT NULL DEFAULT 'nominated' CHECK IN ('nominated','approved','rejected')`
    - `decided_by text`, `decided_at timestamptz`, `decision_note text`, `created_at`
  - `course_final_sittings`:
    - `id serial PK`, `enrollment_id … ON DELETE CASCADE`, `invigilator_id int NOT NULL REFERENCES course_invigilators`
    - `sitting_date date NOT NULL`
    - `status text NOT NULL DEFAULT 'booked' CHECK IN ('booked','in_progress','submitted','locked','accepted','flagged','voided','cancelled')`
    - `code_hash text NOT NULL`, `code_failures int NOT NULL DEFAULT 0`, `attempt_id int REFERENCES course_attempts`
    - `attest_token_hash text NOT NULL`, `attested_at timestamptz`, `attestation jsonb`
    - `decided_by text`, `decided_at timestamptz`, `decision_note text`, `created_at`
    - Partial UNIQUE index on `(enrollment_id)` WHERE `status IN ('booked','in_progress','submitted','locked')`.
  - `course_final_rewrites`:
    - `id serial PK`, `enrollment_id … ON DELETE CASCADE`
    - `source text NOT NULL CHECK IN ('stripe','instructor')`, `stripe_session_id text UNIQUE`
    - `granted_by text`, `reason text`, `created_at`
    - `CHECK ((source='stripe') = (stripe_session_id IS NOT NULL))`
- **Config:** `FINAL_REWRITE_WAIT_DAYS = 21`, `FINAL_DEFAULT_MINUTES = 180`.
- **`computeProgress` new inputs:** `finalRewrites` (number, default 0) and `finalPending` (boolean, default false). `attempts` final rows may carry `startedAt` and `submittedAt`.
- **`computeProgress` final output:** `{ state, bestPct, used, left, eligibleFrom }`. Precedence:
  1. `grade.complete` → `passed`
  2. not active or not all unit tests passed → `locked`
  3. `finalPending` → `pending`
  4. `used === 0` → `open`
  5. `left <= 0` → `payment_required`
  6. `now < lastFinal + 21 d` → `waiting` (with `eligibleFrom` ISO)
  7. otherwise `open`
  
  Here `left = 1 + finalRewrites − used`.
- **`loadProgress`:**
  - Reads `course_final_rewrites` (count) and the final sittings.
  - A final attempt's `scorePct` is used only when its sitting is `accepted`.
  - `finalPending` = any sitting in `booked`/`in_progress`/`submitted`/`locked`/`flagged` that is not missed.

- [ ] **Step 1: Write failing tests** in `courseProgress.test.js` (keep the existing `run` helper; add `finalRewrites`, `finalPending` options):
  - `failed final with no rewrite → payment_required` (update the existing 'final below 65' assertion to this)
  - `paid rewrite within 21 days → waiting, eligibleFrom = submittedAt + 21 d`
  - `paid rewrite after 21 days → open, left 1`
  - `final 70 but overall below 65 → not complete; rewrite still possible`
  - `pending sitting → pending`
  - `complete → passed`
  
  In `courseSchema.test.js`:
  - the three tables exist
  - a second live sitting for one enrollment violates the unique index
  - a `stripe` rewrite without a session id violates the CHECK
- [ ] **Step 2: Run** `tests/courseProgress.test.js tests/courseSchema.test.js` and expect FAIL.
- [ ] **Step 3: Implement** the migration, apply it to `fsa_agent_test`, then the config, `computeProgress`, `loadProgress` and the isolation regex.
- [ ] **Step 4: Run** `courseProgress`, `courseSchema`, `courseIsolation`, `courseEnrollments`, `courseAttempts`, `courseRoutes`. Expect PASS.
- [ ] **Step 5: Commit**: `feat(course): final exam schema and final state in gating`

### Task 2: Form builder service + admin API

**Files:**
- Create: `server/src/services/course/forms.js`
- Modify: `server/src/routes/course.js` (admin routes)
- Test: `server/tests/courseForms.test.js`

**Interfaces:**
- **`forms.js` exports**, all taking `{ db }`. Errors are `HttpError` (from `attempts.js`).
  - `listForms(courseCode)` → `[{ id, kind, unitNum, label, version, status, itemCount, timeLimitMinutes, frozenAt, retiredAt }]`
  - `createDraft({ courseCode, kind, unitNum, label, blueprint, createdBy }, { db, rng })` → form row.
    - Draws per the blueprint.
    - 409 if `(course, kind, unit, label, version 1)` exists.
    - 422 `{ error, shortfall: { "<unit>": missing } }` if the pool is short.
  - `getForm(id, { withKey })` → `{ …form, items: [{ position, itemId, unitNum, text, options, correctAnswer? }] }`. `correctAnswer` is present only when `withKey`.
  - `replaceItem(formId, position, newItemId)`: draft only, otherwise 409. Same use and unit, otherwise 400.
  - `freezeForm(id, by)`: validations per Global Constraints, otherwise 422 with the reasons list. Sets `frozen_at`/`frozen_by`.
  - `retireForm(id, by, reason)`
  - `newVersion(id, by, changeNote)`
- **Admin routes**, all `requireAdminUser`, registered before the `/:courseCode` routes:
  - `GET /admin/forms?course=C4A`
  - `POST /admin/forms`
  - `GET /admin/forms/:id` (with key)
  - `PUT /admin/forms/:id/items/:position {itemId}`
  - `POST /admin/forms/:id/freeze`
  - `POST /admin/forms/:id/retire {reason}`
  - `POST /admin/forms/:id/versions {changeNote}`

- [ ] **Step 1: Write failing tests.** Fixtures: approved `final` items on units 1–2, prefix `course-frm`. Service calls are direct; routes use cookie auth with `ADMIN_EMAILS`.
  - `draft follows the blueprint per unit`
  - `pool too small → 422 with shortfall`
  - `an item already on 2 live final forms is not drawn for a third`
  - `freeze refuses a draft whose counts no longer match`
  - `frozen form refuses item replacement (409)`
  - `new version copies items as a draft with version+1 and the change note`
  - `retire needs a reason`
  - `GET without admin → 403; with admin returns correctAnswer`
- [ ] **Step 2: Run** `tests/courseForms.test.js` and expect FAIL.
- [ ] **Step 3: Implement** `forms.js` and the routes.
- [ ] **Step 4: Run** `courseForms`, `courseIsolation`, `courseAdmin`. Expect PASS.
- [ ] **Step 5: Commit**: `feat(course): final and unit-test form builder`

### Task 3: Invigilators and sittings (book, cancel, approve, reissue)

**Files:**
- Create: `server/src/services/course/finals.js`
- Modify: `server/src/routes/course.js`, `server/src/services/email.js`
- Test: `server/tests/courseFinalBooking.test.js`

**Interfaces:**
- **`finals.js` exports:**
  - `nominateInvigilator(enrollment, { name, organization, email, phone, address })`
    - 400 on a missing name/organization/email or a bad email.
    - Sends Telegram "Invigilator nominated: <student>, <organization>".
  - `listInvigilators(enrollment)`
  - `decideInvigilator(id, { approve, note, by })`: emails the student the decision.
  - `bookSitting(enrollment, { invigilatorId, sittingDate }, { db, now })` → `{ id, sittingDate, status }`.
    - Rules per Global Constraints.
    - Generates the code and token.
    - Emails the invigilator (`sendCourseInvigilatorRelease`: student's full name, course name, date, code, `${BASE_URL}/invigilate/<token>`, Appendix C rules in plain sentences) and the student (`sendCourseSittingBooked`, no code).
    - Errors: 409 `{ state }` when the final is not open; 409 when a live sitting exists; 400 for a bad date or an invigilator that is not approved or not the student's own.
  - `cancelSitting(enrollment, sittingId)`: only `booked` before its date.
  - `reissueCode(sittingId, by)`: `booked`/`locked` → new code, `code_failures` 0, status `booked`, email the invigilator.
  - `listSittings({ enrollment } | { all: true })`: a computed `missed` replaces `booked` when the date has passed.
  - `albertaDate(now)`: exported for reuse.
- **Routes:**
  - Student (`requireCurrentEnrollment`):
    - `GET /:courseCode/final` → `{ final (from progress), invigilators, sittings }`
    - `POST /:courseCode/final/invigilators`
    - `POST /:courseCode/final/sittings`
    - `POST /:courseCode/final/sittings/:id/cancel`
  - Admin:
    - `GET /admin/finals` (all nominations and sittings with student name/email)
    - `POST /admin/invigilators/:id/decision {approve, note}`
    - `POST /admin/sittings/:id/reissue`

- [ ] **Step 1: Write failing tests** (fsa-common mocked, unit tests passed in fixtures):
  - `nominate stores and alerts Russ`
  - `booking needs an approved own invigilator`
  - `booking date must be tomorrow or later and before access ends`
  - `booking emails the code to the invigilator only`: the student email body does not contain the code.
  - `code is stored hashed`
  - `second live sitting → 409`
  - `final not open → 409 with state`
  - `cancel before the date only`
  - `a past booked sitting reads as missed and allows a new booking`
  - `reissue unlocks and emails a new code`
- [ ] **Step 2: Run** and expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `courseFinalBooking`, `courseIsolation`, `courseProgress`. Expect PASS.
- [ ] **Step 5: Commit**: `feat(course): invigilator nomination and final sitting booking`

### Task 4: Exam mode: release code start, final submit, attestation, review

**Files:**
- Modify: `server/src/services/course/finals.js`, `server/src/services/course/attempts.js`, `server/src/services/course/access.js`, `server/src/routes/course.js`, `server/src/routes/chat.js`, `server/src/index.js`
- Create: `server/src/routes/invigilate.js` (mounted at `/api/invigilate`, no auth)
- Test: `server/tests/courseFinalExam.test.js`

**Interfaces:**
- **`startFinal(enrollment, { code }, { db, now, rng })`** → the same shape as `startAttempt`, plus `kind: 'final'`.
  - Finds today's (Alberta) `booked` sitting, or resumes an `in_progress` one whose attempt is open.
  - Errors:
    - 404 `'No sitting is booked for today.'`
    - 403 `'That code is not right.'` (increments failures; the 5th sets `locked` and alerts)
    - 423 when the sitting is `locked`
    - 503 when no unseen frozen form exists (alert)
  - On success, inserts a `course_attempts` row (`kind='final'`, `form_id`, `item_ids` in position order, `attempt_no = used + 1`) and sets the sitting to `in_progress` with `attempt_id`.
- **`submitAttempt`** accepts `kind='final'`.
  - For finals it returns `{ scorePct, passed, provisional: true }` only, and sets the sitting to `submitted`.
  - The final's limit is `time_limit_minutes × 60`, not the per-question limit. `isOpenAttempt` and the deadline helper take an optional `limitSeconds`, and final rows carry it via a join on the form.
- **`getAttempt`** for a final omits `results` and any per-question data.
- **`checkCourseContent`**: an open final attempt (any of the user's enrollments) → 423 `'Course content is closed during your final exam.'` for every course code, tutor or not.
- **New middleware `refuseDuringFinal`** on the `/api/chat` mount: an open final for `req.user.id` → 423 for any lessonId. It goes through an exported `hasOpenFinal(userId, db)` in `access.js`.
- **Public invigilator routes** (`routes/invigilate.js` → `finals.js`):
  - `GET /api/invigilate/:token` → `{ studentName, courseName, sittingDate, status, canAttest }`. No email address, no score.
  - `POST /api/invigilate/:token/attestation {invigilatorName, idChecked, idType, conditionsMet, incidents}`.
    - Allowed when the attempt is submitted or closed and the attestation is not yet given.
    - The token is valid ≤ 7 days after the date.
    - Sets `accepted` or `flagged` (flagged sends an alert).
    - 410 when expired, 409 when already attested, 404 for an unknown token.
- **Admin:** `POST /admin/sittings/:id/decision {accept: boolean, note}` → `accepted` or `voided`. Only from `flagged` or `submitted`.
- **Student route:** `POST /:courseCode/final/start {code}`, then the existing `GET/POST …/attempts/:id(/submit)`.

- [ ] **Step 1: Write failing tests:**
  - `wrong code → 403; five wrong → locked and alert`
  - `code works only on the sitting date (Alberta)`
  - `right code starts a frozen final form the student has never had, in fixed order`
  - `refresh resumes the same final`
  - `no unseen form → 503 and alert`
  - `final submit and reads expose no per-question results`: the JSON of submit, `getAttempt` and progress contains no `results`, no `correct`, no `correctAnswer`.
  - `score does not count until the attestation accepts it`: progress `pending` → after a clean attestation `passed`/`payment_required` as scored.
  - `attestation with incidents → flagged and alert; admin void keeps it used, no score`
  - `attestation token expires 7 days after the date; one use`
  - `during an open final: course lessons, media and the tutor on any paper → 423`
  - `invigilate GET shows no email and no score`
- [ ] **Step 2: Run** `tests/courseFinalExam.test.js` and expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `courseFinalExam`, `courseAttempts`, `courseAccess`, `courseMounts`, `chatRoute`, `courseIsolation`, then the **full server suite**. Expect all PASS.
- [ ] **Step 5: Commit**: `feat(course): final exam mode, release code, attestation`

### Task 5: Rewrite payment (fsa-agent + fsa-webhook-listener)

**Files:**
- Create: `server/src/services/course/rewrites.js`, `server/src/routes/courseInternal.js` (mounted at `/api/internal/course`)
- Modify: `server/src/routes/course.js`, `server/src/index.js`
- Test: `server/tests/courseRewrites.test.js`
- **fsa-webhook-listener** (branch `feat/course-final-rewrite`):
  - Modify `src/handlers/stripe.js`, adding a branch beside the `credit_pack` one, before any enrollment logic.
  - Test: `tests/courseFinalRewrite.test.js`, modelled on `tests/creditPackPurchase.test.js`.

**Interfaces:**
- **`rewrites.js`:**
  - `recordStripeRewrite({ userId, enrollmentId, stripeSessionId })`
    - Checks the enrollment belongs to the user, otherwise 404.
    - Idempotent: a duplicate session id gives 200 `{ duplicate: true }`.
  - `grantRewrite({ enrollmentId, by, reason })`: instructor, free.
- **Student route:** `POST /:courseCode/final/rewrite-checkout` → 201 `{ url }`.
  - Allowed only when `final.state === 'payment_required'`, otherwise 409 `{ state }`.
  - Customer handling as in the credit-pack route.
  - `success_url`/`cancel_url`: `${BASE}/course/<code>/final?rewrite=success|cancelled`.
- **Internal route:** `POST /api/internal/course/final-rewrite-paid {userId, enrollmentId, stripeSessionId}`, behind `x-internal-secret` (same check as `freeMonth.js`). 401 without it.
- **Admin route:** `POST /admin/rewrites {enrollmentId, reason}` → `grantRewrite`.
- **Listener branch:** `session.mode==='payment' && metadata.purpose==='course_final_rewrite'`.
  - POST to `${FSA_AGENT_INTERNAL_URL}/api/internal/course/final-rewrite-paid`.
  - Throws on non-ok, so Stripe retries.
  - `return res.json({ received: true })` with no other side effects.

- [ ] **Step 1: Write failing tests.**
  - fsa-agent:
    - `checkout refused unless payment_required` (Stripe mocked; 409)
    - `checkout creates a session with purpose metadata`
    - `paid route: no secret → 401; records once; duplicate is a no-op`
    - `paid rewrite after 21 days opens the final`
    - `instructor grant works without Stripe`
  - Listener: `course_final_rewrite session grants a rewrite and provisions nothing else`. Assert one fetch to the internal URL, and none of these called: subscription provisioning, nurture `/converted`, affiliate commission, the owner "new enrollment" notice.
- [ ] **Step 2: Run** both suites and expect FAIL.
- [ ] **Step 3: Implement** both sides.
- [ ] **Step 4: Run** `courseRewrites`, `courseIsolation` (fsa-agent) and the full listener suite (`npx jest`). Expect PASS.
- [ ] **Step 5: Commit** in each repo: `feat(course): paid final rewrite` and `feat: forward course final rewrite payments to fsa-agent`.

### Task 6: Client: student final page + invigilator page

**Files:**
- Create:
  - `client-v2/src/pages/CourseFinalPage.jsx` + `.css` (prefix `cf-`)
  - `client-v2/src/pages/CourseFinalExamPage.jsx` (reuses the `ct-` CSS)
  - `client-v2/src/pages/InvigilatePage.jsx` + `.css` (prefix `iv-`)
- Modify: `client-v2/src/App.jsx`, `client-v2/src/pages/CourseLobbyPage.jsx` (the final row links to `/course/:code/final` when not `locked`)
- Test: `CourseFinalPage.test.jsx`, `CourseFinalExamPage.test.jsx`, `InvigilatePage.test.jsx`

**Interfaces:**
- **`/course/:courseCode/final`** (AppShell) reads `GET /api/course/:code/final` and shows by state:
  - **`open`:**
    - invigilator list with status
    - a nomination form (name, organization, email, phone, address)
    - a booking form (approved invigilator + date) when one is approved
    - the booked sitting with Cancel
    - a **Start final** button on the sitting date
  - **`pending`:** "Waiting for your invigilator's report."
  - **`waiting`:** "You can book your rewrite from <date>."
  - **`payment_required`:** a **Pay for a rewrite** button → `POST …/rewrite-checkout` → `window.location.assign(url)`.
  - **`passed`:** the result.
  - **`locked`:** what is left to unlock it.
  - The `?rewrite=success` banner reads "Payment received. Your rewrite is ready to book once the waiting period ends."
- **`/course/:courseCode/final/exam`** (no AppShell, no nav, no links out until submitted):
  1. a release-code field labelled "Invigilator: enter the release code" → `POST …/final/start`
  2. then the question list, a countdown from `limitSeconds`, auto-submit, and answers saved in localStorage (same as `CourseTestPage`)
  3. then "Submitted. Your score: X% (provisional until your invigilator's report is received)."
  
  No per-question list.
- **`/invigilate/:token`** (public, no ProtectedRoute):
  - Shows the student's name, course and date.
  - The attestation form has checkboxes "I checked the candidate's government photo ID" and "The exam was written under the required conditions", plus ID type, incidents (textarea) and the invigilator's full name as signature.
  - Then a thank-you message.
  - The expired and already-attested states show plain messages.

- [ ] **Step 1: Write failing tests** (mock fetch):
  - `nomination form posts and lists the invigilator`
  - `book form only offers approved invigilators`
  - `payment_required shows Pay and redirects to the checkout url`
  - `exam page: wrong code shows the error; right code shows the questions without a nav`
  - `exam submit shows provisional score and no per-question list`
  - `invigilate: posts the attestation; already-attested message`
- [ ] **Step 2: Run** and expect FAIL.
- [ ] **Step 3: Implement** the pages and routes, with co-located CSS, working at ≤768px.
- [ ] **Step 4: Run** the full client suite and `npm run build`. Restore `client-v2/build/` afterwards (`git checkout -- build && git clean -fq build`).
- [ ] **Step 5: Commit**: `feat(course): final exam pages and invigilator attestation page`

### Task 7: Client: instructor screens + print pages

**Files:**
- Create:
  - `client-v2/src/pages/InstructorFormsPage.jsx` + `.css` (prefix `if-`)
  - `client-v2/src/pages/InstructorFinalsPage.jsx` (reuses `if-`)
  - `client-v2/src/pages/FormPrintPage.jsx` + `.css` (prefix `fp-`, `@media print`)
- Modify: `client-v2/src/App.jsx`, `client-v2/src/components/AppShell.jsx` (an "Instructor" link when `me.is_admin`), `server/src/routes/platform.js` (`/me` adds `is_admin`, the same `ADMIN_EMAILS` check `requireAdminUser` uses, exported from that middleware as `isAdminEmail`)
- Test: `InstructorFormsPage.test.jsx`, `InstructorFinalsPage.test.jsx`, `FormPrintPage.test.jsx`, plus a `/me is_admin` case in `server/tests/courseAdmin.test.js`

**Interfaces:**
- **`/instructor/forms`:**
  - course switch (C4A/C4B)
  - forms table (kind, unit, label, version, status, items, minutes)
  - a create form: kind, unit for unit tests, label, minutes, and a per-unit count grid 1–12
  - per-row buttons: Print paper, Print key, Freeze (confirm dialog: "Frozen forms can never be edited. Continue?"), New version (asks for a change note), Retire (asks for a reason)
  - 422 reasons are shown inline
- **`/instructor/finals`:**
  - nominations awaiting decision (Approve / Reject with note)
  - sittings table (student, course, date, status, invigilator, attestation summary)
  - actions: Reissue code (on `booked`/`locked`), Accept / Void (on `flagged`/`submitted`), Grant free rewrite (asks for a reason)
- **`/instructor/forms/:id/print?key=0|1`:**
  - Header: "Full Steam Ahead · Fourth Class Part A · Final examination · Form <label> v<version>", the time limit and the frozen date.
  - Questions numbered with options A–D, rendered through `MathContent`.
  - `key=1` adds the answer letter per question and the blueprint table (unit → count).
  - Page breaks avoid splitting a question.
  - A draft prints "DRAFT, NOT FOR USE" across the header.
- **All three pages** are behind `ProtectedRoute requirePaper={false}`. A 403 from the API shows "Instructor access only."

- [ ] **Step 1: Write failing tests:**
  - `forms page lists forms and freezes after confirm`
  - `create shows shortfall on 422`
  - `finals page approves a nomination and voids a flagged sitting`
  - `print page shows lettered options and no answers without key`
  - `print key shows answer letters and blueprint`
  - `non-admin sees Instructor access only`
  - server: `/me returns is_admin true only for ADMIN_EMAILS`
- [ ] **Step 2: Run** and expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the full client suite, `npm run build` (then restore `build/`), and `courseAdmin`. Expect PASS.
- [ ] **Step 5: Commit**: `feat(course): instructor form and final screens, print pages`

### Task 8: Apply scripts, docs, final checks

**Files:**
- Modify: `server/scripts/apply-042-fourth-class-course.sh`. Rename it to `apply-course-plans-1-3.sh` via `git mv`, and update the wiki references. Additions:
  - run 043 after 042
  - also rebuild `fsa-webhook-listener` (its compose command per CLAUDE.md, after its branch is merged)
  - refuse to continue when `STRIPE_PRICE_COURSE_FINAL_REWRITE_ID` is missing from `/home/debian/fsa-agent/.env`. Check with `grep -q '^STRIPE_PRICE_COURSE_FINAL_REWRITE_ID=.' …`, never by sourcing.
  - more anonymous-401 checks: `/api/course/C4A/final`, `/api/course/admin/forms`
  - check `GET /api/invigilate/0000` → 404
- Modify: `/home/debian/wiki/projects/fsa-agent.md` (Plan 3 section), `/home/debian/wiki/projects/fsa-webhook-listener.md` (new purpose branch), `/home/debian/wiki/log.md`; the course manual Appendix C (link and code flow, 7-day attestation window, 5-try lock) in `/home/debian/docs/superpowers/specs/2026-12-07-fourth-class-course-manual-draft.md`.

- [ ] **Step 1:** Update the script. Run `bash -n` and expect no output.
- [ ] **Step 2:** Run the full server, client, ai-service and listener suites. Expect all PASS, except the known `miniLessonPlaythrough` baseline if it reappears.
- [ ] **Step 3:** Commit each repo. Commit the wiki and the root docs in their own repos.
- [ ] **Step 4:** Push the feature branches only. **Stop** and report the owner steps:
  1. Create the Stripe product and price, and put its id in `fsa-agent/.env`.
  2. Confirm 180 minutes against the ABSA paper.
  3. Merge.
  4. Run the apply script.
