# Fourth Class Course: Plan 1, Platform Foundation

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add the data model, progress/gating engine and enrollment check for the ABSA-accepted Fourth Class course (`C4A` / `C4B`), with nothing student-visible and no change to any existing behaviour.

**Architecture:**
- Everything new lives in new tables (`course_*`), a new service folder `server/src/services/course/` and one new router, `server/src/routes/course.js`.
- Graded ("secure") items get their **own table**, `course_items`, never `questions`. Every existing selection path (13 call sites across server and ai-service) is then structurally unable to serve them, and a source-scan test keeps it that way.
- Gating is one pure function over an enrollment's attempts, so the rules are testable without HTTP.

**Tech Stack:** Node/Express, `pg`, Jest + supertest, PostgreSQL 15 (`fsa-postgres`).

**Spec:**
- `/home/debian/docs/superpowers/specs/2026-12-07-fourth-class-course-design.md` (§3 structure, §5 assessments, §7 policies, §8 platform)
- Roadmap: `/home/debian/docs/superpowers/plans/2026-12-07-fourth-class-course-roadmap.md`

## Global Constraints

- **Branch** `feat/fourth-class-course` in `fsa-agent`. **Do not merge to master, do not deploy, do not touch the production DB.** Task 6 produces an apply script for Russ to run.
- **Tests:**
  - Run from `fsa-agent/server` with `POSTGRES_PASSWORD=$(grep -m1 '^POSTGRES_PASSWORD=' /home/debian/.env.shared | cut -d= -f2-) npm test -- <file>`.
  - Never `source` an env file.
  - Apply the migration to `fsa_agent_test` only: `docker exec -i fsa-postgres psql -U postgres -d fsa_agent_test -v ON_ERROR_STOP=1 -q < server/migrations/042_fourth_class_course.sql`.
- **Course codes are exactly `C4A` and `C4B`.** Content keys follow the existing format with that prefix: lesson `C4A-<chapter>-<objective>`, chapter `C4A-<chapter>`.
- **Values from the spec:**
  - `PASS_PCT = 65`
  - `ATTEMPTS_PER_ASSESSMENT = 3`
  - `WEIGHTS = { chapter_quiz: 0.20, unit_test: 0.30, final: 0.50 }`
  - `ACCESS_MONTHS = 12`
  - 12 units per part
  - 4A has 56 chapters, 4B has 55.
- **Unit → chapter ranges (spec §3):**
  - **4A:** 1:1–9, 2:10–13, 3:14–16, 4:17–21, 5:22–24, 6:25–27, 7:28–29, 8:30–35, 9:36–41, 10:42–44, 11:45–50, 12:51–56.
  - **4B:** 1:1–2, 2:3–6, 3:7–11, 4:12–17, 5:18–21, 6:22–26, 7:27–31, 8:32–34, 9:35–41, 10:42–47, 11:48–53, 12:54–55.
- **Isolation:** `course_items`, `course_forms`, `course_form_items`, `course_attempts`, `course_attempt_answers` and `course_attempt_grants` may be referenced only from `server/src/services/course/`, `server/src/routes/course.js`, `server/migrations/`, `server/tests/` and `server/scripts/`.
- **Question rules (CLAUDE.md):** `options` JSONB never empty or null; questions self-contained.
- **Test fixtures:**
  - Users use emails matching `course-<file>-%@example.com` and are removed with `deleteFixtureUsersByEmailLike`.
  - Every DELETE is scoped to fixture ids. Never write an unscoped DELETE.
- **A started attempt counts as used** even if it is never submitted. This stops students abandoning a bad attempt to see fresh items. An unsubmitted attempt has `score_pct NULL` and never counts as a best score.

## Review Focus

1. **Access expires mid-course.** Already-passed items stay `passed`; everything else reads `locked`. Pinned in Task 2 (`expired enrollment locks unpassed work`).
2. **An instructor grant reopens an exhausted unit test** and only that one. Pinned in Task 2 (`grant reopens only its own target`).
3. **A student enrolled in C4A asks for C4B progress** and gets 403, not someone else's or an empty course. Pinned in Task 4 (`403 for a course the user is not enrolled in`).
4. **Unknown or lower-case course code** (`c4a`, `C4C`) gets 404. Pinned in Task 4.
5. **A future change makes an existing query path read `course_items`.** Pinned in Task 5 (the source scan fails the build).

---

### Task 1: Migration 042 (course schema + unit seed)

**Files:**
- Create: `server/migrations/042_fourth_class_course.sql`
- Test: `server/tests/courseSchema.test.js`

**Interfaces:**
- Produces these tables, all `CREATE TABLE IF NOT EXISTS`, with the seed using `ON CONFLICT DO NOTHING` so it stays idempotent:
  - `course_units(course_code text CHECK IN ('C4A','C4B'), unit_num int CHECK 1..12, title text NOT NULL, first_chapter int, last_chapter int, PK(course_code, unit_num), CHECK first_chapter <= last_chapter)`. Seeded with all 24 rows from Global Constraints. Titles come from spec §3, e.g. `('C4A',1,'Mechanics',1,9)`.
  - `course_enrollments(id serial PK, user_id int NOT NULL REFERENCES platform_users(id) ON DELETE CASCADE, course_code text NOT NULL CHECK IN ('C4A','C4B'), status text NOT NULL CHECK IN ('applied','active','completed','expired','withdrawn'), intake_date date NOT NULL, access_expires_at timestamptz NOT NULL, id_verified_at timestamptz, completed_at timestamptz, certificate_id uuid UNIQUE, created_by text, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now())`
    - Partial unique index `uq_course_enrollment_live ON (user_id, course_code) WHERE status IN ('applied','active')`.
  - `course_items(id serial PK, course_code text NOT NULL CHECK IN ('C4A','C4B'), unit_num int NOT NULL, chapter_num int, use text NOT NULL CHECK IN ('chapter_quiz','unit_test','final'), question_text text NOT NULL, options jsonb NOT NULL CHECK (jsonb_typeof(options)='array' AND jsonb_array_length(options) >= 2), correct_answer int NOT NULL CHECK (correct_answer >= 0), explanation text, status text NOT NULL DEFAULT 'draft' CHECK IN ('draft','approved','retired'), version int NOT NULL DEFAULT 1, created_at timestamptz DEFAULT now())`
    - `CHECK (use <> 'chapter_quiz' OR chapter_num IS NOT NULL)`.
  - `course_forms(id serial PK, course_code text NOT NULL, kind text NOT NULL CHECK IN ('unit_test','final'), unit_num int, form_label text NOT NULL, version int NOT NULL DEFAULT 1, status text NOT NULL DEFAULT 'draft' CHECK IN ('draft','frozen','retired'), blueprint jsonb NOT NULL DEFAULT '{}', frozen_at timestamptz, frozen_by text, created_at timestamptz DEFAULT now())`
    - `UNIQUE(course_code, kind, unit_num, form_label, version)`
    - `CHECK ((kind='unit_test') = (unit_num IS NOT NULL))`.
  - `course_form_items(form_id int REFERENCES course_forms(id) ON DELETE CASCADE, position int NOT NULL, item_id int NOT NULL REFERENCES course_items(id), PK(form_id, position), UNIQUE(form_id, item_id))`
  - `course_attempts(id serial PK, enrollment_id int NOT NULL REFERENCES course_enrollments(id) ON DELETE CASCADE, kind text NOT NULL CHECK IN ('chapter_quiz','unit_test','final'), chapter_num int, unit_num int, attempt_no int NOT NULL, form_id int REFERENCES course_forms(id), item_ids int[], started_at timestamptz NOT NULL DEFAULT now(), submitted_at timestamptz, score_pct numeric(5,2) CHECK (score_pct BETWEEN 0 AND 100))`
    - `UNIQUE(enrollment_id, kind, chapter_num, unit_num, attempt_no)`.
    - Postgres treats NULLs as distinct, so also add a unique index on `(enrollment_id, kind, COALESCE(chapter_num,0), COALESCE(unit_num,0), attempt_no)`.
  - `course_attempt_answers(attempt_id int REFERENCES course_attempts(id) ON DELETE CASCADE, position int, item_id int NOT NULL REFERENCES course_items(id), chosen int, correct boolean, PK(attempt_id, position))`
  - `course_attempt_grants(id serial PK, enrollment_id int NOT NULL REFERENCES course_enrollments(id) ON DELETE CASCADE, kind text NOT NULL CHECK IN ('chapter_quiz','unit_test'), chapter_num int, unit_num int, extra int NOT NULL CHECK (extra BETWEEN 1 AND 3), granted_by text NOT NULL, reason text NOT NULL, created_at timestamptz DEFAULT now())`

- [ ] **Step 1: Write failing tests** in `courseSchema.test.js`:
  - `seeds 12 units per course covering chapters contiguously`: for each of `C4A` (56) and `C4B` (55), the rows ordered by `unit_num` have `first_chapter` 1, each next `first_chapter` = previous `last_chapter + 1`, and the final `last_chapter` = 56 or 55.
  - `rejects empty options`: inserting a `course_items` row with `options '[]'` rejects with code `23514`.
  - `rejects a chapter_quiz item with no chapter`: code `23514`.
  - `allows only one live enrollment per user and course`: a second `active` C4A row for the same user gives `23505`. An `expired` row plus a new `active` row succeeds.
  - `rejects a final form with a unit number`: code `23514`.
- [ ] **Step 2: Run** `npm test -- courseSchema` and expect FAIL (relation "course_units" does not exist).
- [ ] **Step 3: Write `042_fourth_class_course.sql`** as specified above and apply it to `fsa_agent_test` (command in Global Constraints).
- [ ] **Step 4: Run** `npm test -- courseSchema` and expect PASS. Run the migration a second time and expect no error (idempotent).
- [ ] **Step 5: Commit**: `git add server/migrations/042_fourth_class_course.sql server/tests/courseSchema.test.js && git commit -m "feat(course): migration 042 fourth class course schema"`

### Task 2: Config + pure progress/gating engine

**Files:**
- Create: `server/src/config/fourthClassCourse.js`
- Create: `server/src/services/course/progress.js`
- Test: `server/tests/courseProgress.test.js` (pure, no DB)

**Interfaces:**
- Produces `fourthClassCourse.js`:
  - `{ COURSE_CODES: ['C4A','C4B'], CHAPTER_COUNT: { C4A: 56, C4B: 55 }, PASS_PCT: 65, ATTEMPTS_PER_ASSESSMENT: 3, WEIGHTS, ACCESS_MONTHS: 12 }`
  - `isCourseCode(s: string): boolean`, which is case-sensitive.
- Produces `computeProgress({ units, chapterCount, attempts, grants, enrollment, now }) → Progress`.
- Inputs:
  - `units`: `[{ unitNum, firstChapter, lastChapter }]`
  - `attempts`: `[{ kind, chapterNum, unitNum, scorePct /* null if unsubmitted */ }]`
  - `grants`: `[{ kind, chapterNum, unitNum, extra }]`
  - `enrollment`: `{ status, accessExpiresAt: Date }`
- Output `Progress`:
  - `active: boolean`
  - `chapters: [{ num, unit, state, bestPct, used, left }]`
  - `units: [{ num, test: { state, bestPct, used, left } }]`
  - `final: { state, bestPct }`
  - `grade: { chapterQuizPct, unitTestPct, finalPct, overallPct, complete }`
  - `state` ∈ `'locked'|'open'|'passed'|'exhausted'`; `final.state` ∈ `'locked'|'open'|'passed'`.

**Rules (spec §3, §5). The implementer encodes exactly these:**
- `active` = `status === 'active' && now < accessExpiresAt`.
- `bestPct` = max submitted `scorePct` for the target, or `null`. **passed** = `bestPct >= PASS_PCT`.
- `used` = count of attempts for the target, submitted or not. `allowed` = `ATTEMPTS_PER_ASSESSMENT` + sum of matching `grants.extra`. `left = max(0, allowed - used)`.
- **Chapter `c`:**
  - `passed` if passed.
  - Otherwise `locked` if `!active`.
  - Otherwise `locked` unless (`c === 1` or chapter `c-1` passed) **and** (if `c` is the first chapter of unit `u > 1`, unit `u-1`'s test passed).
  - Otherwise `exhausted` if `left === 0`.
  - Otherwise `open`.
- **Unit test `u`:** same precedence, with the unlock condition "every chapter in unit `u` passed".
- **Final:** `passed` if `bestPct >= 65`. Otherwise `locked` unless `active` and all 12 unit tests passed. Otherwise `open`. Final attempt limits belong to Plan 3.
- **Grade:**
  - `chapterQuizPct` = mean over **all** chapters of `bestPct ?? 0`.
  - `unitTestPct` = mean over all 12 units, same rule.
  - `finalPct` = `bestPct ?? 0`.
  - `overallPct` = `0.2*cq + 0.3*ut + 0.5*final`, rounded to 1 decimal.
  - `complete` = all chapters and units passed && `finalPct >= 65` && `overallPct >= 65`.

- [ ] **Step 1: Write failing tests.** Use a 4A unit table built from Global Constraints and a `now` and `enrollment` with access one month ahead.
  - `fresh enrollment opens only chapter 1`: chapter 1 `open`, chapters 2–56 `locked`, every unit test `locked`, final `locked`, `grade.overallPct === 0`.
  - `passing chapter 1 opens chapter 2`: attempts `[{kind:'chapter_quiz',chapterNum:1,scorePct:70}]` give chapter 1 `passed` and chapter 2 `open`.
  - `best of three counts`: scores 40, 80, 50 on chapter 1 give `bestPct 80`, `used 3`, `left 0`, state `passed`.
  - `three fails exhausts`: 40, 50, 60 give `exhausted`, and chapter 2 stays `locked`.
  - `unsubmitted attempt is used but not scored`: `[{scorePct:null},{scorePct:70}]` give `used 2`, `bestPct 70`.
  - `unit test opens only when all its chapters pass`: chapters 1–8 passed means unit 1 test `locked`. All of 1–9 passed means `open`.
  - `next unit waits for the unit test`: chapters 1–9 passed, unit 1 test not passed, so chapter 10 is `locked`. With the unit 1 test at 65, chapter 10 is `open` (65 exactly passes).
  - `grant reopens only its own target`: unit 1 test exhausted (3 fails) plus grant `{kind:'unit_test',unitNum:1,extra:1}` gives unit 1 test `open` with `left 1`. A chapter-quiz grant for chapter 3 does not change unit 1.
  - `expired enrollment locks unpassed work`: chapter 1 passed, chapter 2 open, `now` after `accessExpiresAt`. Then chapter 1 is `passed`, chapter 2 is `locked` and `active === false`.
  - `final opens after 12 unit tests, completion needs both 65s`:
    - every chapter at 70, every unit test at 70 and final 64 give `complete false`.
    - final 65 gives `overallPct` 0.2·70 + 0.3·70 + 0.5·65 = 67.5 and `complete true`.
    - every chapter and unit at 65 and final 65 give overall 65.0 and `complete true`.
- [ ] **Step 2: Run** `npm test -- courseProgress` and expect FAIL (cannot find module).
- [ ] **Step 3: Implement** `fourthClassCourse.js` and `computeProgress` in `progress.js`. Index attempts and grants into Maps keyed by `${kind}:${chapterNum ?? ''}:${unitNum ?? ''}`. No DB access in this file.
- [ ] **Step 4: Run** `npm test -- courseProgress` and expect PASS.
- [ ] **Step 5: Commit**: `git commit -m "feat(course): pure progress and gating engine"`

### Task 3: Enrollment service + DB-backed progress loader

**Files:**
- Create: `server/src/services/course/enrollments.js`
- Modify: `server/src/services/course/progress.js` (add the loader)
- Test: `server/tests/courseEnrollments.test.js`

**Interfaces:**
- Consumes the config and `computeProgress` (Task 2) and the schema (Task 1).
- Produces:
  - `createEnrollment({ userId, courseCode, intakeDate /* 'YYYY-MM-DD' */, createdBy }, db = pool) → row`
    - Status `active`.
    - `access_expires_at` = intake date + `ACCESS_MONTHS` months at 00:00 America/Edmonton, i.e. `T06:00:00Z` (Alberta is permanently UTC-6).
    - Throws `Error('unknown course')` if `!isCourseCode`.
    - Throws `Error('already enrolled')` on `23505`.
  - `getLiveEnrollment(userId, courseCode, db = pool) → row|null`: the row with status `active` or `applied`.
  - `expireDueEnrollments(now = new Date(), db = pool) → number`: sets `status='expired'` where `status='active' AND access_expires_at <= now` and returns the row count. Phase 6 wires it to a timer; it is not scheduled here.
  - `loadProgress(enrollment, db = pool, now = new Date()) → Progress`. It reads `course_units` for the enrollment's course, all `course_attempts` and all `course_attempt_grants` for the enrollment, then calls `computeProgress`.

- [ ] **Step 1: Write failing tests** with fixture users `course-enr-%@example.com`:
  - `creates an active enrollment expiring 12 months after intake`: intake `2027-01-04` gives `access_expires_at` `2028-01-04T06:00:00.000Z`.
  - `refuses a second live enrollment`: rejects with `already enrolled`.
  - `refuses an unknown course`: `'c4a'` and `'C4C'` both reject with `unknown course`.
  - `loadProgress reflects stored attempts`: insert one submitted chapter-1 attempt at 70, then `loadProgress` gives chapter 2 `open`.
  - `expireDueEnrollments expires only past-due active rows`: one row with access ending yesterday and one ending next year gives a return of 1 and only the first becomes `expired`.
- [ ] **Step 2: Run** `npm test -- courseEnrollments` and expect FAIL.
- [ ] **Step 3: Implement** both modules. Use `pool` from `../database` as the default, the same pattern as `requirePaperEntitlement.js`.
- [ ] **Step 4: Run** `npm test -- courseEnrollments` and expect PASS.
- [ ] **Step 5: Commit**: `git commit -m "feat(course): enrollment service and progress loader"`

### Task 4: Course router + enrollment middleware

**Files:**
- Create: `server/src/middleware/requireCourseEnrollment.js`
- Create: `server/src/routes/course.js`
- Modify: `server/src/index.js`, adding next to the other `/api/*` mounts: `app.use('/api/course', requireAuth, courseRouter);`. **Not** behind `requireActiveSubscription`, because course students may hold no subscription.
- Test: `server/tests/courseRoutes.test.js`

**Interfaces:**
- Consumes `getLiveEnrollment`, `loadProgress` and `isCourseCode`.
- Produces:
  - `requireCourseEnrollment(getCode: req => string)`. Returns 404 `{error:'Not found'}` if `!isCourseCode(code)`. Returns 403 `{error:'You are not enrolled in this course.'}` if there is no live enrollment, or if it is `applied` rather than `active`. Otherwise sets `req.courseEnrollment` and calls `next()`.
  - `GET /api/course/:courseCode/progress` returns `200 { courseCode, status, accessExpiresAt, progress }`, where `progress` is the Task 2 `Progress`.
  - An `active` enrollment past its expiry still returns 200 with `progress.active === false`. Students can see their record after access ends; nothing is open.

- [ ] **Step 1: Write failing tests.** Build an express app whose stub auth sets `req.user = { id, email }` from a header, then mount `courseRouter`. Fixtures are `course-rt-%@example.com`.
  - `no user gets 403`: with no `req.user`, the router answers 403. Identity itself comes from the real `requireAuth` in `index.js`, which is not under test here.
  - `404 for unknown or lower-case course code`: `/api/course/c4a/progress` and `/api/course/C4C/progress` return 404.
  - `403 for a course the user is not enrolled in`: a user enrolled in C4A who requests C4B gets 403.
  - `403 while only applied`.
  - `200 with progress for an enrolled user`: body has `courseCode 'C4A'`, chapter 1 `open` and `progress.chapters.length === 56`.
- [ ] **Step 2: Run** `npm test -- courseRoutes` and expect FAIL.
- [ ] **Step 3: Implement** the middleware and router, then add the mount line in `index.js`.
- [ ] **Step 4: Run** `npm test -- courseRoutes` and expect PASS. Then run the **full suite** and expect the same pass/fail counts as the baseline taken on master before Task 1. Record both counts in the commit message.
- [ ] **Step 5: Commit**: `git commit -m "feat(course): /api/course/:code/progress behind enrollment check"`

### Task 5: Isolation guard

**Files:**
- Test: `server/tests/courseIsolation.test.js`

**Interfaces:**
- Consumes nothing at runtime. It scans source text only.

- [ ] **Step 1: Write the test** `secure course tables are referenced only by the course module`:
  - Walk `server/src`, `ai-service` (excluding `venv`, `node_modules`, `__pycache__`) and `client-v2/src`. Read each `.js`, `.jsx`, `.py` and `.sql` file with `fs`; no shell grep (see memory: rtk grep false negatives).
  - Match `/\bcourse_(items|forms|form_items|attempts|attempt_answers|attempt_grants)\b/`.
  - Assert every matching path starts with `server/src/services/course/` or equals `server/src/routes/course.js`.
  - Also assert the scan visited at least 100 files, so a broken walker cannot pass vacuously.
- [ ] **Step 2: Prove the test bites.** Temporarily add the comment `// course_items` to `server/src/routes/diagnostic.js`, run `npm test -- courseIsolation` and expect FAIL naming that file. Then remove the comment.
- [ ] **Step 3: Run** `npm test -- courseIsolation` and expect PASS.
- [ ] **Step 4: Commit**: `git commit -m "test(course): guard secure tables against use outside the course module"`

### Task 6: Apply script + docs

**Files:**
- Create: `server/scripts/apply-042-fourth-class-course.sh`
- Modify: `/home/debian/wiki/projects/fsa-agent.md`: a short "Fourth Class course (in build)" section covering the tables, `/api/course`, and the isolation rule.
- Modify: `/home/debian/wiki/log.md`: one entry.

**Interfaces:**
- Produces a script for Russ, modelled on `apply-041-free-month.sh`. It must:
  1. `sudo /usr/local/bin/fsa-backup.sh daily | tail -1`
  2. Apply 042 to `fsa_agent` with `ON_ERROR_STOP=1`.
  3. Print `SELECT course_code, count(*) FROM course_units GROUP BY 1 ORDER BY 1` and state the expected output: `C4A|12`, `C4B|12`.
  4. `bash server/scripts/rebuild-test-db.sh`.
  5. Build and restart `api` only after the branch is merged. The script's header says it runs **after** merge, like 041's.

- [ ] **Step 1:** Write the script with `set -euo pipefail` and run `bash -n` on it. Expect no output.
- [ ] **Step 2:** Write the wiki section and log entry, then commit the wiki in its own repo.
- [ ] **Step 3:** Commit the script: `git commit -m "chore(course): apply script for migration 042"`
- [ ] **Step 4:** Push the branch only: `git push -u origin feat/fourth-class-course`. **Stop.** Report to Russ: branch name, test counts, and the one-line command `bash /home/debian/fsa-agent/server/scripts/apply-042-fourth-class-course.sh` to run after he approves the merge.
