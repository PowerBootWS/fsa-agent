// Fourth Class course final exam (spec §6, manual Appendix C): invigilator
// nomination and approval, booking a sitting, the one-time release code the
// invigilator enters, the invigilator's attestation, and the instructor's
// review. The release code and attestation token are stored only as hashes;
// the code is emailed to the invigilator and never shown to the student.
const crypto = require('crypto');
const { telegram } = require('fsa-common');
const { pool } = require('../database');
const { COURSE_NAMES, albertaDate } = require('../../config/fourthClassCourse');
const { HttpError } = require('./attempts');
const { loadProgress } = require('./progress');
const mail = require('../email');

const BASE_URL = process.env.PLATFORM_BASE_URL || 'https://learn.fullsteamahead.ca';
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const LIVE_SITTING = ['booked', 'in_progress', 'submitted', 'locked'];

const sha256 = s => crypto.createHash('sha256').update(String(s)).digest('hex');

function newCode() {
  let out = '';
  for (let i = 0; i < 8; i++) out += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return out;
}

function notify(text) {
  return Promise.resolve()
    .then(() => telegram.notifyOwner(text))
    .catch(err => console.error('course final notify failed (non-fatal):', err.message));
}

function mailSafely(promise) {
  return Promise.resolve(promise).catch(err => console.error('course final email failed (non-fatal):', err.message));
}

async function withTx(db, fn) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function studentOf(db, enrollment) {
  const { rows: [u] } = await db.query('SELECT email, first_name, last_name FROM platform_users WHERE id = $1', [enrollment.user_id]);
  return { email: u.email, firstName: u.first_name || '', fullName: `${u.first_name || ''} ${u.last_name || ''}`.trim() };
}

const clean = v => String(v == null ? '' : v).trim();

// ── Invigilators ──

function presentInvigilator(r) {
  return {
    id: r.id, name: r.name, organization: r.organization, email: r.email, phone: r.phone, address: r.address,
    status: r.status, decisionNote: r.decision_note, createdAt: r.created_at,
  };
}

async function nominateInvigilator(enrollment, input = {}, { db = pool } = {}) {
  const v = { name: clean(input.name), organization: clean(input.organization), email: clean(input.email).toLowerCase(),
    phone: clean(input.phone) || null, address: clean(input.address) || null };
  if (!v.name || !v.organization) throw new HttpError(400, { error: 'Enter the invigilator\'s name and organization.' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.email)) throw new HttpError(400, { error: 'Enter a valid email address for the invigilator.' });
  const { rows: [r] } = await db.query(
    `INSERT INTO course_invigilators (enrollment_id, name, organization, email, phone, address)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [enrollment.id, v.name, v.organization, v.email, v.phone, v.address]);
  const student = await studentOf(db, enrollment);
  await notify(`🎓 Invigilator nominated for the ${COURSE_NAMES[enrollment.course_code]} final: ` +
    `${student.fullName} <${student.email}> nominated ${v.name}, ${v.organization} <${v.email}>.\n` +
    `Approve or reject: ${BASE_URL}/instructor/finals`);
  return presentInvigilator(r);
}

async function listInvigilators(enrollment, { db = pool } = {}) {
  const { rows } = await db.query(
    'SELECT * FROM course_invigilators WHERE enrollment_id = $1 ORDER BY created_at DESC, id DESC', [enrollment.id]);
  return rows.map(presentInvigilator);
}

async function decideInvigilator(id, { approve, note, by } = {}, { db = pool } = {}) {
  const { rows: [r] } = await db.query(
    `UPDATE course_invigilators SET status = $2, decided_by = $3, decided_at = now(), decision_note = $4
      WHERE id = $1 AND status = 'nominated' RETURNING *`,
    [Number(id), approve ? 'approved' : 'rejected', by, clean(note) || null]);
  if (!r) {
    const { rows } = await db.query('SELECT 1 FROM course_invigilators WHERE id = $1', [Number(id)]);
    throw rows.length ? new HttpError(409, { error: 'This nomination has already been decided.' }) : new HttpError(404, { error: 'Not found' });
  }
  const { rows: [enrollment] } = await db.query('SELECT * FROM course_enrollments WHERE id = $1', [r.enrollment_id]);
  const student = await studentOf(db, enrollment);
  await mailSafely(mail.sendCourseInvigilatorDecision({
    to: student.email, firstName: student.firstName, courseName: COURSE_NAMES[enrollment.course_code],
    courseCode: enrollment.course_code, approved: !!approve, organization: r.organization, note: r.decision_note,
  }));
  return presentInvigilator(r);
}

// ── Sittings ──

function presentSitting(r, today) {
  const status = r.status === 'booked' && r.sitting_date < today ? 'missed' : r.status;
  return {
    id: r.id, sittingDate: r.sitting_date, status, invigilatorId: r.invigilator_id,
    invigilatorName: r.inv_name, organization: r.inv_org, attestedAt: r.attested_at, createdAt: r.created_at,
  };
}

const SITTING_SELECT = `
  SELECT s.id, s.enrollment_id, s.invigilator_id, s.sitting_date::text AS sitting_date, s.status, s.code_failures,
         s.attempt_id, s.attested_at, s.attestation, s.decided_by, s.decided_at, s.decision_note, s.created_at,
         i.name AS inv_name, i.organization AS inv_org, i.email AS inv_email
    FROM course_final_sittings s JOIN course_invigilators i ON i.id = s.invigilator_id`;

async function listSittings({ enrollment, all = false } = {}, { db = pool, now = new Date() } = {}) {
  const today = albertaDate(now);
  if (!all) {
    const { rows } = await db.query(`${SITTING_SELECT} WHERE s.enrollment_id = $1 ORDER BY s.sitting_date DESC, s.id DESC`, [enrollment.id]);
    return rows.map(r => presentSitting(r, today));
  }
  const { rows } = await db.query(
    `SELECT x.*, u.email AS student_email, u.first_name, u.last_name, e.course_code, a.score_pct, a.submitted_at AS attempt_submitted_at
       FROM (${SITTING_SELECT}) x
       JOIN course_enrollments e ON e.id = x.enrollment_id
       JOIN platform_users u ON u.id = e.user_id
       LEFT JOIN course_attempts a ON a.id = x.attempt_id
      ORDER BY x.sitting_date DESC, x.id DESC`);
  return rows.map(r => ({
    ...presentSitting(r, today),
    courseCode: r.course_code, studentEmail: r.student_email, studentName: `${r.first_name || ''} ${r.last_name || ''}`.trim(),
    invigilatorEmail: r.inv_email, codeFailures: r.code_failures, attestation: r.attestation,
    scorePct: r.score_pct === null ? null : Number(r.score_pct), submittedAt: r.attempt_submitted_at,
    decisionNote: r.decision_note,
  }));
}

async function listNominations({ db = pool } = {}) {
  const { rows } = await db.query(
    `SELECT i.*, e.course_code, u.email AS student_email, u.first_name, u.last_name
       FROM course_invigilators i JOIN course_enrollments e ON e.id = i.enrollment_id JOIN platform_users u ON u.id = e.user_id
      ORDER BY (i.status = 'nominated') DESC, i.created_at DESC`);
  return rows.map(r => ({ ...presentInvigilator(r), courseCode: r.course_code, studentEmail: r.student_email,
    studentName: `${r.first_name || ''} ${r.last_name || ''}`.trim() }));
}

function issueSecrets() {
  const code = newCode();
  const token = crypto.randomBytes(32).toString('hex');
  return { code, token, codeHash: sha256(code), tokenHash: sha256(token) };
}

async function sendRelease(db, sitting, code, token) {
  const { rows: [x] } = await db.query(
    `SELECT e.*, i.name AS inv_name, i.email AS inv_email FROM course_final_sittings s
       JOIN course_enrollments e ON e.id = s.enrollment_id JOIN course_invigilators i ON i.id = s.invigilator_id
      WHERE s.id = $1`, [sitting.id]);
  const student = await studentOf(db, x);
  await mailSafely(mail.sendCourseInvigilatorRelease({
    to: x.inv_email, invigilatorName: x.inv_name, studentName: student.fullName,
    courseName: COURSE_NAMES[x.course_code], sittingDate: sitting.sitting_date, code, link: `${BASE_URL}/invigilate/${token}`,
  }));
}

function validDate(ymd) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(ymd))) return false;
  const d = new Date(`${ymd}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === ymd;
}

async function bookSitting(enrollment, { invigilatorId, sittingDate } = {}, { db = pool, now = new Date() } = {}) {
  const date = clean(sittingDate);
  const today = albertaDate(now);
  const lastDay = albertaDate(new Date(new Date(enrollment.access_expires_at).getTime() - 1000));
  if (!validDate(date) || date <= today || date > lastDay) {
    throw new HttpError(400, { error: `Choose a date from tomorrow up to ${lastDay}, the last day of your access.` });
  }
  const { sitting, secrets } = await withTx(db, async client => {
    await client.query('SELECT id FROM course_enrollments WHERE id = $1 FOR UPDATE', [enrollment.id]);
    // A booked sitting whose date passed was missed: close it so a new one can be booked.
    await client.query(
      `UPDATE course_final_sittings SET status = 'cancelled', decision_note = 'missed'
        WHERE enrollment_id = $1 AND status = 'booked' AND sitting_date < $2::date`, [enrollment.id, today]);
    const progress = await loadProgress(enrollment, client, now);
    if (progress.final.state !== 'open') {
      throw new HttpError(409, { error: 'The final exam cannot be booked right now.', state: progress.final.state });
    }
    const { rows: [inv] } = await client.query(
      `SELECT id FROM course_invigilators WHERE id = $1 AND enrollment_id = $2 AND status = 'approved'`,
      [Number(invigilatorId), enrollment.id]);
    if (!inv) throw new HttpError(400, { error: 'Choose one of your approved invigilators.' });
    const s = issueSecrets();
    try {
      const { rows: [row] } = await client.query(
        `INSERT INTO course_final_sittings (enrollment_id, invigilator_id, sitting_date, code_hash, attest_token_hash)
         VALUES ($1,$2,$3,$4,$5) RETURNING *, sitting_date::text AS sitting_date`,
        [enrollment.id, inv.id, date, s.codeHash, s.tokenHash]);
      return { sitting: row, secrets: s };
    } catch (err) {
      if (err.code === '23505') throw new HttpError(409, { error: 'You already have a final exam booked.', state: 'pending' });
      throw err;
    }
  });
  await sendRelease(db, sitting, secrets.code, secrets.token);
  const student = await studentOf(db, enrollment);
  const { rows: [inv] } = await db.query('SELECT organization FROM course_invigilators WHERE id = $1', [sitting.invigilator_id]);
  await mailSafely(mail.sendCourseSittingBooked({
    to: student.email, firstName: student.firstName, courseName: COURSE_NAMES[enrollment.course_code],
    courseCode: enrollment.course_code, sittingDate: sitting.sitting_date, organization: inv.organization,
  }));
  return { id: sitting.id, sittingDate: sitting.sitting_date, status: sitting.status };
}

async function cancelSitting(enrollment, sittingId, { db = pool, now = new Date() } = {}) {
  const { rows: [r] } = await db.query(
    `UPDATE course_final_sittings SET status = 'cancelled', decision_note = 'cancelled by student'
      WHERE id = $1 AND enrollment_id = $2 AND status = 'booked' AND sitting_date > $3::date
      RETURNING id, status, sitting_date::text AS sitting_date`,
    [Number(sittingId), enrollment.id, albertaDate(now)]);
  if (!r) {
    const { rows } = await db.query('SELECT 1 FROM course_final_sittings WHERE id = $1 AND enrollment_id = $2', [Number(sittingId), enrollment.id]);
    throw rows.length ? new HttpError(409, { error: 'This sitting can no longer be cancelled.' }) : new HttpError(404, { error: 'Not found' });
  }
  return { id: r.id, status: r.status, sittingDate: r.sitting_date };
}

async function reissueCode(sittingId, by, { db = pool } = {}) {
  const s = issueSecrets();
  const { rows: [r] } = await db.query(
    `UPDATE course_final_sittings SET status = 'booked', code_failures = 0, code_hash = $2, attest_token_hash = $3,
            decided_by = $4, decided_at = now(), decision_note = 'code reissued'
      WHERE id = $1 AND status IN ('booked','locked') RETURNING *, sitting_date::text AS sitting_date`,
    [Number(sittingId), s.codeHash, s.tokenHash, by]);
  if (!r) {
    const { rows } = await db.query('SELECT 1 FROM course_final_sittings WHERE id = $1', [Number(sittingId)]);
    throw rows.length ? new HttpError(409, { error: 'Only a booked or locked sitting can get a new code.' }) : new HttpError(404, { error: 'Not found' });
  }
  await sendRelease(db, r, s.code, s.token);
  return { id: r.id, status: r.status, sittingDate: r.sitting_date };
}

module.exports = {
  albertaDate, sha256, nominateInvigilator, listInvigilators, decideInvigilator, listNominations,
  bookSitting, cancelSitting, reissueCode, listSittings, LIVE_SITTING,
};
