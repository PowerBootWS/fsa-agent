import { describe, it, expect } from 'vitest';
import { isCourseLessonCode, courseCodeOf } from './course';

describe('course lesson codes', () => {
  it.each([
    ['C4A-1-1', true], ['c4b-12-3', true], ['C4A-5', true],
    ['C4A', false], ['4A-1-1', false], ['2B1-1-1', false], ['C4C-1-1', false], ['', false], [undefined, false],
  ])('isCourseLessonCode(%s) = %s', (code, want) => expect(isCourseLessonCode(code)).toBe(want));

  it.each([['C4A-1-1', 'C4A'], ['c4b-2', 'C4B'], ['C4A', 'C4A'], ['4A-1-1', null], [null, null]])(
    'courseCodeOf(%s) = %s', (code, want) => expect(courseCodeOf(code)).toBe(want));
});
