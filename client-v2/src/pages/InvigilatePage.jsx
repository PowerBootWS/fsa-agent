// Invigilator attestation (/invigilate/:token). Public: the invigilator has no
// account, the link in their email is the credential. After the student
// submits the final, the invigilator confirms identity, conditions and any
// incidents, and signs with their name. Never shows the student's score.
import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { getJson, postJson } from '../utils/api';
import './InvigilatePage.css';

const longDate = ymd => new Date(`${ymd}T12:00:00Z`)
  .toLocaleDateString('en-CA', { timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric' });

const STATUS_TEXT = {
  attested: 'Your attestation for this exam has already been received. Thank you.',
  expired: 'This attestation link has expired. Please reply to the email you received from Full Steam Ahead.',
  closed: 'This sitting was cancelled. Nothing more is needed from you.',
  not_started: 'The exam has not started yet. Enter the release code on the candidate\'s screen to start it, then come back here once they submit.',
  in_progress: 'The exam is in progress. Come back to this page once the candidate submits or time runs out.',
};

export default function InvigilatePage() {
  const { token } = useParams();
  const [view, setView] = useState(null);
  const [error, setError] = useState(null);
  const [form, setForm] = useState({ idChecked: false, conditionsMet: false, idType: '', incidents: '', invigilatorName: '' });
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    getJson(`/api/invigilate/${token}`).then(setView).catch(err => setError(err.status === 404 ? 'This link is not valid.' : err.message));
  }, [token]);

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await postJson(`/api/invigilate/${token}/attestation`, form);
      setDone(true);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const set = key => e => setForm(f => ({ ...f, [key]: e.target.type === 'checkbox' ? e.target.checked : e.target.value }));
  let body;
  if (done) body = <p className="iv-thanks">Thank you. Your attestation has been received.</p>;
  else if (!view) body = error ? <p className="iv-error">{error}</p> : <p className="iv-muted">Loading…</p>;
  else if (!view.canAttest) body = <p>{STATUS_TEXT[view.status] || 'Nothing is needed from you right now.'}</p>;
  else {
    body = (
      <form className="iv-form" onSubmit={submit}>
        <label className="iv-check">
          <input type="checkbox" checked={form.idChecked} onChange={set('idChecked')} />
          <span>I checked the candidate's government photo ID</span>
        </label>
        <label className="iv-field">
          <span>ID type</span>
          <input value={form.idType} onChange={set('idType')} placeholder="Driver's licence, passport…" />
        </label>
        <label className="iv-check">
          <input type="checkbox" checked={form.conditionsMet} onChange={set('conditionsMet')} />
          <span>The exam was written under the required conditions</span>
        </label>
        <label className="iv-field">
          <span>Incidents (leave blank if none)</span>
          <textarea rows={4} value={form.incidents} onChange={set('incidents')} />
        </label>
        <label className="iv-field">
          <span>Your full name (signature)</span>
          <input required value={form.invigilatorName} onChange={set('invigilatorName')} />
        </label>
        {error && <p className="iv-error" role="alert">{error}</p>}
        <button type="submit" className="iv-btn" disabled={busy}>Submit attestation</button>
      </form>
    );
  }

  return (
    <div className="iv-page">
      <h1 className="iv-title">Final exam: invigilator report</h1>
      {view && (
        <p className="iv-meta">
          Candidate: <strong>{view.studentName}</strong><br />
          Course: {view.courseName}<br />
          Date: {longDate(view.sittingDate)}
        </p>
      )}
      {body}
      <p className="iv-muted">Full Steam Ahead · support@fullsteamahead.ca</p>
    </div>
  );
}
