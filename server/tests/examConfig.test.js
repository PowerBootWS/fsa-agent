const { sanitizeExamConfig, cleanElapsedSeconds } = require('../src/services/examConfig');

describe('sanitizeExamConfig', () => {
  it('passes nothing through when nothing was sent', () => {
    expect(sanitizeExamConfig(undefined)).toBeUndefined();
    expect(sanitizeExamConfig(null)).toBeUndefined();
  });

  it('keeps 50 and 100 and maps any other length to 50 (guided by default)', () => {
    expect(sanitizeExamConfig({ count: 100, timed: true })).toEqual({ count: 100, timed: true, mode: 'guided' });
    expect(sanitizeExamConfig({ count: '100' })).toEqual({ count: 100, timed: false, mode: 'guided' });
    expect(sanitizeExamConfig({ count: 25 })).toEqual({ count: 50, timed: false, mode: 'guided' });
    expect(sanitizeExamConfig({})).toEqual({ count: 50, timed: false, mode: 'guided' });
  });

  it('accepts the three modes, each with its own lengths', () => {
    expect(sanitizeExamConfig({ count: 100, mode: 'exam' })).toEqual({ count: 100, timed: false, mode: 'exam' });
    expect(sanitizeExamConfig({ count: 25, mode: 'exam' })).toEqual({ count: 50, timed: false, mode: 'exam' });
    expect(sanitizeExamConfig({ count: 25, mode: 'challenge', timed: true }))
      .toEqual({ count: 25, timed: true, mode: 'challenge' });
    expect(sanitizeExamConfig({ count: 50, mode: 'challenge' })).toEqual({ count: 50, timed: false, mode: 'challenge' });
    expect(sanitizeExamConfig({ count: 100, mode: 'challenge' })).toEqual({ count: 25, timed: false, mode: 'challenge' });
    expect(sanitizeExamConfig({ count: 50, mode: 'max' })).toEqual({ count: 50, timed: false, mode: 'guided' });
  });

  it('drops lead_magnet and unknown keys for a course exam', () => {
    expect(sanitizeExamConfig({ count: 50, lead_magnet: true, first_name: 'X', x: 1 }))
      .toEqual({ count: 50, timed: false, mode: 'guided' });
  });

  it('forces lead_magnet and guided on the free exam path', () => {
    expect(sanitizeExamConfig({ count: 100, timed: 'yes', mode: 'challenge' }, { leadMagnet: true }))
      .toEqual({ count: 100, timed: false, mode: 'guided', lead_magnet: true });
  });
});

describe('cleanElapsedSeconds', () => {
  it('keeps a whole number of seconds up to a day', () => {
    expect(cleanElapsedSeconds(0)).toBe(0);
    expect(cleanElapsedSeconds(5400)).toBe(5400);
    expect(cleanElapsedSeconds(86400)).toBe(86400);
  });

  it('drops anything else', () => {
    for (const v of [undefined, null, -1, 1.5, 86401, '60', true, {}, NaN]) {
      expect(cleanElapsedSeconds(v)).toBeUndefined();
    }
  });

  test('Challenge is 2nd and 3rd Class only', () => {
    const raw = { count: 25, mode: 'challenge' };
    expect(sanitizeExamConfig(raw, { paper: '2A1' }).mode).toBe('challenge');
    expect(sanitizeExamConfig(raw, { paper: '3B2' }).mode).toBe('challenge');
    for (const paper of ['4A', '4B', 'C4A', 'C4B']) {
      expect(sanitizeExamConfig(raw, { paper })).toEqual({ count: 50, timed: false, mode: 'exam' });
    }
  });
});
