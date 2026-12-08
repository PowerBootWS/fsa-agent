# Fourth Class Course: Plan 2, Course Delivery

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A course-only student (no subscription) can open the C4A/C4B course lobby, study unlocked chapters in the existing lesson player with the AI tutor, and take chapter quizzes and unit tests: 3 attempts each, graded server-side, gating enforced. An instructor can enrol testers and grant extra attempts.

**Architecture:**
- **Course content uses the existing lesson stack.** Course codes (`C4A-…`) are admitted by two narrow server changes:
  1. `requirePaperEntitlement` delegates course codes to a new `services/course/access.js`.
  2. A new `requireSubscriptionOrCourse` replaces `requireActiveSubscription` on **only** the seven mounts the lesson player and tutor use.
- **Assessments are new code** in `services/course/attempts.js` and `routes/course.js`. They are never touched by the ai-service, which keeps Plan 1's isolation.
- **Client:**
  - two new pages, `CourseLobbyPage` and `CourseTestPage`
  - `ProtectedRoute` and `LessonPlayer` learn to recognize course lesson codes.

**Tech Stack:** Node/Express + `pg` + Jest/supertest (server); React + Vite + Vitest/Testing Library (client-v2); Python + pytest (ai-service).

**Spec and prior work:**
- Spec: `/home/debian/docs/superpowers/specs/2026-12-07-fourth-class-course-design.md` (§3 gating, §4 tutor, §5 assessments)
- Plan 1: `docs/superpowers/plans/2026-12-07-fourth-class-course-plan1-foundation.md` (same branch). Its "minor (deferred)" items 1 and 2 are folded in here.

## Global Constraints

**Branch and safety**
- Branch `feat/fourth-class-course`, in worktree `/home/debian/fsa-agent/.worktrees/fourth-class-course`.
- No merge, no deploy, no production DB writes. Task 7 updates the apply script for Russ.
- **Server tests:** `cd server && POSTGRES_PASSWORD=$(grep -m1 '^POSTGRES_PASSWORD=' /home/debian/.env.shared | cut -d= -f2-) npm test -- tests/<file>.test.js`.
  - Always pass a full test path. The bare pattern `course` matches the worktree directory and runs everything.
  - Never source an env file.
- **Client tests:** `cd client-v2 && npx vitest run src/<path>`.
- **ai-service tests:** `cd ai-service && python3 -m pytest tests/<file> -q`. Use the existing venv if there is one; check `ls ai-service/venv`.
- **Full-suite baseline:** 14 failures, all in `tests/miniLessonPlaythrough.test.js`. No new failures are allowed.

**Values (spec + this plan's rulings)**
- Course codes are `C4A` and `C4B`.
- `courseOfCode(code)` = `String(code).split('-')[0].toUpperCase()` when that is in `COURSE_CODES`, else `null`. This matches `paperOf`'s upper-casing for content codes. The `/api/course/:courseCode` routes stay case-sensitive, as in Plan 1.
- **Chapter quiz:** `CHAPTER_QUIZ_SIZE = 10` items.
- **Unit test:** one whole frozen form. Attempt *k* uses the k-th frozen form by `form_label`, skipping forms this enrollment has already written, and cycling when all have been used.
- **Time limit:** `SECONDS_PER_QUESTION = 90`, so `limitSeconds = items × 90`. `SUBMIT_GRACE_SECONDS = 120`.
- An unsubmitted attempt past `started_at + limit + grace` is **closed**: used, with no score (Plan 1 rule).
- **Results** show the score, pass/fail and right/wrong per question. **Correct answers to secure items are never returned to the client.**
- **Tutor off during tests:** while a student has an open course attempt, `POST /api/chat` for any `C4*` code returns `423 {error:'The tutor is off while a quiz or test is in progress.'}`.
- **Course content access** for a code needs all of the following:
  - the student's enrollment for that course is `active`
  - `now < access_expires_at` (folds in Plan 1 deferred minor 1)
  - when the code names a chapter (`C4A-<ch>` or `C4A-<ch>-<obj>`), that chapter's state is not `locked`.
- **Isolation (Plan 1):** secure tables may be referenced only in `server/src/services/course/` and `server/src/routes/course.js`. The middleware calls `access.js` and never queries those tables itself.

**Rules for existing behaviour**
- Do not change free navigation for subscriptions.
- Do not change `requireActiveSubscription`'s behaviour.
- Do not touch any mount not listed in Task 2.

## Review Focus

1. **A course-only student requests 2nd Class content** (`/api/v2/lesson/2B1-1-1`, `/media/2B1-1-1/slide-000.mp3`, chat on `2B1-1-1`) through a mount that now admits course students. Expected: 403. Pinned in Task 2 (`course-only student cannot reach subscription content on any widened mount`).
2. **Refreshing or reopening a test page mid-attempt.** Expected: the same attempt resumes and no second attempt is used. Pinned in Task 3 (`start resumes an open attempt instead of using another`).
3. **Submitting twice, or submitting someone else's attempt.** Expected: 409 and 404 respectively, with no score change. Pinned in Task 3.
4. **A chapter pool too small for fresh items on attempts 2 and 3.** Expected: unused items first, then the rest. 0 approved items gives 503 "not ready". Pinned in Task 3.
5. **The tutor library search for a course lesson citing 2nd/3rd Class lessons.** Expected: course searches are scoped to that course's lessons. Pinned in Task 4.

---

### Task 1: Course content access service + entitlement delegation

**Files:**
- Create: `server/src/services/course/access.js`
- Modify: `server/src/middleware/requirePaperEntitlement.js`
- Modify: `server/src/config/fourthClassCourse.js` (add `courseOfCode`)
- Test: `server/tests/courseAccess.test.js`

**Interfaces:**
- Produces `courseOfCode(code: string) → 'C4A'|'C4B'|null` in config.
- Produces `checkCourseContent(userId, code, { db, now, forTutor = false }) → { ok: boolean, status: 200|403|423, error?: string, enrollment? }`:
  - Not enrolled, or enrollment not active, or past expiry → `403 'You are not enrolled in this course.'`
  - Chapter `locked` → `403 'This chapter is locked. Pass the previous quiz or unit test first.'`
  - `forTutor` and an open attempt exists (see `isOpenAttempt` in Task 3; define it here first) → `423` with the tutor-off message.
- Produces `isOpenAttempt(row, now) → boolean`: `submitted_at IS NULL AND now < started_at + (array_length(item_ids) × 90 + 120) s`. Lives in `access.js`; Task 3 imports it.
- Changes `requirePaperEntitlement(getCode, { db, forTutor } = {})`:
  - When `courseOfCode(code)` is set, return `checkCourseContent(...)`'s status and error, or call `next()`.
  - Every other code takes the existing path, unchanged.

- [ ] **Step 1: Write failing tests** in `courseAccess.test.js` (fixtures `course-acc-%@example.com`, real DB). Use an enrollment with chapter 1 passed and an attempt row for chapter 2 open.
  - `enrolled student may open an unlocked chapter's lesson`: `C4A-2-1` → ok.
  - `locked chapter is refused`: `C4A-3-1` → 403, locked message.
  - `course-level and chapter-level codes need only enrollment`: `C4A` and `C4A-1` → ok.
  - `other course refused`: `C4B-1-1` → 403 not enrolled.
  - `expired by date even while status is active`: `now` after `access_expires_at` → 403.
  - `tutor is off during an open attempt`: an attempt for chapter 2 started 1 minute ago, unsubmitted, 10 item_ids, with `forTutor:true` → 423. The same request with `forTutor:false` → ok. An attempt started 30 minutes ago → ok (closed).
  - `middleware: a course code goes through checkCourseContent`: express app plus stub user. `requirePaperEntitlement(req=>req.params.code)` on `C4A-3-1` → 403. On `C4A-2-1` → next.
- [ ] **Step 2: Run** the test file and expect FAIL (module not found).
- [ ] **Step 3: Implement** `courseOfCode`, `access.js` (use `getLiveEnrollment` + `loadProgress`), and the delegation branch at the top of `paperEntitlement`, before `paperOf`.
- [ ] **Step 4: Run** `tests/courseAccess.test.js`, `tests/paperEntitlement.test.js` and `tests/courseIsolation.test.js`. Expect all PASS, with `paperEntitlement` unchanged.
- [ ] **Step 5: Commit**: `feat(course): course content access + entitlement delegation`

### Task 2: Admit course students on the lesson/tutor mounts only

**Files:**
- Create: `server/src/middleware/requireSubscriptionOrCourse.js`
- Modify: `server/src/index.js`. Swap `requireActiveSubscription` → `requireSubscriptionOrCourse` on exactly these mounts:
  - `/api/chat` (:136)
  - `/api/v2/lesson` (:198)
  - `/api/v2/session` (:201)
  - `/api/v2/checkpoint` (:204)
  - `/api/v2/course` (:207)
  - `/api/v2/progress` (:210)
  - the `/media` chain (:290)
- Modify: `server/src/routes/chat.js:64`. Use `requirePaperEntitlement(req => req.body && req.body.lessonId, { forTutor: true })`.
- Test: `server/tests/courseMounts.test.js`

**Interfaces:**
- Produces `requireSubscriptionOrCourse(req, res, next)`:
  - Passes when `req.user.subscription_id` is set.
  - Otherwise passes when the user has any `course_enrollments` row with `status='active' AND access_expires_at > now()`. This query goes through a new exported `hasActiveEnrollment(userId, db)` in `services/course/enrollments.js`, never inline SQL in the middleware.
  - Otherwise returns the same 403 body as `requireActiveSubscription`.
- **Before Step 1, audit:**
  - Every route in the routers behind these mounts must have `requirePaperEntitlement`, or an ownership check (`v2/session` PATCH).
  - List each route and its guard in the test file's header comment.
  - If a route has neither, add `requirePaperEntitlement` to it and ledger a ruling.

- [ ] **Step 1: Write failing tests.** Use real cookie auth: `platform_users.current_session_token`, `Cookie: fsa_session=…` and `Host: learn.fullsteamahead.ca`, as in `paperEntitlement.test.js`. Mock axios for the ai-service.
  - `course-only student opens an unlocked course lesson`: `GET /api/v2/lesson/C4A-1-1` → not 403. Insert a `lessons` row `C4A-1-1` with `title 'fixture'` and one `lesson_chunks` row so the route returns 200.
  - `course-only student is refused a locked course lesson`: `C4A-2-1` → 403.
  - `course-only student cannot reach subscription content on any widened mount`, all 403:
    - `GET /api/v2/lesson/2B1-1-1`
    - `POST /api/v2/session {lesson_code:'2B1-1-1'}`
    - `POST /api/v2/checkpoint {lesson_code:'2B1-1-1'}`
    - `GET /api/v2/course/2B1/outline`
    - `GET /api/v2/progress/<email>/2B1`
    - `POST /api/chat {lessonId:'2B1-1-1'}`
    - `GET /media/2B1-1-1/slide-000.mp3`
  - `student with neither gets 403 on every widened mount` (same list, a user with no subscription and no enrollment).
  - `course-only student still refused on non-widened mounts`: `GET /api/attempts?course=C4A` → 403.
  - `tutor is off during an open attempt`: `POST /api/chat {lessonId:'C4A-1-1'}` with an open attempt → 423, and axios is not called.
  - `existing subscriber unaffected`: a `second` subscriber with `active_paper 2B1` gets `GET /api/v2/lesson/2B1-1-1` → not 403. They also get `GET /api/v2/lesson/C4A-1-1` → 403 (not enrolled).
- [ ] **Step 2: Run** the test file and expect FAIL.
- [ ] **Step 3: Implement** the middleware and `hasActiveEnrollment`, then make the seven mount swaps and the `chat.js` option.
- [ ] **Step 4: Run** `courseMounts`, `paperEntitlement`, `mediaAuth`, `idorRoutes`, `chatRoute` and `courseIsolation`, then the **full suite**. Expect all PASS except the 14 baseline failures.
- [ ] **Step 5: Commit**: `feat(course): admit course students on lesson/tutor mounts`, with the suite counts in the message.

### Task 3: Attempt engine + test routes + admin routes + `/me`

**Files:**
- Create: `server/src/services/course/attempts.js`
- Modify: `server/src/routes/course.js`
- Modify: `server/src/config/fourthClassCourse.js` (add `CHAPTER_QUIZ_SIZE`, `SECONDS_PER_QUESTION`, `SUBMIT_GRACE_SECONDS`)
- Modify: `server/src/routes/platform.js` (`/me`)
- Modify: `server/src/services/course/enrollments.js` (add `listEnrollments`)
- Test: `server/tests/courseAttempts.test.js`, `server/tests/courseAdmin.test.js`

**Interfaces:**
- Consumes `isOpenAttempt` (Task 1), `loadProgress` and `createEnrollment` (Plan 1).
- Produces `startAttempt(enrollment, { kind, chapterNum, unitNum }, { db, now, rng = Math.random }) → { attemptId, attemptNo, limitSeconds, startedAt, questions: [{ position, text, options }] }`.
  - Throws `HttpError(400)` for `kind` not in `chapter_quiz|unit_test`.
  - Throws `HttpError(409, { state })` when the target's state is not `open`.
  - Throws `HttpError(503, 'This quiz is not ready yet.')` when no approved items or frozen form exist.
  - **Resumes** (returns the existing attempt) when an open attempt for the same target exists.
- Produces `submitAttempt(enrollment, attemptId, answers: [{ position, chosen }], { db, now }) → { scorePct, passed, results: [{ position, correct }] }`.
  - 404 if the attempt is not this enrollment's.
  - 409 if already submitted.
  - 410 `'Time is up for this attempt.'` if past limit + grace.
  - Unanswered counts as wrong. `scorePct` = round(correct/total×100, 2 dp).
- Produces `getAttempt(enrollment, attemptId, { db, now })` → the same shape as `startAttempt`'s result plus `submitted`/`scorePct`. Correct answers are never included.
- **Routes in `routes/course.js`:**
  - **Admin routes** are registered **before** `/:courseCode/...` and sit behind `requireAdminUser`:
    - `POST /admin/enrollments {email, courseCode, intakeDate}` → 201 enrollment. 404 if no such user; 409 already enrolled.
    - `POST /admin/grants {enrollmentId, kind, chapterNum?, unitNum?, extra, reason}` → 201. `granted_by` is the admin's email.
  - **Student routes** use `requireCourseEnrollment` (not readOnly) and also refuse past-expiry with 403:
    - `POST /:courseCode/attempts {kind, chapterNum?, unitNum?}` → 201 new, or 200 resumed.
    - `GET /:courseCode/attempts/:id`
    - `POST /:courseCode/attempts/:id/submit {answers}`
- `HttpError` is a small class in `attempts.js` (`status`, `body`). The router maps it to `res.status(e.status).json(e.body)`.
- **`/api/platform/me`** gains `courses: [{ courseCode, status, accessExpiresAt }]` from `listEnrollments(userId)`, covering statuses `active`, `expired` and `completed`.

**Selection rules (exact):**
- **Chapter quiz:** approved `course_items` with `use='chapter_quiz'` for the course and chapter.
  - Partition into unused (not in any prior attempt's `item_ids` for this target) and used.
  - Shuffle each with `rng`, take unused first, then used, up to `CHAPTER_QUIZ_SIZE`.
  - Present options in stored order.
- **Unit test:** frozen forms for the course and unit, ordered by `form_label`.
  - Pick the first one whose id is not in this target's prior attempts' `form_id`. If every form has been used, pick `forms[(attemptNo-1) % forms.length]`.
  - `item_ids` follow `course_form_items.position`. **No shuffling** (fixed forms, owner decision).

- [ ] **Step 1: Write failing tests** in `courseAttempts.test.js`. Use a real DB, fixtures `course-att-%@example.com`, 12 approved chapter-1 items, and 2 frozen unit-1 forms of 3 items each. Call the service functions directly, with injected `now` and `rng`.
  - `start draws 10 chapter-1 items with no answers exposed`: 10 questions; no key named `correct_answer` or `correct` anywhere in the JSON; `limitSeconds 900`.
  - `start resumes an open attempt instead of using another`: a second start → same `attemptId`, and `course_attempts` count is 1.
  - `attempt 2 prefers unused items`: after attempt 1 submits, attempt 2's 10 items include all 2 unused ones.
  - `submit grades, stores answers and reports right/wrong only`: answer 7 correctly → `scorePct 70`, `passed true`, 10 `results`, and `course_attempt_answers` has 10 rows.
  - `submit twice → 409`. `another enrollment's attempt → 404`. `late submit → 410`, and score stays null.
  - `closed attempt counts as used`: an unsubmitted attempt past the limit, then start → new attempt with `attemptNo 2`.
  - `locked target → 409 with state`: chapter 2 before chapter 1 is passed.
  - `no approved items → 503`.
  - `unit test uses form F01 then F02 in fixed order`: positions match `course_form_items` order on both attempts.
  - `fourth attempt after three fails → 409 exhausted`; after a grant, `open`.
- [ ] **Step 2: Write failing tests** in `courseAdmin.test.js` with real cookie auth and `process.env.ADMIN_EMAILS` set in the test (`requireAdminUser` fails closed when unset):
  - Non-admin → 403 on both admin routes.
  - Admin enrolls by email → 201.
  - Duplicate → 409.
  - A grant is stored with `granted_by` = the admin's email.
  - `/api/platform/me` for the enrolled user includes `courses[0].courseCode 'C4A'`.
  - Supertest routes: `POST /api/course/C4A/attempts` → 201; again → 200 with the same id; submit → 200.
- [ ] **Step 3: Run** both files and expect FAIL.
- [ ] **Step 4: Implement** the config constants, `attempts.js`, the routes, `listEnrollments` and the `/me` field.
- [ ] **Step 5: Run** both files plus `courseIsolation` and `courseRoutes`, and expect PASS.
- [ ] **Step 6: Commit**: `feat(course): chapter quiz and unit test attempts, admin enrol/grant, /me courses`

### Task 4: Tutor library search scoped to the course (ai-service)

**Files:**
- Modify: `ai-service/agents/orchestrator.py` (`_class_prefix`, :80-87)
- Test: `ai-service/tests/test_course_class_prefix.py`

**Interfaces:**
- `_class_prefix(lesson_id)`:
  - returns `'C4A'` / `'C4B'` for codes starting with those (case-insensitive)
  - otherwise behaves as today (`'2'`, `'3'`, `'4'` or `None`).
- `search_library`'s existing `c.lesson_code LIKE prefix || '%'` filter then scopes course lessons to their course. `'4'` does not match `'C4A…'` and `'C4A'` does not match `'4A…'`.

- [ ] **Step 1: Write failing tests:**
  - `_class_prefix('C4A-3-2') == 'C4A'`
  - `_class_prefix('c4b-1-1') == 'C4B'`
  - `_class_prefix('2B1-1-1') == '2'`
  - `_class_prefix('4A-1-1') == '4'`
  - `_class_prefix('12') is None`
- [ ] **Step 2: Run** `python3 -m pytest tests/test_course_class_prefix.py -q` and expect FAIL on the C4 cases.
- [ ] **Step 3: Implement.** Check for course codes first with `re.match(r'^(C4[AB])-', s, re.I)`.
- [ ] **Step 4: Run** the new test plus `tests/` files that import `orchestrator`, and expect PASS.
- [ ] **Step 5: Commit**: `feat(course): scope tutor library search to the course`

### Task 5: Client: course lesson routing, tutor visibility, sidebar

**Files:**
- Create: `client-v2/src/utils/course.js`
- Modify: `client-v2/src/components/ProtectedRoute.jsx`
- Modify: `client-v2/src/LessonPlayer.jsx:32`
- Modify: `client-v2/src/components/AppShell.jsx` (the sidebar, wherever `hasCourse` is computed)
- Test: `client-v2/src/utils/course.test.js`, `client-v2/src/components/ProtectedRoute.course.test.jsx`

**Interfaces:**
- Produces `isCourseLessonCode(code) → boolean`, true for `^C4[AB]-\d+(-\d+)?$` (case-insensitive), and `courseCodeOf(code) → 'C4A'|'C4B'|null`.
- **`ProtectedRoute`:** reads `useParams().lessonCode`. When `isCourseLessonCode(lessonCode)`, it skips the `requirePaper` redirect.
- **`LessonPlayer`:** `hideTutor = isFourthClassCode(classCode) && !isCourseLessonCode(lessonCode)`.
- **`AppShell`:** for each `me.courses` entry, shows a sidebar link `Fourth Class Part A` / `Part B` → `/course/C4A` / `C4B`.

- [ ] **Step 1: Write failing tests:**
  - util cases, including `'4A-1-1'` → false
  - a user with no `active_paper` at `/lesson/C4A-1-1` renders children, not a redirect
  - the same user at `/lesson/2B1-1-1` is redirected to `/select-paper`.
- [ ] **Step 2: Run** `npx vitest run src/utils/course.test.js src/components/ProtectedRoute.course.test.jsx` and expect FAIL.
- [ ] **Step 3: Implement** the util, the `ProtectedRoute` change, the `hideTutor` change and the sidebar links.
- [ ] **Step 4: Run** those tests plus the full client suite (`npx vitest run`) and expect PASS.
- [ ] **Step 5: Commit**: `feat(course): client routing and tutor for course lessons`

### Task 6: Client: CourseLobbyPage + CourseTestPage

**Files:**
- Create: `client-v2/src/pages/CourseLobbyPage.jsx` + `.css` (prefix `cl-`)
- Create: `client-v2/src/pages/CourseTestPage.jsx` + `.css` (prefix `ct-`)
- Modify: `client-v2/src/App.jsx`. Add routes `/course/:courseCode` and `/course/:courseCode/test/:kind/:num`, both inside `<ProtectedRoute requirePaper={false}>`.
- Test: `client-v2/src/pages/CourseLobbyPage.test.jsx`, `client-v2/src/pages/CourseTestPage.test.jsx`

**Interfaces:**
- **`CourseLobbyPage`** reads `GET /api/course/:code/progress`. It renders:
  - the header: course name, access-ends date, overall % and completion
  - 12 unit sections. Each lists its chapters with a state badge (`Locked`, `Open`, `Passed`, `Attempts used up: contact your instructor`).
  - for each chapter, a **Lessons** link to `/lesson/C4A-<ch>-1` (only when not locked) and a **Chapter quiz** button to `/course/C4A/test/chapter/<ch>` (only when `open`, labelled with attempts left)
  - a **Unit test** button per unit, with the same rules
  - a **Final exam** row: locked text, or "Ready to book: booking opens soon" when open. Booking is Plan 3.
  - When `progress.active === false`: a banner, "Your access ended on <date>. Your record is below." and no action buttons.
- **`CourseTestPage`** (`kind` ∈ `chapter|unit`):
  1. On mount, `POST /api/course/:code/attempts` (body maps `chapter` → `{kind:'chapter_quiz',chapterNum}`, `unit` → `{kind:'unit_test',unitNum}`).
  2. Renders every question with radio options and a countdown from `limitSeconds` minus the time since `startedAt`.
  3. The **Submit** button confirms if any question is unanswered. At 0 it auto-submits.
  4. The result screen shows the score, pass/fail and right/wrong per question number, with a **Back to course** link.
  5. No tutor or chat components are rendered on this page.
- Uses co-located CSS, not inline layout styles (CLAUDE.md). Must work at ≤768px.

- [ ] **Step 1: Write failing tests** (mock `fetch`):
  - lobby renders 12 units and 56 chapters, with chapter 1 `Open` and chapter 2 `Locked`
  - no quiz button on a locked chapter
  - the expired banner hides actions
  - the test page renders 10 questions from a mocked start, posts answers `{position, chosen}` on submit and shows `70%` and `Passed`
  - the test page auto-submits when the clock reaches 0 (fake timers)
  - the test page renders no element with the tutor's class or test id.
- [ ] **Step 2: Run** `npx vitest run src/pages/CourseLobbyPage.test.jsx src/pages/CourseTestPage.test.jsx` and expect FAIL.
- [ ] **Step 3: Implement** both pages and the routes.
- [ ] **Step 4: Run** those tests, the full client suite and `npm run build` (from `client-v2`). Expect PASS and a clean build.
- [ ] **Step 5: Commit**: `feat(course): course lobby and quiz/test pages`

### Task 7: Apply script, docs, final checks

**Files:**
- Modify: `server/scripts/apply-042-fourth-class-course.sh`. Add `docker compose build ai-service && docker compose up -d ai-service`. Add checks:
  - an anonymous `POST /api/course/C4A/attempts` → 401
  - an anonymous `GET /media/C4A-1-1/slide-000.mp3` → 401.
- Modify: `/home/debian/wiki/projects/fsa-agent.md` (extend the course section: widened mounts, attempt rules, tutor-off, admin routes) and `/home/debian/wiki/log.md`.

- [ ] **Step 1:** Update the script. Run `bash -n` and expect no output.
- [ ] **Step 2:** Run the full server suite, client suite and ai-service tests. Expect: server = baseline failures only; client and ai all pass.
- [ ] **Step 3:** Commit the script, then commit the wiki in its own repo.
- [ ] **Step 4:** Push the branch only (`git push origin HEAD:refs/heads/feat/fourth-class-course`). **Stop** and report.

**Seeding note (not a task):** real items and forms arrive in Phase 5. Until then, Russ can test end to end by:
1. enrolling himself via `POST /api/course/admin/enrollments`
2. loading a handful of approved fixture items with a small seed script, written in Phase 5. Plan 2 does not seed production.
