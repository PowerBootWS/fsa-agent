// Plan 2 Task 3: chapter quiz and unit test attempts (start, resume, submit).
// Service functions called directly with an injected clock and rng.
const { pool } = require('./testPool');
const { deleteFixtureUsersByEmailLike } = require('./fixtureCleanup');
const { startAttempt, submitAttempt, getAttempt } = require('../src/services/course/attempts');
const { grantAttempts } = require('../src/services/course/enrollments');

const PATTERN = 'course-att-%@example.com';
const MARK = 'course-att fixture';
const T0 = new Date(Date.now() - 3600e3);
const at = s => new Date(T0.getTime() + s * 1000);
const rng = () => 0.3;
let A; // enrollment for chapter quizzes
let B; // enrollment with unit 1 chapters passed
let other; // another student's enrollment
let chapterItems = [];
let formItems = {};

async function enroll(tag) {
  const { rows: [u] } = await pool.query(
    `INSERT INTO platform_users (email, first_name, last_name) VALUES ($1,'T','T') RETURNING id`,
    [`course-att-${tag}@example.com`]);
  const { rows: [e] } = await pool.query(
    `INSERT INTO course_enrollments (user_id, course_code, status, intake_date, access_expires_at)
     VALUES ($1,'C4A','active','2026-12-01', now() + interval '6 months') RETURNING *`, [u.id]);
  return e;
}

async function item(use, { chapter = null, unit = 1 } = {}) {
  const { rows: [r] } = await pool.query(
    `INSERT INTO course_items (course_code, unit_num, chapter_num, use, question_text, options, correct_answer, status)
     VALUES ('C4A',$1,$2,$3,$4,'["right","wrong1","wrong2","wrong3"]',0,'approved') RETURNING id`,
    [unit, chapter, use, `${MARK} ${use} ${chapter || unit}`]);
  return r.id;
}

beforeAll(async () => {
  await deleteFixtureUsersByEmailLike(pool, PATTERN);
  A = await enroll('a');
  B = await enroll('b');
  other = await enroll('other');
  for (let i = 0; i < 12; i++) chapterItems.push(await item('chapter_quiz', { chapter: 1 }));
  for (const label of ['F02', 'F01']) { // inserted out of order on purpose
    const { rows: [f] } = await pool.query(
      `INSERT INTO course_forms (course_code, kind, unit_num, form_label, status, frozen_at, frozen_by)
       VALUES ('C4A','unit_test',1,$1,'frozen', now(), 'test') RETURNING id`, [label]);
    formItems[label] = { id: f.id, items: [] };
    for (let p = 3; p >= 1; p--) { // positions inserted in reverse
      const id = await item('unit_test');
      await pool.query(`INSERT INTO course_form_items (form_id, position, item_id) VALUES ($1,$2,$3)`, [f.id, p, id]);
      formItems[label].items[p - 1] = id;
    }
  }
  for (let ch = 1; ch <= 9; ch++) {
    await pool.query(
      `INSERT INTO course_attempts (enrollment_id, kind, chapter_num, attempt_no, started_at, submitted_at, score_pct)
       VALUES ($1,'chapter_quiz',$2,1, now() - interval '3 days', now() - interval '3 days', 90)`, [B.id, ch]);
  }
});

beforeEach(async () => {
  await pool.query(`DELETE FROM course_attempts WHERE enrollment_id = ANY($1::int[])`, [[A.id, other.id]]);
  await pool.query(`DELETE FROM course_attempts WHERE enrollment_id = $1 AND kind = 'unit_test'`, [B.id]);
  await pool.query(`DELETE FROM course_attempt_grants WHERE enrollment_id = $1`, [A.id]);
});

afterAll(async () => {
  await pool.query(`DELETE FROM course_enrollments WHERE id = ANY($1::int[])`, [[A.id, B.id, other.id]]);
  await pool.query(`DELETE FROM course_forms WHERE id = ANY($1::int[])`, [Object.values(formItems).map(f => f.id)]);
  await pool.query(`DELETE FROM course_items WHERE question_text LIKE $1`, [`${MARK}%`]);
  await deleteFixtureUsersByEmailLike(pool, PATTERN);
  await pool.end();
});

const opts = (now, extra = {}) => ({ db: pool, now, rng, ...extra });
const quiz1 = { kind: 'chapter_quiz', chapterNum: 1 };
const answersFor = (q, nRight) => q.questions.map((x, i) => ({ position: x.position, chosen: i < nRight ? 0 : 1 }));
async function failOnce(enrollment, target, now) {
  const s = await startAttempt(enrollment, target, opts(now));
  await submitAttempt(enrollment, s.attemptId, answersFor(s, 0), opts(at(1 + (now - T0) / 1000)));
  return s;
}
async function expectHttp(promise, status) {
  await expect(promise).rejects.toMatchObject({ status });
  return promise.catch(e => e);
}

describe('startAttempt', () => {
  it('start draws 10 chapter-1 items with no answers exposed', async () => {
    const s = await startAttempt(A, quiz1, opts(T0));
    expect(s.questions).toHaveLength(10);
    expect(s.attemptNo).toBe(1);
    expect(s.limitSeconds).toBe(900);
    expect(JSON.stringify(s)).not.toMatch(/correct/i);
    expect(s.questions[0]).toEqual({ position: 1, text: expect.any(String), options: ['right', 'wrong1', 'wrong2', 'wrong3'] });
    expect(new Set(s.questions.map(q => q.text)).size).toBeGreaterThan(0);
  });

  it('start resumes an open attempt instead of using another', async () => {
    const s1 = await startAttempt(A, quiz1, opts(T0));
    const s2 = await startAttempt(A, quiz1, opts(at(60)));
    expect(s2.attemptId).toBe(s1.attemptId);
    expect(s2.resumed).toBe(true);
    expect(s2.questions.map(q => q.text)).toEqual(s1.questions.map(q => q.text));
    const { rows } = await pool.query(`SELECT count(*)::int n FROM course_attempts WHERE enrollment_id = $1`, [A.id]);
    expect(rows[0].n).toBe(1);
  });

  it('attempt 2 prefers unused items', async () => {
    const s1 = await failOnce(A, quiz1, T0);
    const s2 = await startAttempt(A, quiz1, opts(at(100)));
    const { rows } = await pool.query(`SELECT item_ids FROM course_attempts WHERE id = ANY($1::int[]) ORDER BY attempt_no`,
      [[s1.attemptId, s2.attemptId]]);
    const unused = chapterItems.filter(id => !rows[0].item_ids.includes(id));
    expect(unused).toHaveLength(2);
    for (const id of unused) expect(rows[1].item_ids).toContain(id);
    expect(s2.attemptNo).toBe(2);
  });

  it('closed attempt counts as used', async () => {
    await startAttempt(A, quiz1, opts(T0));
    const s2 = await startAttempt(A, quiz1, opts(at(2000)));
    expect(s2.attemptNo).toBe(2);
    expect(s2.resumed).toBe(false);
  });

  it('locked target -> 409 with state', async () => {
    const e = await expectHttp(startAttempt(A, { kind: 'chapter_quiz', chapterNum: 2 }, opts(T0)), 409);
    expect(e.body.state).toBe('locked');
  });

  it('unknown kind -> 400; final is not started here', async () => {
    await expectHttp(startAttempt(A, { kind: 'final' }, opts(T0)), 400);
    await expectHttp(startAttempt(A, { kind: 'nope' }, opts(T0)), 400);
  });

  it('no approved items -> 503', async () => {
    await pool.query(`UPDATE course_items SET status = 'draft' WHERE question_text LIKE $1 AND use = 'chapter_quiz'`, [`${MARK}%`]);
    try {
      const e = await expectHttp(startAttempt(A, quiz1, opts(T0)), 503);
      expect(e.body.error).toBe('This quiz is not ready yet.');
    } finally {
      await pool.query(`UPDATE course_items SET status = 'approved' WHERE question_text LIKE $1`, [`${MARK}%`]);
    }
  });

  it('fourth attempt after three fails -> 409 exhausted; after a grant, open', async () => {
    for (let i = 0; i < 3; i++) await failOnce(A, quiz1, at(i * 100));
    const e = await expectHttp(startAttempt(A, quiz1, opts(at(400))), 409);
    expect(e.body.state).toBe('exhausted');
    await grantAttempts({ enrollmentId: A.id, kind: 'chapter_quiz', chapterNum: 1, extra: 1, reason: 'test', grantedBy: 'admin@example.com' }, pool);
    const s = await startAttempt(A, quiz1, opts(at(500)));
    expect(s.attemptNo).toBe(4);
  });

  it('unit test uses form F01 then F02 in fixed order', async () => {
    const u1 = { kind: 'unit_test', unitNum: 1 };
    const s1 = await failOnce(B, u1, T0);
    const s2 = await startAttempt(B, u1, opts(at(100)));
    const ids = async id => (await pool.query(`SELECT form_id, item_ids FROM course_attempts WHERE id = $1`, [id])).rows[0];
    expect(await ids(s1.attemptId)).toEqual({ form_id: formItems.F01.id, item_ids: formItems.F01.items });
    expect(await ids(s2.attemptId)).toEqual({ form_id: formItems.F02.id, item_ids: formItems.F02.items });
    expect(s2.limitSeconds).toBe(270);
  });
});

describe('submitAttempt', () => {
  it('submit grades, stores answers and reports right/wrong only', async () => {
    const s = await startAttempt(A, quiz1, opts(T0));
    const r = await submitAttempt(A, s.attemptId, answersFor(s, 7), opts(at(60)));
    expect(r.scorePct).toBe(70);
    expect(r.passed).toBe(true);
    expect(r.results).toHaveLength(10);
    expect(r.results.filter(x => x.correct)).toHaveLength(7);
    expect(Object.keys(r.results[0]).sort()).toEqual(['correct', 'position']);
    const { rows } = await pool.query(`SELECT count(*)::int n FROM course_attempt_answers WHERE attempt_id = $1`, [s.attemptId]);
    expect(rows[0].n).toBe(10);
    const g = await getAttempt(A, s.attemptId, opts(at(61)));
    expect(g.submitted).toBe(true);
    expect(g.scorePct).toBe(70);
    expect(JSON.stringify(g.questions)).not.toMatch(/correct/i);
  });

  it('unanswered counts as wrong', async () => {
    const s = await startAttempt(A, quiz1, opts(T0));
    const r = await submitAttempt(A, s.attemptId, answersFor(s, 7).slice(0, 5), opts(at(60)));
    expect(r.scorePct).toBe(50);
    expect(r.passed).toBe(false);
  });

  it('submit twice -> 409', async () => {
    const s = await startAttempt(A, quiz1, opts(T0));
    await submitAttempt(A, s.attemptId, answersFor(s, 7), opts(at(60)));
    await expectHttp(submitAttempt(A, s.attemptId, answersFor(s, 10), opts(at(61))), 409);
    const { rows } = await pool.query(`SELECT score_pct FROM course_attempts WHERE id = $1`, [s.attemptId]);
    expect(Number(rows[0].score_pct)).toBe(70);
  });

  it("another enrollment's attempt -> 404", async () => {
    const s = await startAttempt(A, quiz1, opts(T0));
    await expectHttp(submitAttempt(other, s.attemptId, answersFor(s, 10), opts(at(60))), 404);
    await expectHttp(getAttempt(other, s.attemptId, opts(at(60))), 404);
  });

  it('late submit -> 410 and no score', async () => {
    const s = await startAttempt(A, quiz1, opts(T0));
    const e = await expectHttp(submitAttempt(A, s.attemptId, answersFor(s, 10), opts(at(900 + 121))), 410);
    expect(e.body.error).toBe('Time is up for this attempt.');
    const { rows } = await pool.query(`SELECT score_pct, submitted_at FROM course_attempts WHERE id = $1`, [s.attemptId]);
    expect(rows[0]).toEqual({ score_pct: null, submitted_at: null });
  });
});
