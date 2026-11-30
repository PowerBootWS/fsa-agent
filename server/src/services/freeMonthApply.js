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
//   * a comp sub already created resumes the comp path directly, never re-choosing a
//     method from the comp sub itself;
//   * create calls use fixed Stripe idempotency keys (free-month-<id>-coupon / -create)
//     so a lost response is replayed, never duplicated. Updates set absolute values, so
//     they use a fresh key per attempt (free-month-<id>-update-<n>, n persisted): Stripe
//     replays a saved 5xx for 24h on a reused key, which would make retry useless.
// The method is chosen from the LIVE Stripe subscription, never from our DB:
// portal cancels only set subscriptions.cancel_scheduled_at (migration 032).
//
// Refused with "apply by hand" (no Stripe writes): non-monthly price, a discount
// already on the sub (ours would replace it), a cancel_at that is not the period end.
// Refused and returned to `banked`: the current period already covers the exam.

const { TZ } = require('./coaching');
const { markApplied, localDate } = require('./freeMonth');

const LOCK_NS = 41041; // advisory-lock namespace for free-month apply (migration 041)
const ENDED = ['canceled', 'incomplete_expired'];
const CLASS_LABEL = { second: '2nd Class', third: '3rd Class' };
const PERIOD_END_SLACK = 60; // seconds: a cancel_at this close to the period end is "at period end"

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

// One monthly billing period after `t` (unix seconds, a period end), the way Stripe
// advances a monthly sub: same time of day, the anchor's day of month, clamped to
// short months. Not t + (end - start): a 31-day period added after a 30-day month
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

// Coupon ids of the discounts on a sub (expanded `discounts`, either API shape, or
// the legacy single `discount`). An entry we cannot read yields null.
function discountCoupons(live) {
  const list = Array.isArray(live.discounts) ? [...live.discounts] : [];
  if (live.discount) list.push(live.discount);
  return list.map(d => {
    if (!d || typeof d !== 'object') return null;
    return idOf(d.coupon) || idOf(d.source && d.source.coupon) || null;
  });
}

async function saveRefs(pool, grantId, patch) {
  await pool.query(
    `UPDATE free_month_grants SET stripe_refs = stripe_refs || $2::jsonb, updated_at = now()
      WHERE id = $1 AND status = 'activation_requested'`,
    [grantId, JSON.stringify(patch)]);
}

// Persist and return the next update attempt number (1, 2, ...).
async function nextUpdateAttempt(pool, grantId) {
  const { rows: [r] } = await pool.query(
    `UPDATE free_month_grants
        SET stripe_refs = stripe_refs || jsonb_build_object('update_attempts',
              COALESCE((stripe_refs->>'update_attempts')::int, 0) + 1),
            updated_at = now()
      WHERE id = $1 AND status = 'activation_requested'
      RETURNING (stripe_refs->>'update_attempts')::int AS n`, [grantId]);
  if (!r) throw new Error('grant is no longer waiting on Apply');
  return r.n;
}

class StepError extends Error {
  constructor(text) { super(text); this.text = text; }
}

// Stripe refuses a new subscription on an archived (inactive) or deleted price.
function deadPrice(err) {
  const msg = String((err && err.message) || '');
  const missing = !!err && (err.code === 'resource_missing' || (err.raw && err.raw.code === 'resource_missing'));
  return missing || (/\b(inactive|archived)\b/i.test(msg) && /price/i.test(msg));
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
  const { rows: [g] } = await pool.query(
    `SELECT *, to_char(exam_date, 'YYYY-MM-DD') AS exam_on FROM free_month_grants WHERE id = $1`, [grantId]);
  if (!g) return { ok: false, text: 'No such free month.' };
  if (g.status === 'active' || g.status === 'used') {
    return { ok: true, method: g.stripe_method, already: true, text: 'Already applied. Nothing more to do.' };
  }
  if (g.status !== 'activation_requested') return { ok: false, text: `Nothing to apply: this month is ${g.status}.` };

  const refs = g.stripe_refs || {};
  try {
    // A comp sub already exists from an earlier attempt: finish that, nothing else.
    if (refs.subscription && refs.previous_subscription) {
      stripe = stripe || defaultStripe();
      const comp = await stripe.subscriptions.retrieve(refs.subscription);
      return await finishComp(pool, g, comp, refs.previous_subscription, provision);
    }

    const label = CLASS_LABEL[g.class_code] || g.class_code;
    const { rows: [row] } = await pool.query(
      `SELECT * FROM subscriptions WHERE user_id = $1 AND class_code = $2 AND stripe_subscription_id IS NOT NULL
        ORDER BY activated_at DESC NULLS LAST, id DESC LIMIT 1`,
      [g.user_id, g.class_code]);
    if (!row) return { ok: false, text: `No Stripe subscription on file for ${label}; apply by hand.` };

    stripe = stripe || defaultStripe();
    const live = await stripe.subscriptions.retrieve(row.stripe_subscription_id, { expand: ['discounts'] });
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

    if (method !== 'comp_subscription') {
      // Our discounts param replaces whatever is on the sub: never wipe a student's promo.
      const others = discountCoupons(live).filter(c => !refs.coupon || c !== refs.coupon);
      if (others.length > 0) {
        return { ok: false, text: `${live.id} already has a discount; ours would replace it. Apply by hand.` };
      }
      // A hand-set cancel_at mid-period can't be moved "one period" cleanly. Our own
      // target from an earlier attempt that landed is fine.
      if (live.cancel_at && live.cancel_at !== refs.cancel_at
          && Math.abs(live.cancel_at - end) > PERIOD_END_SLACK) {
        return { ok: false, text: `${live.id} is set to end ${shortDate(live.cancel_at)}, not at its period end `
          + `(${shortDate(end)}). Apply by hand.` };
      }
      // The current (paid) period already runs through the exam: nothing to give yet.
      const periodEndLocal = localDate(end * 1000);
      if (g.exam_on && g.exam_on <= periodEndLocal) {
        if (refs.update_attempts) {
          return { ok: false, text: `The period now ends ${shortDate(end)}, past the exam, but an earlier `
            + `attempt may have reached Stripe. Check ${live.id} by hand.` };
        }
        // Clear the activation card markers too, so the next Activate sends Russ a fresh card.
        await pool.query(
          `UPDATE free_month_grants SET status = 'banked', activation_requested_at = NULL, exam_date = NULL,
                  reminders = reminders - 'activation_card_at' - 'activate_sent_at', updated_at = now()
            WHERE id = $1 AND status = 'activation_requested'`, [g.id]);
        return { ok: false, text: `Already covered through the exam (period ends ${shortDate(end)}); left banked.` };
      }
    }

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

    if (method === 'renewal_coupon') {
      const n = await nextUpdateAttempt(pool, g.id);
      await stripe.subscriptions.update(live.id, { discounts: [{ coupon }], proration_behavior: 'none' },
        { idempotencyKey: `free-month-${g.id}-update-${n}` });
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
      let from = refs.cancel_from;
      if (!target) {
        target = nextBillingMonth(base, live.billing_cycle_anchor);
        from = base;
        await saveRefs(pool, g.id, { cancel_at: target, cancel_from: base });
      }
      const params = { discounts: [{ coupon }], cancel_at: target };
      if (live.cancel_at_period_end === true) params.cancel_at_period_end = false;
      params.proration_behavior = 'none';
      const n = await nextUpdateAttempt(pool, g.id);
      await stripe.subscriptions.update(live.id, params, { idempotencyKey: `free-month-${g.id}-update-${n}` });
      await markApplied(pool, g.id, {
        method, refs: { subscription: live.id }, periodStart: toDate(from), periodEnd: toDate(target) });
      return { ok: true, method, text: `Done. Access extended to ${shortDate(target)}, no charge.` };
    }

    // comp_subscription: the old sub has ended; a new one on the same price, free once, ending itself.
    let comp;
    try {
      comp = await stripe.subscriptions.create({
        customer: idOf(live.customer),
        items: [{ price: price.id }],
        discounts: [{ coupon }],
        cancel_at_period_end: true,
        metadata: { free_month_grant: String(g.id) },
      }, { idempotencyKey: `free-month-${g.id}-create` });
    } catch (err) {
      // The old sub's price was archived or deleted since: retrying won't help.
      if (deadPrice(err)) {
        throw new StepError(`The price on ${live.id} (${price.id}) is archived or gone, so a new subscription `
          + `can't use it: ${err.message}. Nothing charged; apply by hand.`);
      }
      throw err;
    }
    await saveRefs(pool, g.id, { subscription: comp.id, previous_subscription: live.id });
    return await finishComp(pool, g, comp, live.id, provision);
  } catch (err) {
    if (err instanceof StepError) return { ok: false, text: err.text };
    console.error(`free-month apply grant ${grantId}:`, err.message);
    return { ok: false, text: `Stripe said: ${err.message}. Nothing charged; tap Apply to retry.` };
  }
}

// Provision the comp sub (provision-user is a no-op re-delivery for a sub id it
// already has), put the student on the grant's paper, mark the grant active.
async function finishComp(pool, g, comp, previousId, provision) {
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
    method: 'comp_subscription', refs: { subscription: comp.id, previous_subscription: previousId },
    periodStart: toDate(cp.start), periodEnd: toDate(cp.end) });
  return { ok: true, method: 'comp_subscription', text: `Done. Restarted access to ${shortDate(cp.end)}, no charge.` };
}

module.exports = { applyGrant, nextBillingMonth, chooseMethod };
