import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { track } from '../utils/usage';

// Free month on Home (free-month policy). Shows only while a student has one to
// use, is waiting on it being switched on, or has it running. Everything else
// (no free month, still with Russ, used, expired, declined, forfeited) renders
// nothing. A failed read never breaks Home.

// "2027-01-25" or a full ISO timestamp -> "Jan 25"
function shortDate(iso) {
  if (!iso) return '';
  const d = new Date(`${String(iso).slice(0, 10)}T12:00:00Z`);
  return d.toLocaleDateString('en-CA', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

const MESSAGES = {
  covered: "You're already covered through your exam, so there's nothing to switch on. Your free month stays saved for later.",
  too_far: "I can switch it on once your exam is within six weeks. Come back then.",
  past: 'That exam date has passed. Update your goal with your new date.',
  expired: 'This free month has expired.',
  none: "I can't find a free month on your account. Email support@fullsteamahead.ca and I'll take a look.",
  try_later: "Couldn't reach billing just now. Try again in a few minutes.",
  other: "Something went wrong. Try again in a few minutes, or email support@fullsteamahead.ca.",
};
const NEEDS_DATE = new Set(['not_opted_in', 'no_exact_date', 'paper_mismatch']);

export default function FreeMonthCard() {
  const [grant, setGrant] = useState(null);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState(null);

  useEffect(() => {
    let live = true;
    fetch('/api/platform/free-month', { credentials: 'include' })
      .then(res => (res.ok ? res.json() : null))
      .then(d => { if (live && d?.grant) setGrant(d.grant); })
      .catch(() => {});
    return () => { live = false; };
  }, []);

  if (!grant || !['banked', 'activation_requested', 'active'].includes(grant.status)) return null;
  const { paper } = grant;

  async function activate() {
    setBusy(true);
    setCode(null);
    try {
      const res = await fetch('/api/platform/free-month/activate', {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      const d = await res.json().catch(() => ({}));
      if (res.ok) {
        track('feature_use', { action: 'free_month_activate' });
        setGrant(g => ({ ...g, status: d.status || 'activation_requested' }));
      } else {
        setCode(d.code || 'other');
      }
    } catch {
      setCode('try_later');
    } finally {
      setBusy(false);
    }
  }

  let body;
  if (grant.status === 'activation_requested') {
    body = <p>Switching on within a day. I'll email you as soon as it's on.</p>;
  } else if (grant.status === 'active') {
    body = (
      <p>Your free month is on for {paper}.
        {grant.periodEnd ? <> You're covered through {shortDate(grant.periodEnd)}.</> : null}
        {grant.examDate ? <> Your exam is {shortDate(grant.examDate)}.</> : null}
      </p>
    );
  } else {
    let message = null;
    if (code && NEEDS_DATE.has(code)) {
      message = (
        <>To switch it on I need your exact {paper} exam date.{' '}
          <Link className="hm-link" to="/goals">Set your {paper} exam date</Link></>
      );
    } else if (code === 'class_changed') {
      message = `Your free month is for ${paper}. Email support@fullsteamahead.ca and I'll sort it out.`;
    } else if (code) {
      message = MESSAGES[code] || MESSAGES.other;
    }
    body = (
      <>
        <p>You have a free month for {paper}. When your exam is within six weeks, tap below and I'll switch it on.
          {grant.expiresAt ? <> Use it by {shortDate(grant.expiresAt)}.</> : null}</p>
        {message && <p className="hm-error" role="alert">{message}</p>}
        <div className="hm-actions">
          <button type="button" className="hm-btn hm-btn--small" disabled={busy} onClick={activate}>Activate my free month</button>
        </div>
      </>
    );
  }

  return (
    <section className="hm-card cc-card">
      <h2 className="hm-card-title">Your free month</h2>
      {body}
    </section>
  );
}
