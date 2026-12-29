// Practice exam mode (2026-12-20), shown only on the leveled engine. Styles: lb-mode-* in
// pages/LobbyPage.css.
export const EXAM_MODES = [
  { id: 'guided', label: 'Guided', blurb: 'Adapts to you. Builds weak topics up to exam level.' },
  { id: 'exam', label: 'Exam-Level', blurb: 'Every question at real-exam level.' },
  { id: 'challenge', label: 'Challenge', blurb: 'Harder than the real exam. 25 or 50 questions.' },
];

export default function ExamModePicker({ value, onChange, challenge = true }) {
  const modes = challenge ? EXAM_MODES : EXAM_MODES.filter(m => m.id !== 'challenge');
  return (
    <div className="lb-mode-group" role="radiogroup" aria-label="Exam style">
      {modes.map(m => (
        <button
          key={m.id}
          type="button"
          role="radio"
          aria-checked={value === m.id}
          aria-label={m.label}
          className={`lb-mode-btn${value === m.id ? ' lb-mode-btn--active' : ''}`}
          onClick={() => onChange(m.id)}
        >
          <span className="lb-mode-label">{m.label}</span>
          <span className="lb-mode-blurb">{m.blurb}</span>
        </button>
      ))}
    </div>
  );
}
