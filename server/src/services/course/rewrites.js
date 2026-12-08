// Final exam rewrites (spec §5): one included attempt, then each rewrite is paid
// through Stripe or granted free by the instructor. loadProgress counts rows here.
const { pool } = require('../database');
const { HttpError } = require('./attempts');

const clean = v => String(v == null ? '' : v).trim();

// Called by fsa-webhook-listener after checkout.session.completed. Stripe retries,
// so the session id makes it idempotent.
async function recordStripeRewrite({ userId, enrollmentId, stripeSessionId } = {}, { db = pool } = {}) {
  const sid = clean(stripeSessionId);
  if (!sid || !Number.isInteger(Number(enrollmentId)) || !Number.isInteger(Number(userId))) {
    throw new HttpError(400, { error: 'userId, enrollmentId and stripeSessionId are required' });
  }
  const { rows: [e] } = await db.query(
    'SELECT id FROM course_enrollments WHERE id = $1 AND user_id = $2', [Number(enrollmentId), Number(userId)]);
  if (!e) throw new HttpError(404, { error: 'Enrollment not found' });
  const { rows } = await db.query(
    `INSERT INTO course_final_rewrites (enrollment_id, source, stripe_session_id)
     VALUES ($1,'stripe',$2) ON CONFLICT (stripe_session_id) DO NOTHING RETURNING id`, [e.id, sid]);
  return { duplicate: rows.length === 0 };
}

async function grantRewrite({ enrollmentId, by, reason } = {}, { db = pool } = {}) {
  if (!clean(reason)) throw new HttpError(400, { error: 'A reason is required.' });
  const { rows: [e] } = await db.query('SELECT id FROM course_enrollments WHERE id = $1', [Number(enrollmentId) || 0]);
  if (!e) throw new HttpError(404, { error: 'Enrollment not found' });
  const { rows: [r] } = await db.query(
    `INSERT INTO course_final_rewrites (enrollment_id, source, granted_by, reason)
     VALUES ($1,'instructor',$2,$3) RETURNING id, enrollment_id, source, reason, created_at`, [e.id, by, clean(reason)]);
  return r;
}

module.exports = { recordStripeRewrite, grantRewrite };
