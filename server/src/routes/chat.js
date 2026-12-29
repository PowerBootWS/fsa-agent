const express = require('express');
const router = express.Router();
const axios = require('axios');
const { sanitizeExamConfig, cleanElapsedSeconds } = require('../services/examConfig');
const db = require('../services/database');
const { requirePaperEntitlement } = require('../middleware/requirePaperEntitlement');

const PYTHON_SERVICE_URL = process.env.PYTHON_SERVICE_URL || 'http://localhost:5000';

// The checkpoint card in the student's chat panel, reported by the lesson
// player so the tutor knows which question they are looking at. Shape-checked
// and capped here; anything malformed is dropped rather than forwarded.
function cleanScreenQuestion(q) {
  if (!q || typeof q !== 'object' || typeof q.question_text !== 'string' || !q.question_text.trim()) {
    return undefined;
  }
  const options = Array.isArray(q.options)
    ? q.options.filter(o => typeof o === 'string').slice(0, 6).map(o => o.slice(0, 500))
    : [];
  const index = v => (Number.isInteger(v) && v >= 0 && v < options.length ? v : null);
  return {
    question_text: q.question_text.slice(0, 2000),
    options,
    selected_index: index(q.selected_index),
    correct_answer: index(q.correct_answer),
  };
}

// Quick-exercise state from the lesson player (slice 5): which slides it
// covers, progress so far and the pick just made. Sizes capped here; the
// ai-service checks the shape again before it reaches the prompt.
function cleanExercise(ex) {
  const int = (v, lo, hi) => (Number.isInteger(v) && v >= lo && v <= hi ? v : null);
  if (!ex || typeof ex !== 'object') return undefined;
  const from = int(ex.from_slide, 0, 10000);
  const after = int(ex.after_slide, 0, 10000);
  if (from === null || after === null || after < from) return undefined;
  const out = {
    from_slide: from,
    after_slide: after,
    asked: int(ex.asked, 0, 50) ?? 0,
    correct: int(ex.correct, 0, 50) ?? 0,
    recap_points: Array.isArray(ex.recap_points)
      ? ex.recap_points.filter(p => typeof p === 'string').slice(0, 6).map(p => p.slice(0, 300))
      : [],
  };
  const last = ex.last;
  if (last && typeof last === 'object' && typeof last.question_text === 'string'
      && Array.isArray(last.options) && last.options.length === 4
      && last.options.every(o => typeof o === 'string')
      && int(last.correct_index, 0, 3) !== null && int(last.selected_index, 0, 3) !== null) {
    out.last = {
      question_text: last.question_text.slice(0, 2000),
      options: last.options.map(o => o.slice(0, 500)),
      correct_index: last.correct_index,
      selected_index: last.selected_index,
      explanation: typeof last.explanation === 'string' ? last.explanation.slice(0, 1000) : '',
    };
  }
  return out;
}

// Send message to Tutor Agent
// forTutor: a course student's tutor is off while a quiz or test is open (423).
// lessonId must be a string, and is trimmed before the entitlement check, so
// the code the gate approved is exactly the code the tutor scopes its search to.
function cleanLessonId(req, res, next) {
  const id = req.body && req.body.lessonId;
  if (id === undefined || id === null) return next();
  if (typeof id !== 'string' && typeof id !== 'number') return res.status(400).json({ error: 'Invalid lessonId' });
  if (typeof id === 'string') req.body.lessonId = id.trim();
  return next();
}

router.post('/', cleanLessonId, requirePaperEntitlement(req => req.body && req.body.lessonId, { forTutor: true }), async (req, res) => {
  try {
    const { lessonId, message, examConfig, slideNumber, screenQuestion, exercise, elapsedSeconds } = req.body;
    // The session owner, never the body: the tutor now reads saved transcripts
    // and a cross-objective memory keyed on this, so a client-chosen `user`
    // would let one student read another's conversations.
    const user = req.user && req.user.email;

    if (!user || !lessonId || !message) {
      return res.status(400).json({ error: 'Missing required parameters' });
    }

    // Forward to Python AI service — include examConfig when present
    const payload = { user, lessonId, message };
    const cfg = sanitizeExamConfig(examConfig, { paper: String(lessonId || '').split('-')[0] });
    if (cfg) payload.examConfig = cfg;
    const elapsed = cleanElapsedSeconds(elapsedSeconds);
    if (elapsed !== undefined) payload.elapsedSeconds = elapsed;
    if (Number.isInteger(slideNumber) && slideNumber >= 0) payload.slideNumber = slideNumber;
    const sq = cleanScreenQuestion(screenQuestion);
    if (sq) payload.screenQuestion = sq;
    const ex = cleanExercise(exercise);
    if (ex) payload.exercise = ex;

    const response = await axios.post(`${PYTHON_SERVICE_URL}/agent/chat`, payload);

    res.json(response.data);
  } catch (error) {
    console.error('Error in chat:', error.message);
    res.status(500).json({ error: 'Failed to get response from tutor' });
  }
});

// GET /api/chat/history/:lessonCode — the session owner's saved conversation
// for one objective, so the tutor drawer reopens on the same conversation.
router.get('/history/:lessonCode', requirePaperEntitlement(req => req.params.lessonCode), async (req, res) => {
  const email = req.user && req.user.email;
  if (!email) return res.status(401).json({ error: 'Not authenticated' });
  try {
    const messages = await db.getChatTranscript(email, req.params.lessonCode);
    res.json({ messages });
  } catch (err) {
    console.error('chat history error:', err.message);
    res.status(500).json({ error: 'Failed to load conversation' });
  }
});

router.cleanScreenQuestion = cleanScreenQuestion;
router.cleanExercise = cleanExercise;
module.exports = router;
