// Free-month policy (2026-11-30, spec docs/superpowers/specs/2026-11-30-free-month-policy-design.md).
//
//   GET  /free-month                  student: their own month, or null
//   POST /free-month/activate         student taps Activate -> card to Russ with Apply
//   POST /free-month/internal/claim   support pipeline (x-free-month-token) -> claim card to Russ
//   POST /free-month/internal/decide  coach-bot button taps via fsa-webhook-listener (x-internal-secret)
//
// Card buttons carry `fm:<action>:<grantId>`. Approve on a low-use claim and every
// Decline first swap the card's buttons for reason buttons (a_* / d_*); the reason
// tap makes the decision, so every decision except Approve on `meets` has a reason.
const crypto = require('crypto');
const express = require('express');
const { pool } = require('../services/database');
const requireAuth = require('../middleware/requireAuth');
const { createRateLimiter } = require('../utils/rateLimit');
const email = require('../services/email');
const freeMonth = require('../services/freeMonth');
const { applyGrant } = require('../services/freeMonthApply');
const {
  btn, fullDate, loadGrant, claimCardText, activationCardText, editCard, withGrantLock, sendCard, delivered, fileClaim,
} = require('../services/freeMonthCards');

const router = express.Router();
const activateLimiter = createRateLimiter({ windowMs: 60 * 60 * 1000, max: 20 });

const APPROVE_REASONS = { a_effort: 'Effort shown elsewhere', a_other: 'Your call' };
const DECLINE_REASONS = { d_little_use: 'Little use', d_no_result: 'No result shown', d_other: 'Other' };
const GRACE_REASON = 'Old terms (grace)';
const ACTIONS = ['approve', 'approve_now', 'decline', 'apply', ...Object.keys(APPROVE_REASONS), ...Object.keys(DECLINE_REASONS)];
const STATUS_WORDS = {
  banked: 'approved and waiting', activation_requested: 'waiting on Apply', active: 'switched on', used: 'used',
  declined: 'declined', expired: 'expired', forfeited: 'given up',
};

function parseId(raw) {
  return /^\d{1,9}$/.test(String(raw)) ? Number(raw) : null;
}

// Hash both sides so the compare is constant-time regardless of length (as miniLessonInternal.js).
function tokenOk(given) {
  const expected = process.env.FREE_MONTH_CLAIM_TOKEN;
  if (!expected || typeof given !== 'string') return false;
  const h = x => crypto.createHash('sha256').update(x).digest();
  return crypto.timingSafeEqual(h(given), h(expected));
}

function requireClaimToken(req, res, next) {
  if (!tokenOk(req.get('x-free-month-token'))) return res.status(401).json({ error: 'Unauthorized' });
  return next();
}

// Same as coaching.js: the listener calls with the shared internal secret.
function requireInternalSecret(req, res, next) {
  const secret = process.env.INTERNAL_SECRET;
  if (!secret || req.headers['x-internal-secret'] !== secret) return res.status(401).json({ error: 'Unauthorized' });
  return next();
}

// ── student ──────────────────────────────────────────────────────────────────

// Read path never errors the page: a failure means "nothing to show".
router.get('/free-month', requireAuth, async (req, res) => {
  try {
    const { rows: [g] } = await pool.query(
      `SELECT status, paper, expires_at, to_char(exam_date, 'YYYY-MM-DD') AS exam_on, period_end
         FROM free_month_grants WHERE user_id = $1`, [req.user.id]);
    if (!g) return res.json({ grant: null });
    return res.json({ grant: {
      status: g.status, paper: g.paper,
      expiresAt: g.expires_at ? new Date(g.expires_at).toISOString() : null,
      examDate: g.exam_on || null,
      periodEnd: g.period_end ? new Date(g.period_end).toISOString() : null,
    } });
  } catch (err) {
    console.error('GET /api/platform/free-month error:', err);
    return res.json({ grant: null });
  }
});

router.post('/free-month/activate', requireAuth, async (req, res) => {
  if (!activateLimiter.check(String(req.user.id))) return res.status(429).json({ code: 'try_later' });
  let out;
  try {
    out = await freeMonth.requestActivation(pool, req.user);
  } catch (err) {
    // Stripe (current period lookup) or the database: nothing changed, try again later.
    console.error('POST /api/platform/free-month/activate error:', err.message);
    return res.status(503).json({ code: 'try_later' });
  }
  if (!out.ok) return res.status(409).json({ code: out.code });

  // Russ gets the "Apply?" card once it has been delivered; until then every tap retries it.
  const g = out.grant;
  if (g.status === 'activation_requested' && g.decision !== 'approve_now' && !delivered(g, 'activation_card_at')) {
    try {
      await withGrantLock(g.id, async () => {
        const full = await loadGrant('id', g.id);
        if (full.status !== 'activation_requested' || delivered(full, 'activation_card_at')) return;
        await sendCard(full, 'activation_card_at', activationCardText(full), [[btn('Apply', 'apply', g.id)]]);
      });
    } catch (err) {
      console.error(`free-month activation card (grant ${g.id}):`, err.message);
    }
  }
  return res.json({ status: g.status });
});

// ── support pipeline ─────────────────────────────────────────────────────────

// paper and exam_written_on may be missing or null (Ruling 16): the paper defaults
// to the student's current 2nd/3rd Class paper, the date to today, flagged on the card.
router.post('/free-month/internal/claim', requireClaimToken, async (req, res) => {
  const { email: addr, paper, exam_written_on: written, evidence_ref: evidenceRef } = req.body || {};
  const optString = v => v == null || typeof v === 'string';
  if (typeof addr !== 'string' || !optString(paper) || !optString(written)) {
    return res.status(400).json({ error: 'email is required; paper and exam_written_on are strings or null' });
  }
  try {
    const out = await fileClaim({
      email: addr, paper: paper || null, examWrittenOn: written || null,
      evidenceRef: evidenceRef == null ? null : String(evidenceRef) });
    return res.status(out.status).json(out.body);
  } catch (err) {
    console.error('POST /api/platform/free-month/internal/claim error:', err);
    return res.status(500).json({ error: 'Internal error' });
  }
});

// ── Russ's taps ──────────────────────────────────────────────────────────────

async function bank(g, reason) {
  const updated = await freeMonth.decide(pool, g.id, 'approve', reason);
  if (!updated || updated.status !== 'banked') return { ok: false, text: `Not approved: it is ${updated && updated.status}.` };
  let mailed = true;
  try {
    await email.sendFreeMonthBanked(g, g.paper, updated.expires_at);
  } catch (err) {
    mailed = false;
    console.error(`free-month banked email (grant ${g.id}) failed:`, err.message);
  }
  const until = fullDate(updated.expires_at);
  await editCard(g, `${await claimCardText(g)}\n\n✓ Approved, banked until ${until}.`
    + (mailed ? '' : ' The email to them failed; tell them by hand.'));
  return { ok: true, text: mailed ? `Approved. Banked until ${until}.` : 'Approved, but the email failed.' };
}

// Run Apply and report on the card. Emails the student only when this call switched it on.
async function apply(g, baseText) {
  const r = await applyGrant(pool, g.id);
  if (r.busy) return { ok: false, text: r.text };
  if (r.ok && r.method && !r.already) {
    const after = await loadGrant('id', g.id);
    try {
      await email.sendFreeMonthOn(after, after.paper, after.period_start, after.period_end, after.stripe_method);
    } catch (err) {
      console.error(`free-month on email (grant ${g.id}) failed:`, err.message);
      r.text += ' The email to them failed; tell them by hand.';
    }
  }
  if (r.ok) await editCard(g, `${baseText}\n\n✓ ${r.text}`);
  else await editCard(g, `${baseText}\n\n✗ ${r.text}`, [[btn('Apply', 'apply', g.id)]]);
  return { ok: !!r.ok, text: r.text };
}

async function handleTap(id, action) {
  const g = await loadGrant('id', id);
  if (!g) return null;

  if (action === 'apply') {
    const base = g.decision === 'approve_now' && !g.exam_on ? `${await claimCardText(g)}\n\nApproved on old terms.` : activationCardText(g);
    return apply(g, base);
  }
  if (g.status !== 'under_review') return { ok: true, text: `Already decided: ${STATUS_WORDS[g.status] || g.status}.` };

  const meets = (g.scorecard || {}).verdict === 'meets';
  if (action === 'approve') {
    if (meets) return bank(g, null);
    await editCard(g, `${await claimCardText(g)}\n\nApprove why?`,
      [[btn('Effort shown elsewhere', 'a_effort', g.id), btn('Your call', 'a_other', g.id)]]);
    return { ok: true, text: 'Pick a reason.' };
  }
  if (action === 'decline') {
    await editCard(g, `${await claimCardText(g)}\n\nDecline why?`,
      [[btn('Little use', 'd_little_use', g.id), btn('No result shown', 'd_no_result', g.id)], [btn('Other', 'd_other', g.id)]]);
    return { ok: true, text: 'Pick a reason.' };
  }
  if (APPROVE_REASONS[action]) return bank(g, APPROVE_REASONS[action]);
  if (DECLINE_REASONS[action]) {
    const reason = DECLINE_REASONS[action];
    const updated = await freeMonth.decide(pool, g.id, 'decline', reason);
    if (!updated || updated.status !== 'declined') return { ok: false, text: `Not declined: it is ${updated && updated.status}.` };
    await editCard(g, `${await claimCardText(g)}\n\n✓ Declined (${reason}). Reply to them from the held support draft.`);
    return { ok: true, text: 'Declined.' };
  }
  // approve_now: grace claims only; old terms, applied on this tap.
  if (!g.grace) return { ok: false, text: 'Not in the grace window.' };
  const updated = await freeMonth.decide(pool, g.id, 'approve_now', meets ? null : GRACE_REASON);
  if (!updated || updated.status !== 'activation_requested') return { ok: false, text: `Not approved: it is ${updated && updated.status}.` };
  return apply(g, `${await claimCardText(g)}\n\nApproved on old terms.`);
}

router.post('/free-month/internal/decide', requireInternalSecret, async (req, res) => {
  const id = parseId(req.body?.id);
  const action = req.body?.action;
  if (id === null || !ACTIONS.includes(action)) return res.status(400).json({ error: `action must be one of ${ACTIONS.join(', ')} with a numeric id` });

  // One tap per grant at a time, so a double tap or a Telegram retry can't send two emails.
  try {
    const out = await withGrantLock(id, () => handleTap(id, action));
    if (out.busy) return res.json({ ok: false, text: 'Already on it. Give it a few seconds.' });
    return out.value ? res.json(out.value) : res.status(404).json({ error: 'Not found' });
  } catch (err) {
    if (err.code === 'not_grace') return res.json({ ok: false, text: 'Not in the grace window.' });
    console.error('POST /api/platform/free-month/internal/decide error:', err);
    return res.status(500).json({ error: 'Internal error' });
  }
});

module.exports = router;
