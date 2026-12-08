// Fourth Class course schema (migration 042). Plan: docs/superpowers/plans/2026-12-07-fourth-class-course-plan1-foundation.md
const { pool } = require('./testPool');
const { deleteFixtureUsersByEmailLike } = require('./fixtureCleanup');

const PATTERN = 'course-schema-%@example.com';
let userId;
const itemIds = [];
const formIds = [];

beforeAll(async () => {
  await deleteFixtureUsersByEmailLike(pool, PATTERN);
  const { rows } = await pool.query(
    `INSERT INTO platform_users (email, first_name, last_name) VALUES ($1,'T','T') RETURNING id`,
    ['course-schema-a@example.com']);
  userId = rows[0].id;
});

afterAll(async () => {
  await pool.query('DELETE FROM course_enrollments WHERE user_id = $1', [userId]).catch(() => {});
  await pool.query('DELETE FROM course_forms WHERE id = ANY($1::int[])', [formIds]).catch(() => {});
  await pool.query('DELETE FROM course_items WHERE id = ANY($1::int[])', [itemIds]).catch(() => {});
  await deleteFixtureUsersByEmailLike(pool, PATTERN);
  await pool.end();
});

function enrol(status) {
  return pool.query(
    `INSERT INTO course_enrollments (user_id, course_code, status, intake_date, access_expires_at)
     VALUES ($1, 'C4A', $2, '2027-01-04', '2028-01-04T06:00:00Z') RETURNING id`,
    [userId, status]);
}

describe('042_fourth_class_course schema', () => {
  it.each([['C4A', 56], ['C4B', 55]])('seeds 12 units for %s covering chapters 1..%i contiguously', async (code, last) => {
    const { rows } = await pool.query(
      'SELECT unit_num, first_chapter, last_chapter FROM course_units WHERE course_code = $1 ORDER BY unit_num', [code]);
    expect(rows.map(r => r.unit_num)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(rows[0].first_chapter).toBe(1);
    for (let i = 1; i < rows.length; i++) expect(rows[i].first_chapter).toBe(rows[i - 1].last_chapter + 1);
    expect(rows[rows.length - 1].last_chapter).toBe(last);
  });

  it('rejects empty options', async () => {
    await expect(pool.query(
      `INSERT INTO course_items (course_code, unit_num, chapter_num, use, question_text, options, correct_answer)
       VALUES ('C4A', 1, 1, 'chapter_quiz', 'q', '[]'::jsonb, 0)`)).rejects.toMatchObject({ code: '23514' });
  });

  it('rejects a chapter_quiz item with no chapter', async () => {
    await expect(pool.query(
      `INSERT INTO course_items (course_code, unit_num, use, question_text, options, correct_answer)
       VALUES ('C4A', 1, 'chapter_quiz', 'q', '["a","b"]'::jsonb, 0)`)).rejects.toMatchObject({ code: '23514' });
  });

  it('accepts a valid unit_test item', async () => {
    const { rows } = await pool.query(
      `INSERT INTO course_items (course_code, unit_num, use, question_text, options, correct_answer)
       VALUES ('C4A', 1, 'unit_test', 'q', '["a","b"]'::jsonb, 1) RETURNING id, status, version`);
    itemIds.push(rows[0].id);
    expect(rows[0]).toMatchObject({ status: 'draft', version: 1 });
  });

  it('allows only one live enrollment per user and course', async () => {
    await enrol('active');
    await expect(enrol('active')).rejects.toMatchObject({ code: '23505' });
    await expect(enrol('applied')).rejects.toMatchObject({ code: '23505' });
    await pool.query(`UPDATE course_enrollments SET status = 'expired' WHERE user_id = $1`, [userId]);
    await expect(enrol('active')).resolves.toBeTruthy();
  });

  it('rejects attempts and grants whose target columns do not match their kind', async () => {
    const { rows: [e] } = await pool.query(
      `INSERT INTO course_enrollments (user_id, course_code, status, intake_date, access_expires_at)
       VALUES ($1, 'C4B', 'active', '2027-01-04', '2028-01-04T06:00:00Z') RETURNING id`, [userId]);
    const att = (kind, ch, un) => pool.query(
      `INSERT INTO course_attempts (enrollment_id, kind, chapter_num, unit_num, attempt_no) VALUES ($1,$2,$3,$4,1)`,
      [e.id, kind, ch, un]);
    await expect(att('chapter_quiz', 1, 1)).rejects.toMatchObject({ code: '23514' });
    await expect(att('chapter_quiz', null, null)).rejects.toMatchObject({ code: '23514' });
    await expect(att('unit_test', 1, 1)).rejects.toMatchObject({ code: '23514' });
    await expect(att('final', null, 1)).rejects.toMatchObject({ code: '23514' });
    await expect(att('chapter_quiz', 1, null)).resolves.toBeTruthy();
    await expect(att('unit_test', null, 1)).resolves.toBeTruthy();
    await expect(att('final', null, null)).resolves.toBeTruthy();
    const grant = (kind, ch, un) => pool.query(
      `INSERT INTO course_attempt_grants (enrollment_id, kind, chapter_num, unit_num, extra, granted_by, reason)
       VALUES ($1,$2,$3,$4,1,'t','t')`, [e.id, kind, ch, un]);
    await expect(grant('unit_test', 3, 1)).rejects.toMatchObject({ code: '23514' });
    await expect(grant('unit_test', null, null)).rejects.toMatchObject({ code: '23514' });
    await expect(grant('chapter_quiz', 3, 1)).rejects.toMatchObject({ code: '23514' });
    await expect(grant('unit_test', null, 1)).resolves.toBeTruthy();
  });

  it('rejects a final form with a unit number', async () => {
    await expect(pool.query(
      `INSERT INTO course_forms (course_code, kind, unit_num, form_label) VALUES ('C4A', 'final', 1, 'F01')`))
      .rejects.toMatchObject({ code: '23514' });
    const { rows } = await pool.query(
      `INSERT INTO course_forms (course_code, kind, form_label) VALUES ('C4A', 'final', 'F01') RETURNING id`);
    formIds.push(rows[0].id);
  });
});

describe('043_course_final_exam schema', () => {
  let enr;
  let inv;
  beforeAll(async () => {
    const { rows: [e] } = await pool.query(
      `INSERT INTO course_enrollments (user_id, course_code, status, intake_date, access_expires_at)
       VALUES ($1, 'C4B', 'completed', '2026-01-05', '2027-01-05T06:00:00Z') RETURNING id`, [userId]);
    enr = e.id;
    const { rows: [i] } = await pool.query(
      `INSERT INTO course_invigilators (enrollment_id, name, organization, email) VALUES ($1,'I','Org','i@example.com') RETURNING id, status`, [enr]);
    inv = i;
  });

  it('invigilators start nominated; forms default to 180 minutes', async () => {
    expect(inv.status).toBe('nominated');
    const { rows } = await pool.query(
      `INSERT INTO course_forms (course_code, kind, form_label) VALUES ('C4B','final','F99') RETURNING id, time_limit_minutes`);
    formIds.push(rows[0].id);
    expect(rows[0].time_limit_minutes).toBe(180);
  });

  it('allows only one live sitting per enrollment', async () => {
    let n = 0;
    const sit = () => pool.query(
      `INSERT INTO course_final_sittings (enrollment_id, invigilator_id, sitting_date, code_hash, attest_token_hash)
       VALUES ($1,$2,'2027-01-01','h',$3)`, [enr, inv.id, `schema-token-${++n}`]);
    await sit();
    await expect(sit()).rejects.toMatchObject({ code: '23505' });
    await pool.query(`UPDATE course_final_sittings SET status = 'accepted' WHERE enrollment_id = $1`, [enr]);
    await expect(sit()).resolves.toBeTruthy();
  });

  it('a stripe rewrite needs its session id, an instructor one must not have one', async () => {
    const rw = (source, sid) => pool.query(
      `INSERT INTO course_final_rewrites (enrollment_id, source, stripe_session_id) VALUES ($1,$2,$3)`, [enr, source, sid]);
    await expect(rw('stripe', null)).rejects.toMatchObject({ code: '23514' });
    await expect(rw('instructor', 'cs_x')).rejects.toMatchObject({ code: '23514' });
    await expect(rw('stripe', 'cs_test_schema_1')).resolves.toBeTruthy();
    await expect(rw('stripe', 'cs_test_schema_1')).rejects.toMatchObject({ code: '23505' });
  });
});

