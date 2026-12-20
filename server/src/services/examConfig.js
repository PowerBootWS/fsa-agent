// The only exam settings a client may choose: mode, length and whether it is timed.
// Modes (2026-12-20): guided (the leveled exam) and exam (every question Exam-Level) are
// 50 or 100 questions; challenge (every question Max, outside the progression) is 25 or 50.
// The ai-service treats any mode as guided when the paper isn't leveled or the student has
// opted out. lead_magnet is set by the free-exam route only, never taken from a client, and
// the free exam is always guided.
const LENGTHS = { guided: [50, 100], exam: [50, 100], challenge: [25, 50] };

function sanitizeExamConfig(raw, { leadMagnet = false } = {}) {
  if (!raw || typeof raw !== 'object') return undefined;
  const mode = !leadMagnet && Object.prototype.hasOwnProperty.call(LENGTHS, raw.mode) ? raw.mode : 'guided';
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

module.exports = { sanitizeExamConfig, cleanElapsedSeconds };
