require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;

// Trust Cloudflare as the first proxy so express-rate-limit can read the real client IP
app.set('trust proxy', 1);

// Per-request log line (see middleware/requestLog.js). First, so every request
// is timed, including ones rejected by later middleware.
app.use(require('./middleware/requestLog'));

const LEARN_DOMAIN = process.env.LEARN_DOMAIN || 'learn.fullsteamahead.ca';
const LEGACY_DOMAIN = process.env.LEGACY_DOMAIN || 'fsachat.fullsteamahead.ca';

// Security middleware
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      frameAncestors: [`'self'`, process.env.PARENT_DOMAIN || 'localhost', `https://${LEARN_DOMAIN}`],
      scriptSrc: ["'self'", "'unsafe-eval'", "https://cdn.jsdelivr.net", "https://static.cloudflareinsights.com"],
    },
  },
  frameguard: false,
}));

// Override X-Frame-Options to allow embedding from parent domain
app.use((req, res, next) => {
  res.removeHeader('X-Frame-Options');
  next();
});

// CORS - allow parent domain and both platform domains
const corsOptions = {
  origin: (origin, callback) => {
    const allowedOrigins = [
      process.env.PARENT_DOMAIN || 'http://localhost:8080',
      `https://${LEARN_DOMAIN}`,
      `https://${LEGACY_DOMAIN}`,
      // fsa-website's public jobs board (jobs.html) calls
      // POST /api/jobs/capture-stash directly from the browser, before the
      // user has any FSA session.
      'https://fullsteamahead.ca',
    ];
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true,
};
app.use(cors(corsOptions));

// Rate limiting — applied to /api only so media/static fetches don't count
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 300, // limit each IP to 300 API requests per windowMs
  // /api/events has its own, separately-tuned limiter mounted ahead of this
  // one. Without this skip, telemetry would eat the product's budget.
  skip: (req) => req.path === '/events',
});

// Usage beacons flush every ~10s per open tab, so they must not share the
// 300-per-15-min budget the product's own API calls draw on — a student with
// two tabs open could otherwise rate-limit themselves out of the app with
// telemetry. Two changes make that safe, and BOTH are required:
//   1. the global limiter skips /api/events (see its `skip` above), and
//   2. this dedicated limiter is mounted FIRST, so a flood of beacons is
//      capped here rather than reaching the router.
// Same class of ordering concern as the requireLearnHost fix of 2026-08-16.
const eventsLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
});

// Parse cookies
app.use(cookieParser());

// Detect which frontend is being served based on Host header
app.use((req, res, next) => {
  const host = req.headers.host || '';
  req.isPlatformMode = host.includes(LEARN_DOMAIN);
  req.isLegacyMode = host.includes(LEGACY_DOMAIN) || !req.isPlatformMode;
  next();
});

// Parse JSON bodies
// The mini-lesson internal publish route parses its own (larger) body.
app.use((req, res, next) => (req.path.startsWith('/api/internal/mini-lessons') ? next() : express.json()(req, res, next)));

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

// Auth middleware
const requireAuth = require('./middleware/requireAuth');
const requireActiveSubscription = require('./middleware/requireActiveSubscription');
const requireSubscriptionOrCourse = require('./middleware/requireSubscriptionOrCourse');
const { requirePaperEntitlement } = require('./middleware/requirePaperEntitlement');

// platformAuth used to call requireAuth only when the Host header contained
// LEARN_DOMAIN, and pass through otherwise. Because fsachat.fullsteamahead.ca
// is routed to this same container, that made every route below anonymously
// readable from the public internet — verified 2026-08-16 with a 265 KB paid
// lesson payload. Auth is not conditional on a request header. There is no
// legacy caller to preserve: client/ (v1) was retired 2026-06-13.

// Routes
const validateRouter = require('./routes/validate');
const lessonRouter = require('./routes/lesson');
const chatRouter = require('./routes/chat');
const progressRouter = require('./routes/progress');
const previewRouter = require('./routes/preview');

// requireLearnHost is mounted AFTER the rate limiter (fix round 1, 2026-08-16
// review): mounting it first would let a flood of requests on a forged/legacy
// Host bypass the 300-per-15-min cap entirely and each get logged via
// console.warn — with no log rotation configured in docker-compose.yml, that
// is an unbounded log-growth vector. Rate-limiting first means a flood is
// capped before the host guard ever runs, so it can only ever log ~300
// warnings per IP per window.
app.use('/api/events', eventsLimiter);
app.use('/api', limiter);
const requireLearnHost = require('./middleware/requireLearnHost');
app.use('/api', requireLearnHost);
app.use('/api/validate', validateRouter);
app.use('/api/lesson', requireAuth, requireActiveSubscription, lessonRouter);
// While a Fourth Class final is open the tutor is off for every paper (spec §5).
const { hasOpenFinal, FINAL_ON } = require('./services/course/access');
const { pool: finalPool } = require('./services/database');
async function refuseDuringFinal(req, res, next) {
  try {
    if (await hasOpenFinal(req.user && req.user.id, finalPool)) return res.status(423).json({ error: FINAL_ON });
    return next();
  } catch (err) {
    console.error('final lockout check failed:', err.message);
    return res.status(500).json({ error: 'Could not check exam status' });
  }
}
app.use('/api/chat', requireAuth, refuseDuringFinal, requireSubscriptionOrCourse, chatRouter);
// Invigilator attestation for a Fourth Class final: no account, the emailed token is the credential.
app.use('/api/invigilate', require('./routes/invigilate'));
// requireAuth unconditionally: this route was reachable with no credentials on
// BOTH learn.* and fsachat.*, and platformAuth (now removed) passed through on
// the legacy host, so it would have left the hole open there. Nothing in
// client/, client-v2/ or ai-service/ calls this route, so there is no legacy
// caller to preserve. Entitlement gate matches /api/lesson and /api/chat.
app.use('/api/progress', requireAuth, requireActiveSubscription, progressRouter);
// Practice exam / chapter quiz attempt history (Phase B, 2026-11-10).
const attemptsRouter = require('./routes/attempts');
app.use('/api/attempts', requireAuth, requireActiveSubscription, attemptsRouter);
// Behind requireAuth but NOT requireActiveSubscription: how a lapsed
// subscriber behaves in the weeks before they leave is exactly the thing
// worth being able to see (backlog #113).
const eventsRouter = require('./routes/events');
app.use('/api/events', requireAuth, eventsRouter);
// ABSA-accepted Fourth Class course (C4A/C4B). Behind requireAuth but NOT
// requireActiveSubscription: course students may hold no subscription; the
// router checks the course enrollment per code (requireCourseEnrollment).
const courseRouter = require('./routes/course');
app.use('/api/course', requireAuth, courseRouter);
// /api/chat-history (server/src/routes/chat-history.js) and /api/responses
// (server/src/routes/responses.js, both POST / and GET
// /chapter-weights/:user/:courseId) were deleted outright (backlog #88,
// 2026-08-16): both were unauthenticated and DB-backed — POST /api/responses
// let anyone write question responses under any email, feeding
// isChapterQuizPassed, and GET /chapter-weights/:user/:courseId returned a
// named student's per-chapter accuracy to anyone. `grep -rl` for
// "/api/chat-history", "/api/responses" and "chapter-weights" across
// client-v2/src, the compiled client-v2/build/assets bundle, the retired
// client/, ai-service/, and server/src outside the route files themselves
// found zero callers — see server/tests/idorRoutes.test.js for the same
// search recorded as a comment. Deleted rather than authenticated, matching
// the lesson-preview precedent from earlier today (mediaAuth.test.js).
// POST /api/enroll (server/src/routes/enroll.js) was deleted 2026-09-16
// (backlog #121): it upserted a GoHighLevel contact with caller-supplied tags
// and was built for the retired GHL-LMS era ("called from your CRM
// automation"). `grep -rn "/api/enroll"` across every FSA repo found no caller
// outside the retired client/ (v1) front end.
// /api/demo (unauthenticated exam-state seeding for demos) removed 2026-10-21:
// no caller, and it let anyone overwrite any student's in-progress exam state.

const diagnosticRouter = require('./routes/diagnostic');
app.use('/api/diagnostic', diagnosticRouter);

const examRouter = require('./routes/exam');
app.use('/api/exam', examRouter);
// Still mounted after backlog #121 stripped the GHL routes out of preview.js:
// GET /api/preview/papers is live and feeds the free-practice-exam paper
// picker in client-v2. See routes/preview.js for the two deleted routes.
app.use('/api/preview', previewRouter);

const practiceExamRouter = require('./routes/practiceExam');
app.use('/api/practice-exam', practiceExamRouter);

// Free public mini lessons. Deliberately unauthenticated; see routes/explained.js.
const { apiRouter: explainedApiRouter, mediaRouter: explainedMediaRouter } = require('./routes/explained');
app.use('/api/explained', explainedApiRouter);
app.use('/api/internal/mini-lessons', require('./routes/miniLessonInternal'));
app.use('/api/internal/course', require('./routes/courseInternal'));

// v2 routes
const v2LessonRouter = require('./routes/v2/lesson');
const { gateLessonAccess } = require('./middleware/platformGate');
app.use('/api/v2/lesson', requireAuth, requireSubscriptionOrCourse, gateLessonAccess, v2LessonRouter);

const v2SessionRouter = require('./routes/v2/session');
app.use('/api/v2/session', requireAuth, requireSubscriptionOrCourse, v2SessionRouter);

const v2CheckpointRouter = require('./routes/v2/checkpoint');
app.use('/api/v2/checkpoint', requireAuth, requireSubscriptionOrCourse, v2CheckpointRouter);

const v2CourseRouter = require('./routes/v2/course');
app.use('/api/v2/course', requireAuth, requireSubscriptionOrCourse, v2CourseRouter);

const v2ProgressRouter = require('./routes/v2/progress');
app.use('/api/v2/progress', requireAuth, requireSubscriptionOrCourse, v2ProgressRouter);

// Reporting a bad question is not a subscription-gated feature: anyone who can
// reach a question must be able to say it is wrong.
const v2QuestionFlagRouter = require('./routes/v2/questionFlag');
app.use('/api/v2/question-flag', requireAuth, v2QuestionFlagRouter);

const authRouter = require('./routes/auth');
const platformRouter = require('./routes/platform');
const adminRouter = require('./routes/admin');
const documentsRouter = require('./routes/documents');
const tailoringRouter = require('./routes/tailoring');
const jobsRouter = require('./routes/jobs');
const homeRouter = require('./routes/home');
const announcementsRouter = require('./routes/announcements');
const supportMessageRouter = require('./routes/supportMessage');
const npsRouter = require('./routes/nps');
const coachingRouter = require('./routes/coaching');
const freeMonthRouter = require('./routes/freeMonth');

app.use('/api/auth', authRouter);
app.use('/api/platform', platformRouter);
app.use('/api/platform', documentsRouter);
app.use('/api/platform', tailoringRouter);
app.use('/api/platform', homeRouter);
app.use('/api/platform', announcementsRouter);
app.use('/api/platform', supportMessageRouter);
app.use('/api/platform', npsRouter);
app.use('/api/platform', coachingRouter);
app.use('/api/platform', freeMonthRouter);
app.use('/api/admin', adminRouter);
app.use('/api/jobs', jobsRouter);

// Unmatched /api paths are 404s, not React. Must sit after every /api mount and
// before the SPA fallbacks below — otherwise `app.get('*')` answered every
// unknown API path with 200 + index.html, so a typo'd or removed endpoint looked
// like a successful request to any caller that didn't parse the body.
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Persistent storage for user-uploaded resumes/cover letters (distinct from MEDIA_DIR,
// which is read-only lesson content, not user uploads).
const USER_UPLOADS_DIR = process.env.USER_UPLOADS_DIR || '/srv/fsa-user-uploads';
fs.mkdirSync(USER_UPLOADS_DIR, { recursive: true });

// Public mini-lesson media. Mounted BEFORE /media and separate from it: only
// slugs getPublic would serve, from MINI_MEDIA_DIR, never the course tree.
app.use('/explained-media', explainedMediaRouter);

// Serve lesson media files (bind-mounted from host)
const MEDIA_DIR = process.env.MEDIA_DIR || '/srv/fsa-media';
// Paid narration/slide media was reachable with no credentials whatsoever, on
// any host, and deliberately outside the /api rate limiter — verified live
// 2026-08-16: GET /media/2A1-1-1/slide-003.mp3 -> 200, audio/mpeg, 380,736
// bytes, no cookie. Paths are fully enumerable ({LESSON_CODE}/slide-NNN.{mp3,png}),
// so the whole narration/slide corpus for every paper was scrapeable in a loop.
// Gate it exactly like /api/lesson: requireAuth (identity) then
// requireActiveSubscription (entitlement) ahead of the static handler.
//
// Cache-Control is deliberately `private, max-age=300`, replacing the previous
// `{ maxAge: '5m' }` (which express.static emits as `public, max-age=300`).
// `private` is the actual security requirement here — it excludes Cloudflare
// and every other shared cache, so a request that reaches this handler is
// cached only in the requesting student's own browser, never re-servable to
// anyone else. `no-store` was considered and rejected on review (fix round 1,
// 2026-08-16): it buys only "not on the browser's disk cache", which isn't a
// meaningful control (a logged-in student can save the file regardless), and
// it costs a full narration re-download plus an extra Postgres auth
// round-trip every time a student navigates back to a slide, on mobile data.
// Cloudflare was caching this content at the edge under the old public/max-age
// header (cf-cache-status: REVALIDATED, cache-control: public, max-age=14400)
// — origin-side auth alone leaves those already-cached objects publicly
// retrievable straight from Cloudflare's cache regardless of this fix. A
// Cloudflare-side purge of the cached /media objects and a check of the edge
// cache rule for this path are still required and are tracked separately —
// not attempted here.
app.use(
  '/media',
  requireAuth,
  // Subscribers, or Fourth Class course students (their own course only, below).
  requireSubscriptionOrCourse,
  // The entitlement check below reads the first path segment, but the static
  // handler resolves '..', encoded slashes and empty segments itself, so
  // '/media/C4A-1-1/..%2F2B1-1-1/x.mp3' or '/media///2B1-1-1/x.mp3' reached
  // another paper's folder (Plan 2 review). Only '/<lesson code>/<file>' passes.
  (req, res, next) => {
    let p;
    try { p = decodeURIComponent(req.path); } catch { p = ''; }
    const ok = /^\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(p) && !p.includes('..');
    return ok ? next() : res.status(404).json({ error: 'Not found' });
  },
  // Media folders are named by lesson code ('2A1-3-2/...'): a student only gets
  // the media of papers their class includes. Audit 2026-10-21.
  requirePaperEntitlement(req => req.path.split('/')[1]),
  express.static(MEDIA_DIR, {
    setHeaders: (res) => {
      res.setHeader('Cache-Control', 'private, max-age=300');
    },
  })
);
// A missing media file is a missing media file. Without this it fell through to
// the SPA catch-all below and came back as 200 + index.html. Only reached once
// requireAuth/requireActiveSubscription above have already let the request
// through, so no auth duplication needed here.
app.use('/media', (req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Build output locations. Defaults match the container layout (WORKDIR /app,
// src/ + client-v2/build/ siblings); overridable so tests can point at the
// repo-root build without a rebuild.
const CLIENT_V2_BUILD = process.env.CLIENT_V2_BUILD_DIR || path.join(__dirname, '../client-v2/build');
const CLIENT_V1_BUILD = process.env.CLIENT_V1_BUILD_DIR || path.join(__dirname, '../client/build');

// Requests that name a file are static-asset requests: if the static middleware
// above didn't serve one, it genuinely does not exist and must 404. Only
// extensionless paths are SPA routes eligible for the index.html fallback.
// Returning index.html with a 200 for a missing asset is a soft-404: it hides
// broken references from monitoring, crawlers and cache purges alike.
const STATIC_ASSET_PATH = /\.(js|mjs|cjs|css|map|json|webmanifest|html|png|jpe?g|gif|svg|ico|webp|avif|woff2?|ttf|eot|otf|mp3|mp4|webm|wav|pdf|txt|xml|zip|wasm)$/i;

function sendSpaOrNotFound(req, res, buildDir) {
  if (STATIC_ASSET_PATH.test(req.path)) {
    return res.status(404).json({ error: 'Not found' });
  }
  return res.sendFile(path.join(buildDir, 'index.html'));
}

// /explained/<slug>: serve index.html with real Open Graph tags (crawlers don't
// run JS). index.html is read once at startup, like CLIENT_V2_BUILD itself; if
// it is missing (tests without a build) fall through to the existing behaviour.
const miniLessonsService = require('./services/miniLessons');
const { renderExplainedHtml } = require('./services/explainedOg');
const { SLUG_RE: EXPLAINED_SLUG_RE, withPreview: explainedWithPreview, previewParam: explainedPreviewParam } = require('./routes/explained');
let CLIENT_V2_INDEX_HTML = null;
try { CLIENT_V2_INDEX_HTML = require('fs').readFileSync(path.join(CLIENT_V2_BUILD, 'index.html'), 'utf8'); } catch (_) { /* no build */ }
const EXPLAINED_BASE_URL = 'https://' + (process.env.LEARN_DOMAIN || 'learn.fullsteamahead.ca');
app.get('/explained/:slug', async (req, res, next) => {
  if (!CLIENT_V2_INDEX_HTML || !req.isPlatformMode) return next();
  let lesson = null;
  const token = explainedPreviewParam(req);
  if (EXPLAINED_SLUG_RE.test(req.params.slug)) {
    try {
      lesson = await miniLessonsService.getPublic(req.params.slug, token);
    } catch (err) {
      console.error('explained og lookup failed:', err.message);
    }
  }
  if (lesson && lesson.is_draft) {
    lesson.og_image_url = explainedWithPreview(lesson.og_image_url, token);
    res.set('Cache-Control', 'private, no-store');
  }
  res.status(200).type('html').send(renderExplainedHtml(CLIENT_V2_INDEX_HTML, lesson, EXPLAINED_BASE_URL));
});

// Serve client-v2 at /v2 (always — for iframe embed on fsachat.*)
app.use('/v2', express.static(CLIENT_V2_BUILD));
app.get('/v2/*', (req, res) => {
  sendSpaOrNotFound(req, res, CLIENT_V2_BUILD);
});

// Retired 2026-07-27: the old Practice Preview lead magnet (client v1,
// fsachat.*?mode=practice_preview) is superseded by the verification-gated
// /free-practice-exam flow on learn.*. Redirect (not delete) since old
// social posts/emails still link here in the wild.
app.get('/', (req, res, next) => {
  if (req.isLegacyMode && req.query.mode === 'practice_preview') {
    return res.redirect(302, 'https://fullsteamahead.ca/free-practice-exam');
  }
  next();
});

// For learn.* serve client-v2 as root; for fsachat.* serve client v1 as root
app.use((req, res, next) => {
  if (req.isPlatformMode) {
    return express.static(CLIENT_V2_BUILD)(req, res, next);
  }
  return express.static(CLIENT_V1_BUILD)(req, res, next);
});

// Catch-all for React routing
app.get('*', (req, res) => {
  return sendSpaOrNotFound(req, res, req.isPlatformMode ? CLIENT_V2_BUILD : CLIENT_V1_BUILD);
});

// Error handler
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).json({ error: 'Internal server error' });
});

// Only bind a port when run as the entrypoint (`node src/index.js`, the
// container CMD). Importing this module in tests must not open a socket.
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`fsa-agent server running on port ${PORT}`);
  });
}

module.exports = app;