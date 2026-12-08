// Fourth Class final exam (/course/:courseCode/final/exam). Exam mode: no app
// shell, no nav and no links out until it is submitted. The invigilator types
// the one-time release code to start (or resume) it. The student sees a
// provisional score only, never which questions were right: the score counts
// once the invigilator's report is received. Answers are kept on this device
// until submit, as in CourseTestPage.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { postJson } from '../utils/api';
import { MathContent } from '../components/MathContent';
import './CourseTestPage.css';

function secondsLeft(attempt) {
  const elapsed = (Date.now() - new Date(attempt.startedAt).getTime()) / 1000;
  return Math.max(0, Math.floor(attempt.limitSeconds - elapsed));
}

const savedKey = id => `fsa_course_answers_${id}`;
function loadSaved(id) {
  try { return JSON.parse(localStorage.getItem(savedKey(id)) || '{}') || {}; } catch { return {}; }
}

const clock = s => `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;

export default function CourseFinalExamPage() {
  const { courseCode } = useParams();
  const [code, setCode] = useState('');
  const [attempt, setAttempt] = useState(null);
  const [answers, setAnswers] = useState({});
  const [left, setLeft] = useState(null);
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const [starting, setStarting] = useState(false);
  const submitting = useRef(false);

  async function start(e) {
    e.preventDefault();
    setStarting(true);
    setError(null);
    try {
      const a = await postJson(`/api/course/${courseCode}/final/start`, { code });
      setAnswers(loadSaved(a.attemptId));
      setAttempt(a);
      setLeft(secondsLeft(a));
    } catch (err) {
      setError(err.message);
    } finally {
      setStarting(false);
    }
  }

  useEffect(() => {
    if (attempt && !result) {
      try { localStorage.setItem(savedKey(attempt.attemptId), JSON.stringify(answers)); } catch { /* storage full or blocked */ }
    }
  }, [attempt, answers, result]);

  const submit = useCallback(async () => {
    if (!attempt || submitting.current) return;
    submitting.current = true;
    try {
      const list = Object.entries(answers).map(([position, chosen]) => ({ position: Number(position), chosen }));
      setResult(await postJson(`/api/course/${courseCode}/attempts/${attempt.attemptId}/submit`, { answers: list }));
      try { localStorage.removeItem(savedKey(attempt.attemptId)); } catch { /* ignore */ }
    } catch (err) {
      submitting.current = false;
      setError(err.message);
    }
  }, [attempt, answers, courseCode]);

  const submitRef = useRef(submit);
  useEffect(() => { submitRef.current = submit; }, [submit]);
  useEffect(() => {
    if (!attempt || result) return undefined;
    const t = setInterval(() => {
      const s = secondsLeft(attempt);
      setLeft(s);
      if (s === 0) submitRef.current();
    }, 1000);
    return () => clearInterval(t);
  }, [attempt, result]);

  if (result) {
    return (
      <div className="ct-page">
        <h1 className="ct-title">Final exam</h1>
        <p className="ct-score">
          Submitted. Your score: {result.scorePct}% (provisional until your invigilator's report is received).
        </p>
        <Link className="ct-back" to={`/course/${courseCode}`}>Back to course</Link>
      </div>
    );
  }

  if (!attempt) {
    return (
      <div className="ct-page">
        <h1 className="ct-title">Final exam</h1>
        <p>Your invigilator starts the exam. Hand them this screen.</p>
        <form onSubmit={start}>
          <label className="ct-option" htmlFor="ct-release">Invigilator: enter the release code</label>
          <input
            id="ct-release" className="ct-code" autoComplete="off" autoCapitalize="characters" spellCheck={false}
            value={code} onChange={e => setCode(e.target.value)} required
          />
          {error && <p className="ct-error" role="alert">{error}</p>}
          <button type="submit" className="ct-submit" disabled={starting}>{starting ? 'Starting…' : 'Start final'}</button>
        </form>
      </div>
    );
  }

  const unanswered = attempt.questions.length - Object.keys(answers).length;
  function onSubmit() {
    if (unanswered > 0 && !window.confirm(`${unanswered} question${unanswered === 1 ? ' is' : 's are'} unanswered. Submit anyway?`)) return;
    submit();
  }

  return (
    <div className="ct-page">
      <div className="ct-bar">
        <h1 className="ct-title">Final exam <span className="ct-muted">attempt {attempt.attemptNo}</span></h1>
        <span className="ct-clock" aria-label="Time left">{clock(left ?? 0)}</span>
      </div>
      {error && <p className="ct-error" role="alert">{error}</p>}
      <ol className="ct-questions">
        {attempt.questions.map(q => (
          <li key={q.position} className="ct-question" data-testid="ct-question">
            <div className="ct-qtext"><MathContent text={q.text} /></div>
            {q.options.map((opt, i) => (
              <label key={i} className="ct-option">
                <input
                  type="radio"
                  name={`q${q.position}`}
                  checked={answers[q.position] === i}
                  onChange={() => setAnswers(a => ({ ...a, [q.position]: i }))}
                />
                <MathContent text={opt} />
              </label>
            ))}
          </li>
        ))}
      </ol>
      <button type="button" className="ct-submit" onClick={onSubmit}>Submit</button>
    </div>
  );
}
