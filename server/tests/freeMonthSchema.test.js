const { pool } = require('./testPool');
const { deleteFixtureUsersByEmailLike } = require('./fixtureCleanup');

const PATTERN = 'freemonth-schema-%@example.com';
let userId;

async function insertGrant(over = {}) {
  const v = { user_id: userId, class_code: 'second', paper: '2A1', status: 'banked', ...over };
  return pool.query(
    'INSERT INTO free_month_grants (user_id, class_code, paper, status) VALUES ($1,$2,$3,$4)',
    [v.user_id, v.class_code, v.paper, v.status]);
}

beforeAll(async () => {
  const { rows } = await pool.query(
    `INSERT INTO platform_users (email, first_name, last_name) VALUES ($1,'T','T') RETURNING id`,
    ['freemonth-schema-a@example.com']);
  userId = rows[0].id;
});

afterAll(async () => {
  await pool.query('DELETE FROM free_month_grants WHERE user_id = $1', [userId]).catch(() => {});
  await deleteFixtureUsersByEmailLike(pool, PATTERN);
  await pool.end();
});

describe('041_free_month_grants schema', () => {
  afterEach(() => pool.query('DELETE FROM free_month_grants WHERE user_id = $1', [userId]));

  it('accepts a valid grant with defaults', async () => {
    await insertGrant();
    const { rows } = await pool.query('SELECT * FROM free_month_grants WHERE user_id = $1', [userId]);
    expect(rows[0]).toMatchObject({ grace: false, legacy: false, override: false, scorecard: {}, stripe_refs: {}, reminders: {} });
  });

  it('allows only one grant per user', async () => {
    await insertGrant();
    await expect(insertGrant()).rejects.toMatchObject({ code: '23505' });
  });

  it('rejects an unknown status', async () => {
    await expect(insertGrant({ status: 'bogus' })).rejects.toMatchObject({ code: '23514' });
  });

  it('rejects fourth class codes', async () => {
    await expect(insertGrant({ class_code: 'fourth_a' })).rejects.toMatchObject({ code: '23514' });
  });
});
