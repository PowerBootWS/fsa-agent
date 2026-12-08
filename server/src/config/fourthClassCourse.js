// ABSA-accepted Fourth Class course (C4A / C4B). Values fixed by the spec:
// /home/debian/docs/superpowers/specs/2026-12-07-fourth-class-course-design.md §5, §7.
// Separate product from the $99 4th Class exam prep (fourth_a / fourth_b, papers 4A / 4B).
const COURSE_CODES = ['C4A', 'C4B'];
const CHAPTER_COUNT = { C4A: 56, C4B: 55 };
const PASS_PCT = 65;
const ATTEMPTS_PER_ASSESSMENT = 3;
const WEIGHTS = { chapter_quiz: 0.2, unit_test: 0.3, final: 0.5 };
const ACCESS_MONTHS = 12;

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

module.exports = { courseOfCode, COURSE_CODES, CHAPTER_COUNT, PASS_PCT, ATTEMPTS_PER_ASSESSMENT, WEIGHTS, ACCESS_MONTHS, isCourseCode };
