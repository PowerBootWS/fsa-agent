// Fourth Class course lobby (/course/:courseCode): units, chapters, gating
// state and the way into lessons, chapter quizzes and unit tests. Progress and
// gating come from GET /api/course/:courseCode/progress; the server enforces
// every lock again on each request.
import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { getJson } from '../utils/api';
import { COURSE_NAMES } from '../utils/course';
import './CourseLobbyPage.css';

const STATE_LABEL = {
  open: 'Open',
  passed: 'Passed',
  locked: 'Locked',
  exhausted: 'Attempts used up: contact your instructor',
  lesson_only: 'Lesson only, no quiz',
};

// Access ends at 00:00 Alberta time, stored as 06:00 UTC on that date.
function accessDate(iso) {
  return new Date(iso).toLocaleDateString('en-CA', { timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric' });
}

function Badge({ state }) {
  return <span className={`cl-badge cl-badge--${state}`}>{STATE_LABEL[state] || state}</span>;
}

function attemptsLeft(left) {
  return `${left} attempt${left === 1 ? '' : 's'} left`;
}

export default function CourseLobbyPage() {
  const { courseCode } = useParams();
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let live = true;
    getJson(`/api/course/${courseCode}/progress`)
      .then(d => { if (live) setData(d); })
      .catch(err => { if (live) setError(err.message); });
    return () => { live = false; };
  }, [courseCode]);

  if (error) return <div className="cl-page"><p className="cl-error">{error}</p></div>;
  if (!data) return <div className="cl-page"><p className="cl-muted">Loading your course…</p></div>;

  const { progress } = data;
  const active = progress.active;

  return (
    <div className="cl-page">
      <header className="cl-header">
        <h1 className="cl-title">{COURSE_NAMES[courseCode] || courseCode}</h1>
        <div className="cl-summary">
          <span>{active ? `Access ends ${accessDate(data.accessExpiresAt)}` : `Status: ${data.status}`}</span>
          <span>Overall mark so far: {progress.grade.overallPct}%</span>
          {progress.grade.complete && <span className="cl-complete">Course complete</span>}
        </div>
      </header>

      {!active && (
        <div className="cl-banner">
          Your access ended on {accessDate(data.accessExpiresAt)}. Your record is below.
        </div>
      )}

      {progress.units.map(unit => {
        const chapters = progress.chapters.filter(c => c.unit === unit.num);
        return (
          <section key={unit.num} className="cl-unit" data-testid="cl-unit">
            <h2 className="cl-unit-title">{unit.title ? `Unit ${unit.num}: ${unit.title}` : `Unit ${unit.num}`}</h2>
            <ul className="cl-chapters">
              {chapters.map(c => (
                <li key={c.num} className="cl-chapter" data-testid="cl-chapter">
                  <span className="cl-chapter-name">{c.title ? `Chapter ${c.num}: ${c.title}` : `Chapter ${c.num}`}</span>
                  <Badge state={c.state} />
                  {c.bestPct !== null && <span className="cl-muted">Best {c.bestPct}%</span>}
                  <span className="cl-actions">
                    {active && c.state !== 'locked' && (
                      <Link className="cl-link" to={`/lesson/${courseCode}-${c.num}-1`}>Lessons</Link>
                    )}
                    {active && c.state === 'open' && (
                      <Link className="cl-btn" to={`/course/${courseCode}/test/chapter/${c.num}`}>
                        Chapter quiz ({attemptsLeft(c.left)})
                      </Link>
                    )}
                  </span>
                </li>
              ))}
              <li className="cl-chapter cl-unit-test">
                <span className="cl-chapter-name">Unit {unit.num} test</span>
                <Badge state={unit.test.state} />
                {unit.test.bestPct !== null && <span className="cl-muted">Best {unit.test.bestPct}%</span>}
                <span className="cl-actions">
                  {active && unit.test.state === 'open' && (
                    <Link className="cl-btn" to={`/course/${courseCode}/test/unit/${unit.num}`}>
                      Unit test ({attemptsLeft(unit.test.left)})
                    </Link>
                  )}
                </span>
              </li>
            </ul>
          </section>
        );
      })}

      <section className="cl-unit cl-final">
        <h2 className="cl-unit-title">Final exam</h2>
        <p className="cl-muted">
          {progress.final.state === 'passed' && `Passed (${progress.final.bestPct}%).`}
          {progress.final.state === 'open' && 'Ready: nominate your invigilator and book your sitting.'}
          {progress.final.state === 'pending' && 'Booked or waiting for your invigilator\'s report.'}
          {progress.final.state === 'waiting' && 'Rewrite available after the waiting period.'}
          {progress.final.state === 'payment_required' && 'A rewrite needs to be paid for.'}
          {progress.final.state === 'locked' && 'Pass every unit test to unlock the invigilated final exam.'}
        </p>
        {progress.final.state !== 'locked' && (
          <Link className="cl-btn" to={`/course/${courseCode}/final`}>Final exam</Link>
        )}
      </section>
    </div>
  );
}
