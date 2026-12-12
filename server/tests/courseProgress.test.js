// Fourth Class course gating engine (pure, no DB). Spec §3, §5.
const { computeProgress } = require('../src/services/course/progress');
const cfg = require('../src/config/fourthClassCourse');

const C4A_RANGES = [[1, 9], [10, 13], [14, 16], [17, 21], [22, 24], [25, 27], [28, 29], [30, 35], [36, 41], [42, 44], [45, 50], [51, 56]];
const units = C4A_RANGES.map(([a, b], i) => ({ unitNum: i + 1, firstChapter: a, lastChapter: b }));
const NOW = new Date('2027-06-01T12:00:00Z');
const LIVE = { status: 'active', accessExpiresAt: new Date('2027-07-01T06:00:00Z') };

const cq = (chapterNum, scorePct) => ({ kind: 'chapter_quiz', chapterNum, unitNum: null, scorePct });
const ut = (unitNum, scorePct) => ({ kind: 'unit_test', chapterNum: null, unitNum, scorePct });
const fin = scorePct => ({ kind: 'final', chapterNum: null, unitNum: null, scorePct });
const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

function run(attempts = [], { grants = [], enrollment = LIVE, now = NOW, finalRewrites = 0, finalPending = false } = {}) {
  return computeProgress({ units, chapterCount: 56, attempts, grants, enrollment, now, finalRewrites, finalPending });
}
const ch = (p, n) => p.chapters.find(c => c.num === n);
const un = (p, n) => p.units.find(u => u.num === n);

describe('config', () => {
  it('pins spec values', () => {
    expect(cfg).toMatchObject({
      COURSE_CODES: ['C4A', 'C4B'], CHAPTER_COUNT: { C4A: 56, C4B: 55 }, PASS_PCT: 65,
      ATTEMPTS_PER_ASSESSMENT: 3, WEIGHTS: { chapter_quiz: 0.2, unit_test: 0.3, final: 0.5 }, ACCESS_MONTHS: 12,
    });
    expect(cfg.isCourseCode('C4A')).toBe(true);
    expect(cfg.isCourseCode('c4a')).toBe(false);
    expect(cfg.isCourseCode('C4C')).toBe(false);
  });
});

describe('computeProgress', () => {
  it('fresh enrollment opens only chapter 1', () => {
    const p = run();
    expect(p.active).toBe(true);
    expect(p.chapters).toHaveLength(56);
    expect(ch(p, 1)).toMatchObject({ unit: 1, state: 'open', bestPct: null, used: 0, left: 3 });
    expect(p.chapters.slice(1).every(c => c.state === 'locked')).toBe(true);
    expect(p.units.every(u => u.test.state === 'locked')).toBe(true);
    expect(p.final.state).toBe('locked');
    expect(p.grade.overallPct).toBe(0);
  });

  it('passing chapter 1 opens chapter 2', () => {
    const p = run([cq(1, 70)]);
    expect(ch(p, 1).state).toBe('passed');
    expect(ch(p, 2).state).toBe('open');
  });

  it('best of three counts', () => {
    const p = run([cq(1, 40), cq(1, 80), cq(1, 50)]);
    expect(ch(p, 1)).toMatchObject({ bestPct: 80, used: 3, left: 0, state: 'passed' });
  });

  it('three fails exhausts', () => {
    const p = run([cq(1, 40), cq(1, 50), cq(1, 60)]);
    expect(ch(p, 1).state).toBe('exhausted');
    expect(ch(p, 2).state).toBe('locked');
  });

  it('unsubmitted attempt is used but not scored', () => {
    const p = run([cq(1, null), cq(1, 70)]);
    expect(ch(p, 1)).toMatchObject({ used: 2, bestPct: 70 });
  });

  it('unit test opens only when all its chapters pass', () => {
    expect(un(run(range(1, 8).map(n => cq(n, 70))), 1).test.state).toBe('locked');
    expect(un(run(range(1, 9).map(n => cq(n, 70))), 1).test.state).toBe('open');
  });

  it('next unit waits for the unit test (65 exactly passes)', () => {
    const passed = range(1, 9).map(n => cq(n, 70));
    expect(ch(run(passed), 10).state).toBe('locked');
    const p = run([...passed, ut(1, 65)]);
    expect(un(p, 1).test.state).toBe('passed');
    expect(ch(p, 10).state).toBe('open');
  });

  it('grant reopens only its own target', () => {
    const base = [...range(1, 9).map(n => cq(n, 70)), ut(1, 40), ut(1, 50), ut(1, 60)];
    expect(un(run(base), 1).test.state).toBe('exhausted');
    const reopened = run(base, { grants: [{ kind: 'unit_test', chapterNum: null, unitNum: 1, extra: 1 }] });
    expect(un(reopened, 1).test).toMatchObject({ state: 'open', left: 1 });
    const other = run(base, { grants: [{ kind: 'chapter_quiz', chapterNum: 3, unitNum: null, extra: 1 }] });
    expect(un(other, 1).test.state).toBe('exhausted');
  });

  it('an attempt row carrying an irrelevant column still counts for its target', () => {
    const p = run([{ kind: 'chapter_quiz', chapterNum: 1, unitNum: 1, scorePct: 90 }]);
    expect(ch(p, 1)).toMatchObject({ state: 'passed', used: 1 });
  });

  it('expired enrollment locks unpassed work', () => {
    const p = run([cq(1, 70)], { now: new Date('2027-07-02T00:00:00Z') });
    expect(p.active).toBe(false);
    expect(ch(p, 1).state).toBe('passed');
    expect(ch(p, 2).state).toBe('locked');
  });

  it('non-active status locks unpassed work', () => {
    const p = run([], { enrollment: { status: 'applied', accessExpiresAt: LIVE.accessExpiresAt } });
    expect(p.active).toBe(false);
    expect(ch(p, 1).state).toBe('locked');
  });

  describe('final and completion', () => {
    const allAt = (c, u) => [...range(1, 56).map(n => cq(n, c)), ...range(1, 12).map(n => ut(n, u))];

    it('final opens after all 12 unit tests', () => {
      expect(run(allAt(70, 70)).final.state).toBe('open');
      const short = allAt(70, 70).filter(a => !(a.kind === 'unit_test' && a.unitNum === 12));
      expect(run(short).final.state).toBe('locked');
    });

    // Plan 3: one final attempt plus paid rewrites (spec §5), so a failed final
    // with no rewrite is payment_required, no longer open.
    it('final below 65 is not complete; failed final with no rewrite -> payment_required', () => {
      const p = run([...allAt(70, 70), fin(64)]);
      expect(p.final).toMatchObject({ state: 'payment_required', used: 1, left: 0, bestPct: 64 });
      expect(p.grade.complete).toBe(false);
    });

    const failedAt = when => ({ ...fin(50), startedAt: new Date(when.getTime() - 3 * 3600e3), submittedAt: when });

    it('paid rewrite within 21 days -> waiting with eligibleFrom', () => {
      const sub = new Date('2027-05-20T18:00:00Z');
      const p = run([...allAt(70, 70), failedAt(sub)], { finalRewrites: 1 });
      expect(p.final.state).toBe('waiting');
      expect(p.final.eligibleFrom).toBe(new Date(sub.getTime() + 21 * 86400e3).toISOString());
      expect(p.final.left).toBe(1);
    });

    it('paid rewrite after 21 days -> open', () => {
      const p = run([...allAt(70, 70), failedAt(new Date('2027-05-01T18:00:00Z'))], { finalRewrites: 1 });
      expect(p.final).toMatchObject({ state: 'open', left: 1, used: 1 });
    });

    it('an unsubmitted (closed) final waits from its start', () => {
      const started = new Date('2027-05-25T18:00:00Z');
      const p = run([...allAt(70, 70), { ...fin(null), startedAt: started, submittedAt: null }], { finalRewrites: 1 });
      expect(p.final.state).toBe('waiting');
      expect(p.final.eligibleFrom).toBe(new Date(started.getTime() + 21 * 86400e3).toISOString());
    });

    it('pending sitting -> pending', () => {
      expect(run(allAt(70, 70), { finalPending: true }).final.state).toBe('pending');
      expect(run(allAt(70, 70)).final).toMatchObject({ state: 'open', used: 0, left: 1, eligibleFrom: null });
    });

    it('final 65 with 70s completes at 67.5', () => {
      const p = run([...allAt(70, 70), fin(65)]);
      expect(p.final.state).toBe('passed');
      expect(p.grade).toMatchObject({ chapterQuizPct: 70, unitTestPct: 70, finalPct: 65, overallPct: 67.5, complete: true });
    });

    it('all 65s complete at exactly 65.0', () => {
      const p = run([...allAt(65, 65), fin(65)]);
      expect(p.grade).toMatchObject({ overallPct: 65, complete: true });
    });
  });
});

describe('lesson-only chapters (no curriculum item: C4A ch 14)', () => {
  const runLO = (attempts = []) => computeProgress({ units, chapterCount: 56, attempts, enrollment: LIVE, now: NOW, lessonOnly: [14] });
  const throughUnit2 = [...range(1, 13).map(n => cq(n, 80)), ut(1, 80)];

  it('pins C4A ch 14 as the only lesson-only chapter', () => {
    expect(cfg.LESSON_ONLY_CHAPTERS).toEqual({ C4A: [14], C4B: [] });
  });

  it('is locked until the unit opens, then lesson_only with no quiz', () => {
    expect(ch(runLO(throughUnit2), 14).state).toBe('locked');
    const p = runLO([...throughUnit2, ut(2, 80)]);
    expect(ch(p, 14)).toMatchObject({ state: 'lesson_only', bestPct: null, used: 0, left: 0 });
  });

  it('does not gate the next chapter, which still needs the previous unit test', () => {
    expect(ch(runLO(throughUnit2), 15).state).toBe('locked');
    expect(ch(runLO([...throughUnit2, ut(2, 80)]), 15).state).toBe('open');
  });

  it('is left out of the unit test unlock, the quiz average and completion', () => {
    const all = [...range(1, 56).filter(n => n !== 14).map(n => cq(n, 100)), ...range(1, 12).map(n => ut(n, 100)), fin(100)];
    const p = runLO(all);
    expect(un(p, 3).test.state).toBe('passed');
    expect(p.grade.chapterQuizPct).toBe(100);
    expect(p.grade.complete).toBe(true);
  });
});
