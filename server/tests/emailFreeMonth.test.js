// Free-month "on" email: the don't-cancel line (Ruling 17). Pure message builder, no mail sent.
jest.mock('fsa-common', () => ({ email: { sendEmail: jest.fn() } }));
const { email: common } = require('fsa-common');
const { freeMonthOnMessage, sendFreeMonthOn } = require('../src/services/email');

const user = { email: 'x@example.com', first_name: 'Sam' };
const START = '2026-12-24T23:34:00Z';
const END = '2027-01-24T23:34:00Z';
const LINE = "One thing: don't cancel your subscription before December 24, 2026, or the free month won't happen. "
  + 'If you want to stop after it, you can cancel any time after December 24, 2026.';

describe('freeMonthOnMessage', () => {
  it.each(['renewal_coupon', 'extend_cancel_at'])('%s: tells them not to cancel before the start', method => {
    const msg = freeMonthOnMessage(user, '2B1', START, END, method);
    expect(msg.text).toContain(LINE);
    expect(msg.text).toContain('It runs from December 24, 2026 to January 24, 2027');
    expect(msg.html).toContain("don&#39;t cancel your subscription before December 24, 2026");
    expect(msg.text).not.toMatch(/—|scorecard|grant|banked|SMS/);
  });

  it('comp_subscription: no cancel line (it ends itself)', () => {
    const msg = freeMonthOnMessage(user, '2B1', START, END, 'comp_subscription');
    expect(msg.text).not.toMatch(/cancel/);
  });

  it('sendFreeMonthOn passes the method through', async () => {
    await sendFreeMonthOn(user, '2B1', START, END, 'renewal_coupon');
    expect(common.sendEmail.mock.calls[0][0].text).toContain(LINE);
  });
});
