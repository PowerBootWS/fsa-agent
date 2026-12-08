// Platform transactional email. All sending goes through fsa-common, which is
// the single Gmail-API sender for every FSA project — there is no SMTP path
// anywhere. `FROM` picks the sending mailbox: change it to a russ@ address and
// the mail genuinely comes from Russ, no alias or Send-As grant involved.
const { email } = require('fsa-common');
const { OLIVIA_FROM, signText, signHtml } = require('./emailTemplate');

const FROM = process.env.EMAIL_FROM || 'Full Steam Ahead <support@fullsteamahead.ca>';
const BASE_URL = process.env.PLATFORM_BASE_URL || 'https://learn.fullsteamahead.ca';

// Customer-facing mail from support@ carries Olivia's sign-off and the company
// footer (emailTemplate.js). Operator mail (deactivation review, ops reports)
// goes to Russ and stays bare, from EMAIL_FROM.
function sendToCustomer(msg) {
  return email.sendEmail({ ...msg, from: OLIVIA_FROM, html: signHtml(msg.html), text: signText(msg.text) });
}

async function sendMagicLink(email_, firstName, token) {
  const link = `${BASE_URL}/setup?token=${token}`;
  await sendToCustomer({
    to: email_,
    subject: 'Set up your Full Steam Ahead account',
    html: `<p>Hi ${firstName || 'there'},</p><p>Welcome to Full Steam Ahead! Click the button below to set up your account password.</p><p><a href="${link}" style="background:#1d4ed8;color:#fff;padding:12px 24px;border-radius:6px;text-decoration:none;display:inline-block">Set Up My Account</a></p><p>This link expires in 48 hours.</p><p>If you didn't sign up, ignore this email.</p>`,
    text: `Hi ${firstName || 'there'},\n\nWelcome to Full Steam Ahead! Set up your account here:\n${link}\n\nThis link expires in 48 hours.`,
  });
}

async function sendPasswordReset(email_, firstName, token) {
  const link = `${BASE_URL}/reset-password?token=${token}`;
  await sendToCustomer({
    to: email_,
    subject: 'Reset your Full Steam Ahead password',
    html: `<p>Hi ${firstName || 'there'},</p><p>Click below to reset your password. This link expires in 1 hour.</p><p><a href="${link}" style="background:#1d4ed8;color:#fff;padding:12px 24px;border-radius:6px;text-decoration:none;display:inline-block">Reset Password</a></p><p>If you didn't request this, ignore this email.</p>`,
    text: `Hi ${firstName || 'there'},\n\nReset your password here:\n${link}\n\nThis link expires in 1 hour.`,
  });
}

async function sendPracticeExamCode(email_, firstName, code) {
  await sendToCustomer({
    to: email_,
    subject: `Your Full Steam Ahead verification code: ${code}`,
    html: `<p>Hi ${firstName},</p><p>Your verification code for your free practice exam is:</p><p style="font-size:32px;font-weight:700;letter-spacing:0.1em;color:#1d4ed8;">${code}</p><p>Enter this code to start your exam. This code expires in 10 minutes.</p><p>If you didn't request this, ignore this email.</p>`,
    text: `Hi ${firstName},\n\nYour verification code is: ${code}\n\nThis code expires in 10 minutes.`,
  });
}

// Notifies the operator that one or more customers are queued for deactivation and
// need manual confirmation before access is pulled. Used while the deactivation
// confirmation gate (DEACTIVATION_REQUIRES_CONFIRMATION) is enabled.
// `items`: array of { name, email, stripeSubscriptionId, reason }.
async function sendDeactivationReview(items) {
  const to = process.env.DEACTIVATION_REVIEW_EMAIL || 'sysadmin@powerboot.ca';
  const list = (Array.isArray(items) ? items : [items]).filter(Boolean);
  if (!list.length) return;

  const rows = list
    .map(
      (i) =>
        `<tr><td style="padding:4px 12px 4px 0">${i.name || '(no name)'}</td>` +
        `<td style="padding:4px 12px 4px 0">${i.email || ''}</td>` +
        `<td style="padding:4px 12px 4px 0">${i.stripeSubscriptionId || '—'}</td>` +
        `<td style="padding:4px 0">${i.reason || ''}</td></tr>`
    )
    .join('');
  const textRows = list
    .map((i) => `- ${i.name || '(no name)'} <${i.email || ''}> | sub ${i.stripeSubscriptionId || '—'} | ${i.reason || ''}`)
    .join('\n');

  const subject =
    list.length === 1
      ? `Confirm deactivation: ${list[0].email}`
      : `Confirm deactivation: ${list.length} customers pending`;

  await email.sendEmail({
    from: FROM,
    to,
    subject,
    html:
      `<p>The deactivation confirmation gate is on. The following ${list.length === 1 ? 'customer is' : 'customers are'} ` +
      `queued for deactivation but <strong>still have active access</strong> pending your confirmation:</p>` +
      `<table style="border-collapse:collapse"><thead><tr style="text-align:left">` +
      `<th style="padding:4px 12px 4px 0">Name</th><th style="padding:4px 12px 4px 0">Email</th>` +
      `<th style="padding:4px 12px 4px 0">Stripe sub</th><th style="padding:4px 0">Reason</th></tr></thead>` +
      `<tbody>${rows}</tbody></table>` +
      `<p>Reply to confirm, and the deactivation will be applied. No action keeps the customer active.</p>`,
    text:
      `The deactivation confirmation gate is on. Pending deactivations (still active until confirmed):\n\n` +
      `${textRows}\n\nReply to confirm. No action keeps the customer active.`,
  });
}

// Generic plain-text ops/report email (e.g. scheduled telemetry reports).
async function sendOpsEmail(to, subject, text) {
  await email.sendEmail({ from: FROM, to, subject, text });
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Sent when a student joins the affiliate program from the Home page. The
// first name is whatever the account holder typed at signup, so it is escaped.
async function sendAffiliateWelcome(email_, firstName, code) {
  const link = `https://fullsteamahead.ca/?am_id=${code}`;
  const dashboard = 'https://learn.fullsteamahead.ca/affiliate';
  const name = escapeHtml(firstName || 'there');
  await sendToCustomer({
    to: email_,
    subject: 'Your Full Steam Ahead referral link',
    html: `<p>Hi ${name},</p><p>You're in. Here's your referral link:</p><p><a href="${link}">${link}</a></p><p>Share it with anyone working toward their ticket. You earn 20% of every payment a person you refer makes, on 2nd Class, 3rd Class and 4th Class. For a monthly plan that is 20% of each month's payment while they stay subscribed. A prepaid year or a 4th Class paper pays 20% of the whole payment once.</p><p>Track your referrals and earnings anytime on the Referrals page in your Full Steam Ahead account: <a href="${dashboard}">${dashboard}</a></p>`,
    text: `Hi ${firstName || 'there'},\n\nYou're in. Here's your referral link:\n${link}\n\nShare it with anyone working toward their ticket. You earn 20% of every payment a person you refer makes, on 2nd Class, 3rd Class and 4th Class. For a monthly plan that is 20% of each month's payment while they stay subscribed. A prepaid year or a 4th Class paper pays 20% of the whole payment once.\n\nTrack your referrals and earnings anytime on the Referrals page in your Full Steam Ahead account: ${dashboard}`,
  });
}

// Sent by scripts/provision-affiliate-accounts.js to an active affiliate who
// had no portal account when the referral dashboard moved into the portal.
// Built separately from the send so the script's dry run can print the exact
// message for approval. The name comes from the affiliate record, so it is escaped.
function affiliateAccountSetupMessage(email_, firstName, token) {
  const link = `${BASE_URL}/setup?token=${token}&next=%2Faffiliate`;
  const hrefLink = escapeHtml(link);
  const greetHtml = escapeHtml(firstName || 'there');
  const greetText = firstName || 'there';
  const intro = 'Your Full Steam Ahead referral dashboard lives inside a free Full Steam Ahead account. Your link, clicks, leads, discount codes and earnings are all in one place.';
  const setup = "We've set up an account for you with this email address. Click below to choose your password:";
  const expiry = 'This link expires in 48 hours. After that, use "Forgot password" on the login page with this email address.';
  const after = "Once you're in, open Referrals in the menu.";
  return {
    to: email_,
    subject: 'Set up your Full Steam Ahead account',
    html: `<p>Hi ${greetHtml},</p><p>${escapeHtml(intro)}</p><p>${escapeHtml(setup)}</p><p><a href="${hrefLink}" style="background:#1d4ed8;color:#fff;padding:12px 24px;border-radius:6px;text-decoration:none;display:inline-block">Set Up My Account</a></p><p>${escapeHtml(expiry)}</p><p>${escapeHtml(after)}</p>`,
    text: `Hi ${greetText},\n\n${intro}\n\n${setup}\n${link}\n\n${expiry}\n\n${after}`,
  };
}

async function sendAffiliateAccountSetup(email_, firstName, token) {
  await sendToCustomer(affiliateAccountSetupMessage(email_, firstName, token));
}

// Free-month policy (2026-11-30). Plain paragraphs, sent as both text and HTML.
// Copy is Russ's to approve before deploy: no em dashes, and never the internal
// words (scorecard, grant, banked, SMS).
function longDate(when) {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'America/Edmonton', month: 'long', day: 'numeric', year: 'numeric' })
    .format(new Date(when));
}

function plainMessage(to, subject, paragraphs) {
  const linkify = p => escapeHtml(p).replace(/https:\/\/[^\s<]+[^\s<.,)]/g, u => `<a href="${u}">${u}</a>`);
  return {
    to,
    subject,
    text: paragraphs.join('\n\n'),
    html: paragraphs.map(p => `<p>${linkify(p).replace(/\n/g, '<br>')}</p>`).join(''),
  };
}

function freeMonthBankedMessage(user, paper, expiresAt) {
  return plainMessage(user.email, `Your free month for ${paper}`, [
    `Hi ${user.first_name || 'there'},`,
    `Sorry ${paper} didn't go your way. You have a free month for ${paper}, and it's yours to use any time before ${longDate(expiresAt)}.`,
    "It doesn't start until you switch it on, so you won't lose any of it while you wait for your next exam date. Here's how:",
    '1. Set your exam date at https://learn.fullsteamahead.ca/goals\n'
      + '2. Once your exam is within about six weeks, tap "Activate my free month" on your Home page.',
    "It gets switched on within a day. The details are here: https://fullsteamahead.ca/free-month",
    'Get back at it.',
  ]);
}

// `method` is the Stripe method Apply used. On the student's own subscription
// (renewal_coupon, extend_cancel_at) cancelling before the free month starts
// would cancel the free month too, so they are told. comp_subscription is a
// separate subscription that already ends itself: nothing to say.
function freeMonthOnMessage(user, paper, periodStart, periodEnd, method = null) {
  const when = periodStart && periodEnd
    ? `It runs from ${longDate(periodStart)} to ${longDate(periodEnd)}, and there's no charge for it.`
    : "There's no charge for it.";
  const paras = [
    `Hi ${user.first_name || 'there'},`,
    `Your free month for ${paper} is on. ${when}`,
  ];
  if (periodStart && (method === 'renewal_coupon' || method === 'extend_cancel_at')) {
    const start = longDate(periodStart);
    paras.push(`One thing: don't cancel your subscription before ${start}, or the free month won't happen. `
      + `If you want to stop after it, you can cancel any time after ${start}.`);
  }
  return plainMessage(user.email, `Your free month for ${paper} is on`, [
    ...paras,
    'Everything carries on as normal: lessons, practice exams and your coaching check-ins.',
    'Good luck on the exam. Let us know how it goes.',
  ]);
}

async function sendFreeMonthBanked(user, paper, expiresAt) {
  await sendToCustomer(freeMonthBankedMessage(user, paper, expiresAt));
}

async function sendFreeMonthOn(user, paper, periodStart, periodEnd, method = null) {
  await sendToCustomer(freeMonthOnMessage(user, paper, periodStart, periodEnd, method));
}

// ── Fourth Class course final exam (Plan 3). Plain sentences, no em dashes. ──

function sittingDay(ymd) {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
    .format(new Date(`${ymd}T12:00:00Z`));
}

// To the invigilator only: the student never sees the release code.
function courseInvigilatorReleaseMessage({ to, invigilatorName, studentName, courseName, sittingDate, code, link }) {
  return plainMessage(to, `Final exam invigilation: ${studentName}, ${sittingDay(sittingDate)}`, [
    `Hello ${invigilatorName},`,
    `Thank you for invigilating the ${courseName} final examination for ${studentName} on ${sittingDay(sittingDate)}.`,
    `Your one-time release code: ${code}`,
    'On the day:\n' + [
      '1. Check the candidate\'s government photo ID before the exam starts.',
      '2. The candidate writes the exam on the Full Steam Ahead website on a computer in your room, signed in to their own account.',
      '3. When they reach the start screen, you type the release code above. Please do not share it with the candidate. It works only on the booked date.',
      '4. No materials are allowed except a non-programmable calculator. The time limit shows on screen.',
      '5. Stay with the candidate until they submit.',
    ].join('\n'),
    `After the exam, please complete the short attestation here within 7 days: ${link}`,
    'If anything goes wrong on the day, reply to this email and we will help.',
  ]);
}

function courseSittingBookedMessage({ to, firstName, courseName, courseCode, sittingDate, organization }) {
  return plainMessage(to, `Your ${courseName} final exam is booked`, [
    `Hi ${firstName},`,
    `Your ${courseName} final exam is booked for ${sittingDay(sittingDate)} with ${organization}.`,
    'Bring your government photo ID. On the day, sign in to Full Steam Ahead on the exam computer, open your course, and go to the final exam page. Your invigilator will enter the release code to start the exam.',
    `You can review or cancel the booking before that day: ${BASE_URL}/course/${courseCode}/final`,
  ]);
}

function courseInvigilatorDecisionMessage({ to, firstName, courseName, courseCode, approved, organization, note }) {
  const body = approved
    ? [`Good news: ${organization} is approved as your invigilator for the ${courseName} final exam.`,
      `You can now book your exam date: ${BASE_URL}/course/${courseCode}/final`]
    : [`We could not approve ${organization} as your invigilator for the ${courseName} final exam.`,
      ...(note ? [`Reason: ${note}`] : []),
      `Please nominate another invigilator: ${BASE_URL}/course/${courseCode}/final`];
  return plainMessage(to, approved ? 'Your invigilator is approved' : 'Your invigilator nomination', [`Hi ${firstName},`, ...body]);
}

function sendCourseInvigilatorRelease(args) { return sendToCustomer(courseInvigilatorReleaseMessage(args)); }
function sendCourseSittingBooked(args) { return sendToCustomer(courseSittingBookedMessage(args)); }
function sendCourseInvigilatorDecision(args) { return sendToCustomer(courseInvigilatorDecisionMessage(args)); }

module.exports = { sendMagicLink, sendPasswordReset, sendPracticeExamCode, sendDeactivationReview, sendOpsEmail, sendAffiliateWelcome, sendAffiliateAccountSetup, affiliateAccountSetupMessage, escapeHtml, sendFreeMonthBanked, sendFreeMonthOn, freeMonthBankedMessage, freeMonthOnMessage,
  sendCourseInvigilatorRelease, sendCourseSittingBooked, sendCourseInvigilatorDecision };
