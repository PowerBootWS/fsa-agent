// Print-ready exam form (/instructor/forms/:id/print?key=0|1). The paper
// fallback for an invigilated final (spec §5) and the record copy of a form.
// key=1 adds the answer letters and the blueprint. A draft is marked as such.
import { useEffect, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { getJson } from '../utils/api';
import { COURSE_NAMES } from '../utils/course';
import { MathContent } from '../components/MathContent';
import { FORBIDDEN } from './InstructorNav';
import './FormPrintPage.css';

const LETTERS = 'ABCDEFGH';
const longDate = iso => new Date(iso).toLocaleDateString('en-CA', { timeZone: 'America/Regina', year: 'numeric', month: 'long', day: 'numeric' });

export default function FormPrintPage() {
  const { id } = useParams();
  const [params] = useSearchParams();
  const withKey = params.get('key') === '1';
  const [form, setForm] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    getJson(`/api/course/admin/forms/${id}`).then(setForm).catch(err => setError(err.status === 403 ? FORBIDDEN : err.message));
  }, [id]);

  if (error) return <div className="fp-page"><p>{error}</p></div>;
  if (!form) return <div className="fp-page"><p>Loading…</p></div>;

  const what = form.kind === 'final' ? 'Final examination' : `Unit ${form.unitNum} test`;
  const units = Object.entries(form.blueprint?.units || {}).sort((a, b) => a[0] - b[0]);
  return (
    <div className="fp-page">
      <header className="fp-header">
        {form.status === 'draft' && <p className="fp-draft">DRAFT, NOT FOR USE</p>}
        <h1 className="fp-title">{`Full Steam Ahead · ${COURSE_NAMES[form.courseCode] || form.courseCode} · ${what} · Form ${form.label} v${form.version}`}</h1>
        <p className="fp-meta">
          Time allowed: {form.timeLimitMinutes} minutes · {form.items.length} questions
          {form.frozenAt && ` · Frozen ${longDate(form.frozenAt)}`}
          {withKey && ' · ANSWER KEY'}
        </p>
        {!withKey && <p className="fp-meta">Candidate name: ______________________________ Date: ______________</p>}
      </header>
      <ol className="fp-questions">
        {form.items.map(q => (
          <li key={q.position} className="fp-question">
            <div className="fp-qtext"><MathContent text={q.text} /></div>
            <ol className="fp-options">
              {q.options.map((opt, i) => (
                <li key={i} className="fp-option">
                  <span className="fp-letter">{`${LETTERS[i]}.`}</span>
                  <MathContent text={opt} />
                </li>
              ))}
            </ol>
            {withKey && <p className="fp-answer">{`Answer: ${LETTERS[q.correctAnswer]}`}</p>}
          </li>
        ))}
      </ol>
      {withKey && (
        <section className="fp-blueprint">
          <h2>Blueprint</h2>
          <table>
            <thead><tr><th>Unit</th><th>Questions</th></tr></thead>
            <tbody>{units.map(([u, n]) => <tr key={u}><td>{u}</td><td>{n}</td></tr>)}</tbody>
          </table>
        </section>
      )}
    </div>
  );
}
