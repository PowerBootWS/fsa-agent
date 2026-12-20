// Practice exam length per mode (2026-12-20): Guided and Exam-Level 50 or 100 questions,
// Challenge 25 or 50. The server accepts the same pairs (server/src/services/examConfig.js).
const LENGTHS = { guided: [50, 100], exam: [50, 100], challenge: [25, 50] };
export const EXAM_LENGTHS = LENGTHS.guided;

export function lengthsFor(mode) {
  return LENGTHS[mode] || LENGTHS.guided;
}

export default function ExamLengthPicker({ value, onChange, leveled = false, mode = 'guided' }) {
  return (
    <>
      <div className="lb-count-group">
        {lengthsFor(mode).map(n => (
          <button
            key={n}
            type="button"
            className={`lb-count-btn${value === n ? ' lb-count-btn--active' : ''}`}
            onClick={() => onChange(n)}
          >
            {n}
          </button>
        ))}
      </div>
      {leveled && (
        <p className="lb-count-note">
          {mode === 'guided'
            ? 'Follows the typical real-exam mix. Difficulty adapts to your level in each topic.'
            : 'Follows the typical real-exam mix.'}
        </p>
      )}
    </>
  );
}
