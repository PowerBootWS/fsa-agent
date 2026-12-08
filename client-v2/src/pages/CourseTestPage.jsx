// One chapter quiz or unit test of the Fourth Class course
// (/course/:courseCode/test/:kind/:num, kind = chapter | unit). A started
// attempt counts as used, so nothing starts until the student clicks Start;
// starting again resumes an open attempt, and answers chosen so far are kept
// on this device until submit. No tutor here: the server also refuses tutor
// chat while an attempt is open.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { postJson } from '../utils/api';
import { MathContent } from '../components/MathContent';
import './CourseTestPage.css';

function targetOf(kind, num) {
  const n = Number(num);
  if (kind === 'chapter') return { kind: 'chapter_quiz', chapterNum: n };
  if (kind === 'unit') return { kind: 'unit_test', unitNum: n };
  return null;
}

function secondsLeft(attempt) {
  const elapsed = (Date.now() - new Date(attempt.startedAt).getTime()) / 1000;
  return Math.max(0, Math.floor(attempt.limitSeconds - elapsed));
}

const savedKey = id => `fsa_course_answers_${id}`;
function loadSaved(id) {
  try { return JSON.parse(localStorage.getItem(savedKey(id)) || '{}') || {}; } catch { return {}; }
}

const clock = s => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

export default function CourseTestPage() {
  const { courseCode, kind, num } = useParams();
  const [attempt, setAttempt] = useState(null);
  const [answers, setAnswers] = useState({});
  const [left, setLeft] = useState(null);
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const submitting = useRef(false);
  const title = kind === 'unit' ? `Unit ${num} test` : `Chapter ${num} quiz`;

  const [starting, setStarting] = useState(false);
  const target = targetOf(kind, num);

  function start() {
    setStarting(true);
    postJson(`/api/course/${courseCode}/attempts`, target)
      .then(a => { setAnswers(loadSaved(a.attemptId)); setAttempt(a); setLeft(secondsLeft(a)); })
      .catch(err => setError(err.message));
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
      setError(err.message);
    }
  }, [attempt, answers, courseCode]);

  // The clock ticks from the interval callback, which also auto-submits at 0
  // through a ref to the latest submit (so it sends the latest answers).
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

  const back = <Link className="ct-back" to={`/course/${courseCode}`}>Back to course</Link>;

  if (error) return <div className="ct-page"><p className="ct-error">{error}</p>{back}</div>;
  if (result) {
    return (
      <div className="ct-page">
        <h1 className="ct-title">{title}</h1>
        <p className="ct-score">{result.scorePct}%</p>
        <p className={result.passed ? 'ct-pass' : 'ct-fail'}>{result.passed ? 'Passed' : 'Not passed'}</p>
        <ol className="ct-results">
          {result.results.map(r => (
            <li key={r.position} className={r.correct ? 'ct-right' : 'ct-wrong'}>
              Question {r.position}: {r.correct ? 'right' : 'wrong'}
            </li>
          ))}
        </ol>
        {back}
      </div>
    );
  }
  if (!target) return <div className="ct-page"><p className="ct-error">Unknown quiz.</p>{back}</div>;
  if (!attempt) {
    return (
      <div className="ct-page">
        <h1 className="ct-title">{title}</h1>
        <p>Starting uses one of your attempts. If you already have one in progress, it picks up where you left off.</p>
        <button type="button" className="ct-submit" onClick={start} disabled={starting}>
          {starting ? 'Starting…' : 'Start'}
        </button>
        <div>{back}</div>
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
        <h1 className="ct-title">{title} <span className="ct-muted">attempt {attempt.attemptNo}</span></h1>
        <span className="ct-clock" aria-label="Time left">{clock(left ?? 0)}</span>
      </div>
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
