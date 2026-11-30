// Free-month CLI scripts (Ruling 16): free-month-claim.js and free-month-override.js.
// coachBot and Telegram are mocked: no network.
jest.mock('../src/services/coachBot', () => ({ notify: jest.fn().mockResolvedValue(901), edit: jest.fn().mockResolvedValue(true) }));
jest.mock('fsa-common', () => ({
  ...jest.requireActual('fsa-common'),
  telegram: { notifyOwner: jest.fn().mockResolvedValue(true) },
}));

const coachBot = require('../src/services/coachBot');
const { pool } = require('./testPool');
const { pool: appPool } = require('../src/services/database');
const { deleteFixtureUsersByEmailLike } = require('./fixtureCleanup');
const claimCli = require('../scripts/free-month-claim');
const overrideCli = require('../scripts/free-month-override');

const FIXTURE = 'fms-%@example.com';

async function makeUser(tag, paper = '2B1') {
  const email = `fms-${tag}@example.com`;
  const { rows: [u] } = await pool.query(
    `INSERT INTO platform_users (email, first_name, last_name) VALUES ($1, 'Pat', 'Month') RETURNING id, email`, [email]);
  await pool.query(
    `INSERT INTO subscriptions (user_id, class_code, status, active_paper, activated_at)
     VALUES ($1, 'second', 'active', $2, '2026-06-01T18:00:00Z')`, [u.id, paper]);
  return u;
}

async function grantRow(userId, status, expires = "now() + interval '6 months'") {
  const { rows: [g] } = await pool.query(
    `INSERT INTO free_month_grants (user_id, class_code, paper, status, decision, approved_at, expires_at, reminders)
     VALUES ($1, 'second', '2B1', $2, $3, now() - interval '6 months', ${expires},
             '{"activation_card_at": "2026-11-01", "activate_sent_at": "2026-11-01", "claim_card_at": "2026-05-01"}')
     RETURNING *`, [userId, status, status === 'declined' ? 'decline' : 'approve']);
  return g;
}

const grantNow = async id => (await pool.query(`SELECT * FROM free_month_grants WHERE id = $1`, [id])).rows[0];
const logs = () => { const lines = []; return { lines, log: l => lines.push(l) }; };

beforeAll(() => deleteFixtureUsersByEmailLike(pool, FIXTURE));
beforeEach(() => jest.clearAllMocks());
afterEach(() => deleteFixtureUsersByEmailLike(pool, FIXTURE));
afterAll(async () => { await pool.end(); await appPool.end(); });

describe('free-month-claim.js', () => {
  it('parses flags and rejects bad input', () => {
    expect(claimCli.parseArgs(['--email', 'a@b.c'])).toEqual({ email: 'a@b.c' });
    expect(claimCli.parseArgs(['--email', 'a@b.c', '--paper', '2b1', '--written', '2026-11-20']))
      .toEqual({ email: 'a@b.c', paper: '2b1', written: '2026-11-20' });
    expect(() => claimCli.parseArgs([])).toThrow(/usage/);
    expect(() => claimCli.parseArgs(['--email'])).toThrow(/usage/);
    expect(() => claimCli.parseArgs(['--email', 'a@b.c', '--written', 'Nov 20'])).toThrow(/YYYY-MM-DD/);
  });

  it('files the claim and sends the same card as the route', async () => {
    const u = await makeUser('claim', '2B2');
    const { lines, log } = logs();
    expect(await claimCli.main(['--email', u.email], { log })).toBe(0);
    expect(lines[0]).toMatch(/^Claim filed for fms-claim@example\.com: grant \d+, 2B2, verdict low_use, exam date not given \(used today\)\. Card sent to Russ\.$/);
    const [text, opts] = coachBot.notify.mock.calls[0];
    expect(text).toMatch(/^Pat Month \(2B2, paper not given so their current one\) didn't pass, exam date not given\. /);
    expect(opts.buttons.flat().map(b => b.data)).toEqual([expect.stringMatching(/^fm:approve:\d+$/), expect.stringMatching(/^fm:decline:\d+$/)]);
    const { rows: [g] } = await pool.query(`SELECT * FROM free_month_grants WHERE user_id = $1`, [u.id]);
    expect(g).toMatchObject({ status: 'under_review', paper: '2B2', evidence_ref: 'cli' });
    expect(g.reminders.claim_card_at).toBeTruthy();

    // Second run: 409, no second card.
    expect(await claimCli.main(['--email', u.email, '--paper', '2B1', '--written', '2026-11-20'], { log })).toBe(1);
    expect(lines[1]).toMatch(/^Not filed \(409 already_claimed\)/);
    expect(coachBot.notify).toHaveBeenCalledTimes(1);
  });

  it('reports an unknown email', async () => {
    const { lines, log } = logs();
    expect(await claimCli.main(['--email', 'fms-nobody@example.com'], { log })).toBe(1);
    expect(lines[0]).toBe('Not filed (404 no_user): no account with that email.');
  });
});

describe('free-month-override.js', () => {
  it('parses actions', () => {
    expect(overrideCli.parseArgs(['a@b.c', 'extend', '3'])).toEqual({ email: 'a@b.c', action: 'extend', months: 3 });
    expect(overrideCli.parseArgs(['a@b.c', 'reinstate'])).toEqual({ email: 'a@b.c', action: 'reinstate' });
    expect(overrideCli.parseArgs(['a@b.c', 'forfeit'])).toEqual({ email: 'a@b.c', action: 'forfeit' });
    for (const bad of [[], ['a@b.c'], ['a@b.c', 'extend'], ['a@b.c', 'extend', '0'], ['a@b.c', 'extend', 'x'],
      ['a@b.c', 'forfeit', '1'], ['a@b.c', 'delete']]) {
      expect(() => overrideCli.parseArgs(bad)).toThrow(/usage|months/);
    }
  });

  it('extend pushes expires_at', async () => {
    const u = await makeUser('extend');
    const g = await grantRow(u.id, 'banked');
    const { lines, log } = logs();
    expect(await overrideCli.main([u.email, 'extend', '3'], { pool, log })).toBe(0);
    const after = await grantNow(g.id);
    const { rows: [{ ok }] } = await pool.query(
      `SELECT $1::timestamptz + interval '3 months' = $2::timestamptz AS ok`, [g.expires_at, after.expires_at]);
    expect(ok).toBe(true);
    expect(after.status).toBe('banked');
    expect(after.updated_at.getTime()).toBeGreaterThan(g.updated_at.getTime());
    expect(lines[0]).toMatch(/^Extended fms-extend@example\.com's free month \(grant \d+, 2B1\) by 3 month\(s\): expires \S+ -> \S+\.$/);
  });

  it.each(['expired', 'forfeited', 'declined'])('reinstate %s -> banked, 12 months from now', async status => {
    const u = await makeUser(`re-${status}`);
    const g = await grantRow(u.id, status, "now() - interval '1 day'");
    const { lines, log } = logs();
    expect(await overrideCli.main([u.email, 'reinstate'], { pool, log })).toBe(0);
    const after = await grantNow(g.id);
    expect(after).toMatchObject({ status: 'banked', decision: 'approve', decision_reason: 'reinstated by Russ' });
    const { rows: [{ ok }] } = await pool.query(
      `SELECT abs(extract(epoch FROM ($1::timestamptz - (now() + interval '12 months')))) < 60 AS ok`, [after.expires_at]);
    expect(ok).toBe(true);
    expect(after.reminders.activation_card_at).toBeUndefined();
    expect(after.reminders.activate_sent_at).toBeUndefined();
    expect(after.reminders.claim_card_at).toBeTruthy();
    expect(lines[0]).toMatch(new RegExp(`: ${status} -> banked, expires \\d{4}-\\d{2}-\\d{2}\\.$`));
  });

  it('forfeit banked -> forfeited; refuses states it does not apply to', async () => {
    const u = await makeUser('forfeit');
    const g = await grantRow(u.id, 'banked');
    const { lines, log } = logs();
    expect(await overrideCli.main([u.email, 'forfeit'], { pool, log })).toBe(0);
    expect((await grantNow(g.id)).status).toBe('forfeited');
    expect(lines[0]).toMatch(/: banked -> forfeited\.$/);

    // Forfeited can't be forfeited or extended again; reinstate can't touch a banked month.
    expect(await overrideCli.main([u.email, 'forfeit'], { pool, log })).toBe(1);
    expect(lines[1]).toMatch(/^Nothing changed: .* is forfeited; forfeit works on banked \/ activation_requested\.$/);
    expect(await overrideCli.main([u.email, 'extend', '1'], { pool, log })).toBe(1);
    await overrideCli.main([u.email, 'reinstate'], { pool, log });
    expect(await overrideCli.main([u.email, 'reinstate'], { pool, log })).toBe(1);
    expect(await overrideCli.main(['fms-nobody@example.com', 'forfeit'], { pool, log })).toBe(1);
    expect(lines[lines.length - 1]).toBe('No free month on file for fms-nobody@example.com.');
  });
});
