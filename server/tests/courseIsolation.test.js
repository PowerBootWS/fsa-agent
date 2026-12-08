// Graded Fourth Class course items must never reach practice, the free exam,
// the AI tutor or exam prep. They live in their own tables; this scan fails
// the build if anything outside the course module starts reading them.
// Walks files with fs, not shell grep (rtk-filtered grep can return false negatives).
const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..', '..');
const ROOTS = ['server/src', 'server/scripts', 'scripts', 'ai-service', 'client-v2/src'];
const SKIP_DIRS = new Set(['node_modules', 'venv', '.venv', '__pycache__', 'build', 'dist']);
const EXTS = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.py', '.sql', '.sh']);
const SECURE = /\bcourse_(items|forms|form_items|attempts|attempt_answers|attempt_grants|invigilators|final_sittings|final_rewrites)\b/i;
const ALLOWED = p => p.startsWith('server/src/services/course/') || p === 'server/src/routes/course.js';

function walk(dir, out) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.isDirectory()) {
      if (!SKIP_DIRS.has(ent.name)) walk(path.join(dir, ent.name), out);
    } else if (EXTS.has(path.extname(ent.name))) {
      out.push(path.join(dir, ent.name));
    }
  }
  return out;
}

describe('course isolation', () => {
  it('the matcher catches upper-case SQL and the walker covers scripts', () => {
    expect(SECURE.test('SELECT * FROM COURSE_ITEMS')).toBe(true);
    expect(SECURE.test('select * from course_attempt_grants')).toBe(true);
    expect(SECURE.test('FROM course_final_sittings')).toBe(true);
    expect(SECURE.test('course_units course_enrollments')).toBe(false);
    expect(ROOTS).toEqual(expect.arrayContaining(['scripts', 'server/scripts']));
    for (const ext of ['.ts', '.tsx', '.mjs', '.cjs', '.sh']) expect(EXTS.has(ext)).toBe(true);
  });

  it('secure course tables are referenced only by the course module', () => {
    const files = ROOTS.flatMap(r => walk(path.join(REPO, r), []));
    expect(files.length).toBeGreaterThanOrEqual(100);
    const offenders = files
      .map(f => path.relative(REPO, f).split(path.sep).join('/'))
      .filter(rel => SECURE.test(fs.readFileSync(path.join(REPO, rel), 'utf8')) && !ALLOWED(rel));
    expect(offenders).toEqual([]);
  });
});
