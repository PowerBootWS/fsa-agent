// Free-month policy: Apply. Runs when Russ taps Apply on an activation card and
// makes the Stripe change exactly as it was done by hand (wiki/log.md):
//
//   live sub renewing                      -> renewal_coupon     (Courtney, 2026-11-30)
//   live sub set to cancel (cancel_at or   -> extend_cancel_at   (Ian, 2026-11-17)
//     cancel_at_period_end)
//   live sub ended                         -> comp_subscription  (Katelyn, 2026-11-25)
//
// Every method uses a single-use, product-scoped, 100%-off `duration: once` coupon.
// NEVER trial_end: on a sub that already has canceled_at it makes the sub
// `trialing`, which the listener's trial-cancellation rule deactivates at once.
//
// Idempotency (a double tap or a Telegram retry must make one coupon, one change):
//   * only an `activation_requested` grant is applied; `active`/`used` return ok, no calls;
//   * a per-grant advisory lock serialises concurrent taps;
//   * every id or target is saved to stripe_refs BEFORE the Stripe call that uses it,
//     and a retry reuses it (coupon id, the cancel_at target, the comp sub id);
//   * Stripe idempotency keys free-month-<id>-coupon / -sub cover a lost response.
// The method is chosen from the LIVE Stripe subscription, never from our DB:
// portal cancels only set subscriptions.cancel_scheduled_at (migration 032).

const { TZ } = require('./coaching');
const { markApplied } = require('./freeMonth');

const LOCK_NS = 41041; // advisory-lock namespace for free-month apply (migration 041)
const ENDED = ['canceled', 'incomplete_expired'];
const CLASS_LABEL = { second: '2nd Class', third: '3rd Class' };

function defaultStripe() {
  return require('stripe')(process.env.STRIPE_SECRET_KEY);
}

async function defaultProvision(body) {
  const res = await fetch(`http://127.0.0.1:${process.env.PORT || 3000}/api/platform/provision-user`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-internal-secret': process.env.INTERNAL_SECRET || '' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`provision-user failed (${res.status})${text ? `: ${text}` : ''}`);
  }
}

// Period fields moved from the subscription to its items in newer Stripe API
// versions; read both (same as fsa-webhook-listener subscriptionPeriodEnd).
function period(sub) {
  const item = (sub.items && sub.items.data && sub.items.data[0]) || {};
  return {
    start: item.current_period_start || sub.current_period_start || null,
    end: item.current_period_end || sub.current_period_end || null,
  };
}

// One monthly billing period after `t` (unix seconds), the way Stripe advances a
// monthly sub: same time of day, the anchor's day of month, clamped to short
// months. Not t + (end - start): a 31-day period added after a 30-day month
// lands a day into the following period, which Stripe bills as a proration.
function nextBillingMonth(t, anchor) {
  const d = new Date(t * 1000);
  const anchorDay = new Date((anchor || t) * 1000).getUTCDate();
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1;
  const daysInMonth = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return Math.floor(Date.UTC(y, m, Math.min(anchorDay, daysInMonth),
    d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()) / 1000);
}

function shortDate(t) {
  return new Intl.DateTimeFormat('en-US', { timeZone: TZ, month: 'short', day: 'numeric' }).format(new Date(t * 1000));
}

const toDate = t => (t ? new Date(t * 1000) : null);
const idOf = x => (x && typeof x === 'object' ? x.id : x);

function chooseMethod(live) {
  if (ENDED.includes(live.status)) return 'comp_subscription';
  if (live.cancel_at || live.cancel_at_period_end === true) return 'extend_cancel_at';
  return 'renewal_coupon';
}

async function saveRefs(pool, grantId, patch) {
  await pool.query(
    `UPDATE free_month_grants SET stripe_refs = stripe_refs || $2::jsonb, updated_at = now()
      WHERE id = $1 AND status = 'activation_requested'`,
    [grantId, JSON.stringify(patch)]);
}

class StepError extends Error {
  constructor(text) { super(text); this.text = text; }
}

/**
 * Apply an activation_requested grant in Stripe and mark it active.
 * Returns { ok: true, method, text } | { ok: false, text }; `text` is the line
 * for Russ's Telegram card.
 */
async function applyGrant(pool, grantId, { stripe, provision = defaultProvision } = {}) {
  const client = await pool.connect();
  let locked = false;
  try {
    const { rows: [l] } = await client.query(`SELECT pg_try_advisory_lock($1, $2) AS ok`, [LOCK_NS, grantId]);
    locked = l.ok;
    if (!locked) return { ok: false, busy: true, text: 'Already being applied. Give it a few seconds.' };
    return await applyLocked(pool, grantId, { stripe, provision });
  } finally {
    if (locked) await client.query(`SELECT pg_advisory_unlock($1, $2)`, [LOCK_NS, grantId]).catch(() => {});
    client.release();
  }
}

async function applyLocked(pool, grantId, { stripe, provision }) {
  const { rows: [g] } = await pool.query(`SELECT * FROM free_month_grants WHERE id = $1`, [grantId]);
  if (!g) return { ok: false, text: 'No such free month.' };
  if (g.status === 'active' || g.status === 'used') {
    return { ok: true, method: g.stripe_method, already: true, text: 'Already applied. Nothing more to do.' };
  }
  if (g.status !== 'activation_requested') return { ok: false, text: `Nothing to apply: this month is ${g.status}.` };

  const label = CLASS_LABEL[g.class_code] || g.class_code;
  const { rows: [row] } = await pool.query(
    `SELECT * FROM subscriptions WHERE user_id = $1 AND class_code = $2 AND stripe_subscription_id IS NOT NULL
      ORDER BY activated_at DESC NULLS LAST, id DESC LIMIT 1`,
    [g.user_id, g.class_code]);
  if (!row) return { ok: false, text: `No Stripe subscription on file for ${label}; apply by hand.` };

  stripe = stripe || defaultStripe();
  const refs = g.stripe_refs || {};
  try {
    const live = await stripe.subscriptions.retrieve(row.stripe_subscription_id);
    const item = (live.items && live.items.data && live.items.data[0]) || {};
    const price = item.price || {};
    const recurring = price.recurring || {};
    if (recurring.interval !== 'month' || (recurring.interval_count || 1) !== 1) {
      return { ok: false, text: `${live.id} is not a monthly subscription; apply by hand.` };
    }
    const product = idOf(price.product);
    const { start, end } = period(live);
    if (!product || !start || !end) {
      return { ok: false, text: `Could not read the product or billing period on ${live.id}; apply by hand.` };
    }
    const method = chooseMethod(live);

    let coupon = refs.coupon;
    if (!coupon) {
      const c = await stripe.coupons.create({
        percent_off: 100, duration: 'once', max_redemptions: 1,
        applies_to: { products: [product] },
        name: `Free month ${g.paper} grant ${g.id}`,
      }, { idempotencyKey: `free-month-${g.id}-coupon` });
      coupon = c.id;
      await saveRefs(pool, g.id, { coupon });
    }
    const subKey = { idempotencyKey: `free-month-${g.id}-sub` };

    if (method === 'renewal_coupon') {
      await stripe.subscriptions.update(live.id, { discounts: [{ coupon }], proration_behavior: 'none' }, subKey);
      const free = nextBillingMonth(end, live.billing_cycle_anchor);
      await markApplied(pool, g.id, {
        method, refs: { subscription: live.id }, periodStart: toDate(end), periodEnd: toDate(free) });
      return { ok: true, method, text: `Done. Next renewal (${shortDate(end)}) is free.` };
    }

    if (method === 'extend_cancel_at') {
      const base = live.cancel_at || end;
      // Saved before the call: if Stripe applied it and the response was lost,
      // the retry sees the moved cancel_at and must not move it again.
      let target = refs.cancel_at;
      if (!target) {
        target = nextBillingMonth(base, live.billing_cycle_anchor);
        await saveRefs(pool, g.id, { cancel_at: target, cancel_from: base });
      }
      const params = { discounts: [{ coupon }], cancel_at: target };
      if (live.cancel_at_period_end === true) params.cancel_at_period_end = false;
      params.proration_behavior = 'none';
      await stripe.subscriptions.update(live.id, params, subKey);
      await markApplied(pool, g.id, {
        method, refs: { subscription: live.id },
        periodStart: toDate(refs.cancel_from || base), periodEnd: toDate(target) });
      return { ok: true, method, text: `Done. Access extended to ${shortDate(target)}, no charge.` };
    }

    // comp_subscription: the old sub has ended; a new one on the same price, free once, ending itself.
    let comp;
    if (refs.subscription && refs.subscription !== live.id) {
      comp = await stripe.subscriptions.retrieve(refs.subscription);
    } else {
      comp = await stripe.subscriptions.create({
        customer: idOf(live.customer),
        items: [{ price: price.id }],
        discounts: [{ coupon }],
        cancel_at_period_end: true,
        metadata: { free_month_grant: String(g.id) },
      }, subKey);
      await saveRefs(pool, g.id, { subscription: comp.id, previous_subscription: live.id });
    }
    const cp = period(comp);

    const { rows: [u] } = await pool.query(
      `SELECT email, first_name, last_name FROM platform_users WHERE id = $1`, [g.user_id]);
    try {
      await provision({
        email: u.email, first_name: u.first_name, last_name: u.last_name || '',
        class_code: g.class_code, stripe_subscription_id: comp.id, cancel_at: cp.end,
      });
    } catch (err) {
      throw new StepError(`Platform setup failed: ${err.message}. The free ${comp.id} is in Stripe, `
        + 'nothing charged; tap Apply to retry.');
    }
    const { rows: [newRow] } = await pool.query(
      `UPDATE subscriptions SET active_paper = $3 WHERE user_id = $1 AND stripe_subscription_id = $2 RETURNING id`,
      [g.user_id, comp.id, g.paper]);
    if (!newRow) {
      throw new StepError(`Stripe has the free ${comp.id}, but the platform did not create access for it `
        + '(an older row may still be active). Nothing charged; check by hand, then tap Apply.');
    }
    await markApplied(pool, g.id, {
      method, refs: { subscription: comp.id, previous_subscription: live.id },
      periodStart: toDate(cp.start), periodEnd: toDate(cp.end) });
    return { ok: true, method, text: `Done. Restarted access to ${shortDate(cp.end)}, no charge.` };
  } catch (err) {
    if (err instanceof StepError) return { ok: false, text: err.text };
    console.error(`free-month apply grant ${grantId}:`, err.message);
    return { ok: false, text: `Stripe said: ${err.message}. Nothing charged; tap Apply to retry.` };
  }
}

module.exports = { applyGrant, nextBillingMonth, chooseMethod };
