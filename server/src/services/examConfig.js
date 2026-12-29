// The only exam settings a client may choose: mode, length and whether it is timed.
// Modes (2026-12-20): guided (the leveled exam) and exam (every question Exam-Level) are
// 50 or 100 questions; challenge (every question Max, outside the progression) is 25 or 50.
// The ai-service treats any mode as guided when the paper isn't leveled or the student has
// opted out. lead_magnet is set by the free-exam route only, never taken from a client, and
// the free exam is always guided.
const LENGTHS = { guided: [50, 100], exam: [50, 100], challenge: [25, 50] };

// Max questions are only offered on 2nd and 3rd Class papers: 4th Class stops at
// Exam-Level (Russ, 2026-12-29). Mirrored in client-v2/src/utils/examModes.js.
function hasChallenge(paper) {
  return /^[23][AB]\d$/.test(String(paper || '').trim().toUpperCase());
}

// paper: the exam's paper code; when it is given and has no Challenge, that mode becomes Exam-Level.
function sanitizeExamConfig(raw, { leadMagnet = false, paper } = {}) {
  if (!raw || typeof raw !== 'object') return undefined;
  let mode = !leadMagnet && Object.prototype.hasOwnProperty.call(LENGTHS, raw.mode) ? raw.mode : 'guided';
  if (mode === 'challenge' && paper !== undefined && !hasChallenge(paper)) mode = 'exam';
  const n = parseInt(raw.count, 10);
  const out = { count: LENGTHS[mode].includes(n) ? n : LENGTHS[mode][0], timed: raw.timed === true, mode };
  if (leadMagnet) out.lead_magnet = true;
  return out;
}

// Timed practice exam: the student's clock (pauses excluded) when they answered, in whole
// seconds. Anything else is dropped rather than forwarded.
function cleanElapsedSeconds(v) {
  return Number.isInteger(v) && v >= 0 && v <= 86400 ? v : undefined;
}

module.exports = { sanitizeExamConfig, cleanElapsedSeconds, hasChallenge };
