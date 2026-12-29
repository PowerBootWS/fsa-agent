// Challenge (Max questions) exists on 2nd and 3rd Class papers only; 4th Class stops at
// Exam-Level (Russ, 2026-12-29). The server applies the same rule (server/src/services/examConfig.js).
export function hasChallenge(paper) {
  return /^[23][AB]\d$/.test(String(paper || '').trim().toUpperCase());
}
