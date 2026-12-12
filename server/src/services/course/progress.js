// Fourth Class course progress and gating. computeProgress is pure; the rules
// are the spec's (§3 gating, §5 assessments). A started attempt counts as used
// even if never submitted; only submitted scores count toward a best.
const { PASS_PCT, ATTEMPTS_PER_ASSESSMENT, WEIGHTS, CHAPTER_COUNT, LESSON_ONLY_CHAPTERS, FINAL_REWRITE_WAIT_DAYS, albertaDate } = require('../../config/fourthClassCourse');

// Key on the one column each kind targets, so a row carrying an irrelevant
// column (e.g. unit_num on a chapter quiz) still counts for its target.
function key(kind, chapterNum, unitNum) {
  if (kind === 'chapter_quiz') return `chapter_quiz:${chapterNum}`;
  if (kind === 'unit_test') return `unit_test:${unitNum}`;
  return kind;
}

function computeProgress({ units, chapterCount, lessonOnly = [], attempts = [], grants = [], enrollment, now = new Date(), finalRewrites = 0, finalPending = false }) {
  const active = enrollment.status === 'active' && now < new Date(enrollment.accessExpiresAt);

  const tally = new Map(); // key -> { used, best }
  for (const a of attempts) {
    const k = key(a.kind, a.chapterNum, a.unitNum);
    const t = tally.get(k) || { used: 0, best: null };
    t.used += 1;
    if (a.scorePct !== null && a.scorePct !== undefined) {
      const s = Number(a.scorePct);
      if (t.best === null || s > t.best) t.best = s;
    }
    tally.set(k, t);
  }
  const extra = new Map();
  for (const g of grants) {
    const k = key(g.kind, g.chapterNum, g.unitNum);
    extra.set(k, (extra.get(k) || 0) + g.extra);
  }

  // Same precedence for chapters and unit tests: passed > locked > exhausted > open.
  function assess(kind, chapterNum, unitNum, unlocked) {
    const k = key(kind, chapterNum, unitNum);
    const { used, best } = tally.get(k) || { used: 0, best: null };
    const left = Math.max(0, ATTEMPTS_PER_ASSESSMENT + (extra.get(k) || 0) - used);
    let state;
    if (best !== null && best >= PASS_PCT) state = 'passed';
    else if (!active || !unlocked) state = 'locked';
    else if (left === 0) state = 'exhausted';
    else state = 'open';
    return { state, bestPct: best, used, left };
  }

  const sorted = [...units].sort((a, b) => a.unitNum - b.unitNum);
  const unitOf = n => sorted.find(u => n >= u.firstChapter && n <= u.lastChapter);

  const chapters = [];
  const unitOut = [];
  let prevChapterPassed = true;
  let prevUnitTestPassed = true;
  for (const u of sorted) {
    // The unit's first quizzed chapter needs the previous unit test; a lesson-only
    // chapter opens with it but neither gates nor counts toward anything.
    let quizzedYet = false;
    for (let n = u.firstChapter; n <= u.lastChapter && n <= chapterCount; n++) {
      const unlocked = prevChapterPassed && (quizzedYet || u.unitNum === 1 || prevUnitTestPassed);
      if (lessonOnly.includes(n)) {
        chapters.push({ num: n, unit: u.unitNum, lessonOnly: true,
          state: active && unlocked ? 'lesson_only' : 'locked', bestPct: null, used: 0, left: 0 });
        continue;
      }
      const c = { num: n, unit: unitOf(n).unitNum, ...assess('chapter_quiz', n, null, unlocked) };
      chapters.push(c);
      quizzedYet = true;
      prevChapterPassed = c.state === 'passed';
    }
    const unitChapters = chapters.filter(c => c.unit === u.unitNum && !c.lessonOnly);
    const test = assess('unit_test', null, u.unitNum, unitChapters.every(c => c.state === 'passed'));
    unitOut.push({ num: u.unitNum, test });
    prevUnitTestPassed = test.state === 'passed';
  }

  const allUnitsPassed = unitOut.length > 0 && unitOut.every(u => u.test.state === 'passed');
  const finalTally = tally.get(key('final', null, null)) || { used: 0, best: null };
  const finalBest = finalTally.best;

  const mean = xs => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);
  const quizzed = chapters.filter(c => !c.lessonOnly);
  const chapterQuizPct = mean(quizzed.map(c => c.bestPct ?? 0));
  const unitTestPct = mean(unitOut.map(u => u.test.bestPct ?? 0));
  const finalPct = finalBest ?? 0;
  const overallPct = Math.round(
    (WEIGHTS.chapter_quiz * chapterQuizPct + WEIGHTS.unit_test * unitTestPct + WEIGHTS.final * finalPct) * 10) / 10;
  const complete = quizzed.every(c => c.state === 'passed') && allUnitsPassed
    && finalPct >= PASS_PCT && overallPct >= PASS_PCT;

  // Final (spec §5): one attempt plus rewrites, each rewrite at least 21 days
  // after the previous final. A started final counts as used.
  const finalUsed = finalTally.used;
  const finalLeft = Math.max(0, 1 + finalRewrites - finalUsed);
  const lastFinal = attempts
    .filter(a => a.kind === 'final')
    .map(a => new Date(a.submittedAt || a.startedAt || 0).getTime())
    .reduce((m, t) => Math.max(m, t), 0);
  const eligibleAt = lastFinal ? lastFinal + FINAL_REWRITE_WAIT_DAYS * 86400e3 : 0;
  let finalState;
  let eligibleFrom = null;
  if (complete) finalState = 'passed';
  else if (!active || !allUnitsPassed) finalState = 'locked';
  else if (finalPending) finalState = 'pending';
  else if (finalUsed === 0) finalState = 'open';
  else if (finalLeft === 0) finalState = 'payment_required';
  else if (now.getTime() < eligibleAt) { finalState = 'waiting'; eligibleFrom = new Date(eligibleAt).toISOString(); }
  else finalState = 'open';

  return {
    active,
    chapters,
    units: unitOut,
    final: { state: finalState, bestPct: finalBest, used: finalUsed, left: finalLeft, eligibleFrom },
    grade: { chapterQuizPct, unitTestPct, finalPct, overallPct, complete },
  };
}

// Sitting statuses that mean a final is booked, under way or awaiting a decision.
const PENDING_SITTING = ['in_progress', 'submitted', 'locked', 'flagged'];

// Reads one enrollment's units, attempts, grants, rewrites and final sittings and
// applies computeProgress. A final score counts only once its sitting is accepted.
// Queries run one after another: db may be a single transaction client.
async function loadProgress(enrollment, db, now = new Date()) {
  const database = db || require('../database').pool;
  const units = await database.query(
    `SELECT unit_num, title, first_chapter, last_chapter FROM course_units WHERE course_code = $1`,
    [enrollment.course_code]);
  const attempts = await database.query(
    `SELECT a.kind, a.chapter_num, a.unit_num, a.score_pct, a.started_at, a.submitted_at, s.status AS sitting_status
       FROM course_attempts a
       LEFT JOIN course_final_sittings s ON s.attempt_id = a.id
      WHERE a.enrollment_id = $1`,
    [enrollment.id]);
  const grants = await database.query(
    `SELECT kind, chapter_num, unit_num, extra FROM course_attempt_grants WHERE enrollment_id = $1`,
    [enrollment.id]);
  const rewrites = await database.query(
    `SELECT count(*)::int AS n FROM course_final_rewrites WHERE enrollment_id = $1`, [enrollment.id]);
  const sittings = await database.query(
    `SELECT status, sitting_date::text AS sitting_date FROM course_final_sittings WHERE enrollment_id = $1`,
    [enrollment.id]);
  const today = albertaDate(now);
  const finalPending = sittings.rows.some(r =>
    PENDING_SITTING.includes(r.status) || (r.status === 'booked' && r.sitting_date >= today));
  const progress = computeProgress({
    units: units.rows.map(r => ({ unitNum: r.unit_num, firstChapter: r.first_chapter, lastChapter: r.last_chapter })),
    chapterCount: CHAPTER_COUNT[enrollment.course_code],
    lessonOnly: LESSON_ONLY_CHAPTERS[enrollment.course_code] || [],
    attempts: attempts.rows.map(r => {
      const scored = r.submitted_at && r.score_pct !== null && (r.kind !== 'final' || r.sitting_status === 'accepted');
      return {
        kind: r.kind, chapterNum: r.chapter_num, unitNum: r.unit_num,
        scorePct: scored ? Number(r.score_pct) : null,
        startedAt: r.started_at, submittedAt: r.submitted_at,
      };
    }),
    grants: grants.rows.map(r => ({ kind: r.kind, chapterNum: r.chapter_num, unitNum: r.unit_num, extra: r.extra })),
    enrollment: { status: enrollment.status, accessExpiresAt: enrollment.access_expires_at },
    now,
    finalRewrites: rewrites.rows[0].n,
    finalPending,
  });
  // Titles for the lobby: syllabus unit titles, and the textbook's chapter
  // titles so students can follow along in their own books.
  const unitTitles = new Map(units.rows.map(r => [r.unit_num, r.title]));
  const chapterRows = await database.query(
    'SELECT chapter_num, title FROM chapters WHERE course_id = $1', [enrollment.course_code]);
  const chapterTitles = new Map(chapterRows.rows.map(r => [r.chapter_num, r.title]));
  progress.units = progress.units.map(u => ({ ...u, title: unitTitles.get(u.num) || null }));
  progress.chapters = progress.chapters.map(c => ({ ...c, title: chapterTitles.get(c.num) || null }));
  return progress;
}

module.exports = { computeProgress, loadProgress };
