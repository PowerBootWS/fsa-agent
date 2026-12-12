// ABSA-accepted Fourth Class course (C4A / C4B). Values fixed by the spec:
// /home/debian/docs/superpowers/specs/2026-12-07-fourth-class-course-design.md §5, §7.
// Separate product from the $99 4th Class exam prep (fourth_a / fourth_b, papers 4A / 4B).
const COURSE_CODES = ['C4A', 'C4B'];
const CHAPTER_COUNT = { C4A: 56, C4B: 55 };
// Textbook chapters with no item in the ABSA curriculum: taught as lessons, with
// no chapter quiz, no unit test questions and no part in gating or the grade.
// C4A 14 "Introduction to Power Engineering" (Russ, 2026-12-11).
const LESSON_ONLY_CHAPTERS = { C4A: [14], C4B: [] };
const COURSE_NAMES = { C4A: 'Fourth Class Part A', C4B: 'Fourth Class Part B' };
const PASS_PCT = 65;
const ATTEMPTS_PER_ASSESSMENT = 3;
const WEIGHTS = { chapter_quiz: 0.2, unit_test: 0.3, final: 0.5 };
const ACCESS_MONTHS = 12;
// Final exam (spec §5): one attempt plus paid rewrites, 21 days apart.
const FINAL_REWRITE_WAIT_DAYS = 21;
const FINAL_DEFAULT_MINUTES = 180;

// Case-sensitive on purpose: 'c4a' is not a course.
function isCourseCode(s) {
  return typeof s === 'string' && COURSE_CODES.includes(s);
}

// Course of a content code ('C4A-3-2', 'c4a-3', 'C4A' -> 'C4A'); null otherwise.
// Upper-cased like paperOf, because content codes arrive in either case.
function courseOfCode(code) {
  const c = String(code == null ? '' : code).trim().split('-')[0].toUpperCase();
  return COURSE_CODES.includes(c) ? c : null;
}

// Calendar date in Alberta (UTC-6 all year, no DST) as YYYY-MM-DD.
function albertaDate(now = new Date()) {
  return new Date(new Date(now).getTime() - 6 * 3600e3).toISOString().slice(0, 10);
}

module.exports = { LESSON_ONLY_CHAPTERS, COURSE_NAMES, albertaDate, FINAL_REWRITE_WAIT_DAYS, FINAL_DEFAULT_MINUTES, courseOfCode, COURSE_CODES, CHAPTER_COUNT, PASS_PCT, ATTEMPTS_PER_ASSESSMENT, WEIGHTS, ACCESS_MONTHS, isCourseCode };
