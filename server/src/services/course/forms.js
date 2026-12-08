// Fixed exam forms for the Fourth Class course (spec §5, "Standardized exam
// forms"): unit-test forms and final forms. Lifecycle draft -> frozen -> retired.
// A frozen form is the one ABSA can be given, so it never changes: a change is
// a new version (a draft copy with a change note). Items on a form are fixed in
// position order; nothing is shuffled when a student writes it.
const { pool } = require('../database');
const { isCourseCode, FINAL_DEFAULT_MINUTES } = require('../../config/fourthClassCourse');
const { HttpError } = require('./attempts');

const KINDS = ['unit_test', 'final'];
// No final item may appear on more than this many live final forms.
const MAX_FINAL_FORMS_PER_ITEM = 2;

function shuffle(xs, rng) {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function parseBlueprint(kind, unitNum, blueprint) {
  const units = blueprint && blueprint.units;
  const entries = units && typeof units === 'object' ? Object.entries(units) : [];
  const counts = {};
  for (const [u, c] of entries) {
    const n = Number(u);
    if (!Number.isInteger(n) || n < 1 || n > 12 || !Number.isInteger(c) || c < 0) {
      throw new HttpError(400, { error: 'Each unit count must be a whole number for units 1 to 12.' });
    }
    if (c > 0) counts[n] = c;
  }
  if (!Object.keys(counts).length) throw new HttpError(400, { error: 'The blueprint has no questions.' });
  if (kind === 'unit_test' && (Object.keys(counts).length !== 1 || !counts[unitNum])) {
    throw new HttpError(400, { error: 'A unit test form draws only from its own unit.' });
  }
  const minutes = blueprint.timeLimitMinutes === undefined ? FINAL_DEFAULT_MINUTES : blueprint.timeLimitMinutes;
  if (!Number.isInteger(minutes) || minutes < 10 || minutes > 600) {
    throw new HttpError(400, { error: 'The time limit must be 10 to 600 minutes.' });
  }
  return { units: counts, timeLimitMinutes: minutes };
}

async function formRow(db, id, lock = false) {
  const n = Number(id);
  if (!Number.isInteger(n)) throw new HttpError(404, { error: 'Not found' });
  const { rows: [f] } = await db.query(`SELECT * FROM course_forms WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [n]);
  if (!f) throw new HttpError(404, { error: 'Not found' });
  return f;
}

async function listForms(courseCode, { db = pool } = {}) {
  if (!isCourseCode(courseCode)) throw new HttpError(404, { error: 'Not found' });
  const { rows } = await db.query(
    `SELECT f.*, (SELECT count(*)::int FROM course_form_items fi WHERE fi.form_id = f.id) AS item_count
       FROM course_forms f WHERE f.course_code = $1
      ORDER BY f.kind, f.unit_num NULLS LAST, f.form_label, f.version`, [courseCode]);
  return rows.map(f => ({
    id: f.id, kind: f.kind, unitNum: f.unit_num, label: f.form_label, version: f.version, status: f.status,
    itemCount: f.item_count, timeLimitMinutes: f.time_limit_minutes, blueprint: f.blueprint,
    frozenAt: f.frozen_at, frozenBy: f.frozen_by, retiredAt: f.retired_at, retireReason: f.retire_reason,
    changeNote: f.change_note,
  }));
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

async function createDraft({ courseCode, kind, unitNum = null, label, blueprint, createdBy }, { db = pool, rng = Math.random } = {}) {
  if (!isCourseCode(courseCode)) throw new HttpError(400, { error: 'Unknown course.' });
  if (!KINDS.includes(kind)) throw new HttpError(400, { error: 'Unknown form kind.' });
  const unit = kind === 'unit_test' ? Number(unitNum) : null;
  if (kind === 'unit_test' && !(Number.isInteger(unit) && unit >= 1 && unit <= 12)) {
    throw new HttpError(400, { error: 'A unit test form needs a unit from 1 to 12.' });
  }
  const formLabel = String(label || '').trim();
  if (!formLabel) throw new HttpError(400, { error: 'A form label is required.' });
  const bp = parseBlueprint(kind, unit, blueprint);

  return withTx(db, async client => {
    // Serialize form creation per course so two drafts cannot both take an item's last slot.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`course_forms:${courseCode}`]);
    const { rows: dup } = await client.query(
      `SELECT 1 FROM course_forms WHERE course_code = $1 AND kind = $2 AND unit_num IS NOT DISTINCT FROM $3 AND form_label = $4`,
      [courseCode, kind, unit, formLabel]);
    if (dup.length) throw new HttpError(409, { error: 'A form with that label already exists. Make a new version instead.' });

    const chosen = [];
    const shortfall = {};
    for (const [u, count] of Object.entries(bp.units).sort((a, b) => a[0] - b[0])) {
      const { rows } = await client.query(
        `SELECT i.id,
                (SELECT count(*)::int FROM course_form_items fi JOIN course_forms f ON f.id = fi.form_id
                  WHERE fi.item_id = i.id AND f.kind = $2 AND f.status <> 'retired') AS uses
           FROM course_items i
          WHERE i.course_code = $1 AND i.use = $2 AND i.unit_num = $3 AND i.status = 'approved'`,
        [courseCode, kind, Number(u)]);
      const eligible = rows.filter(r => kind !== 'final' || r.uses < MAX_FINAL_FORMS_PER_ITEM);
      // Least-used first, random among equals.
      const picked = shuffle(eligible, rng).sort((a, b) => a.uses - b.uses).slice(0, count);
      if (picked.length < count) shortfall[u] = count - picked.length;
      chosen.push(...shuffle(picked.map(r => r.id), rng));
    }
    if (Object.keys(shortfall).length) {
      throw new HttpError(422, { error: 'Not enough approved questions for this blueprint.', shortfall });
    }
    const { rows: [form] } = await client.query(
      `INSERT INTO course_forms (course_code, kind, unit_num, form_label, version, status, blueprint, time_limit_minutes, created_by)
       VALUES ($1,$2,$3,$4,1,'draft',$5,$6,$7) RETURNING *`,
      [courseCode, kind, unit, formLabel, JSON.stringify(bp), bp.timeLimitMinutes, createdBy || null]);
    for (let i = 0; i < chosen.length; i++) {
      await client.query('INSERT INTO course_form_items (form_id, position, item_id) VALUES ($1,$2,$3)', [form.id, i + 1, chosen[i]]);
    }
    return form;
  });
}

async function getForm(id, { db = pool, withKey = false } = {}) {
  const f = await formRow(db, id);
  const { rows } = await db.query(
    `SELECT fi.position, i.id, i.unit_num, i.question_text, i.options, i.correct_answer, i.status
       FROM course_form_items fi JOIN course_items i ON i.id = fi.item_id
      WHERE fi.form_id = $1 ORDER BY fi.position`, [f.id]);
  return {
    id: f.id, courseCode: f.course_code, kind: f.kind, unitNum: f.unit_num, label: f.form_label, version: f.version,
    status: f.status, blueprint: f.blueprint, timeLimitMinutes: f.time_limit_minutes, frozenAt: f.frozen_at,
    frozenBy: f.frozen_by, retiredAt: f.retired_at, retireReason: f.retire_reason, changeNote: f.change_note,
    items: rows.map(r => ({
      position: r.position, itemId: r.id, unitNum: r.unit_num, text: r.question_text, options: r.options,
      ...(withKey ? { correctAnswer: r.correct_answer, itemStatus: r.status } : {}),
    })),
  };
}

async function replaceItem(formId, position, newItemId, { db = pool } = {}) {
  return withTx(db, async client => {
    const f = await formRow(client, formId, true);
    if (f.status !== 'draft') throw new HttpError(409, { error: 'Only a draft form can be changed. Make a new version.' });
    const { rows: [slot] } = await client.query(
      `SELECT i.unit_num, i.use FROM course_form_items fi JOIN course_items i ON i.id = fi.item_id
        WHERE fi.form_id = $1 AND fi.position = $2`, [f.id, Number(position)]);
    if (!slot) throw new HttpError(404, { error: 'Not found' });
    const { rows: [item] } = await client.query(
      `SELECT id, unit_num, use, status, course_code FROM course_items WHERE id = $1`, [Number(newItemId)]);
    const onForm = await client.query('SELECT 1 FROM course_form_items WHERE form_id = $1 AND item_id = $2', [f.id, Number(newItemId)]);
    if (!item || item.status !== 'approved' || item.use !== slot.use || item.unit_num !== slot.unit_num
        || item.course_code !== f.course_code || onForm.rows.length) {
      throw new HttpError(400, { error: 'That question cannot go in this slot (it must be an approved question of the same unit, not already on the form).' });
    }
    await client.query('UPDATE course_form_items SET item_id = $3 WHERE form_id = $1 AND position = $2', [f.id, Number(position), item.id]);
    return getForm(f.id, { db: client, withKey: true });
  });
}

async function freezeForm(id, by, { db = pool } = {}) {
  return withTx(db, async client => {
    const f = await formRow(client, id, true);
    if (f.status !== 'draft') throw new HttpError(409, { error: 'Only a draft form can be frozen.' });
    const { rows } = await client.query(
      `SELECT i.unit_num, i.use, i.status FROM course_form_items fi JOIN course_items i ON i.id = fi.item_id WHERE fi.form_id = $1`,
      [f.id]);
    const reasons = [];
    if (!rows.length) reasons.push('The form has no questions.');
    if (rows.some(r => r.status !== 'approved')) reasons.push('Every question must be approved.');
    if (rows.some(r => r.use !== f.kind)) reasons.push('Every question must be written for this kind of exam.');
    const want = (f.blueprint && f.blueprint.units) || {};
    const have = {};
    for (const r of rows) have[r.unit_num] = (have[r.unit_num] || 0) + 1;
    for (const u of new Set([...Object.keys(want), ...Object.keys(have)])) {
      if ((want[u] || 0) !== (have[u] || 0)) reasons.push(`Unit ${u}: blueprint ${want[u] || 0}, form has ${have[u] || 0}.`);
    }
    if (f.kind === 'final') {
      // Spec §5 sizing: a final question sits on at most 2 live final forms. Other
      // versions of this form are excluded: freezing this one retires them.
      const { rows: [{ n }] } = await client.query(
        `SELECT count(*)::int AS n FROM course_form_items fi
          WHERE fi.form_id = $1
            AND (SELECT count(*) FROM course_form_items x JOIN course_forms g ON g.id = x.form_id
                  WHERE x.item_id = fi.item_id AND g.kind = 'final' AND g.status <> 'retired' AND g.id <> $1
                    AND NOT (g.course_code = $2 AND g.form_label = $3)) >= $4`,
        [f.id, f.course_code, f.form_label, MAX_FINAL_FORMS_PER_ITEM]);
      if (n > 0) reasons.push(`${n} question${n === 1 ? '' : 's'} would be on more than ${MAX_FINAL_FORMS_PER_ITEM} live final forms.`);
    }
    if (reasons.length) throw new HttpError(422, { error: 'This form cannot be frozen yet.', reasons });
    const { rows: [out] } = await client.query(
      `UPDATE course_forms SET status = 'frozen', frozen_at = now(), frozen_by = $2 WHERE id = $1 RETURNING *`, [f.id, by]);
    // A new version replaces the one before it: only one version of a form is in service.
    await client.query(
      `UPDATE course_forms SET status = 'retired', retired_at = now(), retired_by = $2, retire_reason = $3
        WHERE course_code = $4 AND kind = $5 AND unit_num IS NOT DISTINCT FROM $6 AND form_label = $7
          AND id <> $1 AND status = 'frozen'`,
      [f.id, by, `Superseded by v${f.version}`, f.course_code, f.kind, f.unit_num, f.form_label]);
    return out;
  });
}

async function retireForm(id, by, reason, { db = pool } = {}) {
  const why = String(reason || '').trim();
  if (!why) throw new HttpError(400, { error: 'A reason is required to retire a form.' });
  const f = await formRow(db, id);
  if (f.status === 'retired') throw new HttpError(409, { error: 'This form is already retired.' });
  const { rows: [out] } = await db.query(
    `UPDATE course_forms SET status = 'retired', retired_at = now(), retired_by = $2, retire_reason = $3
      WHERE id = $1 RETURNING *`, [f.id, by, why]);
  return out;
}

async function newVersion(id, by, changeNote, { db = pool } = {}) {
  const note = String(changeNote || '').trim();
  if (!note) throw new HttpError(400, { error: 'Describe the change for the change record.' });
  return withTx(db, async client => {
    const f = await formRow(client, id, true);
    if (f.status === 'draft') throw new HttpError(409, { error: 'Edit the draft directly; versions are made from frozen or retired forms.' });
    const { rows: [{ v }] } = await client.query(
      `SELECT max(version) AS v FROM course_forms
        WHERE course_code = $1 AND kind = $2 AND unit_num IS NOT DISTINCT FROM $3 AND form_label = $4`,
      [f.course_code, f.kind, f.unit_num, f.form_label]);
    const { rows: [copy] } = await client.query(
      `INSERT INTO course_forms (course_code, kind, unit_num, form_label, version, status, blueprint, time_limit_minutes, created_by, change_note)
       VALUES ($1,$2,$3,$4,$5,'draft',$6,$7,$8,$9) RETURNING *`,
      [f.course_code, f.kind, f.unit_num, f.form_label, v + 1, JSON.stringify(f.blueprint), f.time_limit_minutes, by, note]);
    await client.query(
      `INSERT INTO course_form_items (form_id, position, item_id) SELECT $2, position, item_id FROM course_form_items WHERE form_id = $1`,
      [f.id, copy.id]);
    return copy;
  });
}

module.exports = { listForms, createDraft, getForm, replaceItem, freezeForm, retireForm, newVersion, MAX_FINAL_FORMS_PER_ITEM };
