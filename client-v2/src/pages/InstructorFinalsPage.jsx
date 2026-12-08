// Instructor: final exam administration (/instructor/finals). Approve or
// reject invigilator nominations, reissue a release code, accept or void a
// sitting after reading the attestation, and grant a free rewrite.
import { useCallback, useEffect, useState } from 'react';
import { getJson, postJson } from '../utils/api';
import { COURSE_NAMES } from '../utils/course';
import InstructorNav, { FORBIDDEN } from './InstructorNav';
import './InstructorFormsPage.css';

function attestationSummary(a) {
  if (!a) return '';
  return [
    `ID ${a.idChecked ? 'checked' : 'NOT checked'}${a.idType ? ` (${a.idType})` : ''}`,
    `conditions ${a.conditionsMet ? 'met' : 'NOT met'}`,
    a.incidents ? `incidents: ${a.incidents}` : 'no incidents',
    `signed ${a.invigilatorName}`,
  ].join(' · ');
}

export default function InstructorFinalsPage() {
  const [data, setData] = useState(null);
  const [forbidden, setForbidden] = useState(false);
  const [problem, setProblem] = useState(null);
  const [notice, setNotice] = useState(null);

  const load = useCallback(() => getJson('/api/course/admin/finals')
    .then(setData)
    .catch(err => { if (err.status === 403) setForbidden(true); else setProblem(err.message); }), []);
  useEffect(() => { load(); }, [load]);

  async function act(url, body, done) {
    setProblem(null);
    setNotice(null);
    try {
      await postJson(url, body);
      if (done) setNotice(done);
      await load();
    } catch (err) {
      setProblem(err.message);
    }
  }

  const decideInvigilator = (i, approve) => {
    const note = approve ? '' : window.prompt('Reason (sent to the student):');
    if (!approve && note === null) return;
    act(`/api/course/admin/invigilators/${i.id}/decision`, { approve, note }, approve ? 'Approved.' : 'Rejected.');
  };
  const decideSitting = (s, accept) => {
    const reported = !!s.attestation;
    const note = window.prompt(!accept ? 'Why is this sitting void?'
      : reported ? 'Note (optional):' : 'No invigilator report. Why accept it anyway?');
    if (note === null) return;
    act(`/api/course/admin/sittings/${s.id}/decision`, { accept, note }, accept ? 'Sitting accepted.' : 'Sitting voided.');
  };
  const reissue = s => act(`/api/course/admin/sittings/${s.id}/reissue`, {}, 'A new code was emailed to the invigilator.');
  const grant = s => {
    const reason = window.prompt('Reason for the free rewrite:');
    if (reason) act('/api/course/admin/rewrites', { enrollmentId: s.enrollmentId, reason }, 'Free rewrite granted.');
  };

  if (forbidden) return <div className="if-page"><p className="if-error">{FORBIDDEN}</p></div>;

  const waiting = (data?.nominations || []).filter(n => n.status === 'nominated');
  return (
    <div className="if-page">
      <InstructorNav title="Final exams" />
      {problem && <p className="if-error" role="alert">{problem}</p>}
      {notice && <p className="if-muted" role="status">{notice}</p>}
      {!data ? <p className="if-muted">Loading…</p> : (
        <>
          <section className="if-card">
            <h2 className="if-h2">Invigilator nominations</h2>
            {waiting.length === 0 ? <p className="if-muted">Nothing waiting.</p> : (
              <ul className="if-list">
                {waiting.map(n => (
                  <li key={n.id} className="if-nom">
                    <span className="if-nom-name">{n.name}</span>
                    <span>{n.organization}</span>
                    <span className="if-muted">{n.email} · {n.phone} · {n.address}</span>
                    <span className="if-muted">for {n.studentName} ({COURSE_NAMES[n.courseCode] || n.courseCode})</span>
                    <span className="if-actions">
                      <button type="button" className="if-btn" onClick={() => decideInvigilator(n, true)}>Approve</button>
                      <button type="button" className="if-btn if-btn--ghost" onClick={() => decideInvigilator(n, false)}>Reject</button>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section className="if-card">
            <h2 className="if-h2">Sittings</h2>
            <div className="if-scroll">
              <table className="if-table">
                <thead>
                  <tr><th>Student</th><th>Course</th><th>Date</th><th>Status</th><th>Invigilator</th><th>Score</th><th>Attestation</th><th /></tr>
                </thead>
                <tbody>
                  {data.sittings.length === 0 && <tr><td colSpan={8} className="if-muted">No sittings yet.</td></tr>}
                  {data.sittings.map(s => (
                    <tr key={s.id}>
                      <td>{s.studentName}<div className="if-muted">{s.studentEmail}</div></td>
                      <td>{s.courseCode}</td>
                      <td>{s.sittingDate}</td>
                      <td><span className={`if-status if-status--${s.status}`}>{s.status}</span></td>
                      <td>{s.invigilatorName}</td>
                      <td>{s.scorePct == null ? '' : `${s.scorePct}%`}</td>
                      <td>{attestationSummary(s.attestation)}</td>
                      <td className="if-actions">
                        {['booked', 'locked'].includes(s.status) && (
                          <button type="button" className="if-btn if-btn--ghost" onClick={() => reissue(s)}>Reissue code</button>
                        )}
                        {['flagged', 'submitted', 'in_progress'].includes(s.status) && (
                          <>
                            <button type="button" className="if-btn" onClick={() => decideSitting(s, true)}>Accept</button>
                            <button type="button" className="if-btn if-btn--ghost" onClick={() => decideSitting(s, false)}>Void</button>
                          </>
                        )}
                        <button type="button" className="if-btn if-btn--ghost" onClick={() => grant(s)}>Grant free rewrite</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
