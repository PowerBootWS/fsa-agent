// Free-month policy (2026-11-30): applyGrant, the Stripe change Russ's Apply tap runs.
// Stripe is ALWAYS a hand-rolled mock here: no network, no keys.
const { pool } = require('./testPool');
const { deleteFixtureUsersByEmailLike } = require('./fixtureCleanup');
const { applyGrant } = require('../src/services/freeMonthApply');

const FIXTURE = 'fma-%@example.com';
const ts = iso => Math.floor(Date.parse(iso) / 1000);

// Ian's precedent: period Oct 24 -> Nov 24 23:34 UTC, set to cancel at Nov 24.
const PS = ts('2026-10-24T23:34:00Z');
const PE = ts('2026-11-24T23:34:00Z');
const ANCHOR = ts('2026-08-24T23:34:00Z');
const PRODUCT = 'prod_second';
const PRICE = 'price_second_monthly';

function liveSub(id, extra = {}) {
  return {
    id, customer: 'cus_fma', status: 'active', cancel_at: null, cancel_at_period_end: false,
    billing_cycle_anchor: ANCHOR,
    items: { data: [{ current_period_start: PS, current_period_end: PE,
      price: { id: PRICE, product: PRODUCT, recurring: { interval: 'month', interval_count: 1 } } }] },
    ...extra,
  };
}

function mockStripe(sub, { created } = {}) {
  const calls = [];
  const stripe = {
    calls,
    coupons: { create: jest.fn(async (...a) => { calls.push(['coupons.create', ...a]); return { id: 'coup_1' }; }) },
    subscriptions: {
      retrieve: jest.fn(async (...a) => {
        calls.push(['subscriptions.retrieve', ...a]);
        if (created && a[0] === created.id) return created;
        return sub;
      }),
      update: jest.fn(async (...a) => { calls.push(['subscriptions.update', ...a]); return { ...sub }; }),
      create: jest.fn(async (...a) => { calls.push(['subscriptions.create', ...a]); return created; }),
    },
  };
  return stripe;
}

async function makeStudent(tag, { stripeId = `sub_${tag}`, status = 'active' } = {}) {
  const email = `fma-${tag}@example.com`;
  const { rows: [u] } = await pool.query(
    `INSERT INTO platform_users (email, first_name, last_name) VALUES ($1, 'Pat', 'Month') RETURNING id, email`, [email]);
  await pool.query(
    `INSERT INTO subscriptions (user_id, class_code, status, active_paper, activated_at, stripe_subscription_id)
     VALUES ($1, 'second', $2, '2B1', '2026-06-01T18:00:00Z', $3)`, [u.id, status, stripeId]);
  const { rows: [g] } = await pool.query(
    `INSERT INTO free_month_grants (user_id, class_code, paper, status, approved_at, expires_at, exam_date)
     VALUES ($1, 'second', '2B1', 'activation_requested', now(), now() + interval '12 months', '2026-12-20')
     RETURNING *`, [u.id]);
  return { user: u, grant: g, stripeId };
}

const grantNow = async id => (await pool.query(`SELECT * FROM free_month_grants WHERE id = $1`, [id])).rows[0];
const noTrialEnd = stripe => expect(JSON.stringify(stripe.calls)).not.toMatch(/trial_end/);
const noProvision = jest.fn(async () => { throw new Error('provision should not be called'); });

async function cleanup() {
  await deleteFixtureUsersByEmailLike(pool, FIXTURE);
}
beforeAll(cleanup);
afterEach(cleanup);
afterAll(async () => { await pool.end(); });

test('renewing sub gets a once coupon scoped to the product', async () => {
  const { grant, stripeId } = await makeStudent('renew');
  const stripe = mockStripe(liveSub(stripeId));
  const r = await applyGrant(pool, grant.id, { stripe, provision: noProvision });

  expect(r.ok).toBe(true);
  expect(r.method).toBe('renewal_coupon');
  expect(r.text).toBe('Done. Next renewal (Nov 24) is free.');
  expect(stripe.coupons.create).toHaveBeenCalledTimes(1);
  expect(stripe.coupons.create.mock.calls[0][0]).toEqual(expect.objectContaining(
    { percent_off: 100, duration: 'once', max_redemptions: 1, applies_to: { products: [PRODUCT] } }));
  expect(stripe.coupons.create.mock.calls[0][0].name).toBe(`Free month 2B1 grant ${grant.id}`);
  expect(stripe.coupons.create.mock.calls[0][1]).toEqual({ idempotencyKey: `free-month-${grant.id}-coupon` });
  expect(stripe.subscriptions.update).toHaveBeenCalledWith(
    stripeId, { discounts: [{ coupon: 'coup_1' }], proration_behavior: 'none' },
    { idempotencyKey: `free-month-${grant.id}-update-1` });
  noTrialEnd(stripe);

  const g = await grantNow(grant.id);
  expect(g.status).toBe('active');
  expect(g.stripe_method).toBe('renewal_coupon');
  expect(g.stripe_refs).toEqual(expect.objectContaining({ coupon: 'coup_1', subscription: stripeId }));
  // The free period is the next one: Nov 24 -> Dec 24.
  expect(new Date(g.period_start).toISOString()).toBe('2026-11-24T23:34:00.000Z');
  expect(new Date(g.period_end).toISOString()).toBe('2026-12-24T23:34:00.000Z');
});

test('cancel_at sub gets coupon and cancel_at moved one period', async () => {
  const { grant, stripeId } = await makeStudent('cancelat');
  const stripe = mockStripe(liveSub(stripeId, { cancel_at: PE }));
  const r = await applyGrant(pool, grant.id, { stripe, provision: noProvision });

  expect(r).toEqual({ ok: true, method: 'extend_cancel_at', text: 'Done. Access extended to Dec 24, no charge.' });
  // One billing period later, as Ian was done by hand (Nov 24 23:34 -> Dec 24 23:34).
  // Not PE + (PE - PS): that is Dec 25 here, a day into the following period,
  // which Stripe would bill as a proration after the once coupon was used.
  const target = ts('2026-12-24T23:34:00Z');
  expect(stripe.subscriptions.update).toHaveBeenCalledWith(
    stripeId, { discounts: [{ coupon: 'coup_1' }], cancel_at: target, proration_behavior: 'none' },
    { idempotencyKey: `free-month-${grant.id}-update-1` });
  noTrialEnd(stripe);
  const g = await grantNow(grant.id);
  expect(g.status).toBe('active');
  expect(g.stripe_method).toBe('extend_cancel_at');
  expect(g.stripe_refs.cancel_at).toBe(target);
  expect(new Date(g.period_end).toISOString()).toBe('2026-12-24T23:34:00.000Z');
});

test('cancel_at_period_end sub: cancel_at set one period past the period end, flag cleared', async () => {
  const { grant, stripeId } = await makeStudent('cape');
  const stripe = mockStripe(liveSub(stripeId, { cancel_at_period_end: true }));
  const r = await applyGrant(pool, grant.id, { stripe, provision: noProvision });

  expect(r.method).toBe('extend_cancel_at');
  expect(stripe.subscriptions.update).toHaveBeenCalledWith(
    stripeId, { discounts: [{ coupon: 'coup_1' }], cancel_at: ts('2026-12-24T23:34:00Z'),
      cancel_at_period_end: false, proration_behavior: 'none' },
    { idempotencyKey: `free-month-${grant.id}-update-1` });
  noTrialEnd(stripe);
});

test('ended sub gets a comp subscription', async () => {
  const { user, grant, stripeId } = await makeStudent('ended', { status: 'inactive' });
  const NS = ts('2026-12-01T18:00:00Z');
  const NE = ts('2027-01-01T18:00:00Z');
  const created = { id: 'sub_comp_fma', customer: 'cus_fma', status: 'active', cancel_at_period_end: true,
    items: { data: [{ current_period_start: NS, current_period_end: NE, price: { id: PRICE, product: PRODUCT } }] } };
  const stripe = mockStripe(liveSub(stripeId, { status: 'canceled' }), { created });
  // Stands in for provision-user: inserts the new row with active_paper null, as the real route does.
  const provision = jest.fn(async body => {
    await pool.query(
      `INSERT INTO subscriptions (user_id, class_code, status, active_paper, stripe_subscription_id, cancel_at)
       VALUES ($1, $2, 'active', NULL, $3, to_timestamp($4))`,
      [user.id, body.class_code, body.stripe_subscription_id, body.cancel_at]);
  });

  const r = await applyGrant(pool, grant.id, { stripe, provision });
  expect(r).toEqual({ ok: true, method: 'comp_subscription', text: 'Done. Restarted access to Jan 1, no charge.' });
  expect(stripe.subscriptions.create).toHaveBeenCalledWith(
    expect.objectContaining({ customer: 'cus_fma', items: [{ price: PRICE }], discounts: [{ coupon: 'coup_1' }],
      cancel_at_period_end: true }),
    { idempotencyKey: `free-month-${grant.id}-create` });
  expect(stripe.subscriptions.update).not.toHaveBeenCalled();
  expect(provision).toHaveBeenCalledWith(expect.objectContaining({
    email: user.email, first_name: 'Pat', last_name: 'Month', class_code: 'second',
    stripe_subscription_id: 'sub_comp_fma', cancel_at: NE }));
  noTrialEnd(stripe);

  const { rows: [row] } = await pool.query(
    `SELECT active_paper FROM subscriptions WHERE stripe_subscription_id = 'sub_comp_fma'`);
  expect(row.active_paper).toBe('2B1');
  const g = await grantNow(grant.id);
  expect(g.status).toBe('active');
  expect(g.stripe_refs).toEqual(expect.objectContaining(
    { coupon: 'coup_1', subscription: 'sub_comp_fma', previous_subscription: stripeId }));
});

test('apply is idempotent', async () => {
  const { grant, stripeId } = await makeStudent('idem');
  const first = mockStripe(liveSub(stripeId));
  expect((await applyGrant(pool, grant.id, { stripe: first, provision: noProvision })).ok).toBe(true);

  const second = mockStripe(liveSub(stripeId));
  const r = await applyGrant(pool, grant.id, { stripe: second, provision: noProvision });
  expect(r.ok).toBe(true);
  expect(second.calls).toEqual([]);
  expect(first.coupons.create).toHaveBeenCalledTimes(1);
});

test('concurrent double tap makes one coupon and one Stripe update', async () => {
  const { grant, stripeId } = await makeStudent('double');
  const stripe = mockStripe(liveSub(stripeId));
  const [a, b] = await Promise.all([
    applyGrant(pool, grant.id, { stripe, provision: noProvision }),
    applyGrant(pool, grant.id, { stripe, provision: noProvision }),
  ]);
  expect([a.ok, b.ok]).toContain(true);
  expect(stripe.coupons.create).toHaveBeenCalledTimes(1);
  expect(stripe.subscriptions.update).toHaveBeenCalledTimes(1);
  expect((await grantNow(grant.id)).status).toBe('active');
});

test('partial failure leaves grant retryable', async () => {
  const { grant, stripeId } = await makeStudent('partial');
  const stripe = mockStripe(liveSub(stripeId, { cancel_at: PE }));
  stripe.subscriptions.update.mockImplementationOnce(async () => { throw new Error('rate limited'); });

  const r = await applyGrant(pool, grant.id, { stripe, provision: noProvision });
  expect(r).toEqual({ ok: false, text: 'Stripe said: rate limited. Nothing charged; tap Apply to retry.' });
  let g = await grantNow(grant.id);
  expect(g.status).toBe('activation_requested');
  expect(g.stripe_refs.coupon).toBe('coup_1');
  const target = g.stripe_refs.cancel_at;

  const retry = mockStripe(liveSub(stripeId, { cancel_at: PE }));
  const r2 = await applyGrant(pool, grant.id, { stripe: retry, provision: noProvision });
  expect(r2.ok).toBe(true);
  expect(retry.coupons.create).toHaveBeenCalledTimes(0);
  expect(retry.subscriptions.update.mock.calls[0][1].discounts).toEqual([{ coupon: 'coup_1' }]);
  expect(retry.subscriptions.update.mock.calls[0][1].cancel_at).toBe(target);
  // A fresh key per update attempt: Stripe replays a saved 5xx on a reused key for 24h.
  expect(stripe.subscriptions.update.mock.calls[0][2]).toEqual({ idempotencyKey: `free-month-${grant.id}-update-1` });
  expect(retry.subscriptions.update.mock.calls[0][2]).toEqual({ idempotencyKey: `free-month-${grant.id}-update-2` });
  g = await grantNow(grant.id);
  expect(g.status).toBe('active');
});

test('retry after an update that landed does not push cancel_at a second period', async () => {
  const { grant, stripeId } = await makeStudent('landed');
  const stripe = mockStripe(liveSub(stripeId, { cancel_at: PE }));
  // Stripe applied the change, then the response was lost.
  stripe.subscriptions.update.mockImplementationOnce(async () => { throw new Error('socket hang up'); });
  await applyGrant(pool, grant.id, { stripe, provision: noProvision });
  const target = (await grantNow(grant.id)).stripe_refs.cancel_at;

  // Our coupon is on the sub now too: that is not someone else's discount.
  const retry = mockStripe(liveSub(stripeId, { cancel_at: target, discounts: [{ coupon: { id: 'coup_1' } }] }));
  const r = await applyGrant(pool, grant.id, { stripe: retry, provision: noProvision });
  expect(r.ok).toBe(true);
  expect(retry.subscriptions.update.mock.calls[0][1].cancel_at).toBe(target);
});

test('comp subscription on an archived price says apply by hand, not retry', async () => {
  const { grant, stripeId } = await makeStudent('deadprice', { status: 'inactive' });
  const stripe = mockStripe(liveSub(stripeId, { status: 'canceled' }));
  stripe.subscriptions.create.mockImplementationOnce(async () => {
    throw Object.assign(new Error(`The price specified is inactive. This field only accepts active prices.`),
      { code: 'resource_missing' });
  });
  const r = await applyGrant(pool, grant.id, { stripe, provision: noProvision });
  expect(r.ok).toBe(false);
  expect(r.text).toMatch(/archived or gone/);
  expect(r.text).toMatch(/apply by hand\.$/);
  expect(r.text).not.toMatch(/retry/);
  expect((await grantNow(grant.id)).status).toBe('activation_requested');

  // A message-only error (no code) is recognised too; a transient one still says retry.
  const { grant: g2, stripeId: s2 } = await makeStudent('deadprice2', { status: 'inactive' });
  const st2 = mockStripe(liveSub(s2, { status: 'canceled' }));
  st2.subscriptions.create.mockImplementationOnce(async () => { throw new Error('This price is archived'); });
  expect((await applyGrant(pool, g2.id, { stripe: st2, provision: noProvision })).text).toMatch(/apply by hand\.$/);
  st2.subscriptions.create.mockImplementationOnce(async () => { throw new Error('rate limited'); });
  expect((await applyGrant(pool, g2.id, { stripe: st2, provision: noProvision })).text)
    .toBe('Stripe said: rate limited. Nothing charged; tap Apply to retry.');
});

test('comp subscription retry after provision failure reuses the new sub', async () => {
  const { user, grant, stripeId } = await makeStudent('compretry', { status: 'inactive' });
  const created = { id: 'sub_comp_fma2', customer: 'cus_fma', status: 'active',
    items: { data: [{ current_period_start: PS, current_period_end: PE, price: { id: PRICE, product: PRODUCT } }] } };
  const stripe = mockStripe(liveSub(stripeId, { status: 'canceled' }), { created });
  const failing = jest.fn(async () => { throw new Error('provision-user failed (500)'); });
  const r = await applyGrant(pool, grant.id, { stripe, provision: failing });
  expect(r.ok).toBe(false);
  expect(r.text).not.toMatch(/^Stripe said/);
  expect((await grantNow(grant.id)).stripe_refs.subscription).toBe('sub_comp_fma2');

  const retry = mockStripe(liveSub(stripeId, { status: 'canceled' }), { created });
  const provision = jest.fn(async body => {
    await pool.query(
      `INSERT INTO subscriptions (user_id, class_code, status, stripe_subscription_id) VALUES ($1, $2, 'active', $3)`,
      [user.id, body.class_code, body.stripe_subscription_id]);
  });
  const r2 = await applyGrant(pool, grant.id, { stripe: retry, provision });
  expect(r2.ok).toBe(true);
  expect(retry.subscriptions.create).not.toHaveBeenCalled();
  expect(retry.coupons.create).not.toHaveBeenCalled();
});

test('no Stripe subscription on file', async () => {
  const { grant } = await makeStudent('nosub', { stripeId: null });
  const stripe = mockStripe(liveSub('x'));
  const r = await applyGrant(pool, grant.id, { stripe, provision: noProvision });
  expect(r).toEqual({ ok: false, text: 'No Stripe subscription on file for 2nd Class; apply by hand.' });
  expect(stripe.calls).toEqual([]);
});

test('annual subscription is refused, nothing changed in Stripe', async () => {
  const { grant, stripeId } = await makeStudent('annual');
  const sub = liveSub(stripeId);
  sub.items.data[0].price.recurring = { interval: 'year', interval_count: 1 };
  const stripe = mockStripe(sub);
  const r = await applyGrant(pool, grant.id, { stripe, provision: noProvision });
  expect(r.ok).toBe(false);
  expect(r.text).toMatch(/apply by hand/);
  expect(stripe.coupons.create).not.toHaveBeenCalled();
  expect(stripe.subscriptions.update).not.toHaveBeenCalled();
  expect((await grantNow(grant.id)).status).toBe('activation_requested');
});

test('legacy period fields on the subscription are read too', async () => {
  const { grant, stripeId } = await makeStudent('legacy');
  const sub = liveSub(stripeId, { current_period_start: PS, current_period_end: PE });
  delete sub.items.data[0].current_period_start;
  delete sub.items.data[0].current_period_end;
  const r = await applyGrant(pool, grant.id, { stripe: mockStripe(sub), provision: noProvision });
  expect(r.text).toBe('Done. Next renewal (Nov 24) is free.');
});

test('a grant not waiting on Apply is not applied', async () => {
  const { grant, stripeId } = await makeStudent('banked');
  await pool.query(`UPDATE free_month_grants SET status = 'banked' WHERE id = $1`, [grant.id]);
  const stripe = mockStripe(liveSub(stripeId));
  const r = await applyGrant(pool, grant.id, { stripe, provision: noProvision });
  expect(r.ok).toBe(false);
  expect(stripe.calls).toEqual([]);
});

test('comp retry after provision-user created the row then failed finishes the comp, never re-chooses', async () => {
  const { user, grant, stripeId } = await makeStudent('comprow', { status: 'inactive' });
  const NS = ts('2026-12-01T18:00:00Z');
  const NE = ts('2027-01-01T18:00:00Z');
  // The comp sub looks exactly like a "set to cancel" sub: re-choosing from it would extend it.
  const created = { id: 'sub_comp_fma3', customer: 'cus_fma', status: 'active', cancel_at_period_end: true,
    cancel_at: null, billing_cycle_anchor: NS,
    items: { data: [{ current_period_start: NS, current_period_end: NE,
      price: { id: PRICE, product: PRODUCT, recurring: { interval: 'month', interval_count: 1 } } }] } };
  const stripe = mockStripe(liveSub(stripeId, { status: 'canceled' }), { created });
  // provision-user inserted the row, then the magic-link send threw (500 after the row exists).
  const halfDone = jest.fn(async body => {
    await pool.query(
      `INSERT INTO subscriptions (user_id, class_code, status, activated_at, stripe_subscription_id)
       VALUES ($1, $2, 'active', now(), $3)`, [user.id, body.class_code, body.stripe_subscription_id]);
    throw new Error('provision-user failed (500)');
  });
  expect((await applyGrant(pool, grant.id, { stripe, provision: halfDone })).ok).toBe(false);

  const retry = mockStripe(liveSub(stripeId, { status: 'canceled' }), { created });
  const provision = jest.fn(async () => {}); // re-delivery: row already there
  const r = await applyGrant(pool, grant.id, { stripe: retry, provision });
  expect(r).toEqual({ ok: true, method: 'comp_subscription', text: 'Done. Restarted access to Jan 1, no charge.' });
  expect(retry.coupons.create).not.toHaveBeenCalled();
  expect(retry.subscriptions.create).not.toHaveBeenCalled();
  expect(retry.subscriptions.update).not.toHaveBeenCalled();
  expect(provision).toHaveBeenCalledWith(expect.objectContaining({ stripe_subscription_id: 'sub_comp_fma3' }));
  const { rows: [row] } = await pool.query(
    `SELECT active_paper FROM subscriptions WHERE stripe_subscription_id = 'sub_comp_fma3'`);
  expect(row.active_paper).toBe('2B1');
  const g = await grantNow(grant.id);
  expect(g.status).toBe('active');
  expect(g.stripe_method).toBe('comp_subscription');
});

test('a sub that already has someone else\'s discount is refused, no Stripe writes', async () => {
  const { grant, stripeId } = await makeStudent('promo');
  const stripe = mockStripe(liveSub(stripeId, { discounts: [{ coupon: { id: 'PROMO20' } }] }));
  const r = await applyGrant(pool, grant.id, { stripe, provision: noProvision });
  expect(r.ok).toBe(false);
  expect(r.text).toMatch(/already has a discount.*Apply by hand/);
  expect(stripe.coupons.create).not.toHaveBeenCalled();
  expect(stripe.subscriptions.update).not.toHaveBeenCalled();
  expect((await grantNow(grant.id)).status).toBe('activation_requested');
});

test.each([
  ['five days before the period end', PE - 5 * 86400],
  ['ten minutes after the period end', PE + 600],
])('cancel_at %s is refused, no Stripe writes', async (_, cancelAt) => {
  const { grant, stripeId } = await makeStudent(`mid${cancelAt}`);
  const stripe = mockStripe(liveSub(stripeId, { cancel_at: cancelAt }));
  const r = await applyGrant(pool, grant.id, { stripe, provision: noProvision });
  expect(r.ok).toBe(false);
  expect(r.text).toMatch(/not at its period end.*Apply by hand/);
  expect(stripe.coupons.create).not.toHaveBeenCalled();
  expect(stripe.subscriptions.update).not.toHaveBeenCalled();
});

test('cancel_at within a minute of the period end is treated as the period end', async () => {
  const { grant, stripeId } = await makeStudent('nearend');
  const stripe = mockStripe(liveSub(stripeId, { cancel_at: PE + 30 }));
  const r = await applyGrant(pool, grant.id, { stripe, provision: noProvision });
  expect(r.method).toBe('extend_cancel_at');
});

test.each([['renewing', {}], ['set to cancel', { cancel_at: PE }]])(
  '%s sub whose period now covers the exam goes back to banked, no Stripe writes', async (_, extra) => {
    const { grant, stripeId } = await makeStudent(`covered${Object.keys(extra).length}`);
    await pool.query(`UPDATE free_month_grants SET exam_date = '2026-11-24', activation_requested_at = now()
                       WHERE id = $1`, [grant.id]);
    const stripe = mockStripe(liveSub(stripeId, extra));
    const r = await applyGrant(pool, grant.id, { stripe, provision: noProvision });
    expect(r).toEqual({ ok: false, text: 'Already covered through the exam (period ends Nov 24); left banked.' });
    expect(stripe.coupons.create).not.toHaveBeenCalled();
    expect(stripe.subscriptions.update).not.toHaveBeenCalled();
    const g = await grantNow(grant.id);
    expect(g.status).toBe('banked');
    expect(g.activation_requested_at).toBeNull();
  });
