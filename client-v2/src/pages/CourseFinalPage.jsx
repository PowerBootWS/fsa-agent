// Fourth Class course final exam (/course/:courseCode/final): nominate an
// invigilator, book a sitting once one is approved, start it on the day, and
// pay for a rewrite when the included attempt is used. The server decides the
// state (GET /api/course/:code/final) and enforces every rule again.
import { useCallback, useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { getJson, postJson } from '../utils/api';
import { COURSE_NAMES } from '../utils/course';
import './CourseFinalPage.css';

// Alberta is UTC-6 all year.
const albertaToday = () => new Date(Date.now() - 6 * 3600e3).toISOString().slice(0, 10);
const longDate = ymd => new Date(`${String(ymd).slice(0, 10)}T12:00:00Z`)
  .toLocaleDateString('en-CA', { timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric' });
const albertaDateOf = iso => new Date(new Date(iso).getTime() - 6 * 3600e3).toISOString().slice(0, 10);

const INV_STATUS = { nominated: 'Waiting for approval', approved: 'Approved', rejected: 'Not approved' };
const EMPTY_NOMINEE = { name: '', organization: '', email: '', phone: '', address: '' };
const NOMINEE_FIELDS = [
  ['name', 'Full name', 'text'], ['organization', 'Organization', 'text'], ['email', 'Email', 'email'],
  ['phone', 'Phone', 'tel'], ['address', 'Address', 'text'],
];

function Invigilators({ list }) {
  if (!list.length) return <p className="cf-muted">No invigilator yet. Nominate one below.</p>;
  return (
    <ul className="cf-list">
      {list.map(i => (
        <li key={i.id} className="cf-item">
          <span className="cf-name">{i.name}</span>
          <span className="cf-muted">{i.organization}</span>
          <span className={`cf-badge cf-badge--${i.status}`}>{INV_STATUS[i.status] || i.status}</span>
          {i.decisionNote && <span className="cf-muted">{i.decisionNote}</span>}
        </li>
      ))}
    </ul>
  );
}

function NominateForm({ onSubmit, busy }) {
  const [form, setForm] = useState(EMPTY_NOMINEE);
  const submit = e => { e.preventDefault(); onSubmit(form, () => setForm(EMPTY_NOMINEE)); };
  return (
    <form className="cf-form" onSubmit={submit}>
      <h3 className="cf-h3">Nominate an invigilator</h3>
      <p className="cf-muted">A local testing centre, such as a college or university testing centre or a public library. FSA approves each nomination. Any invigilation fee is paid by you directly to the centre.</p>
      {NOMINEE_FIELDS.map(([key, label, type]) => (
        <label key={key} className="cf-field">
          <span>{label}</span>
          <input type={type} required value={form[key]} onChange={e => setForm(f => ({ ...f, [key]: e.target.value }))} />
        </label>
      ))}
      <button type="submit" className="cf-btn" disabled={busy}>Nominate</button>
    </form>
  );
}

function BookForm({ approved, onSubmit, busy }) {
  const [invigilatorId, setInvigilatorId] = useState(String(approved[0]?.id || ''));
  const [sittingDate, setSittingDate] = useState('');
  const submit = e => { e.preventDefault(); onSubmit({ invigilatorId: Number(invigilatorId), sittingDate }); };
  return (
    <form className="cf-form" onSubmit={submit}>
      <h3 className="cf-h3">Book your sitting</h3>
      <label className="cf-field">
        <span>Invigilator</span>
        <select value={invigilatorId} onChange={e => setInvigilatorId(e.target.value)}>
          {approved.map(i => <option key={i.id} value={i.id}>{i.name} ({i.organization})</option>)}
        </select>
      </label>
      <label className="cf-field">
        <span>Date</span>
        <input type="date" required min={albertaToday()} value={sittingDate} onChange={e => setSittingDate(e.target.value)} />
      </label>
      <p className="cf-muted">Your invigilator gets the release code by email. You do not.</p>
      <button type="submit" className="cf-btn" disabled={busy}>Book</button>
    </form>
  );
}

function Sitting({ sitting, courseCode, onCancel, busy }) {
  const today = albertaToday();
  return (
    <div className="cf-sitting">
      <p><strong>Booked:</strong> {longDate(sitting.sittingDate)} with {sitting.invigilatorName}.</p>
      {sitting.sittingDate === today
        ? <Link className="cf-btn cf-start" to={`/course/${courseCode}/final/exam`}>Start final</Link>
        : <button type="button" className="cf-btn cf-btn--ghost" onClick={() => onCancel(sitting.id)} disabled={busy}>Cancel</button>}
    </div>
  );
}

export default function CourseFinalPage() {
  const { courseCode } = useParams();
  const [params] = useSearchParams();
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => getJson(`/api/course/${courseCode}/final`).then(setData), [courseCode]);
  useEffect(() => { load().catch(err => setError(err.message)); }, [load]);

  async function act(fn, done) {
    setBusy(true);
    setNotice(null);
    try {
      await fn();
      if (done) done();
      await load();
    } catch (err) {
      setNotice(err.message);
    } finally {
      setBusy(false);
    }
  }

  const nominate = (form, reset) => act(() => postJson(`/api/course/${courseCode}/final/invigilators`, form), reset);
  const book = body => act(() => postJson(`/api/course/${courseCode}/final/sittings`, body));
  const cancel = id => act(() => postJson(`/api/course/${courseCode}/final/sittings/${id}/cancel`, {}));
  async function pay() {
    setBusy(true);
    setNotice(null);
    try {
      const { url } = await postJson(`/api/course/${courseCode}/final/rewrite-checkout`, {});
      window.location.assign(url);
    } catch (err) {
      setNotice(err.message);
      setBusy(false);
    }
  }

  const back = <Link className="cf-link" to={`/course/${courseCode}`}>Back to course</Link>;
  if (error) return <div className="cf-page"><p className="cf-error">{error}</p>{back}</div>;
  if (!data) return <div className="cf-page"><p className="cf-muted">Loading…</p></div>;

  const { final, invigilators, sittings } = data;
  const approved = invigilators.filter(i => i.status === 'approved');
  const booked = sittings.find(s => s.status === 'booked');
  const live = sittings.find(s => ['in_progress', 'submitted', 'locked', 'flagged'].includes(s.status));

  let body;
  if (final.state === 'passed') {
    body = <p className="cf-pass">You passed the final exam ({final.bestPct}%).</p>;
  } else if (final.state === 'locked') {
    body = (
      <p>{data.active
        ? 'Pass every unit test to unlock the invigilated final exam.'
        : 'Your access to this course has ended. Contact support@fullsteamahead.ca.'}</p>
    );
  } else if (final.state === 'payment_required') {
    body = (
      <>
        <p>You have used your included final exam attempt. A rewrite can be booked once it is paid for.</p>
        <button type="button" className="cf-btn" onClick={pay} disabled={busy}>Pay for a rewrite</button>
      </>
    );
  } else if (final.state === 'waiting') {
    body = <p>You can book your rewrite from {longDate(albertaDateOf(final.eligibleFrom))}.</p>;
  } else if (final.state === 'pending' && booked) {
    body = <Sitting sitting={booked} courseCode={courseCode} onCancel={cancel} busy={busy} />;
  } else if (final.state === 'pending' && live?.status === 'in_progress') {
    body = <Link className="cf-btn cf-start" to={`/course/${courseCode}/final/exam`}>Resume final</Link>;
  } else if (final.state === 'pending' && live?.status === 'locked') {
    body = <p>Too many wrong release codes were entered. Your instructor has been told and will send your invigilator a new code.</p>;
  } else if (final.state === 'pending') {
    body = <p>Waiting for your invigilator's report.</p>;
  } else {
    body = (
      <>
        <h3 className="cf-h3">Your invigilators</h3>
        <Invigilators list={invigilators} />
        {approved.length > 0 && <BookForm approved={approved} onSubmit={book} busy={busy} />}
        <NominateForm onSubmit={nominate} busy={busy} />
      </>
    );
  }

  return (
    <div className="cf-page">
      <header className="cf-header">
        <h1 className="cf-title">{COURSE_NAMES[courseCode] || courseCode}: final exam</h1>
        {back}
      </header>
      {params.get('rewrite') === 'success' && (
        <p className="cf-banner">Payment received. Your rewrite is ready to book once the waiting period ends.</p>
      )}
      {notice && <p className="cf-error" role="alert">{notice}</p>}
      <section className="cf-card">{body}</section>
    </div>
  );
}
