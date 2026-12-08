// Instructor: exam forms for the Fourth Class course (/instructor/forms).
// Create a draft from a blueprint, print it, freeze it (permanent), make a new
// version with a change note, or retire it with a reason. Every rule is
// enforced by the server; this page shows its refusals inline.
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { getJson, postJson } from '../utils/api';
import { COURSE_NAMES } from '../utils/course';
import InstructorNav, { FORBIDDEN } from './InstructorNav';
import './InstructorFormsPage.css';

const UNITS = Array.from({ length: 12 }, (_, i) => i + 1);
const KIND_LABEL = { final: 'Final', unit_test: 'Unit test' };

function Problem({ problem }) {
  if (!problem) return null;
  const { message, body } = problem;
  const reasons = body?.reasons || [];
  const shortfall = Object.entries(body?.shortfall || {});
  return (
    <div className="if-error" role="alert">
      <p>{message}</p>
      {(reasons.length > 0 || shortfall.length > 0) && (
        <ul>
          {reasons.map(r => <li key={r}>{r}</li>)}
          {shortfall.map(([u, n]) => <li key={u}>{`Unit ${u}: ${n} short`}</li>)}
        </ul>
      )}
    </div>
  );
}

function CreateForm({ courseCode, onCreated }) {
  const [kind, setKind] = useState('final');
  const [unitNum, setUnitNum] = useState(1);
  const [label, setLabel] = useState('');
  const [minutes, setMinutes] = useState(180);
  const [counts, setCounts] = useState({});
  const [problem, setProblem] = useState(null);
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setProblem(null);
    const units = {};
    for (const u of UNITS) if (Number(counts[u]) > 0) units[u] = Number(counts[u]);
    try {
      await postJson('/api/course/admin/forms', {
        courseCode, kind, unitNum: kind === 'unit_test' ? Number(unitNum) : null, label,
        blueprint: { units, timeLimitMinutes: Number(minutes) },
      });
      setLabel('');
      setCounts({});
      onCreated();
    } catch (err) {
      setProblem({ message: err.message, body: err.body });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="if-card if-create" onSubmit={submit}>
      <h2 className="if-h2">New draft form</h2>
      <div className="if-row">
        <label className="if-field"><span>Kind</span>
          <select value={kind} onChange={e => setKind(e.target.value)}>
            <option value="final">Final</option>
            <option value="unit_test">Unit test</option>
          </select>
        </label>
        {kind === 'unit_test' && (
          <label className="if-field"><span>Unit</span>
            <select value={unitNum} onChange={e => setUnitNum(e.target.value)}>
              {UNITS.map(u => <option key={u} value={u}>{u}</option>)}
            </select>
          </label>
        )}
        <label className="if-field"><span>Label</span>
          <input required value={label} onChange={e => setLabel(e.target.value)} placeholder="F01" />
        </label>
        <label className="if-field"><span>Minutes</span>
          <input type="number" min={10} max={600} required value={minutes} onChange={e => setMinutes(e.target.value)} />
        </label>
      </div>
      <p className="if-muted">Questions per unit</p>
      <div className="if-grid">
        {UNITS.map(u => (
          <label key={u} className="if-field if-count"><span>{`Unit ${u}`}</span>
            <input type="number" min={0} value={counts[u] ?? ''} onChange={e => setCounts(c => ({ ...c, [u]: e.target.value }))} />
          </label>
        ))}
      </div>
      <Problem problem={problem} />
      <button type="submit" className="if-btn" disabled={busy}>Create draft</button>
    </form>
  );
}

export default function InstructorFormsPage() {
  const [course, setCourse] = useState('C4A');
  const [forms, setForms] = useState(null);
  const [forbidden, setForbidden] = useState(false);
  const [problem, setProblem] = useState(null);

  const load = useCallback(() => getJson(`/api/course/admin/forms?course=${course}`)
    .then(setForms)
    .catch(err => { if (err.status === 403) setForbidden(true); else setProblem({ message: err.message }); }), [course]);
  useEffect(() => { load(); }, [load]);

  async function act(url, body) {
    setProblem(null);
    try {
      await postJson(url, body);
      await load();
    } catch (err) {
      setProblem({ message: err.message, body: err.body });
    }
  }

  function freeze(f) {
    if (!window.confirm('Frozen forms can never be edited. Continue?')) return;
    act(`/api/course/admin/forms/${f.id}/freeze`, {});
  }
  function newVersion(f) {
    const changeNote = window.prompt('Describe the change for the change record:');
    if (changeNote) act(`/api/course/admin/forms/${f.id}/versions`, { changeNote });
  }
  function retire(f) {
    const reason = window.prompt('Why is this form being retired?');
    if (reason) act(`/api/course/admin/forms/${f.id}/retire`, { reason });
  }

  if (forbidden) return <div className="if-page"><p className="if-error">{FORBIDDEN}</p></div>;

  return (
    <div className="if-page">
      <InstructorNav title="Exam forms" />
      <div className="if-row">
        <label className="if-field"><span>Course</span>
          <select value={course} onChange={e => { setForms(null); setCourse(e.target.value); }}>
            {Object.entries(COURSE_NAMES).map(([c, n]) => <option key={c} value={c}>{n}</option>)}
          </select>
        </label>
      </div>
      <Problem problem={problem} />
      {!forms ? <p className="if-muted">Loading…</p> : (
        <div className="if-scroll">
          <table className="if-table">
            <thead>
              <tr><th>Kind</th><th>Unit</th><th>Label</th><th>Version</th><th>Status</th><th>Items</th><th>Minutes</th><th /></tr>
            </thead>
            <tbody>
              {forms.length === 0 && <tr><td colSpan={8} className="if-muted">No forms yet.</td></tr>}
              {forms.map(f => (
                <tr key={f.id}>
                  <td>{KIND_LABEL[f.kind] || f.kind}</td>
                  <td>{f.unitNum ?? ''}</td>
                  <td>{f.label}</td>
                  <td>{f.version}</td>
                  <td><span className={`if-status if-status--${f.status}`}>{f.status}</span></td>
                  <td>{f.itemCount}</td>
                  <td>{f.timeLimitMinutes}</td>
                  <td className="if-actions">
                    <Link className="if-link" to={`/instructor/forms/${f.id}/print?key=0`}>Print paper</Link>
                    <Link className="if-link" to={`/instructor/forms/${f.id}/print?key=1`}>Print key</Link>
                    {f.status === 'draft' && <button type="button" className="if-btn" onClick={() => freeze(f)}>Freeze</button>}
                    {f.status !== 'draft' && <button type="button" className="if-btn if-btn--ghost" onClick={() => newVersion(f)}>New version</button>}
                    {f.status !== 'retired' && <button type="button" className="if-btn if-btn--ghost" onClick={() => retire(f)}>Retire</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <CreateForm courseCode={course} onCreated={load} />
    </div>
  );
}
