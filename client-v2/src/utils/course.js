// The ABSA-accepted Fourth Class course (C4A / C4B). A separate product from the
// 4th Class exam prep (class codes fourth_a / fourth_b, papers 4A / 4B): a course
// student may hold no subscription, and course lessons include the AI tutor.
export const COURSE_NAMES = { C4A: 'Fourth Class Part A', C4B: 'Fourth Class Part B' };

export function courseCodeOf(code) {
  const c = String(code ?? '').split('-')[0].toUpperCase();
  return c in COURSE_NAMES ? c : null;
}

// 'C4A-3' or 'C4A-3-2': a chapter or objective inside a course.
export function isCourseLessonCode(code) {
  return /^C4[AB]-\d+(-\d+)?$/i.test(String(code ?? ''));
}
