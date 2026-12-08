// Fourth Class course progress and gating. computeProgress is pure; the rules
// are the spec's (§3 gating, §5 assessments). A started attempt counts as used
// even if never submitted; only submitted scores count toward a best.
const { PASS_PCT, ATTEMPTS_PER_ASSESSMENT, WEIGHTS, CHAPTER_COUNT } = require('../../config/fourthClassCourse');

// Key on the one column each kind targets, so a row carrying an irrelevant
// column (e.g. unit_num on a chapter quiz) still counts for its target.
function key(kind, chapterNum, unitNum) {
  if (kind === 'chapter_quiz') return `chapter_quiz:${chapterNum}`;
  if (kind === 'unit_test') return `unit_test:${unitNum}`;
  return kind;
}

function computeProgress({ units, chapterCount, attempts = [], grants = [], enrollment, now = new Date() }) {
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
    for (let n = u.firstChapter; n <= u.lastChapter && n <= chapterCount; n++) {
      const unlocked = prevChapterPassed && (n !== u.firstChapter || u.unitNum === 1 || prevUnitTestPassed);
      const c = { num: n, unit: unitOf(n).unitNum, ...assess('chapter_quiz', n, null, unlocked) };
      chapters.push(c);
      prevChapterPassed = c.state === 'passed';
    }
    const unitChapters = chapters.filter(c => c.unit === u.unitNum);
    const test = assess('unit_test', null, u.unitNum, unitChapters.every(c => c.state === 'passed'));
    unitOut.push({ num: u.unitNum, test });
    prevUnitTestPassed = test.state === 'passed';
  }

  const allUnitsPassed = unitOut.length > 0 && unitOut.every(u => u.test.state === 'passed');
  const finalBest = (tally.get(key('final', null, null)) || { best: null }).best;
  let finalState;
  if (finalBest !== null && finalBest >= PASS_PCT) finalState = 'passed';
  else if (active && allUnitsPassed) finalState = 'open';
  else finalState = 'locked';

  const mean = xs => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);
  const chapterQuizPct = mean(chapters.map(c => c.bestPct ?? 0));
  const unitTestPct = mean(unitOut.map(u => u.test.bestPct ?? 0));
  const finalPct = finalBest ?? 0;
  const overallPct = Math.round(
    (WEIGHTS.chapter_quiz * chapterQuizPct + WEIGHTS.unit_test * unitTestPct + WEIGHTS.final * finalPct) * 10) / 10;
  const complete = chapters.every(c => c.state === 'passed') && allUnitsPassed
    && finalPct >= PASS_PCT && overallPct >= PASS_PCT;

  return {
    active,
    chapters,
    units: unitOut,
    final: { state: finalState, bestPct: finalBest },
    grade: { chapterQuizPct, unitTestPct, finalPct, overallPct, complete },
  };
}

// Reads one enrollment's units, attempts and grants and applies computeProgress.
async function loadProgress(enrollment, db, now = new Date()) {
  const database = db || require('../database').pool;
  const [units, attempts, grants] = await Promise.all([
    database.query(
      `SELECT unit_num, first_chapter, last_chapter FROM course_units WHERE course_code = $1`,
      [enrollment.course_code]),
    database.query(
      `SELECT kind, chapter_num, unit_num, score_pct, submitted_at FROM course_attempts WHERE enrollment_id = $1`,
      [enrollment.id]),
    database.query(
      `SELECT kind, chapter_num, unit_num, extra FROM course_attempt_grants WHERE enrollment_id = $1`,
      [enrollment.id]),
  ]);
  return computeProgress({
    units: units.rows.map(r => ({ unitNum: r.unit_num, firstChapter: r.first_chapter, lastChapter: r.last_chapter })),
    chapterCount: CHAPTER_COUNT[enrollment.course_code],
    attempts: attempts.rows.map(r => ({
      kind: r.kind, chapterNum: r.chapter_num, unitNum: r.unit_num,
      scorePct: r.submitted_at && r.score_pct !== null ? Number(r.score_pct) : null,
    })),
    grants: grants.rows.map(r => ({ kind: r.kind, chapterNum: r.chapter_num, unitNum: r.unit_num, extra: r.extra })),
    enrollment: { status: enrollment.status, accessExpiresAt: enrollment.access_expires_at },
    now,
  });
}

module.exports = { computeProgress, loadProgress };
