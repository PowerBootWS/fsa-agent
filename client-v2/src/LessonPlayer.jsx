// client-v2/src/LessonPlayer.jsx
import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { ContentPanel } from './components/ContentPanel';
import { TutorPanel } from './components/TutorPanel';
import { CheckInCard } from './components/CheckInCard';
import { track } from './utils/usage';
import { isFourthClassCode } from './utils/fourthClass';
import { isCourseLessonCode } from './utils/course';
import { getJson, postJson } from './utils/api';

const CHECKPOINT_INTERVAL = 4;
const AUTOPLAY_KEY = 'fsa_lesson_autoplay';

function initialAutoAdvance() {
  try { return localStorage.getItem(AUTOPLAY_KEY) === '1'; } catch { return false; }
}

function parseCourseId(lessonCode) {
  return lessonCode ? lessonCode.split('-')[0] : null;
}

// Course code has no chapter/objective segments, e.g. "3A1" vs "3A1-1-3"
function isCourseCode(lessonCode) {
  return lessonCode ? lessonCode.split('-').length === 1 : false;
}

export function LessonPlayer({ lessonCode: initialLessonCode, learnerId, classCode }) {
  const courseId = parseCourseId(initialLessonCode);

  // 4th Class has no AI tutor chat (defense-in-depth — this route is never actually
  // reached by 4th Class students; see
  // docs/superpowers/specs/2026-07-13-fourth-class-platform-integration-design.md §5).
  // The Fourth Class *course* (C4A/C4B) does include the tutor, even for a
  // student who also holds 4th Class exam prep.
  const hideTutor = isFourthClassCode(classCode) && !isCourseLessonCode(initialLessonCode);

  // Mobile-only view toggle: the content + tutor panels sit side-by-side on
  // desktop, but stack to a single full-width panel on phones (CSS hides the
  // inactive one). Desktop ignores this entirely — the tab bar is display:none.
  const [mobileTab, setMobileTab] = useState('lesson');
  const [courseOutline, setCourseOutline] = useState(null);
  const [activeLessonCode, setActiveLessonCode] = useState(null);
  const [sections, setSections] = useState([]);
  const [sessionId, setSessionId] = useState(null);
  const [sectionIndex, setSectionIndex] = useState(0);
  const [autoPlay, setAutoPlay] = useState(false);
  // Student's autoplay toggle: narration plays on every slide and the next
  // slide follows when it ends. Remembered on this device across lessons.
  const [autoAdvance, setAutoAdvanceState] = useState(initialAutoAdvance);
  const setAutoAdvance = useCallback((on) => {
    setAutoAdvanceState(on);
    try { localStorage.setItem(AUTOPLAY_KEY, on ? '1' : '0'); } catch { /* ignore */ }
    track('feature_use', { action: on ? 'lesson_autoplay_on' : 'lesson_autoplay_off' });
  }, []);
  const [checkpoint, setCheckpoint] = useState(null);
  // tutor_v2: a checkpoint no longer interrupts the lesson. It shows as a small
  // "practice question available" prompt on the slide, and the card opens only
  // if the student clicks it. Moving to another slide drops the prompt.
  const [checkinOpen, setCheckinOpen] = useState(false);
  // lesson_codes this student has marked (or been credited) complete. Free
  // navigation (2026-06-16) means this gates nothing — it is progress tracking
  // only, so it lives here as display state rather than in the outline.
  const [completedCodes, setCompletedCodes] = useState(() => new Set());
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const sectionsSeenSinceCheckpoint = useRef(0);
  // Furthest slide (slide_number) this student has reached in this objective
  // by pressing Next, kept on the learner session so it survives reloads and
  // return visits. A check-in only shows on arriving past it: going back to
  // re-read a slide and stepping forward again doesn't repeat the card.
  const maxSlide = useRef(null);

  // Lesson tutor redesign (slice 4), per-user behind TUTOR_V2_EMAILS: the
  // always-on chat panel becomes a drawer opened on demand, and checkpoints
  // become check-in cards shown in place of the slide. Off until /me says on,
  // so a slow or failed /me leaves the student on the current layout.
  const [tutorV2, setTutorV2] = useState(false);
  const [tutorOpen, setTutorOpen] = useState(false);
  const [exerciseStart, setExerciseStart] = useState(null);
  const [checkpointAnswer, setCheckpointAnswer] = useState(null);
  useEffect(() => {
    let cancelled = false;
    getJson('/api/platform/me')
      .then(me => { if (!cancelled) setTutorV2(Boolean(me?.features?.tutor_v2)); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  // One learner session per objective. This used to be created once, for the
  // lesson the player opened on, and kept as the student navigated — so the
  // asked-question log for lesson A accumulated question ids from B, C and D,
  // and the checkpoint picker ran out of questions it had never actually
  // shown for that lesson.
  useEffect(() => {
    maxSlide.current = null;
    if (!activeLessonCode || !learnerId) {
      setSessionId(null);
      return undefined;
    }
    let cancelled = false;
    postJson('/api/v2/session', { learner_id: learnerId, lesson_code: activeLessonCode })
      .then(data => {
        if (cancelled) return;
        setSessionId(data?.id || null);
        if (Number.isInteger(data?.max_section)) {
          maxSlide.current = Math.max(maxSlide.current ?? -1, data.max_section);
        }
      })
      .catch(() => { if (!cancelled) setSessionId(null); });
    return () => { cancelled = true; };
  }, [activeLessonCode, learnerId]);

  // Write progress (fire and forget — loss on network error is acceptable)
  const writeProgress = useCallback((lessonCode, slideIndex) => {
    if (!learnerId || !courseId) return;
    fetch(`/api/v2/progress/${encodeURIComponent(learnerId)}/${courseId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        last_lesson_code: lessonCode,
        last_slide: slideIndex + 1,  // store 1-based
      }),
    }).catch(() => {});
  }, [learnerId, courseId]);  // eslint-disable-line react-hooks/exhaustive-deps

  // Initial load: fetch outline + progress, resolve starting objective
  useEffect(() => {
    if (!initialLessonCode) return;
    setLoading(true);

    const isCourse = isCourseCode(initialLessonCode);

    const outlineFetch = fetch(`/api/v2/course/${courseId}/outline`).then(r => r.json());
    const progressFetch = isCourse && learnerId
      ? fetch(`/api/v2/progress/${encodeURIComponent(learnerId)}/${courseId}`).then(r => r.json())
      : Promise.resolve(null);
    const structureFetch = learnerId
      ? fetch(`/api/platform/course-structure/${courseId}`, { credentials: 'include' })
          .then(r => r.ok ? r.json() : null).catch(() => null)
      : Promise.resolve(null);

    Promise.all([outlineFetch, progressFetch, structureFetch])
      .then(async ([outline, progress, structure]) => {
        if (outline.error) throw new Error(outline.error);

        // Merge lock/completion state from gated structure into outline
        if (structure?.chapters) {
          const lockMap = new Map(structure.chapters.map(ch => [ch.chapter_num, ch]));
          const done = new Set();
          for (const ch of outline.chapters || []) {
            const s = lockMap.get(ch.chapter_num);
            if (!s) continue;
            ch.locked = s.locked;
            const objMap = new Map((s.objectives || []).map(o => [o.lesson_code, o]));
            for (const obj of ch.objectives || []) {
              const so = objMap.get(obj.lesson_code);
              if (so) { obj.locked = so.locked; obj.completed = so.completed; }
              if (so?.completed) done.add(obj.lesson_code);
            }
          }
          setCompletedCodes(done);
        }

        setCourseOutline(outline);

        // Resolve starting lesson code and slide index
        let startCode, startSlide;
        if (isCourse) {
          startCode = progress?.last_lesson_code
            || outline.chapters[0]?.objectives[0]?.lesson_code;
          startSlide = progress?.last_slide ? progress.last_slide - 1 : 0;
        } else {
          startCode = initialLessonCode;
          startSlide = 0;
        }

        if (!startCode) throw new Error('No lessons found for this course');

        // Fetch sections for starting objective
        const secData = await getJson(`/api/v2/lesson/${startCode}`);
        if (secData.error) throw new Error(secData.error);
        const fetchedSections = secData.sections || [];

        const clamped = Math.max(0, Math.min(startSlide, fetchedSections.length - 1));
        setActiveLessonCode(startCode);
        setSections(fetchedSections);
        setSectionIndex(clamped);
        setLoading(false);
      })
      .catch(err => {
        setError(err.message);
        setLoading(false);
      });
  }, []);  // eslint-disable-line react-hooks/exhaustive-deps

  // Navigate to a different objective
  const navigateTo = useCallback(async (lessonCode, slideIndex = 0) => {
    try {
      const data = await getJson(`/api/v2/lesson/${lessonCode}`);
      if (data.error) throw new Error(data.error);
      const newSections = data.sections || [];
      const clamped = Math.max(0, Math.min(slideIndex, newSections.length - 1));
      setActiveLessonCode(lessonCode);
      setSections(newSections);
      setSectionIndex(clamped);
      setAutoPlay(false);
      setCheckpoint(null);
      setTutorOpen(false);
      setExerciseStart(null);
      sectionsSeenSinceCheckpoint.current = 0;
      writeProgress(lessonCode, clamped);
    } catch (err) {
      console.error('navigateTo error:', err);
    }
  }, [writeProgress]);

  // Derive navigation neighbours from the outline (pure computation, no state)
  const { prevLessonCode, nextLessonCode, prevChapter, nextChapter } = useMemo(() => {
    if (!courseOutline || !activeLessonCode) return {};
    const parts = activeLessonCode.split('-');
    const chapterNum = parseInt(parts[1], 10);
    const chapters = courseOutline.chapters || [];
    const chapterIdx = chapters.findIndex(c => c.chapter_num === chapterNum);
    const chapter = chapters[chapterIdx] || null;
    const objIdx = chapter ? chapter.objectives.findIndex(o => o.lesson_code === activeLessonCode) : -1;

    let prevCode = null;
    if (objIdx > 0) {
      prevCode = chapter.objectives[objIdx - 1].lesson_code;
    } else if (chapterIdx > 0) {
      const prevCh = chapters[chapterIdx - 1];
      prevCode = prevCh.objectives[prevCh.objectives.length - 1]?.lesson_code || null;
    }

    let nextCode = null;
    if (chapter && objIdx >= 0 && objIdx < chapter.objectives.length - 1) {
      nextCode = chapter.objectives[objIdx + 1].lesson_code;
    } else if (chapterIdx >= 0 && chapterIdx < chapters.length - 1) {
      nextCode = chapters[chapterIdx + 1].objectives[0]?.lesson_code || null;
    }

    return {
      prevLessonCode: prevCode,
      nextLessonCode: nextCode,
      prevChapter: chapterIdx > 0 ? chapters[chapterIdx - 1] : null,
      nextChapter: chapterIdx >= 0 && chapterIdx < chapters.length - 1 ? chapters[chapterIdx + 1] : null,
    };
  }, [courseOutline, activeLessonCode]);

  // Set or clear the student's completion mark on an objective. Optimistic:
  // the pill ticks on click and rolls back if the write fails, because this is
  // a tracking mark with nothing gated behind it — a spinner would cost more
  // than the rare failure does.
  const setComplete = useCallback((lessonCode, completed) => {
    if (!lessonCode) return;
    const apply = (add) => setCompletedCodes(prev => {
      const next = new Set(prev);
      if (add) next.add(lessonCode); else next.delete(lessonCode);
      return next;
    });
    apply(completed);
    postJson('/api/platform/objective-complete', { lesson_code: lessonCode, completed })
      .catch(() => apply(!completed));
  }, []);

  // Pull the next practice question for a lesson pause. Nothing is shown when
  // the lesson has no question to give — the tutor stays quiet rather than
  // announcing a question that isn't there.
  const triggerCheckpoint = useCallback(async (slideNumber) => {
    if (!sessionId || !activeLessonCode) return;
    try {
      // slide_number travels with the request because the last_section PATCH
      // that goNext fires just before this is not awaited, and the route would
      // otherwise sometimes read the previous slide.
      // unseen_only: an optional prompt is only worth showing for a question
      // this student hasn't already answered in this objective.
      const data = await postJson('/api/v2/checkpoint', {
        session_id: sessionId, lesson_code: activeLessonCode, slide_number: slideNumber,
        ...(tutorV2 ? { unseen_only: true } : {}),
      });
      if (data?.question) {
        setCheckpointAnswer(null);
        setCheckinOpen(false);
        setCheckpoint({ ...data, slide_number: slideNumber });
      }
    } catch {
      // checkpoint failure is non-fatal
    }
  }, [sessionId, activeLessonCode, tutorV2]);

  // checkin_offered: the prompt appeared. checkin_shown: the student opened it.
  useEffect(() => {
    if (!tutorV2 || !checkpoint) return;
    track('feature_use', {
      action: checkinOpen ? 'checkin_shown' : 'checkin_offered',
      props: { lesson_code: activeLessonCode, has_recap: Boolean(checkpoint.checkin) },
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [checkpoint, checkinOpen]);

  // The drawer is for when the student has asked for the tutor. Moving on
  // through the lesson in any other way (Next, Back, Continue, another
  // objective) closes it and gives the slide its full width back.
  const closeTutor = useCallback(() => {
    setTutorOpen(false);
    setExerciseStart(null);
  }, []);

  function goNext() {
    closeTutor();
    // Last slide → show completion screen
    if (sectionIndex >= sections.length - 1) {
      setSectionIndex(sections.length);  // virtual "completion" index
      writeProgress(activeLessonCode, sections.length);
      // Reaching the end of the slides marks the objective. The header toggle
      // covers everything else — a student who already knows the material and
      // skips ahead, or who wants to undo this.
      if (!completedCodes.has(activeLessonCode)) setComplete(activeLessonCode, true);
      return;
    }
    const next = sectionIndex + 1;
    setSectionIndex(next);
    setAutoPlay(true);
    setCheckpoint(null);
    writeProgress(activeLessonCode, next);

    const nextSection = sections[next];
    const arrived = nextSection?.slide_number;
    // Back over ground already covered: no check-in, and the count toward the
    // next one picks up where it left off once they pass their furthest slide.
    const revisit = Number.isInteger(arrived) && maxSlide.current !== null && arrived <= maxSlide.current;
    if (Number.isInteger(arrived) && !revisit) maxSlide.current = arrived;

    if (sessionId) {
      fetch(`/api/v2/session/${sessionId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ last_section: arrived, ...(revisit ? {} : { max_section: arrived }) }),
      }).catch(() => {});
    }

    if (revisit) return;
    sectionsSeenSinceCheckpoint.current += 1;
    const forceCheckpoint = nextSection?.checkpoint_after === true;
    const intervalCheckpoint = sectionsSeenSinceCheckpoint.current >= CHECKPOINT_INTERVAL;
    if (forceCheckpoint || intervalCheckpoint) {
      triggerCheckpoint(nextSection?.slide_number);
      sectionsSeenSinceCheckpoint.current = 0;
    }
  }

  function goBack() {
    closeTutor();
    if (sectionIndex <= 0) return;
    // From completion screen, go back to last slide; otherwise go to previous slide
    const prev = sectionIndex >= sections.length ? sections.length - 1 : sectionIndex - 1;
    setSectionIndex(prev);
    setAutoPlay(false);
    setCheckpoint(null);
    writeProgress(activeLessonCode, prev);
  }

  function handleAnswered(entry) {
    setCheckpointAnswer(entry.answer_index);
    if (!sessionId) return;
    fetch(`/api/v2/session/${sessionId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ checkpoint_entry: { ...entry, section: sectionIndex } }),
    }).catch(() => {});
  }

  if (error) return <div className="error">Error: {error}</div>;
  if (loading) return <div className="loading">Loading lesson…</div>;

  const isComplete = sectionIndex === sections.length;
  // While a check-in card stands in for the slide just arrived at, the student
  // hasn't seen that slide yet, so the tutor's "covered so far" stops at the
  // one before it. Otherwise a quick exercise could quiz them on it.
  const showingCheckin = tutorV2 && Boolean(checkpoint) && checkinOpen && !isComplete;
  const currentSlideNumber = showingCheckin && sectionIndex > 0
    ? sections[sectionIndex - 1]?.slide_number
    : sections[Math.min(sectionIndex, sections.length - 1)]?.slide_number;

  function openTutor(start) {
    setTutorOpen(true);
    if (start) setExerciseStart({ id: Date.now(), ...start });
  }

  // The card's practice question, in the shape /api/chat expects. The answer
  // only goes once picked, so the tutor never holds the answer to a live question.
  const cardQuestion = checkpoint?.question;
  const answered = Number.isInteger(checkpointAnswer);
  const screenQuestion = tutorV2 && cardQuestion ? {
    question_text: cardQuestion.question_text || '',
    options: cardQuestion.options || [],
    selected_index: answered ? checkpointAnswer : null,
    correct_answer: answered ? cardQuestion.correct_answer : null,
  } : undefined;

  const checkpointHere = Boolean(checkpoint) && !isComplete
    && checkpoint.slide_number === sections[sectionIndex]?.slide_number;
  const practicePrompt = tutorV2 && checkpointHere && !checkinOpen ? (
    <button className="practice-prompt" onClick={() => setCheckinOpen(true)}>
      ✏️ Practice question available. Click to try it
    </button>
  ) : null;

  const checkinOverlay = tutorV2 && checkpointHere && checkinOpen ? (
    <CheckInCard
      key={`${activeLessonCode}-${sectionIndex}`}
      checkin={checkpoint.checkin}
      question={checkpoint.question}
      lessonCode={activeLessonCode}
      onAnswer={handleAnswered}
      onExercise={hideTutor ? null : () => {
        track('feature_use', { action: 'checkin_exercise_started', props: { lesson_code: activeLessonCode } });
        // Without a recap card, the exercise covers the slides since the
        // previous checkpoint: the four before the one just arrived at.
        const c = checkpoint.checkin;
        const fromIdx = Math.max(0, sectionIndex - CHECKPOINT_INTERVAL);
        const afterIdx = Math.max(0, sectionIndex - 1);
        openTutor({
          from_slide: c?.from_slide ?? sections[fromIdx]?.slide_number ?? 0,
          after_slide: c?.after_slide ?? sections[afterIdx]?.slide_number ?? 0,
          recap_points: c?.recap_points || [],
        });
      }}
      onContinue={() => { setCheckpoint(null); closeTutor(); }}
    />
  ) : null;

  return (
    <div className={[
      'lesson-player',
      `lesson-player--show-${mobileTab}`,
      hideTutor ? 'lesson-player--tutor-hidden' : '',
      tutorV2 ? 'lesson-player--v2' : '',
      tutorV2 && tutorOpen ? 'lesson-player--tutor-open' : '',
    ].filter(Boolean).join(' ')}>
      {!tutorV2 && <div className="lesson-mobile-tabs" role="tablist">
        <button
          role="tab"
          aria-selected={mobileTab === 'lesson'}
          className={mobileTab === 'lesson' ? 'active' : ''}
          onClick={() => setMobileTab('lesson')}
        >
          📖 Lesson
        </button>
        {!hideTutor && (
          <button
            role="tab"
            aria-selected={mobileTab === 'tutor'}
            className={mobileTab === 'tutor' ? 'active' : ''}
            onClick={() => setMobileTab('tutor')}
          >
            💬 AI Tutor
          </button>
        )}
      </div>}
      <ContentPanel
        section={sections[sectionIndex] || null}
        sectionIndex={sectionIndex}
        totalSections={sections.length}
        autoPlay={autoPlay || autoAdvance}
        autoAdvance={autoAdvance}
        onToggleAutoAdvance={setAutoAdvance}
        holdAutoAdvance={tutorOpen}
        practicePrompt={practicePrompt}
        onNext={goNext}
        onBack={goBack}
        courseOutline={courseOutline}
        activeLessonCode={activeLessonCode}
        onNavigate={navigateTo}
        prevChapter={prevChapter}
        nextChapter={nextChapter}
        nextLessonCode={nextLessonCode}
        isComplete={isComplete}
        completedCodes={completedCodes}
        onToggleComplete={setComplete}
        overlay={checkinOverlay}
        onAsk={tutorV2 && !hideTutor ? () => {
          track('feature_use', { action: 'tutor_ask_opened', props: { lesson_code: activeLessonCode } });
          openTutor();
        } : null}
        onExercise={tutorV2 && !hideTutor ? () => {
          // Any time, not just at a check-in: questions on the last few slides
          // up to and including the one on screen. Repeatable as often as wanted.
          track('feature_use', { action: 'slide_exercise_started', props: { lesson_code: activeLessonCode } });
          const idx = Math.min(sectionIndex, sections.length - 1);
          openTutor({
            from_slide: sections[Math.max(0, idx - CHECKPOINT_INTERVAL + 1)]?.slide_number ?? 0,
            after_slide: sections[idx]?.slide_number ?? 0,
            recap_points: [],
          });
        } : null}
      />
      {!hideTutor && !tutorV2 && (
        <TutorPanel
          lessonCode={activeLessonCode}
          learnerId={learnerId || 'anonymous'}
          slideNumber={currentSlideNumber}
          checkpoint={checkpoint}
          onAnswered={handleAnswered}
        />
      )}
      {!hideTutor && tutorV2 && tutorOpen && (
        <TutorPanel
          drawer
          lessonCode={activeLessonCode}
          learnerId={learnerId || 'anonymous'}
          slideNumber={currentSlideNumber}
          screenQuestion={screenQuestion}
          exerciseStart={exerciseStart}
          onFinishExercise={() => { setCheckpoint(null); closeTutor(); }}
          onClose={closeTutor}
        />
      )}
    </div>
  );
}
