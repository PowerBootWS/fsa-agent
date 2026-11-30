// Free-month policy: Russ's coach-bot cards, shared by routes/freeMonth.js and the
// CLI scripts in server/scripts (free-month-claim.js). One place builds the card
// text, sends it, records delivery and files a claim, so a claim filed by hand
// behaves exactly like one filed by the support pipeline.
const { telegram } = require('fsa-common');
const { pool } = require('./database');
const coachBot = require('./coachBot');
const { TZ } = require('./coaching');
const freeMonth = require('./freeMonth');

const LOCK_NS = 41042; // advisory-lock namespace: one card send or tap per grant at a time (apply uses 41041)

// ── card text ────────────────────────────────────────────────────────────────

const btn = (text, action, id) => ({ text, data: `fm:${action}:${id}` });

// 'YYYY-MM-DD' -> 'Nov 20' (a calendar date: no time zone shift).
function dayMonth(isoDate) {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' })
    .format(new Date(`${isoDate}T12:00:00Z`));
}

function monthYear(isoDate) {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', year: 'numeric' })
    .format(new Date(`${isoDate}T12:00:00Z`));
}

// A moment -> 'Nov 30, 2027' in Edmonton.
function fullDate(when) {
  return new Intl.DateTimeFormat('en-US', { timeZone: TZ, month: 'short', day: 'numeric', year: 'numeric' })
    .format(new Date(when));
}

async function loadGrant(where, value) {
  const { rows: [g] } = await pool.query(
    `SELECT g.*, to_char(g.exam_written_on, 'YYYY-MM-DD') AS written_on, to_char(g.exam_date, 'YYYY-MM-DD') AS exam_on,
            pu.email, pu.first_name, pu.last_name
       FROM free_month_grants g JOIN platform_users pu ON pu.id = g.user_id
      WHERE g.${where} = $1`, [value]);
  return g || null;
}

const nameOf = g => [g.first_name, g.last_name].filter(Boolean).join(' ').trim() || g.email;

async function claimCardText(g) {
  const sc = g.scorecard || {};
  const { rows: [cp] } = await pool.query(
    `SELECT paper, to_char(target_date, 'YYYY-MM-DD') AS target_date, date_is_exact, goal_set_at
       FROM coaching_profiles WHERE user_id = $1`, [g.user_id]);
  let coaching = 'none';
  if (cp && cp.goal_set_at && cp.paper) {
    coaching = cp.target_date
      ? `${cp.paper} ${cp.date_is_exact ? dayMonth(cp.target_date) : monthYear(cp.target_date)}`
      : cp.paper;
  }
  const texts = sc.coaching && sc.coaching.textOptIn ? 'yes' : 'no';
  const verdict = sc.verdict === 'meets' ? 'meets' : 'low use';
  const wrote = sc.date_unknown ? 'exam date not given' : `wrote ${g.written_on ? dayMonth(g.written_on) : 'date unknown'}`;
  const paperNote = sc.paper_assumed ? ', paper not given so their current one' : '';
  return `${nameOf(g)} (${g.paper}${paperNote}) didn't pass, ${wrote}. `
    + `Active ${sc.activeDays60 ?? 0} of 60 days, ${sc.activeWeeks8 ?? 0}/8 weeks, ${g.paper} on ${sc.paperDays ?? 0} days, `
    + `${sc.practiceExams ?? 0} practice exams. Coaching: ${coaching}, texts ${texts}. `
    + `Verdict: ${verdict}${g.grace ? ', grace' : ''}.`;
}

function claimButtons(g) {
  const rows = [[btn('Approve', 'approve', g.id), btn('Decline', 'decline', g.id)]];
  if (g.grace) rows.push([btn('Approve + apply now', 'approve_now', g.id)]);
  return rows;
}

const activationCardText = g => `${nameOf(g)} activated, ${g.paper}, exam ${g.exam_on ? dayMonth(g.exam_on) : 'date unknown'}. Apply?`;

// Editing the card is best-effort: the decision has already been made.
async function editCard(g, text, buttons) {
  if (!g.bot_message_id) return;
  try {
    await coachBot.edit(Number(g.bot_message_id), text, buttons ? { buttons } : {});
  } catch (err) {
    console.error(`free-month card edit (grant ${g.id}):`, err.message);
  }
}

// Run fn while holding the per-grant lock (one card send or tap per grant at a time).
// Returns { busy: true } when another request holds it.
async function withGrantLock(grantId, fn) {
  const client = await pool.connect();
  let locked = false;
  try {
    ({ rows: [{ ok: locked }] } = await client.query(`SELECT pg_try_advisory_lock($1, $2) AS ok`, [LOCK_NS, grantId]));
    if (!locked) return { busy: true };
    return { value: await fn() };
  } finally {
    if (locked) await client.query(`SELECT pg_advisory_unlock($1, $2)`, [LOCK_NS, grantId]).catch(() => {});
    client.release();
  }
}

// Send a card to Russ and record delivery as reminders.<key> (a timestamp). A card
// whose key is missing was never delivered and is sent again on the next claim
// retry / Activate tap. bot_message_id keeps the latest numeric message id.
// On failure, Olivia's chat gets a heads-up so the claim isn't silently stuck.
async function sendCard(g, key, text, buttons) {
  let result = false;
  try {
    result = await coachBot.notify(text, { buttons });
  } catch (err) {
    console.error(`free-month ${key} (grant ${g.id}) not sent:`, err.message);
  }
  if (!result) {
    telegram.notifyOwner(`Free month: the coach bot card for ${nameOf(g)} (${g.paper}, grant ${g.id}) didn't send. `
      + 'It is resent on the next claim retry or Activate tap.\n\n' + text)
      .catch(err => console.error('free-month owner fallback failed:', err.message));
    return false;
  }
  await pool.query(
    `UPDATE free_month_grants SET reminders = reminders || jsonb_build_object($2::text, now()),
            bot_message_id = COALESCE($3, bot_message_id), updated_at = now()
      WHERE id = $1`,
    [g.id, key, typeof result === 'number' ? result : null]);
  return true;
}

const delivered = (g, key) => !!(g.reminders && g.reminders[key]);

// Claim card, unless already delivered. Re-reads the grant under the lock.
async function ensureClaimCard(grantId) {
  const out = await withGrantLock(grantId, async () => {
    const g = await loadGrant('id', grantId);
    if (delivered(g, 'claim_card_at')) return true;
    if (g.status !== 'under_review') return false;
    return sendCard(g, 'claim_card_at', await claimCardText(g), claimButtons(g));
  });
  return out.busy ? false : out.value;
}

/**
 * File a claim and make sure Russ has the card. Returns { status, body }: the
 * HTTP status and JSON body the claim endpoint answers with. 201 new claim;
 * 404/409/422 from createClaim (a 409 for a claim whose card never reached Russ
 * sends it now).
 */
async function fileClaim({ email, paper = null, examWrittenOn = null, evidenceRef = null }) {
  const out = await freeMonth.createClaim(pool, { email, paper, examWrittenOn, evidenceRef });
  if (out.status !== 201) {
    const body = { reason: out.reason };
    if (out.grant) {
      body.id = out.grant.id;
      body.status = out.grant.status;
      body.carded = await ensureClaimCard(out.grant.id);
    }
    return { status: out.status, body };
  }
  const carded = await ensureClaimCard(out.grant.id);
  const g = out.grant;
  return { status: 201, body: {
    id: g.id, status: g.status, verdict: (g.scorecard || {}).verdict || null, grace: g.grace, carded,
    paper: g.paper, dateUnknown: !!(g.scorecard || {}).date_unknown } };
}

module.exports = {
  btn, dayMonth, fullDate, loadGrant, nameOf, claimCardText, claimButtons, activationCardText,
  editCard, withGrantLock, sendCard, delivered, ensureClaimCard, fileClaim,
};
