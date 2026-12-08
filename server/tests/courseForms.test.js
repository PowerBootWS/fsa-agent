// Plan 3 Task 2: final and unit-test form builder (draft -> frozen -> retired, versions).
process.env.USER_UPLOADS_DIR = process.env.USER_UPLOADS_DIR || '/tmp/fsa-test-user-uploads';
process.env.ADMIN_EMAILS = 'course-frm-admin@example.com';
jest.mock('axios');
const request = require('supertest');
const { pool } = require('./testPool');
const { deleteFixtureUsersByEmailLike } = require('./fixtureCleanup');
const forms = require('../src/services/course/forms');
const app = require('../src/index');

const LEARN = 'learn.fullsteamahead.ca';
const FIXTURE = 'course-frm-%@example.com';
const MARK = 'course-frm fixture';
const LABEL = 'TFRM';
const cookies = {};
const rng = () => 0.42;
const opts = { db: pool, rng };
const items = { 1: [], 2: [] };

async function makeUser(tag) {
  const email = `course-frm-${tag}@example.com`;
  const token = `test-token-${email}`;
  await pool.query(
    `INSERT INTO platform_users (email, first_name, last_name, current_session_token) VALUES ($1,'F','F',$2)`, [email, token]);
  cookies[tag] = `fsa_session=${token}`;
}

async function cleanForms() {
  await pool.query(`DELETE FROM course_forms WHERE course_code = 'C4B' AND form_label LIKE $1`, [`${LABEL}%`]);
}

beforeAll(async () => {
  await cleanForms();
  await pool.query(`DELETE FROM course_items WHERE question_text LIKE $1`, [`${MARK}%`]);
  await deleteFixtureUsersByEmailLike(pool, FIXTURE);
  await makeUser('admin');
  await makeUser('plain');
  for (const unit of [1, 2]) {
    for (let i = 0; i < 6; i++) {
      const { rows: [r] } = await pool.query(
        `INSERT INTO course_items (course_code, unit_num, use, question_text, options, correct_answer, status)
         VALUES ('C4B',$1,'final',$2,'["a","b","c","d"]',2,'approved') RETURNING id`, [unit, `${MARK} u${unit} #${i}`]);
      items[unit].push(r.id);
    }
  }
});

afterEach(cleanForms);

afterAll(async () => {
  await cleanForms();
  await pool.query(`DELETE FROM course_items WHERE question_text LIKE $1`, [`${MARK}%`]);
  await deleteFixtureUsersByEmailLike(pool, FIXTURE);
  await pool.end();
});

const bp = (u1, u2, minutes = 120) => ({ units: { 1: u1, 2: u2 }, timeLimitMinutes: minutes });
const draft = (label, blueprint = bp(3, 2)) =>
  forms.createDraft({ courseCode: 'C4B', kind: 'final', unitNum: null, label, blueprint, createdBy: 'admin@example.com' }, opts);
async function expectHttp(promise, status) {
  await expect(promise).rejects.toMatchObject({ status });
  return promise.catch(e => e);
}

describe('form builder service', () => {
  it('draft follows the blueprint per unit, ordered by unit', async () => {
    const f = await draft(`${LABEL}1`);
    expect(f).toMatchObject({ status: 'draft', version: 1, time_limit_minutes: 120 });
    const full = await forms.getForm(f.id, { db: pool, withKey: true });
    expect(full.items.map(i => i.unitNum)).toEqual([1, 1, 1, 2, 2]);
    expect(full.items.map(i => i.position)).toEqual([1, 2, 3, 4, 5]);
    expect(full.items[0]).toMatchObject({ options: ['a', 'b', 'c', 'd'], correctAnswer: 2 });
    const noKey = await forms.getForm(f.id, { db: pool });
    expect(JSON.stringify(noKey)).not.toMatch(/correct/i);
  });

  it('a duplicate label -> 409', async () => {
    await draft(`${LABEL}1`);
    await expectHttp(draft(`${LABEL}1`), 409);
  });

  it('pool too small -> 422 with shortfall', async () => {
    const e = await expectHttp(draft(`${LABEL}1`, bp(8, 2)), 422);
    expect(e.body.shortfall).toEqual({ 1: 2 });
  });

  it('an item already on 2 live final forms is not drawn for a third', async () => {
    // Unit 1 holds 6 items; two forms of 6 use every item twice, so a third has none.
    await draft(`${LABEL}A`, bp(6, 1));
    await draft(`${LABEL}B`, bp(6, 1));
    const e = await expectHttp(draft(`${LABEL}C`, bp(1, 1)), 422);
    expect(e.body.shortfall).toEqual({ 1: 1 });
    // A retired form no longer counts.
    const { rows: [a] } = await pool.query(`SELECT id FROM course_forms WHERE form_label = $1`, [`${LABEL}A`]);
    await forms.retireForm(a.id, 'admin@example.com', 'test', { db: pool });
    await expect(draft(`${LABEL}C`, bp(1, 1))).resolves.toBeTruthy();
  });

  it('freeze refuses a draft whose counts no longer match', async () => {
    const f = await draft(`${LABEL}1`);
    await pool.query(`DELETE FROM course_form_items WHERE form_id = $1 AND position = 5`, [f.id]);
    const e = await expectHttp(forms.freezeForm(f.id, 'admin@example.com', { db: pool }), 422);
    expect(e.body.reasons.join(' ')).toMatch(/Unit 2/);
  });

  it('freeze, then the frozen form refuses item replacement (409)', async () => {
    const f = await draft(`${LABEL}1`);
    const full = await forms.getForm(f.id, { db: pool, withKey: true });
    const spare = items[1].find(id => !full.items.some(i => i.itemId === id));
    await forms.replaceItem(f.id, 1, spare, { db: pool });
    const frozen = await forms.freezeForm(f.id, 'admin@example.com', { db: pool });
    expect(frozen).toMatchObject({ status: 'frozen', frozen_by: 'admin@example.com' });
    await expectHttp(forms.replaceItem(f.id, 1, full.items[0].itemId, { db: pool }), 409);
    await expectHttp(forms.freezeForm(f.id, 'admin@example.com', { db: pool }), 409);
  });

  it('replace refuses an item of another unit', async () => {
    const f = await draft(`${LABEL}1`);
    await expectHttp(forms.replaceItem(f.id, 1, items[2][5], { db: pool }), 400);
  });

  it('new version copies items as a draft with version+1 and the change note', async () => {
    const f = await draft(`${LABEL}1`);
    await forms.freezeForm(f.id, 'admin@example.com', { db: pool });
    await expectHttp(forms.newVersion(f.id, 'admin@example.com', '', { db: pool }), 400);
    const v2 = await forms.newVersion(f.id, 'admin@example.com', 'fix typo in Q2', { db: pool });
    expect(v2).toMatchObject({ status: 'draft', version: 2, change_note: 'fix typo in Q2', form_label: `${LABEL}1` });
    const a = await forms.getForm(f.id, { db: pool, withKey: true });
    const b = await forms.getForm(v2.id, { db: pool, withKey: true });
    expect(b.items.map(i => i.itemId)).toEqual(a.items.map(i => i.itemId));
  });

  it('freezing a new version retires the version it replaces', async () => {
    const f = await draft(`${LABEL}1`);
    await forms.freezeForm(f.id, 'admin@example.com', { db: pool });
    const v2 = await forms.newVersion(f.id, 'admin@example.com', 'fix typo', { db: pool });
    await forms.freezeForm(v2.id, 'admin@example.com', { db: pool });
    const { rows: [old] } = await pool.query('SELECT status, retire_reason FROM course_forms WHERE id = $1', [f.id]);
    expect(old).toMatchObject({ status: 'retired', retire_reason: 'Superseded by v2' });
  });

  it('freeze refuses a final form that would put a question on a third live final form', async () => {
    await draft(`${LABEL}A`, bp(6, 0));
    await draft(`${LABEL}B`, bp(6, 0));
    const c = await draft(`${LABEL}C`, bp(0, 1));
    // Swap a unit 1 question (already on A and B) in by hand, bypassing the draw.
    await pool.query(`DELETE FROM course_form_items WHERE form_id = $1`, [c.id]);
    await pool.query(`UPDATE course_forms SET blueprint = '{"units":{"1":1}}' WHERE id = $1`, [c.id]);
    await pool.query(`INSERT INTO course_form_items (form_id, position, item_id) VALUES ($1,1,$2)`, [c.id, items[1][0]]);
    const e = await expectHttp(forms.freezeForm(c.id, 'admin@example.com', { db: pool }), 422);
    expect(e.body.reasons.join(' ')).toMatch(/more than 2 live final forms/);
  });

  it('retire needs a reason', async () => {
    const f = await draft(`${LABEL}1`);
    await expectHttp(forms.retireForm(f.id, 'admin@example.com', ' ', { db: pool }), 400);
    const r = await forms.retireForm(f.id, 'admin@example.com', 'suspected exposure', { db: pool });
    expect(r).toMatchObject({ status: 'retired', retire_reason: 'suspected exposure' });
  });

  it('listForms reports item counts', async () => {
    await draft(`${LABEL}1`);
    const list = await forms.listForms('C4B', { db: pool });
    expect(list.find(f => f.label === `${LABEL}1`)).toMatchObject({ kind: 'final', itemCount: 5, status: 'draft', timeLimitMinutes: 120 });
  });
});

describe('form admin routes', () => {
  const get = (path, c) => request(app).get(path).set('Host', LEARN).set('Cookie', c);
  const post = (path, c, body) => request(app).post(path).set('Host', LEARN).set('Cookie', c).send(body);

  it('non-admin -> 403; admin creates, reads with key, freezes', async () => {
    expect((await get('/api/course/admin/forms?course=C4B', cookies.plain)).status).toBe(403);
    const created = await post('/api/course/admin/forms', cookies.admin,
      { courseCode: 'C4B', kind: 'final', label: `${LABEL}R`, blueprint: bp(2, 2) });
    expect(created.status).toBe(201);
    const read = await get(`/api/course/admin/forms/${created.body.id}`, cookies.admin);
    expect(read.status).toBe(200);
    expect(read.body.items[0].correctAnswer).toBe(2);
    expect((await post(`/api/course/admin/forms/${created.body.id}/freeze`, cookies.admin, {})).status).toBe(200);
    const list = await get('/api/course/admin/forms?course=C4B', cookies.admin);
    expect(list.body.find(f => f.id === created.body.id).status).toBe('frozen');
    expect((await post(`/api/course/admin/forms/${created.body.id}/retire`, cookies.admin, {})).status).toBe(400);
    expect((await post(`/api/course/admin/forms/${created.body.id}/versions`, cookies.admin, { changeNote: 'v2' })).status).toBe(201);
  });
});
