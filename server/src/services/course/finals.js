// Fourth Class course final exam (spec §6, manual Appendix C): invigilator
// nomination and approval, booking a sitting, the one-time release code the
// invigilator enters, the invigilator's attestation, and the instructor's
// review. The release code and attestation token are stored only as hashes;
// the code is emailed to the invigilator and never shown to the student.
const crypto = require('crypto');
const { telegram } = require('fsa-common');
const { pool } = require('../database');
const { COURSE_NAMES, albertaDate } = require('../../config/fourthClassCourse');
const { HttpError, presentAttempt, withEnrollmentLock } = require('./attempts');
const { isOpenAttempt } = require('./access');
const { loadProgress } = require('./progress');
const mail = require('../email');

const BASE_URL = process.env.PLATFORM_BASE_URL || 'https://learn.fullsteamahead.ca';
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const LIVE_SITTING = ['booked', 'in_progress', 'submitted', 'locked'];
const MAX_CODE_FAILURES = 5;
const ATTEST_DAYS = 7;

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
    enrollmentId: r.enrollment_id, courseCode: r.course_code, studentEmail: r.student_email, studentName: `${r.first_name || ''} ${r.last_name || ''}`.trim(),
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
  // The invigilator is the only one who gets the code: if this email fails the
  // student cannot start on the day, so tell the owner instead of only logging.
  try {
    await mail.sendCourseInvigilatorRelease({
      to: x.inv_email, invigilatorName: x.inv_name, studentName: student.fullName,
      courseName: COURSE_NAMES[x.course_code], sittingDate: sitting.sitting_date, code, link: `${BASE_URL}/invigilate/${token}`,
    });
  } catch (err) {
    console.error('course release code email failed:', err.message);
    await notify(`⚠️ The release code email to invigilator ${x.inv_name} <${x.inv_email}> failed (${err.message}). ` +
      `Student: ${student.fullName}, sitting ${sitting.sitting_date}. Reissue the code: ${BASE_URL}/instructor/finals`);
  }
}

function validDate(ymd) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(ymd))) return false;
  const d = new Date(`${ymd}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === ymd;
}

async function bookSitting(enrollment, { invigilatorId, sittingDate } = {}, { db = pool, now = new Date() } = {}) {
  const date = clean(sittingDate);
  const today = albertaDate(now);
  // Not the last day of access: access ends at midnight, and a 3-hour final
  // started that evening could not be submitted.
  const lastDay = albertaDate(new Date(new Date(enrollment.access_expires_at).getTime() - 86400e3 - 1000));
  if (!validDate(date) || date <= today || date > lastDay) {
    throw new HttpError(400, { error: `Choose a date from tomorrow up to ${lastDay}, the day before your access ends.` });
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

// ── Exam day ──

const FINAL_ATTEMPT_SELECT = `
  SELECT a.*, f.time_limit_minutes * 60 AS limit_seconds
    FROM course_attempts a JOIN course_forms f ON f.id = a.form_id`;

function codeMatches(given, hash) {
  const a = Buffer.from(sha256(String(given || '').trim().toUpperCase()), 'hex');
  const b = Buffer.from(String(hash), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// The invigilator types the release code on the student's screen. Resumes an
// open final instead of starting another. Spec §5: a random frozen form the
// student has never had, fixed order, nothing shuffled.
async function startFinal(enrollment, { code } = {}, { db = pool, now = new Date(), rng = Math.random } = {}) {
  const today = albertaDate(now);
  let failure = null;
  const out = await withEnrollmentLock(db, enrollment.id, async client => {
    const { rows: [sit] } = await client.query(
      `SELECT * FROM course_final_sittings
        WHERE enrollment_id = $1 AND sitting_date = $2::date AND status IN ('booked','in_progress','locked')
        ORDER BY id DESC LIMIT 1 FOR UPDATE`, [enrollment.id, today]);
    if (!sit) throw new HttpError(404, { error: 'No sitting is booked for today.' });
    if (sit.status === 'locked') {
      throw new HttpError(423, { error: 'Too many wrong codes. Your instructor has been told and will send your invigilator a new code.' });
    }
    if (sit.status === 'in_progress') {
      const { rows: [a] } = await client.query(`${FINAL_ATTEMPT_SELECT} WHERE a.id = $1`, [sit.attempt_id]);
      if (a && isOpenAttempt(a, now)) return presentAttempt(client, a, { resumed: true });
      throw new HttpError(409, { error: 'This final exam has ended.' });
    }
    if (!codeMatches(code, sit.code_hash)) {
      const failures = sit.code_failures + 1;
      const locked = failures >= MAX_CODE_FAILURES;
      await client.query('UPDATE course_final_sittings SET code_failures = $2, status = $3 WHERE id = $1',
        [sit.id, failures, locked ? 'locked' : 'booked']);
      failure = { locked, sittingId: sit.id };
      return null;
    }
    const { rows: forms } = await client.query(
      `SELECT f.id FROM course_forms f
        WHERE f.course_code = $1 AND f.kind = 'final' AND f.status = 'frozen'
          AND f.form_label NOT IN (
            -- Any version of a form the student has written, in this or an earlier enrollment.
            SELECT f2.form_label FROM course_attempts a2
              JOIN course_forms f2 ON f2.id = a2.form_id
              JOIN course_enrollments e2 ON e2.id = a2.enrollment_id
             WHERE a2.kind = 'final' AND e2.course_code = $1
               AND e2.user_id = (SELECT user_id FROM course_enrollments WHERE id = $2))
        ORDER BY f.id`, [enrollment.course_code, enrollment.id]);
    if (!forms.length) {
      failure = { noForm: true };
      return null;
    }
    const form = forms[Math.floor(rng() * forms.length)];
    const { rows: items } = await client.query(
      'SELECT item_id FROM course_form_items WHERE form_id = $1 ORDER BY position', [form.id]);
    const { rows: [{ n }] } = await client.query(
      `SELECT count(*)::int AS n FROM course_attempts WHERE enrollment_id = $1 AND kind = 'final'`, [enrollment.id]);
    const { rows: [inserted] } = await client.query(
      `INSERT INTO course_attempts (enrollment_id, kind, attempt_no, form_id, item_ids, started_at)
       VALUES ($1,'final',$2,$3,$4,$5) RETURNING id`, [enrollment.id, n + 1, form.id, items.map(i => i.item_id), now]);
    await client.query(`UPDATE course_final_sittings SET status = 'in_progress', attempt_id = $2 WHERE id = $1`, [sit.id, inserted.id]);
    const { rows: [a] } = await client.query(`${FINAL_ATTEMPT_SELECT} WHERE a.id = $1`, [inserted.id]);
    return presentAttempt(client, a, { resumed: false });
  });
  if (failure && failure.noForm) {
    const student = await studentOf(db, enrollment);
    await notify(`⚠️ No unused frozen final form left for ${student.fullName} <${student.email}> (${enrollment.course_code}). ` +
      'They are at the exam room now. Freeze another form.');
    throw new HttpError(503, { error: 'No exam form is available. Your instructor has been notified.' });
  }
  if (failure) {
    if (failure.locked) {
      const student = await studentOf(db, enrollment);
      await notify(`🔒 Final sitting locked after ${MAX_CODE_FAILURES} wrong release codes: ${student.fullName} <${student.email}>. ` +
        `Reissue the code: ${BASE_URL}/instructor/finals`);
    }
    throw new HttpError(403, { error: 'That code is not right.' });
  }
  return { ...out, kind: 'final' };
}

// ── Invigilator attestation (public, by token) ──

async function sittingExam(db, where, params) {
  const { rows: [s] } = await db.query(
    `SELECT s.*, s.sitting_date::text AS sitting_date, e.course_code, e.user_id, a.submitted_at AS a_submitted_at,
            a.started_at AS a_started_at, a.item_ids AS a_item_ids, f.time_limit_minutes * 60 AS a_limit_seconds
       FROM course_final_sittings s JOIN course_enrollments e ON e.id = s.enrollment_id
       LEFT JOIN course_attempts a ON a.id = s.attempt_id LEFT JOIN course_forms f ON f.id = a.form_id
      ${where}`, params);
  return s;
}

async function sittingByToken(db, token) {
  const t = String(token || '');
  if (!/^[0-9a-f]{64}$/.test(t)) throw new HttpError(404, { error: 'Not found' });
  const s = await sittingExam(db, 'WHERE s.attest_token_hash = $1', [sha256(t)]);
  if (!s) throw new HttpError(404, { error: 'Not found' });
  return s;
}

function attestWindowOver(s, now) {
  const last = new Date(new Date(`${s.sitting_date}T00:00:00Z`).getTime() + ATTEST_DAYS * 86400e3).toISOString().slice(0, 10);
  return albertaDate(now) > last;
}

function examFinished(s, now) {
  if (!s.attempt_id) return false;
  return !!s.a_submitted_at || !isOpenAttempt(
    { started_at: s.a_started_at, submitted_at: s.a_submitted_at, item_ids: s.a_item_ids, limit_seconds: s.a_limit_seconds }, now);
}

async function getInvigilation(token, { db = pool, now = new Date() } = {}) {
  const s = await sittingByToken(db, token);
  const { rows: [u] } = await db.query('SELECT first_name, last_name FROM platform_users WHERE id = $1', [s.user_id]);
  let status;
  if (s.attested_at) status = 'attested';
  else if (attestWindowOver(s, now)) status = 'expired';
  else if (['cancelled', 'voided'].includes(s.status)) status = 'closed';
  else if (examFinished(s, now)) status = 'finished';
  else status = s.attempt_id ? 'in_progress' : 'not_started';
  return {
    studentName: `${u.first_name || ''} ${u.last_name || ''}`.trim(), courseName: COURSE_NAMES[s.course_code],
    sittingDate: s.sitting_date, status, canAttest: status === 'finished',
  };
}

async function attest(token, input = {}, { db = pool, now = new Date() } = {}) {
  const s = await sittingByToken(db, token);
  if (s.attested_at) throw new HttpError(409, { error: 'The attestation for this exam has already been received.' });
  if (attestWindowOver(s, now)) throw new HttpError(410, { error: 'This attestation link has expired. Please reply to the email you received.' });
  if (!['in_progress', 'submitted'].includes(s.status) || !examFinished(s, now)) {
    throw new HttpError(409, { error: 'The exam has not finished yet.' });
  }
  const a = {
    invigilatorName: clean(input.invigilatorName), idType: clean(input.idType),
    idChecked: input.idChecked === true, conditionsMet: input.conditionsMet === true, incidents: clean(input.incidents),
  };
  if (!a.invigilatorName) throw new HttpError(400, { error: 'Type your full name to sign the attestation.' });
  const clean_ = a.idChecked && a.conditionsMet && !a.incidents;
  await db.query(
    `UPDATE course_final_sittings SET attestation = $2, attested_at = $3, status = $4 WHERE id = $1`,
    [s.id, JSON.stringify(a), now, clean_ ? 'accepted' : 'flagged']);
  if (!clean_) {
    const { rows: [u] } = await db.query('SELECT email, first_name, last_name FROM platform_users WHERE id = $1', [s.user_id]);
    await notify(`🚩 Final exam attestation needs review: ${u.first_name || ''} ${u.last_name || ''} <${u.email}> (${s.course_code}).\n` +
      `ID checked: ${a.idChecked ? 'yes' : 'NO'} · Conditions met: ${a.conditionsMet ? 'yes' : 'NO'}\n` +
      (a.incidents ? `Incidents: ${a.incidents}\n` : '') + `Accept or void: ${BASE_URL}/instructor/finals`);
  }
  return { status: clean_ ? 'accepted' : 'flagged' };
}

// Instructor review. A flagged sitting can be accepted or voided at any time.
// A finished sitting with no report (submitted, or in_progress past its time)
// can be voided at once, but accepted only once the invigilator's link has
// expired and with a note, so a score never counts ahead of the report.
async function decideSitting(id, { accept, note, by } = {}, { db = pool, now = new Date() } = {}) {
  const s = await sittingExam(db, 'WHERE s.id = $1', [Number(id) || 0]);
  if (!s) throw new HttpError(404, { error: 'Not found' });
  const why = clean(note);
  const unreported = s.status === 'submitted' || (s.status === 'in_progress' && examFinished(s, now));
  if (s.status !== 'flagged' && !unreported) {
    throw new HttpError(409, { error: 'Only a finished sitting can be accepted or voided.' });
  }
  if (accept && unreported) {
    if (!attestWindowOver(s, now)) {
      throw new HttpError(409, { error: "There is no invigilator report yet. The invigilator's link stays open for 7 days after the sitting; accept after that, or void now." });
    }
    if (!why) throw new HttpError(400, { error: 'Say why this sitting is accepted without an invigilator report.' });
  }
  const { rows: [r] } = await db.query(
    `UPDATE course_final_sittings SET status = $2, decided_by = $3, decided_at = now(), decision_note = $4
      WHERE id = $1 AND status = $5 RETURNING id, status`,
    [s.id, accept ? 'accepted' : 'voided', by, why || null, s.status]);
  if (!r) throw new HttpError(409, { error: 'This sitting changed. Reload and try again.' });
  return r;
}

module.exports = {
  albertaDate, sha256, nominateInvigilator, listInvigilators, decideInvigilator, listNominations,
  bookSitting, cancelSitting, reissueCode, listSittings, LIVE_SITTING,
  startFinal, getInvigilation, attest, decideSitting,
};
