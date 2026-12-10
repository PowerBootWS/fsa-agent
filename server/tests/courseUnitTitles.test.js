// Phase 4 Task 8: syllabus unit titles (migration 044) and chapter titles in course progress.
const { pool } = require('./testPool');
const { deleteFixtureUsersByEmailLike } = require('./fixtureCleanup');
const { loadProgress } = require('../src/services/course/progress');

const FIXTURE = 'course-utt-%@example.com';
let enrollment;

beforeAll(async () => {
  await pool.query(`DELETE FROM course_enrollments WHERE user_id IN (SELECT id FROM platform_users WHERE email LIKE $1)`, [FIXTURE]);
  await deleteFixtureUsersByEmailLike(pool, FIXTURE);
  const { rows: [u] } = await pool.query(
    `INSERT INTO platform_users (email, first_name, last_name) VALUES ('course-utt-a@example.com','T','T') RETURNING id`);
  const { rows: [e] } = await pool.query(
    `INSERT INTO course_enrollments (user_id, course_code, status, intake_date, access_expires_at)
     VALUES ($1,'C4A','active','2026-12-01', now() + interval '6 months') RETURNING *`, [u.id]);
  enrollment = e;
  await pool.query(`DELETE FROM chapters WHERE course_id = 'C4A' AND chapter_num IN (1,2)`);
  await pool.query(`INSERT INTO chapters (course_id, chapter_num, title) VALUES ('C4A',1,'Introduction to Basic Mechanics')`);
});

afterAll(async () => {
  await pool.query(`DELETE FROM chapters WHERE course_id = 'C4A' AND chapter_num IN (1,2)`);
  await pool.query(`DELETE FROM course_enrollments WHERE id = $1`, [enrollment.id]);
  await deleteFixtureUsersByEmailLike(pool, FIXTURE);
  await pool.end();
});

describe('044 syllabus unit titles', () => {
  it.each([
    ['C4A', 1, 'Elementary Mechanics and Dynamics'],
    ['C4A', 3, 'Jurisdictional Legislation, Codes and Standards for Power Engineers'],
    ['C4A', 12, 'Boiler Systems'],
    ['C4B', 4, 'Plant (Boiler) Operations'],
    ['C4B', 10, 'Heating Ventilating and Air Conditioning'],
    ['C4B', 12, 'Types of Plants'],
  ])('%s unit %i -> %s', async (code, n, title) => {
    const { rows: [r] } = await pool.query(
      'SELECT title FROM course_units WHERE course_code = $1 AND unit_num = $2', [code, n]);
    expect(r.title).toBe(title);
  });
});

describe('progress carries titles', () => {
  it('unit title and chapter title (null when no chapters row)', async () => {
    const p = await loadProgress(enrollment, pool);
    expect(p.units[0]).toMatchObject({ num: 1, title: 'Elementary Mechanics and Dynamics' });
    expect(p.chapters.find(c => c.num === 1).title).toBe('Introduction to Basic Mechanics');
    expect(p.chapters.find(c => c.num === 2).title).toBeNull();
  });
});
