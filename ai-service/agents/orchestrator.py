"""
Orchestrator - Central coordinator for the multi-agent system.
Manages conversation state, routes activity flow, persists progress to DB.
"""
import os
import re
import requests

from agents import memory
from agents import exercise as exercise_mod
from agents import leveled_session
from agents.leveled_store import LeveledStore
from agents.tutor import MAX_HISTORY_ENTRIES


# Intent labels returned by the classifier
INTENT_SELECT_PRACTICE = 'select_practice'
INTENT_SELECT_REVIEW = 'select_review'
INTENT_SELECT_DISCUSSION = 'select_discussion'
INTENT_PROVIDE_ANSWER = 'provide_answer'
INTENT_CONTINUE = 'continue'
INTENT_STOP = 'stop'
INTENT_OTHER = 'other'

# How many exchanges before we treat the session as near its context limit
CONTEXT_LIMIT_EXCHANGES = 20
MAX_QUESTIONS_PER_OBJECTIVE = 5
PROGRESS_SAVE_INTERVAL = 3  # save progress every N exchanges as a heartbeat

CHAPTER_QUIZ_QUESTION_COUNT = 15
PRACTICE_EXAM_QUESTION_COUNT = 50

# Courses with no lesson content and a reduced-AI (stats-only) debrief — see
# docs/superpowers/specs/2026-07-13-fourth-class-platform-integration-design.md.
# The AI service only ever sees course_id (never class_code), so membership in
# this fixed set is the simplest correct "is this 4th Class" signal.
FOURTH_CLASS_COURSES = {'4A', '4B'}

def _detect_mode(lesson_id):
    """
    Detect session mode from the lesson_id string.
    Returns 'lesson', 'chapter_quiz', or 'practice_exam'.
    """
    lid = str(lesson_id)
    # '<PAPER>-R<attemptId>': "retry the ones I got wrong" from that attempt.
    if re.match(r'^[A-Z0-9]{2,5}-R\d{1,18}$', lid, re.IGNORECASE):
        return 'retry_wrong'
    if re.match(r'^[A-Z0-9]{2,5}-\d{1,3}-\d{1,3}$', lid, re.IGNORECASE):
        return 'lesson'
    if re.match(r'^[A-Z0-9]{2,5}-\d{1,3}$', lid, re.IGNORECASE):
        return 'chapter_quiz'
    if re.match(r'^[A-Z0-9]{2,5}$', lid, re.IGNORECASE):
        return 'practice_exam'
    return 'lesson'  # numeric id or UUID → lesson


def _retry_parent_id(lesson_id):
    """'2B1-R12' -> 12; None for any other lesson id."""
    m = re.match(r'^[A-Z0-9]{2,5}-R(\d{1,18})$', str(lesson_id), re.IGNORECASE)
    return int(m.group(1)) if m else None


def _question_snapshot(q):
    """
    The question exactly as it was rendered, stored with each answer
    (question_responses.question_snapshot) so attempt history never depends
    on the live questions row, which #138 cutovers edit in place.
    """
    return {
        'question_text': q.get('question_text', ''),
        'options': q.get('options', []),
        'correct_index': q.get('correct_answer'),
        'explanation': q.get('explanation', ''),
        'lesson_code': q.get('lesson_code', ''),
        'topic': q.get('topic', ''),
        'chapter_id': q.get('chapter_id', ''),
    }


def _class_prefix(lesson_id):
    """
    Certification-level digit of a lesson code ('2B1-1-1' → '2'), used to keep
    library search inside the papers the student can actually open. None for a
    numeric id or anything without a leading level digit. A Fourth Class course
    lesson ('C4A-3-2') returns its course code ('C4A'), so the course tutor only
    searches its own course and never the exam-prep papers or another level.
    """
    course = re.match(r'^(C4[AB])(?:-|$)', str(lesson_id).strip(), re.IGNORECASE)
    if course:
        return course.group(1).upper()
    m = re.match(r'^([1-4])[A-Z]', str(lesson_id), re.IGNORECASE)
    return m.group(1) if m else None


def _remember_current_question(state, question):
    """Keep the text and options of the question now on display in session state.

    The display panel renders the question client-side, so without this the
    tutor's system prompt only ever knew that *a* question was showing, never
    which one. Asking "what equation do I use for this question" made the model
    guess from earlier chat and answer about a different problem entirely
    (reported 2026-08-18).
    """
    state['current_question_text'] = (
        question.get('question_text') or question.get('question') or ''
    )
    options = question.get('options') or []
    state['current_question_options'] = [
        f'{chr(65 + i)}. {opt}' for i, opt in enumerate(options)
    ]


def _apply_screen_question(state, screen_question):
    """
    Put the lesson's checkpoint card — the practice question actually on the
    student's screen, as reported by the client — into state for the prompt.

    Clears it when there is none, so a card from an earlier slide can't linger
    in the tutor's head after the student has moved on.
    """
    for key in ('current_question_text', 'current_question_options',
                'current_question_correct_answer', 'last_answer_correct',
                'last_answer_text'):
        state.pop(key, None)
    state['screen_question_present'] = False
    if not isinstance(screen_question, dict) or not screen_question.get('question_text'):
        return
    _remember_current_question(state, screen_question)
    state['screen_question_present'] = True
    selected = screen_question.get('selected_index')
    correct = screen_question.get('correct_answer')
    options = state.get('current_question_options') or []
    if isinstance(selected, int) and isinstance(correct, int):
        state['current_question_correct_answer'] = correct
        state['last_answer_correct'] = selected == correct
        if 0 <= selected < len(options):
            state['last_answer_text'] = options[selected]


class Orchestrator:
    # The leveled practice exam's DB access; overridable in tests.
    leveled_store_factory = LeveledStore

    def __init__(self):
        self.conversation_state = {}
        self._api_key = os.getenv('OPENROUTER_API_KEY')
        self._model = os.getenv('OPENROUTER_MODEL', 'deepseek/deepseek-v4-flash')
        self._base_url = 'https://openrouter.ai/api/v1'

    # ------------------------------------------------------------------
    # Public entry point
    # ------------------------------------------------------------------

    def process(self, user, lesson_id, message, lesson_context, progress,
                tutor, display, researcher, exam_config=None,
                slide_number=None, screen_question=None, exercise=None, elapsed_seconds=None):
        """
        Main entry point — coordinates the full agent pipeline.

        Returns dict with:
        - tutor_response: message from Tutor Agent
        - display_update: content for top section (if any)
        - progress_update: scoring/progress snapshot
        - complexity_level: current complexity level
        - first_name: student's first name
        - action: optional action ('stop', 'warning', None)
        """
        state_key = f'{user}:{lesson_id}'
        mode = _detect_mode(lesson_id)

        # Initialize state for new sessions
        if state_key not in self.conversation_state:
            user_info = researcher.get_user_by_email(user)
            first_name = user_info.get('first_name', 'there')
            complexity = progress.get('complexity_level', 3) if progress else 3

            self.conversation_state[state_key] = {
                'user': user,
                'lesson_id': lesson_id,
                'mode': mode,
                'first_name': first_name,
                'initialized': False,
                'exchange_count': 0,

                # Progress tracking
                'score': progress.get('score', 100) if progress else 100,
                'struggles': list(progress.get('struggles', []) if progress else []),
                'attempts': dict(progress.get('attempts', {}) if progress else {}),
                'complexity_level': complexity,

                # Activity state machine
                'activity': 'greeting',
                'questions_done': 0,
                'session_limit_reached': False,
                'seen_question_ids': [],

                # Objective-practice answer checking. The correct option index
                # of the question currently on display — without this the
                # answer evaluator has nothing to compare against, which is why
                # every attempt used to be recorded as incorrect.
                'current_question_correct_answer': None,
                # Count of practice answers actually evaluated this session.
                # Gates _adjust_complexity so it only moves on real answers,
                # not on every conversational turn.
                'answers_evaluated': 0,
                'last_complexity_eval_at': 0,

                # Staged problem state
                'staged_step': 1,
                'staged_problem_id': None,
                'staged_context': {},
                'staged_step1_answer': None,
                'staged_step2_answer': None,
                'staged_step3_answer': None,

                # Review state
                'review_index': 0,

                # Chat history for LLM context (rolling, max 12 entries)
                'chat_history': [],
                # Full session transcript, untruncated — persisted to the
                # chat_history DB table (distinct from the rolling LLM-context
                # window above, which is capped and never written to disk).
                'full_transcript': [],

                # Profanity tracking
                'profanity_count': 0,

                # Chapter quiz state
                'quiz_questions': [],       # pre-loaded list for the session
                'quiz_index': 0,            # which question we're on
                'quiz_correct': 0,          # running tally
                'quiz_awaiting_feedback': False,
                'quiz_current_correct_answer': None,

                # Practice exam state
                'exam_questions': [],       # pre-loaded list
                'exam_index': 0,
                'exam_results': [],         # list of {chapter_id, correct}
                'exam_phase': 'answering',  # 'answering' or 'debrief'
                # Exam configuration (set once on session init from client)
                'exam_question_count': (exam_config or {}).get('count', PRACTICE_EXAM_QUESTION_COUNT),
                'exam_timed': (exam_config or {}).get('timed', False),
                'exam_lead_magnet': (exam_config or {}).get('lead_magnet', False),
                'exam_mode': (exam_config or {}).get('mode', 'guided'),
            }

            if mode == 'lesson':
                # Resume the saved conversation for this objective. In-process
                # state is lost on every restart and transcripts used to be
                # write-only, so the tutor forgot everything on each deploy.
                prior = researcher.get_chat_history(user, lesson_id)
                self.conversation_state[state_key]['full_transcript'] = list(prior)
                self.conversation_state[state_key]['chat_history'] = prior[-MAX_HISTORY_ENTRIES:]

        state = self.conversation_state[state_key]
        first_name = state['first_name']
        state['exchange_count'] = state.get('exchange_count', 0) + 1
        mode = state.get('mode', 'lesson')

        if mode == 'lesson':
            return self._process_lesson(
                state, message, lesson_context, progress, researcher, tutor,
                slide_number, screen_question, exercise,
            )

        # Route chapter quiz and practice exam modes entirely separately.
        # A retry of wrong answers runs on the chapter-quiz flow.
        if mode in ('chapter_quiz', 'retry_wrong'):
            return self._process_chapter_quiz(
                state, user, lesson_id, message, researcher, display
            )
        if mode == 'practice_exam':
            # examConfig is only sent when the lobby is starting a brand-new exam.
            # A bare 'hello' with no examConfig is a refresh/review and must NOT
            # spin up a new exam (see the DB-restore guard in _process_practice_exam).
            state['_starting_new_exam'] = exam_config is not None
            # A leveled sitting's time-up can arrive after it has already ended (it raced
            # the final answer). Never let it restart the exam or reach the tutor.
            late = self._time_up_after_done(state) if message.strip() == '__time_up__' else None
            if late:
                return late
            # If the lobby is starting a fresh exam (examConfig provided) and the previous
            # session is in the debrief/done state, reset exam-specific state now so that
            # _process_practice_exam sees a clean slate and doesn't re-run the debrief LLM call.
            if exam_config is not None and state.get('exam_done'):
                state['exam_done'] = False
                state['exam_phase'] = 'answering'
                state['exam_questions'] = []
                state['exam_index'] = 0
                state['exam_results'] = []
                state['exam_attempt_id'] = None
                state['exam_question_count'] = exam_config.get('count', PRACTICE_EXAM_QUESTION_COUNT)
                state['exam_timed'] = exam_config.get('timed', False)
                state['exam_lead_magnet'] = exam_config.get('lead_magnet', False)
                state['exam_mode'] = exam_config.get('mode', 'guided')
            return self._process_practice_exam(
                state, user, lesson_id, message, researcher, display, tutor, lesson_context, progress,
                elapsed_seconds=elapsed_seconds,
            )

        # Detect page-reload / session-resume: client sends message='hello' on init.
        # We treat this as a resume if the session is already initialized.
        is_init_hello = message.strip().lower() == 'hello'

        # On first interaction: set up initial display
        display_update = None
        if not state['initialized']:
            initial_context = researcher.extract_key_points(lesson_context)
            initial_context['first_name'] = first_name
            initial_context['lesson_id'] = lesson_id
            initial_context['user'] = user
            state['key_points'] = lesson_context.get('key_points', [])
            display_update = display.create_initial_display(initial_context)
            state['initialized'] = True
        elif is_init_hello:
            # Session already exists (page reload / tab switch).
            # Re-send the appropriate display so the client has fresh content.
            activity = state.get('activity', 'greeting')
            if activity in ('practice', 'staged_problem') and state.get('current_question_id'):
                # Re-emit the current question display so the panel shows it again
                current_q = None
                seen = state.get('seen_question_ids', [])
                if seen:
                    # Re-fetch the most recently seen question
                    questions = researcher.get_questions(
                        lesson_id=lesson_id,
                        complexity_level=5,  # fetch any difficulty
                        question_type='objective_practice',
                        limit=20,
                    )
                    last_id = state.get('current_question_id')
                    for q in questions:
                        if q['id'] == last_id:
                            current_q = q
                            break
                if current_q:
                    _remember_current_question(state, current_q)
                    display_update = display.create_question_display(
                        current_q, max(0, state.get('questions_done', 1) - 1)
                    )
                else:
                    # Fall back to summary display
                    initial_context = researcher.extract_key_points(lesson_context)
                    display_update = display.create_initial_display(initial_context)
            else:
                # Greeting or other mode — re-send the summary display
                initial_context = researcher.extract_key_points(lesson_context)
                display_update = display.create_initial_display(initial_context)

        # Route based on current activity.
        # Skip routing for session-resume hello pings — they just refresh the display.
        is_resume = is_init_hello and state.get('exchange_count', 0) > 1
        state['is_resume'] = is_resume
        if not is_resume:
            display_update, state = self._route_activity(
                state, message, lesson_context, researcher, display, display_update
            )

        # Fetch relevant chunks for this activity and message
        # context_hint: use current question topic if in practice, else the user message
        context_hint = None
        if state.get('activity') in ('practice', 'staged_problem'):
            q = state.get('staged_context') or {}
            context_hint = q.get('topic') or q.get('question_text', '')[:120] or message
        elif state.get('activity') == 'free_discussion':
            context_hint = message
        # greeting / review: context_hint stays None → first-slides fallback

        relevant_chunks = researcher.get_relevant_chunks(
            lesson_code=lesson_id,
            activity=state.get('activity', 'greeting'),
            context_hint=context_hint,
            limit=4,
        )
        state['relevant_chunks'] = relevant_chunks

        # Cross-paper background retrieval.
        # Lessons routinely *reference* a concept that is formally taught in an
        # earlier chapter or a different paper. When a student asks to have one
        # of those recapped, the in-lesson chunks can't answer it and the tutor
        # used to deflect ("that's covered in a later objective"). Instead, the
        # researcher searches the whole library and hands the tutor the source
        # material — research is the researcher's job, not the tutor's.
        state['library_chunks'] = (
            researcher.search_library(
                context_hint=message,
                exclude_lesson_code=lesson_id,
                limit=3,
                class_prefix=_class_prefix(lesson_id),
            )
            if self._wants_library_background(state, message, is_init_hello)
            else []
        )

        # Tell the tutor whether the display panel is actually showing a question right now.
        # This prevents it from saying "the question is above" when only a summary is displayed.
        state['display_is_question'] = (
            isinstance(display_update, dict) and display_update.get('type') == 'question'
        ) or (
            # Also true if awaiting feedback and no display_update override (client keeps current question)
            state.get('awaiting_next_question') and display_update is None
        )

        # Call tutor agent for the conversational response
        tutor_result = tutor.respond(
            user_message=message,
            lesson_context=lesson_context,
            progress=progress,
            state=state,
            first_name=first_name,
        )

        if isinstance(tutor_result, dict):
            tutor_response = tutor_result.get('response', '')
            action = tutor_result.get('action')
        else:
            tutor_response = str(tutor_result)
            action = None

        # If display wasn't set by routing AND we're not in feedback/awaiting mode,
        # check if tutor response suggests a display update.
        # Suppress this during awaiting_next_question — the current question must stay visible.
        if not display_update and not state.get('awaiting_next_question'):
            display_update = display.determine_update(
                state=state,
                tutor_response=tutor_response,
                lesson_context=lesson_context,
            )

        # Track progress changes and persist to DB periodically
        self._update_score(state, message, lesson_context)
        self._adjust_complexity(state)

        if self._should_save_progress(state):
            outcome = self._compute_outcome(state)
            # One-way: only ever pass True (never explicit False), so a fresh
            # review session on an already-completed objective can't uncheck it.
            completed = True if state.get('session_limit_reached') else None
            researcher.save_progress(
                user_email=state['user'],
                lesson_id=state['lesson_id'],
                score=state['score'],
                struggles=state['struggles'],
                attempts=state['attempts'],
                complexity_level=state['complexity_level'],
                outcome=outcome,
                completed=completed,
            )
            researcher.save_chat_history(
                user_email=state['user'],
                lesson_id=state['lesson_id'],
                messages=state.get('full_transcript', []),
            )

        return {
            'tutor_response': tutor_response,
            'display_update': display_update,
            'progress_update': {
                'score': state['score'],
                'struggles': state['struggles'],
                'complexity_level': state['complexity_level'],
            },
            'complexity_level': state['complexity_level'],
            'first_name': first_name,
            'action': action,
        }

    # ------------------------------------------------------------------
    # Lesson-player tutoring
    # ------------------------------------------------------------------

    def _process_lesson(self, state, message, lesson_context, progress,
                        researcher, tutor, slide_number, screen_question, exercise=None):
        """
        One tutor turn in the lesson player: plain Q&A grounded in the slides
        the student has reached.

        The old path ran an activity state machine that sent practice questions
        as `display_update` panels. client-v2 never rendered them, so the tutor
        told students "I've put a question up for you", they saw nothing, and
        it then gave the answer away (first NPS response, 2026-10-13). Lesson
        mode now never emits a display; practice questions reach the student
        only as the lesson's own checkpoint cards, which the client reports
        back as `screen_question`. The state machine below (`_route_activity`
        and friends) is unreachable from here and stays only until the
        redesign's rollout window closes — see
        docs/superpowers/specs/2026-10-13-lesson-tutor-redesign.md.
        """
        user = state['user']
        lesson_id = state['lesson_id']
        state['activity'] = 'free_discussion'
        state['display_is_question'] = False
        state['is_resume'] = False

        state['memory'] = researcher.get_tutor_memory(user)

        if slide_number is not None:
            state['covered'] = researcher.get_slides_through(lesson_id, slide_number)
            state['relevant_chunks'] = []
        else:
            # Older client without slide position: fall back to retrieval.
            state['covered'] = None
            state['relevant_chunks'] = researcher.get_relevant_chunks(
                lesson_code=lesson_id, activity='free_discussion',
                context_hint=message, limit=4,
            )

        state['library_chunks'] = (
            researcher.search_library(
                context_hint=message,
                exclude_lesson_code=lesson_id,
                limit=3,
                class_prefix=_class_prefix(lesson_id),
            )
            if self._wants_library_background(state, message)
            else []
        )

        _apply_screen_question(state, screen_question)
        state['exercise'] = exercise_mod.sanitize(exercise)
        if state['exercise']:
            state['exercise']['asked_before'] = exercise_mod.asked_before(state.get('full_transcript'))

        tutor_result = tutor.respond(
            user_message=message,
            lesson_context=lesson_context,
            progress=progress,
            state=state,
            first_name=state['first_name'],
        )
        if isinstance(tutor_result, dict):
            tutor_response = tutor_result.get('response', '')
            action = tutor_result.get('action')
        else:
            tutor_response = str(tutor_result)
            action = None

        exercise_question = None
        exercise_done = False
        ex = state['exercise']
        if ex:
            tutor_response, exercise_question = exercise_mod.parse_reply(tutor_response)
            if ex['asked'] >= exercise_mod.MAX_QUESTIONS and ex.get('last'):
                # The final pick has been answered. Any block the model added
                # anyway is dropped: the client caps the exercise here.
                exercise_question, exercise_done = None, True
            # The transcript keeps the question as the student saw it, not the
            # raw block, so later turns and the reopened drawer read naturally.
            readable = exercise_mod.as_text(tutor_response, exercise_question)
            for key in ('chat_history', 'full_transcript'):
                turns = state.get(key) or []
                if turns and turns[-1].get('role') == 'assistant':
                    turns[-1]['content'] = readable

        # Every turn, not every third: the transcript is now what a restart
        # resumes from, so a lost turn is a turn the tutor forgets.
        researcher.save_chat_history(
            user_email=user,
            lesson_id=lesson_id,
            messages=state.get('full_transcript', []),
        )

        if memory.should_extract(message, state.get('exchange_count', 0)):
            self._update_memory(state, researcher)

        return {
            'tutor_response': tutor_response,
            'exercise_question': exercise_question,
            'exercise_done': exercise_done,
            'display_update': None,
            'progress_update': {
                'score': state['score'],
                'struggles': state['struggles'],
                'complexity_level': state['complexity_level'],
            },
            'complexity_level': state['complexity_level'],
            'first_name': state['first_name'],
            'action': action,
        }

    def _update_memory(self, state, researcher):
        """Refresh the student's tutor_memory from the latest exchanges."""
        turns = (state.get('full_transcript') or [])[-6:]
        if not turns or not self._api_key:
            return
        current = state.get('memory') or {}
        try:
            response = requests.post(
                f'{self._base_url}/chat/completions',
                headers={
                    'Authorization': f'Bearer {self._api_key}',
                    'Content-Type': 'application/json',
                },
                json={
                    'model': self._model,
                    'max_tokens': 600,
                    'messages': memory.build_extract_messages(current, turns),
                },
                timeout=20,
            )
            response.raise_for_status()
            content = response.json()['choices'][0]['message']['content']
        except Exception as e:
            print(f'Orchestrator._update_memory error: {e}')
            return
        parsed = memory.parse_reply(content)
        if parsed is None:
            return
        updated = memory.normalise(parsed)
        if updated != memory.normalise(current):
            researcher.save_tutor_memory(state['user'], updated)
            state['memory'] = updated

    # ------------------------------------------------------------------
    # Cross-paper background retrieval
    # ------------------------------------------------------------------

    # Openers that mark a message as the student asking to understand
    # something, as opposed to answering a practice question.
    _QUESTION_MARKERS = (
        'what', 'why', 'how', 'when', 'where', 'which', 'who',
        'explain', 'define', 'describe', 'clarify', 'compare',
        'tell me', 'remind me', 'refresh', 'recap', 'go over',
        'difference between', 'mean', 'means', 'meaning',
        'can you', 'could you', 'i forget', "i don't understand",
        'i dont understand', 'not sure what', 'never learned',
    )

    def _wants_library_background(self, state, message, is_init_hello=False):
        """
        Decide whether to spend a library-wide search on this message.

        We search when the student is asking a knowledge question. We skip it
        during staged problems, where the whole point is revealing one step at
        a time and outside material could hand over the next step.
        """
        if is_init_hello:
            return False
        if state.get('activity') == 'staged_problem':
            return False
        return self._is_knowledge_question(message)

    @classmethod
    def _is_knowledge_question(cls, message):
        """True when the message reads as a question about subject matter."""
        if not message:
            return False
        text = str(message).strip().lower()
        if len(text) < 8:
            return False
        if '?' in text:
            return True
        return any(
            text.startswith(marker) or f' {marker} ' in text
            for marker in cls._QUESTION_MARKERS
        )

    # ------------------------------------------------------------------
    # Activity routing
    # ------------------------------------------------------------------

    def _route_activity(self, state, message, lesson_context, researcher, display, display_update):
        """
        Update state based on current activity and user message.
        Returns (display_update, updated_state).
        """
        activity = state.get('activity', 'greeting')

        if activity == 'greeting':
            # Use LLM classifier only here — this is the one branch where we need to
            # distinguish between practice / review / discussion mode selection.
            intent = self._classify_intent(message)

            if intent == INTENT_SELECT_PRACTICE:
                state['activity'] = 'practice'
                display_update = self._load_next_question(state, lesson_context, researcher, display)

            elif intent == INTENT_SELECT_REVIEW:
                state['activity'] = 'review_concepts'
                state['review_index'] = 0

            elif intent == INTENT_SELECT_DISCUSSION:
                state['activity'] = 'free_discussion'

            # Otherwise stay in greeting — tutor LLM will handle the conversation

        elif activity == 'practice':
            if state.get('session_limit_reached'):
                # Limit already enforced; tutor prompt handles the response
                pass
            else:
                # Keyword matching is sufficient here — we only need stop/answer/continue
                intent = self._keyword_classify(message)

                if intent == INTENT_STOP:
                    state['activity'] = 'greeting'

                elif intent == INTENT_PROVIDE_ANSWER:
                    # Evaluate the answer — but DON'T load the next question yet.
                    # The tutor needs to respond first (feedback, correction, etc.)
                    # The current question stays on display while tutor gives feedback.
                    self._evaluate_practice_answer(state, message, lesson_context)
                    state['awaiting_next_question'] = True
                    # display_update stays None → client preserves current question display

                elif intent in (INTENT_CONTINUE, INTENT_SELECT_PRACTICE, INTENT_OTHER) and state.get('awaiting_next_question'):
                    # Student has acknowledged the feedback (or any follow-up message).
                    # Clear feedback mode. If they want another question they'll ask;
                    # if the limit is reached, the prompt handles it.
                    state['awaiting_next_question'] = False
                    state['activity'] = 'greeting'  # Return to greeting between questions
                    # Clear current question so resume doesn't re-display a stale question
                    state['current_question_id'] = None
                    state['current_question_text'] = ''
                    state['current_question_options'] = []
                    if intent == INTENT_SELECT_PRACTICE and not state.get('session_limit_reached'):
                        # They explicitly asked for another — load it now
                        state['activity'] = 'practice'
                        display_update = self._load_next_question(state, lesson_context, researcher, display)

        elif activity == 'staged_problem':
            intent = self._keyword_classify(message)

            if intent == INTENT_STOP:
                state['activity'] = 'greeting'
            else:
                display_update = self._advance_staged_problem(
                    state, message, lesson_context, researcher, display
                )

        elif activity == 'review_concepts':
            intent = self._keyword_classify(message)

            if intent in (INTENT_CONTINUE, INTENT_SELECT_PRACTICE):
                if intent == INTENT_SELECT_PRACTICE:
                    state['activity'] = 'practice'
                    display_update = self._load_next_question(state, lesson_context, researcher, display)
                else:
                    # Advance to next key point
                    state['review_index'] = state.get('review_index', 0) + 1

            elif intent == INTENT_STOP:
                state['activity'] = 'greeting'

        elif activity in ('free_discussion', 'chapter_quiz'):
            intent = self._keyword_classify(message)
            if intent == INTENT_STOP:
                state['activity'] = 'greeting'

        return display_update, state

    # ------------------------------------------------------------------
    # Question loading
    # ------------------------------------------------------------------

    def _load_next_question(self, state, lesson_context, researcher, display):
        """Fetch the next practice question and update display. Returns display_update."""
        lesson_id = state['lesson_id']
        seen = state.get('seen_question_ids', [])

        questions = researcher.get_questions(
            lesson_id=lesson_id,
            complexity_level=state['complexity_level'],
            question_type='objective_practice',
            limit=1,
            exclude_ids=seen if seen else None,
        )

        if not questions:
            # No questions available for this lesson (not yet loaded into DB, or all seen)
            state['session_limit_reached'] = True
            state['no_questions_available'] = True
            # Fall back to discussion mode so the tutor doesn't try to present a question
            state['activity'] = 'free_discussion'
            return None

        question = questions[0]
        state['current_question_id'] = question['id']
        state['current_question_difficulty'] = question.get('difficulty', 3)
        # Carry the correct option index alongside the question — the answer
        # evaluator needs it and has no other route back to the question row.
        state['current_question_correct_answer'] = question.get('correct_answer')
        _remember_current_question(state, question)
        state['seen_question_ids'].append(question['id'])

        # Check if this is a multi-step problem
        if question.get('step_data') and question['step_data'].get('steps'):
            state['activity'] = 'staged_problem'
            state['staged_step'] = 1
            state['staged_problem_id'] = question['id']
            state['staged_context'] = question
            state['staged_step1_answer'] = None
            state['staged_step2_answer'] = None
            state['staged_step3_answer'] = None

        return display.create_question_display(question, state['questions_done'])

    # ------------------------------------------------------------------
    # Staged problem progression
    # ------------------------------------------------------------------

    def _advance_staged_problem(self, state, message, lesson_context, researcher, display):
        """Advance through staged problem steps. Returns display_update."""
        staged_context = state.get('staged_context', {})
        step_data = staged_context.get('step_data', {}) or {}
        steps = step_data.get('steps', [])
        current_step = state.get('staged_step', 1)

        # Record the answer for this step
        answer_key = f'staged_step{current_step}_answer'
        state[answer_key] = message

        # Check if this answer is correct (basic evaluation)
        correct = self._evaluate_staged_step(current_step, message, steps)

        if correct:
            if current_step >= len(steps):
                # All steps complete
                state['questions_done'] += 1
                state['activity'] = 'practice'  # return to practice mode (may hit limit)
                if state['questions_done'] >= MAX_QUESTIONS_PER_OBJECTIVE:
                    state['session_limit_reached'] = True

                # Track attempt as correct
                q_id = str(state.get('staged_problem_id', 'staged'))
                if q_id not in state['attempts']:
                    state['attempts'][q_id] = {'count': 1, 'correct': True}
                else:
                    state['attempts'][q_id]['correct'] = True
                # Counts as an evaluated answer so _adjust_complexity gets to run.
                state['answers_evaluated'] = state.get('answers_evaluated', 0) + 1

                return None  # Tutor generates completion message
            else:
                # Advance to next step
                state['staged_step'] = current_step + 1
        # If wrong, staged_step stays the same; tutor will generate guidance

        # Return updated display (same question, same step or next step)
        return display.create_question_display(staged_context, state['questions_done'])

    def _evaluate_staged_step(self, step_num, message, steps):
        """
        Basic correctness check for a staged step.
        For formula choice: check if message mentions the correct formula identifier.
        For others: accept any non-trivial response and let the LLM evaluate quality.
        """
        if not steps or step_num > len(steps):
            return True

        step = steps[step_num - 1]
        step_type = step.get('type', '')
        message_lower = message.lower().strip()

        if step_type == 'formula_choice':
            correct = str(step.get('correct', '')).lower()
            return correct in message_lower

        elif step_type == 'unit_check':
            expected = str(step.get('answer', '')).lower()
            if expected in ('yes', 'no'):
                return expected in message_lower

        # For substitution and final answer: accept any substantive reply
        # The LLM tutor evaluates quality and provides feedback
        return len(message.strip()) > 2

    # ------------------------------------------------------------------
    # Practice answer evaluation (non-staged MC)
    # ------------------------------------------------------------------

    def _evaluate_practice_answer(self, state, message, lesson_context):
        """Evaluate a multiple-choice practice answer and update score/attempts."""
        q_id = str(state.get('current_question_id', 'unknown'))

        if q_id not in state['attempts']:
            state['attempts'][q_id] = {'count': 0, 'correct': False, 'last_answer': ''}

        state['attempts'][q_id]['count'] += 1
        state['attempts'][q_id]['last_answer'] = message

        # Compare against the question's correct option index, stashed on state
        # by _load_next_question. Reuses the same parser the exam and chapter
        # quiz paths already use, so 'b', 'B', '2', 'I think it's B' all work.
        correct_index = state.get('current_question_correct_answer')
        if correct_index is not None:
            is_correct = self._evaluate_mc_answer(message, correct_index)
            # Sticky: a question answered correctly stays correct even if the
            # student then talks through it again.
            if is_correct:
                state['attempts'][q_id]['correct'] = True
            # Hand the graded verdict to the prompt. Without it the tutor wrote
            # its feedback paragraph blind and had to re-derive the answer to
            # have anything to say — on a calculation question that is live
            # arithmetic against a question whose answer we already know.
            state['last_answer_correct'] = is_correct
            state['last_answer_text'] = message

        state['answers_evaluated'] = state.get('answers_evaluated', 0) + 1

        state['questions_done'] += 1
        if state['questions_done'] >= MAX_QUESTIONS_PER_OBJECTIVE:
            state['session_limit_reached'] = True

    # ------------------------------------------------------------------
    # Score and complexity
    # ------------------------------------------------------------------

    def _update_score(self, state, message, lesson_context):
        """Recompute the session score as the share of questions answered correctly.

        Persisted to user_progress.score and read back by _compute_outcome. With
        no questions answered yet the score stays at its initial value rather
        than reporting a misleading 0.
        """
        attempts = state.get('attempts') or {}
        if not attempts:
            return

        correct_count = sum(1 for a in attempts.values() if a.get('correct'))
        state['score'] = int(round(100 * correct_count / len(attempts)))

    def _adjust_complexity(self, state):
        """Adjust complexity level (1-5) based on performance.

        Only moves when a new answer has actually been evaluated. This runs on
        every message, so without that gate a run of conversational turns after
        a single wrong answer would decrement the level once per turn — which is
        how live students ended up pinned at complexity 1, cutting them off from
        the difficulty-3+ half of the question bank.
        """
        attempts = state.get('attempts') or {}
        if not attempts:
            return

        answers_evaluated = state.get('answers_evaluated', 0)
        if answers_evaluated <= state.get('last_complexity_eval_at', 0):
            return
        state['last_complexity_eval_at'] = answers_evaluated

        total = sum(a.get('count', 1) for a in attempts.values())
        avg_attempts = total / len(attempts)
        correct_count = sum(1 for a in attempts.values() if a.get('correct'))
        accuracy = correct_count / len(attempts)

        if accuracy > 0.8 and avg_attempts < 1.5:
            state['complexity_level'] = min(5, state['complexity_level'] + 1)
        elif accuracy < 0.5 or avg_attempts > 2:
            state['complexity_level'] = max(1, state['complexity_level'] - 1)

    # ------------------------------------------------------------------
    # Progress persistence helpers
    # ------------------------------------------------------------------

    def _should_save_progress(self, state):
        """Return True when progress should be persisted to DB."""
        exchange_count = state.get('exchange_count', 0)
        # Save on every PROGRESS_SAVE_INTERVAL exchanges, or when a question was just answered
        questions_done = state.get('questions_done', 0)
        last_saved_at = state.get('last_saved_at_questions', 0)

        if questions_done > last_saved_at:
            state['last_saved_at_questions'] = questions_done
            return True

        if exchange_count % PROGRESS_SAVE_INTERVAL == 0:
            return True

        return False

    def _compute_outcome(self, state):
        """Map state to an outcome label for the user_progress record."""
        score = state.get('score', 100)
        questions_done = state.get('questions_done', 0)
        activity = state.get('activity', 'greeting')

        if activity in ('greeting',) and questions_done == 0:
            return None  # Don't overwrite a prior outcome if student hasn't done anything yet

        if score >= 80 and questions_done >= 1:
            return 'strong'
        if score < 50:
            return 'struggled'
        return None  # in progress — don't write an outcome yet

    # ------------------------------------------------------------------
    # Chapter quiz flow
    # ------------------------------------------------------------------

    def _process_chapter_quiz(self, state, user, lesson_id, message, researcher, display):
        """
        Drive the chapter quiz session.
        - Pre-loads CHAPTER_QUIZ_QUESTION_COUNT random chapter_quiz questions once.
        - One question per turn, immediate right/wrong feedback from the LLM.
        - Records each response silently.
        - After all questions: summary debrief.
        """
        first_name = state['first_name']

        # Parse chapter context from lesson_id e.g. '2B1-1'. A retry
        # ('2B1-R12') has no single chapter: each question keeps its own.
        retry_parent = _retry_parent_id(lesson_id)
        parts = lesson_id.split('-')
        course_id = parts[0] if parts else lesson_id
        chapter_id = lesson_id if retry_parent is None else None  # e.g. '2B1-1'

        # Load questions on first message
        if not state['quiz_questions'] and not state.get('quiz_done'):
            if retry_parent is None:
                qs = researcher.get_chapter_quiz_questions(chapter_id, limit=CHAPTER_QUIZ_QUESTION_COUNT)
            elif not state.get('retry_loaded'):
                state['retry_loaded'] = True
                parent, qs = researcher.get_retry_questions(user, retry_parent, course_id)
                state['retry_parent'] = parent
            else:
                qs = []
            state['quiz_questions'] = qs
            state['quiz_index'] = 0
            state['quiz_correct'] = 0
            state['quiz_awaiting_feedback'] = False
            state['quiz_attempt_id'] = None
            state['quiz_chapter_stats'] = {}

        questions = state['quiz_questions']
        idx = state['quiz_index']
        total = len(questions)

        # ---- Handle debrief phase ----
        if state.get('quiz_done'):
            if self._is_exam_retry(message):
                if retry_parent is not None:
                    return self._restart_retry(state, researcher, user, course_id, first_name)
                return self._reset_and_start_quiz(state, researcher, chapter_id, first_name)
            return self._build_chapter_quiz_debrief(state, first_name)

        # ---- No questions available ----
        if not questions and retry_parent is not None:
            if state.get('retry_parent') is None:
                text = (f"Sorry {first_name}, I couldn't find that attempt. "
                        "Head to Past attempts and pick it from your list.")
            else:
                text = (f"Those questions have since been replaced with updated ones, {first_name}, "
                        "so there's nothing left to retry from that attempt. "
                        "A fresh chapter quiz or practice exam will cover the current material.")
            return {
                'tutor_response': text,
                'display_update': None,
                'progress_update': {},
                'complexity_level': state['complexity_level'],
                'first_name': first_name,
                'action': None,
                'mode': 'chapter_quiz',
            }
        if not questions:
            return {
                'tutor_response': (
                    f"Sorry {first_name}, I couldn't find any quiz questions for this chapter yet. "
                    "Check back soon, or head back to the lessons to keep studying."
                ),
                'display_update': None,
                'progress_update': {},
                'complexity_level': state['complexity_level'],
                'first_name': first_name,
                'action': None,
                'mode': 'chapter_quiz',
            }

        # ---- Feedback on previous answer ----
        if state['quiz_awaiting_feedback']:
            current_q = questions[idx - 1]  # question we just asked
            correct_answer = state['quiz_current_correct_answer']
            correct_index = current_q['correct_answer']
            options = current_q['options']
            correct_text = options[correct_index] if options and correct_index < len(options) else '?'
            explanation = current_q.get('explanation', '')

            # Parse what the student selected
            student_correct = self._evaluate_mc_answer(message, correct_index)
            selected_index = self._parse_mc_selected_index(message)
            state.setdefault('quiz_review', []).append({
                'question_text': current_q.get('question_text', ''),
                'options': options,
                'correct_index': correct_index,
                'selected_index': selected_index,
                'correct': student_correct,
                'explanation': explanation,
            })

            # Record response silently. One attempt per sitting, opened on
            # the first answer (see _record_exam_answer). Retries get their
            # own session_type so they stay out of chapter-quiz pass gates,
            # lobby quiz stats and adaptive weighting (migration 036).
            is_retry = retry_parent is not None
            parent = state.get('retry_parent') or {}
            q_chapter = (current_q.get('chapter_id') or None) if is_retry else chapter_id
            if not state.get('quiz_attempt_id'):
                state['quiz_attempt_id'] = researcher.start_attempt(
                    user, course_id, 'retry_wrong' if is_retry else 'chapter_quiz',
                    question_count=total,
                    chapter_id=parent.get('chapter_id') if is_retry else chapter_id,
                    parent_attempt_id=parent.get('id') if is_retry else None,
                )
            stats = state.setdefault('quiz_chapter_stats', {}).setdefault(
                q_chapter or 'Unknown', {'correct': 0, 'total': 0})
            stats['total'] += 1
            if student_correct:
                stats['correct'] += 1
            researcher.record_response(
                user_email=user,
                question_id=current_q['id'],
                session_type='retry_wrong' if is_retry else 'chapter_quiz',
                course_id=course_id,
                chapter_id=q_chapter,
                correct=student_correct,
                selected_index=selected_index,
                attempt_id=state.get('quiz_attempt_id'),
                position=idx,
                question_snapshot=_question_snapshot(current_q),
            )

            if student_correct:
                state['quiz_correct'] += 1
                feedback_prefix = f"Correct! "
            else:
                correct_label = chr(65 + correct_index)
                feedback_prefix = f"Not quite — the correct answer was **{correct_label}. {correct_text}**. "
                # Track missed topic
                topic = current_q.get('topic', '')
                if topic:
                    state.setdefault('quiz_topics_missed', []).append(topic)

            if explanation:
                feedback = feedback_prefix + explanation
            else:
                feedback = feedback_prefix

            state['quiz_awaiting_feedback'] = False

            # If this was the last question, return the full debrief now —
            # no second round-trip required to see the result.
            if idx >= total:
                state['quiz_done'] = True
                # Finished here, at the one transition into quiz_done, not in
                # _build_chapter_quiz_debrief, which also runs on every resume.
                score = state['quiz_correct']
                researcher.finish_attempt(
                    state.get('quiz_attempt_id'), score,
                    int(score / total * 100) if total else 0,
                    {cid: dict(v) for cid, v in state.get('quiz_chapter_stats', {}).items()},
                )
                return self._build_chapter_quiz_debrief(state, first_name)

            # Load next question
            next_q = questions[idx]
            display_update = self._build_quiz_question_display(next_q, idx, total)
            state['quiz_awaiting_feedback'] = True
            state['quiz_current_correct_answer'] = next_q['correct_answer']
            state['quiz_index'] = idx + 1

            feedback += f"\n\n*Question {idx + 1} of {total} is ready — give it your best shot.*"
            return {
                'tutor_response': feedback,
                'display_update': display_update,
                'progress_update': {},
                'complexity_level': state['complexity_level'],
                'first_name': first_name,
                'action': None,
                'mode': 'chapter_quiz',
            }

        # ---- Present next question (or first question) ----
        q = questions[idx]
        display_update = self._build_quiz_question_display(q, idx, total)
        state['quiz_awaiting_feedback'] = True
        state['quiz_current_correct_answer'] = q['correct_answer']
        state['quiz_index'] = idx + 1

        if idx == 0 and retry_parent is not None:
            intro = (
                f"Let's take another run at the **{total} question{'s' if total != 1 else ''}** "
                f"you missed, {first_name}. These are the current versions of each question, "
                f"one at a time, with feedback after each. Here's question 1."
            )
        elif idx == 0:
            intro = (
                f"Let's get into it, {first_name}! Here's your Chapter Quiz — "
                f"**{total} questions**, one at a time. I'll give you feedback after each one. "
                f"There's no grade, just a quick read on where you stand. Ready? Here's question 1."
            )
        else:
            intro = f"*Question {idx + 1} of {total}:*"

        return {
            'tutor_response': intro,
            'display_update': display_update,
            'progress_update': {},
            'complexity_level': state['complexity_level'],
            'first_name': first_name,
            'action': None,
            'mode': 'chapter_quiz',
        }

    def _build_chapter_quiz_debrief(self, state, first_name):
        """
        Score + full question review for a finished chapter quiz. Called both
        immediately after the last question is answered and on resume (a
        follow-up message after quiz_done that isn't a retry trigger) — same
        content either way, no second round-trip needed to see it.
        """
        correct = state['quiz_correct']
        total = len(state['quiz_questions'])
        score_pct = int(correct / total * 100) if total else 0
        topics_missed = state.get('quiz_topics_missed', [])
        missed_str = ', '.join(topics_missed) if topics_missed else 'none in particular'
        summary = (
            f"Quiz complete, {first_name}! You got **{correct} out of {total}** "
            f"({score_pct}%).\n\n"
        )
        if score_pct >= 80:
            summary += f"Great work — you're clearly solid on this chapter. {missed_str != 'none in particular' and f'A quick look at **{missed_str}** would round things out nicely.' or ''}"
        elif score_pct >= 60:
            summary += f"Decent foundation. Worth revisiting **{missed_str}** before the practice exam — those topics came up in your wrong answers."
        else:
            summary += f"There's room to strengthen this chapter. I'd recommend going back through **{missed_str}** — those are the areas where you dropped marks. The practice exam will also help reinforce them."

        return {
            'tutor_response': summary,
            'display_update': {
                'type': 'quiz_done', 'title': 'Chapter Quiz Complete',
                'score': correct, 'total': total, 'score_pct': score_pct,
                'question_review': state.get('quiz_review', []),
                'attempt_id': state.get('quiz_attempt_id'),
            },
            'progress_update': {},
            'complexity_level': state['complexity_level'],
            'first_name': first_name,
            'action': None,
            'mode': 'chapter_quiz',
        }

    def _restart_retry(self, state, researcher, user, course_id, first_name):
        """'Retry' at the end of a retry: serve what was still wrong this time,
        as a new retry_wrong attempt whose parent is the one just finished."""
        just_done = state.get('quiz_attempt_id')
        parent, qs = (researcher.get_retry_questions(user, just_done, course_id)
                      if just_done else (None, []))
        if not qs:
            return {
                'tutor_response': (
                    f"Nothing left to retry, {first_name}: you got every one right this time. "
                    "A fresh chapter quiz or practice exam is a good next step."
                ),
                'display_update': None,
                'progress_update': {},
                'complexity_level': state.get('complexity_level', 3),
                'first_name': first_name,
                'action': None,
                'mode': 'chapter_quiz',
            }
        state['retry_parent'] = parent
        n = len(qs)
        return self._reset_and_start_quiz(
            state, researcher, None, first_name, questions=qs,
            intro=(f"Another run at the **{n} question{'s' if n != 1 else ''}** you still missed, "
                   f"{first_name}. Here's question 1."),
        )

    def _reset_and_start_quiz(self, state, researcher, chapter_id, first_name, questions=None, intro=None):
        """Chapter-quiz retry — mirrors _reset_and_start_exam's pattern exactly
        (chat-message-triggered, not a remount: QuizExamView's init effect
        only fires once per mount, so a fresh question set has to arrive via
        the same in-place state-update path every other answer uses)."""
        qs = questions if questions is not None else researcher.get_chapter_quiz_questions(
            chapter_id, limit=CHAPTER_QUIZ_QUESTION_COUNT)
        if not qs:
            return {
                'tutor_response': f"Sorry {first_name}, I couldn't load new quiz questions for this chapter right now. Please try again in a moment.",
                'display_update': None,
                'progress_update': {},
                'complexity_level': state.get('complexity_level', 3),
                'first_name': first_name,
                'action': None,
                'mode': 'chapter_quiz',
            }

        state['quiz_questions'] = qs
        state['quiz_correct'] = 0
        state['quiz_done'] = False
        state['quiz_attempt_id'] = None
        state['quiz_chapter_stats'] = {}
        state['quiz_topics_missed'] = []
        state['quiz_review'] = []
        state['quiz_awaiting_feedback'] = True
        state['quiz_current_correct_answer'] = qs[0]['correct_answer']
        state['quiz_index'] = 1

        display_update = self._build_quiz_question_display(qs[0], 0, len(qs))
        intro = intro or (
            f"Fresh chapter quiz, {first_name}! **{len(qs)} questions**, one at a time, "
            f"randomly selected — here's question 1."
        )
        return {
            'tutor_response': intro,
            'display_update': display_update,
            'progress_update': {},
            'complexity_level': state['complexity_level'],
            'first_name': first_name,
            'action': None,
            'mode': 'chapter_quiz',
        }

    def _build_quiz_question_display(self, q, idx, total):
        options = q.get('options', [])
        formatted = [{'label': chr(65 + i), 'text': opt} for i, opt in enumerate(options)]
        return {
            'type': 'question',
            'title': f'Question {idx + 1} of {total}',
            'question': q.get('question_text', ''),
            'options': formatted,
            'topic': q.get('topic', ''),
            'question_id': q['id'],
        }

    # ------------------------------------------------------------------
    # Practice exam flow
    # ------------------------------------------------------------------

    def _process_practice_exam(self, state, user, lesson_id, message,
                                researcher, display, tutor, lesson_context, progress, elapsed_seconds=None):
        """
        Drive the adaptive practice exam session.
        - Pre-loads PRACTICE_EXAM_QUESTION_COUNT questions with chapter weighting.
        - Questions presented one at a time with NO per-question feedback.
        - Records each answer silently.
        - After all questions: LLM generates full chapter-level debrief.
        """
        first_name = state['first_name']
        course_id = lesson_id  # e.g. '2B1'

        # Refresh / review resume: a bare 'hello' with no fresh examConfig and no
        # exam in progress means the page reloaded (or the lobby "Review most
        # recent results" opened) after the in-memory session was lost (e.g. an
        # AI-service restart). Restore the last debrief from the DB instead of
        # starting a brand-new exam. New exams always carry examConfig, so this
        # never hijacks a genuine start.
        if (message.strip().lower() == 'hello'
                and not state.get('_starting_new_exam')
                and not state.get('exam_questions')
                and not state.get('exam_done')):
            db_debrief = researcher.get_last_debrief(user, course_id)
            if db_debrief:
                state['exam_done'] = True
                state['exam_phase'] = 'debrief'
                state['last_debrief'] = db_debrief
                return {
                    'tutor_response': db_debrief.get('tutor_response', ''),
                    'display_update': db_debrief.get('display_update'),
                    'progress_update': {},
                    'complexity_level': state['complexity_level'],
                    'first_name': first_name,
                    'action': None,
                    'mode': 'practice_exam',
                }

        # Load questions on first message
        if not state['exam_questions'] and not state.get('exam_done'):
            qs, _weights = self._select_exam_questions(state, user, course_id, researcher)
            state['exam_questions'] = qs
            state['exam_index'] = 0
            state['exam_results'] = []
            state['exam_phase'] = 'answering'

        questions = state['exam_questions']
        idx = state['exam_index']
        total = len(questions)

        # ---- Debrief phase ----
        if state.get('exam_done') or state.get('exam_phase') == 'debrief':
            if message.strip() == '__time_up__':
                return self._time_up_after_done(state) or self._exam_noop(state, first_name)
            if self._is_exam_retry(message):
                return self._reset_and_start_exam(
                    state, user, course_id, first_name, researcher, display
                )
            # Page-refresh / session-resume 'hello': return cached debrief without re-running LLM.
            if message.strip().lower() == 'hello' and state.get('last_debrief'):
                cached = state['last_debrief']
                return {
                    'tutor_response': cached.get('tutor_response', ''),
                    'display_update': cached.get('display_update'),
                    'progress_update': {},
                    'complexity_level': state['complexity_level'],
                    'first_name': first_name,
                    'action': None,
                    'mode': 'practice_exam',
                }
            # First arrival at the debrief (no cached result yet): generate it.
            if not state.get('last_debrief'):
                return self._generate_exam_debrief(
                    state, user, course_id, first_name, researcher, tutor, lesson_context, progress
                )
            # Otherwise the student is asking a follow-up question about their
            # results — answer it as a normal tutoring turn (the debrief prompt
            # invites this), and keep the results panel on screen unchanged.
            return self._answer_exam_followup(
                state, user, course_id, first_name, message,
                researcher, tutor, lesson_context, progress
            )

        # ---- No questions ----
        if not questions:
            return {
                'tutor_response': (
                    f"Sorry {first_name}, I couldn't load exam questions for {course_id} right now. "
                    "Please try again in a moment."
                ),
                'display_update': None,
                'progress_update': {},
                'complexity_level': state['complexity_level'],
                'first_name': first_name,
                'action': None,
                'mode': 'practice_exam',
            }

        # ---- Record answer for previous question ----
        # `idx > 0` is the whole guard. The turn that opens an exam is always
        # the turn where exam_index is still 0, so the lobby's 'hello' can
        # never be scored as an answer. There used to be a second condition on
        # `state['exam_init_hello']`, a flag set when question 1 was served and
        # cleared only AFTER this check ran on the following turn — which meant
        # the answer to question 1 was silently discarded on every exam ever
        # taken (100-question exams recorded 99, 50 recorded 49). Reported
        # 2026-08-11 by a student on the free 2A2 exam; see
        # tests/test_practice_exam_answer_count.py.
        leveled = state.get('exam_engine') == 'leveled'
        # Leveled sitting: a page refresh re-sends 'hello'; show the current question
        # again instead of scoring 'hello' as its answer.
        if leveled and idx > 0 and message.strip().lower() == 'hello':
            q = questions[idx - 1]
            return {
                'tutor_response': None,
                'display_update': self._build_exam_question_display(q, idx - 1, total, state),
                'progress_update': {},
                'complexity_level': state['complexity_level'],
                'first_name': first_name,
                'action': None,
                'mode': 'practice_exam',
                'exam_progress': {'current': idx, 'total': total},
            }
        # Leveled sitting: time ran out. Every unanswered question counts as wrong.
        if leveled and message.strip() == '__time_up__':
            self._leveled_time_up(state, user, course_id, researcher)
            state['exam_done'] = True
            state['exam_phase'] = 'debrief'
            return self._generate_exam_debrief(
                state, user, course_id, first_name, researcher, tutor, lesson_context, progress
            )

        if idx > 0:
            self._record_exam_answer(state, user, course_id, message, researcher)
            # Timed sittings: the student's clock (pauses excluded) when they answered.
            state['exam_results'][-1]['elapsed_s'] = elapsed_seconds

        # ---- Transition to debrief ----
        if idx >= total:
            state['exam_done'] = True
            state['exam_phase'] = 'debrief'
            return self._generate_exam_debrief(
                state, user, course_id, first_name, researcher, tutor, lesson_context, progress
            )

        # ---- Present next question ----
        q = questions[idx]
        display_update = self._build_exam_question_display(q, idx, total, state)
        state['exam_index'] = idx + 1

        if idx == 0 and leveled:
            intro = (
                f"Welcome to your {course_id} {self._mode_title(state)}, {first_name}! "
                f"You'll get **{total} questions** following the typical real-exam topic mix, "
                f"{self._mode_blurb(state)}. Just select your answer for each one — "
                f"your results by topic come at the end. Let's begin."
            )
        elif idx == 0:
            intro = (
                f"Welcome to your {course_id} Practice Exam, {first_name}! "
                f"You'll get **{total} questions** from across all chapters. "
                f"Just select your answer for each one — I'll save the feedback for the end "
                f"so you can work through it at exam pace. Let's begin."
            )
        else:
            intro = ''  # No commentary between questions in exam mode

        return {
            'tutor_response': intro if intro else None,
            'display_update': display_update,
            'progress_update': {},
            'complexity_level': state['complexity_level'],
            'first_name': first_name,
            'action': None,
            'mode': 'practice_exam',
            'exam_progress': {'current': idx + 1, 'total': total},
        }

    def _build_exam_question_display(self, q, idx, total, state=None):
        options = q.get('options', [])
        formatted = [{'label': chr(65 + i), 'text': opt} for i, opt in enumerate(options)]
        if state and state.get('exam_engine') == 'leveled':
            names = {g['topic_key']: g['display_name'] for g in state['leveled']['groups']}
            return {
                'type': 'exam_question',
                'title': f'Question {idx + 1} of {total}',
                'question': q.get('question_text', ''),
                'options': formatted,
                'topic': names.get(q.get('topic_key'), ''),
                'engine': 'leveled',
                'question_id': q['id'],
                'progress': {'current': idx + 1, 'total': total},
                **({'timing': {'limit_s': state['leveled']['time_limit_s'],
                               'max_count': state['leveled']['max_count'],
                               'mode': state['leveled'].get('mode', 'guided'),
                               # A refreshed page resumes the clock from the last answer.
                               'elapsed_s': next((r['elapsed_s'] for r in reversed(state.get('exam_results') or [])
                                                  if r.get('elapsed_s') is not None), None)}}
                   if state.get('exam_timed') else {}),
            }
        return {
            'type': 'exam_question',
            'title': f'Question {idx + 1} of {total}',
            'question': q.get('question_text', ''),
            'options': formatted,
            'topic': q.get('topic', ''),
            'chapter_id': q.get('chapter_id', ''),
            'question_id': q['id'],
            'progress': {'current': idx + 1, 'total': total},
        }

    def _parse_lesson_code(self, lesson_code, fallback_chapter_id=''):
        """
        Parse '2B1-3-2' → ('3', '2').  Returns ('?', '?') if unparseable.
        Falls back to chapter_id suffix if lesson_code is empty.
        """
        parts = lesson_code.split('-') if lesson_code else []
        if len(parts) == 3:
            return parts[1], parts[2]
        # Fallback: derive chapter number from chapter_id tail
        fb_parts = fallback_chapter_id.split('-') if fallback_chapter_id else []
        chap = fb_parts[-1] if len(fb_parts) >= 2 else '?'
        return chap, '?'

    def _group_wrong_by_objective(self, results):
        """
        Group wrong answers by objective key (lesson_code, or chapter_id as fallback).
        Returns {key: {lesson_code, chapter_id, topic, explanation, count}}
        """
        by_objective = {}
        for r in results:
            if r['correct']:
                continue
            key = r.get('lesson_code') or r.get('chapter_id', 'unknown')
            if key not in by_objective:
                by_objective[key] = {
                    'lesson_code': r.get('lesson_code', ''),
                    'chapter_id': r.get('chapter_id', ''),
                    'topic': r.get('topic', ''),
                    'explanation': r.get('explanation', ''),
                    'count': 0,
                    'start_slide': None,
                }
            by_objective[key]['count'] += 1
            # Several missed questions can share an objective. Open at the
            # earliest of them, so the student lands before every concept they
            # got wrong and reads forward, rather than past some of it.
            slide = r.get('earliest_slide')
            if isinstance(slide, int):
                current = by_objective[key]['start_slide']
                by_objective[key]['start_slide'] = (
                    slide if current is None else min(current, slide)
                )
            # Keep first non-empty explanation
            if not by_objective[key]['explanation'] and r.get('explanation'):
                by_objective[key]['explanation'] = r['explanation']
        return by_objective

    def _call_llm_for_teaching_tips(self, prompt, expected_count):
        """
        Single batched LLM call that returns teaching tips for all missed objectives.
        Returns dict {1: 'tip text', 2: 'tip text', ...}.
        Falls back to empty dict on any error.
        """
        if not self._api_key or expected_count == 0:
            return {}
        try:
            session = requests.Session()
            session.headers.update({
                'Authorization': f'Bearer {self._api_key}',
                'Content-Type': 'application/json',
            })
            response = session.post(
                f'{self._base_url}/chat/completions',
                json={
                    'model': self._model,
                    'max_tokens': max(150, 100 * expected_count),
                    'messages': [
                        {
                            'role': 'system',
                            'content': 'You are an expert 2nd Class Power Engineering instructor.',
                        },
                        {'role': 'user', 'content': prompt},
                    ],
                },
                timeout=30,
            )
            response.raise_for_status()
            content = response.json()['choices'][0]['message']['content'].strip()

            # Parse numbered list: "1. tip\n\n2. tip"
            tips = {}
            pattern = re.compile(
                r'^\s*(\d+)\.\s+(.+?)(?=^\s*\d+\.|\Z)',
                re.MULTILINE | re.DOTALL,
            )
            for m in pattern.finditer(content):
                tips[int(m.group(1))] = m.group(2).strip()
            return tips

        except Exception as e:
            print(f'Orchestrator._call_llm_for_teaching_tips error: {e}')
            return {}

    def _call_llm_for_distractor_coaching(self, prompt, expected_count):
        """
        Single batched LLM call returning distractor-trap coaching for wrong
        answers on a lead-magnet exam. Returns dict {1: 'coaching text', ...}.
        Falls back to empty dict on any error.
        """
        if not self._api_key or expected_count == 0:
            return {}
        try:
            session = requests.Session()
            session.headers.update({
                'Authorization': f'Bearer {self._api_key}',
                'Content-Type': 'application/json',
            })
            response = session.post(
                f'{self._base_url}/chat/completions',
                json={
                    'model': self._model,
                    'max_tokens': max(150, 100 * expected_count),
                    'messages': [
                        {
                            'role': 'system',
                            'content': 'You are an expert 2nd Class Power Engineering instructor explaining why a wrong multiple-choice answer looked tempting.',
                        },
                        {'role': 'user', 'content': prompt},
                    ],
                },
                timeout=30,
            )
            response.raise_for_status()
            content = response.json()['choices'][0]['message']['content'].strip()

            # Parse numbered list: "1. coaching\n\n2. coaching"
            tips = {}
            pattern = re.compile(
                r'^\s*(\d+)\.\s+(.+?)(?=^\s*\d+\.|\Z)',
                re.MULTILINE | re.DOTALL,
            )
            for m in pattern.finditer(content):
                tips[int(m.group(1))] = m.group(2).strip()
            return tips

        except Exception as e:
            print(f'Orchestrator._call_llm_for_distractor_coaching error: {e}')
            return {}

    def _compute_chapter_allocations(self, chapters, total, weights):
        """
        Distribute `total` questions across chapters.
        Chapters with lower accuracy get more questions.
        Returns { chapter_id: count }
        """
        if not weights:
            base = total // len(chapters)
            remainder = total % len(chapters)
            alloc = {c: base for c in chapters}
            for i, c in enumerate(chapters):
                if i < remainder:
                    alloc[c] += 1
            return alloc

        raw_weights = {}
        for c in chapters:
            if c in weights:
                raw_weights[c] = 1.0 - weights[c]['accuracy']
            else:
                raw_weights[c] = 0.5

        total_weight = sum(raw_weights.values())
        if total_weight == 0:
            total_weight = 1.0

        # Guaranteeing 1 question per chapter only makes sense when there are
        # enough requested questions to cover every chapter — 2nd/3rd Class
        # papers always had fewer chapters than the smallest exam-count
        # option (25), so this was never exercised. 4th Class papers have
        # 55-56 chapters: with the floor forced to 1 regardless of `total`,
        # a 25- or 50-question exam always came out as 55/56 questions
        # instead, silently ignoring the student's chosen count. When there
        # are more chapters than requested questions, drop the floor to 0 so
        # the weighted distribution (favoring low-accuracy chapters) can
        # actually add up to `total`.
        min_per_chapter = 1 if total >= len(chapters) else 0
        reserved = min_per_chapter * len(chapters)
        distributable = max(0, total - reserved)

        alloc = {c: min_per_chapter for c in chapters}
        for c in chapters:
            extra = round(distributable * raw_weights[c] / total_weight)
            alloc[c] += extra

        current_total = sum(alloc.values())
        diff = total - current_total
        if diff != 0:
            sorted_chapters = sorted(chapters, key=lambda c: raw_weights[c], reverse=True)
            for c in sorted_chapters:
                if diff == 0:
                    break
                if diff > 0:
                    alloc[c] += 1
                    diff -= 1
                elif diff < 0 and alloc[c] > min_per_chapter:
                    alloc[c] -= 1
                    diff += 1

        return alloc

    def _generate_exam_debrief(self, state, user, course_id, first_name,
                                researcher, tutor, lesson_context, progress):
        """Generate the end-of-exam debrief with objective-level teaching tips."""
        if state.get('exam_engine') == 'leveled':
            return self._generate_leveled_debrief(
                state, user, course_id, first_name, researcher, tutor, progress)
        results = state.get('exam_results', [])
        if not results:
            return {
                'tutor_response': f"Exam complete, {first_name}! No results to summarize.",
                'display_update': {'type': 'exam_done'},
                'progress_update': {},
                'complexity_level': state['complexity_level'],
                'first_name': first_name,
                'action': None,
                'mode': 'practice_exam',
            }

        # --- Enrich wrong answers for the debrief ---
        #
        # This used to run only for rows missing lesson_code. It now runs for
        # every wrong answer, because earliest_slide is never carried in
        # exam_results (the in-memory question dicts do not select it) and the
        # debrief needs it to deep-link "Watch a lesson on this" at the slide
        # that actually teaches the answer rather than at slide 1.
        wrong_ids = [r['question_id'] for r in results if not r['correct']]
        if wrong_ids:
            enrichment = researcher.get_questions_by_ids(wrong_ids)
            for r in results:
                if r['correct'] or r['question_id'] not in enrichment:
                    continue
                meta = enrichment[r['question_id']]
                r['earliest_slide'] = meta.get('earliest_slide')
                # Existing in-memory values win — only fill what is missing.
                for field in ('lesson_code', 'topic', 'explanation'):
                    if not r.get(field) and meta.get(field):
                        r[field] = meta[field]

        is_fourth_class = course_id in FOURTH_CLASS_COURSES

        # --- Group wrong answers by objective ---
        by_objective = self._group_wrong_by_objective(results)

        # --- Generate teaching tips via single batched LLM call ---
        # Skipped for 4th Class: no generated or templated prose of any kind (see
        # docs/superpowers/specs/2026-07-13-fourth-class-platform-integration-design.md §6) —
        # those students are already in a real accredited program elsewhere and are
        # understood to want the score breakdown, not FSA-authored explanations.
        objective_breakdowns = []
        if by_objective and not is_fourth_class:
            objectives_list = list(by_objective.values())
            numbered_lines = []
            for i, obj in enumerate(objectives_list, 1):
                chap_num, obj_num = self._parse_lesson_code(obj['lesson_code'], obj['chapter_id'])
                topic_label = obj['topic'].replace('_', ' ') if obj['topic'] else 'general concept'
                explanation = obj['explanation'] or 'No additional context available.'
                numbered_lines.append(
                    f"{i}. Chapter {chap_num} Objective {obj_num} (topic: {topic_label})\n"
                    f"   Explanation: {explanation}"
                )

            batch_prompt = (
                f"A student studying for the 2nd Class Power Engineering exam missed questions "
                f"on the following objectives. For each, write a 2-3 sentence teaching tip "
                f"that identifies what the student needs to remember or watch for — concrete "
                f"guidance specific to power engineering that helps them get it right next time. "
                f"Format your response as a numbered list matching the objective numbers.\n\n"
                + '\n\n'.join(numbered_lines)
            )
            tips = self._call_llm_for_teaching_tips(batch_prompt, len(objectives_list))

            for i, obj in enumerate(objectives_list):
                chap_num, obj_num = self._parse_lesson_code(obj['lesson_code'], obj['chapter_id'])
                topic_label = obj['topic'].replace('_', ' ') if obj['topic'] else 'general concept'
                objective_breakdowns.append({
                    'lesson_code': obj['lesson_code'],
                    'chapter_id': obj['chapter_id'],
                    'chapter_num': chap_num,
                    'objective_num': obj_num,
                    'topic': topic_label,
                    'teaching_tip': tips.get(i + 1, obj['explanation'] or ''),
                    'wrong_count': obj['count'],
                    # None when the missed questions carry no earliest_slide;
                    # the client then opens at slide 1 as before.
                    'start_slide': obj.get('start_slide'),
                })

        # --- Aggregate chapter stats (unchanged for 4th Class — pure SQL, not an LLM feature) ---
        chapter_stats = {}
        for r in results:
            cid = r['chapter_id'] or 'Unknown'
            chapter_stats.setdefault(cid, {'correct': 0, 'total': 0})
            chapter_stats[cid]['total'] += 1
            if r['correct']:
                chapter_stats[cid]['correct'] += 1

        total_q = len(results)
        total_correct = sum(1 for r in results if r['correct'])
        score_pct = int(total_correct / total_q * 100) if total_q else 0

        chapter_lines = []
        weak_chapters, strong_chapters = [], []
        for cid, s in sorted(chapter_stats.items()):
            pct = int(s['correct'] / s['total'] * 100) if s['total'] else 0
            status = 'Strong' if pct >= 70 else ('Needs review' if pct < 50 else 'Developing')
            chapter_lines.append({
                'chapter': cid, 'correct': s['correct'],
                'total': s['total'], 'pct': pct, 'status': status,
            })
            if pct < 60:
                weak_chapters.append(cid)
            elif pct >= 75:
                strong_chapters.append(cid)

        # --- Compute next-attempt allocation (unchanged for 4th Class) ---
        fresh_weights = {
            cid: {'accuracy': s['correct'] / s['total'] if s['total'] else 0.5, 'total': s['total']}
            for cid, s in chapter_stats.items()
        }
        exam_count = state.get('exam_question_count', PRACTICE_EXAM_QUESTION_COUNT)
        all_chapters = list(chapter_stats.keys())
        next_allocation = self._compute_chapter_allocations(all_chapters, exam_count, fresh_weights)

        # --- Build tutor debrief message ---
        # Skipped entirely for 4th Class: no LLM call, no generated or templated prose.
        if is_fourth_class:
            tutor_response = ''
        else:
            missed_obj_mentions = []
            for obj in objective_breakdowns[:3]:
                missed_obj_mentions.append(
                    f"Chapter {obj['chapter_num']} Objective {obj['objective_num']} ({obj['topic']})"
                )
            weak_str = ', '.join(weak_chapters) if weak_chapters else 'none'
            strong_str = ', '.join(strong_chapters) if strong_chapters else 'none'
            missed_str = ', '.join(missed_obj_mentions) if missed_obj_mentions else ''

            if state.get('exam_lead_magnet'):
                debrief_prompt = (
                    f"A prospective student named {first_name} just completed a {total_q}-question "
                    f"practice exam for the {course_id} exam paper.\n"
                    f"Overall: {total_correct}/{total_q} ({score_pct}%)\n"
                    f"Strong chapters: {strong_str}\n"
                    f"Chapters needing review: {weak_str}\n"
                    + (f"Missed objectives: {missed_str}\n" if missed_str else "")
                    + f"\nWrite a warm, encouraging 5-7 sentence response. "
                    f"Address them as {first_name}. "
                    f"Start by acknowledging their score. "
                    f"Highlight their strong chapters if any exist. "
                    f"If they have weak chapters, explain that Full Steam Ahead's practice exams "
                    f"automatically adapt — giving more questions on chapters they struggle with — "
                    f"so they improve faster. "
                    f"End with a genuine, warm invitation: a Full Steam Ahead subscription gives them "
                    f"unlimited adaptive practice exams for every paper in their certificate, full "
                    f"course content with step-by-step lessons, and AI tutoring. Do not state a price "
                    f"or a specific paper count — pricing and paper counts vary by class and change "
                    f"over time, so let the enrollment page speak to that. "
                    f"Invite them to enroll at https://enrollment.fullsteamahead.ca . "
                    f"Be encouraging and genuine, not pushy."
                )
            else:
                debrief_prompt = (
                    f"The student {first_name} just completed a {total_q}-question practice exam for {course_id}, "
                    f"scoring {total_correct}/{total_q} ({score_pct}%).\n"
                    f"The full score breakdown, per-chapter results, and per-objective teaching notes are ALREADY "
                    f"displayed on screen next to this chat, so do NOT repeat or list them.\n"
                    f"\nKeep your reply very brief — 2 to 3 short sentences total, no more. Do this in order:\n"
                    f"1. Summarize their performance in one short sentence at a high level "
                    f"(e.g. strong work / solid progress / room to grow) WITHOUT naming specific chapters, "
                    f"objectives, scores, or percentages.\n"
                    f"2. Encourage them to review the lessons in the \"Where to focus\" section shown on this page.\n"
                    f"3. Ask if there's anything they'd like explained in more detail.\n"
                    f"Address them as {first_name}. Do NOT list their weak areas or offer another exam."
                )

            debrief_state = {
                'activity': 'exam_debrief',
                'mode': 'practice_exam',
                'complexity_level': state.get('complexity_level', 3),
                'questions_done': total_q,
                'session_limit_reached': False,
                'chat_history': state.get('chat_history', []),
                'relevant_chunks': [],
                'display_is_question': False,
                'awaiting_next_question': False,
                'is_resume': False,
                'no_questions_available': False,
                'first_name': first_name,
                'exam_debrief_prompt': debrief_prompt,
            }

            tutor_result = tutor.respond(
                user_message=debrief_prompt,
                lesson_context={'title': f'{course_id} Practice Exam', 'summary': '', 'key_points': [],
                                'narration_text': '', 'video_transcript': ''},
                progress=progress,
                state=debrief_state,
                first_name=first_name,
            )
            tutor_response = tutor_result.get('response', '') if isinstance(tutor_result, dict) else str(tutor_result)

        question_review = [
            {
                'question_text': r.get('question_text', ''),
                'options': r.get('options', []),
                'correct_index': r.get('correct_index'),
                'selected_index': r.get('selected_index'),
                'correct': r['correct'],
                'explanation': r.get('explanation', ''),
            }
            for r in results
        ]

        # --- Generate distractor-trap coaching for wrong answers, lead-magnet only ---
        # Paying students never get this LLM call or field. Also skipped for 4th
        # Class alongside the other generated-prose features above (no FSA-authored
        # explanations for students already in an accredited program elsewhere).
        distractor_coaching = {}
        if not is_fourth_class and state.get('exam_lead_magnet'):
            distractor_coaching = self._distractor_coaching(question_review)

        display_update = {
            'type': 'exam_done',
            'title': f'{course_id} Exam Results',
            'score': total_correct,
            'total': total_q,
            'score_pct': score_pct,
            'chapter_stats': chapter_lines,
            'objective_breakdowns': objective_breakdowns,
            'next_attempt_allocation': next_allocation,
            'question_review': question_review,
            'distractor_coaching': distractor_coaching,
            'attempt_id': state.get('exam_attempt_id'),
        }
        # Cache so page refreshes can return results without re-running the LLM.
        state['last_debrief'] = {
            'tutor_response': tutor_response,
            'display_update': display_update,
        }
        # Persist durably so the lobby review button and refreshes survive an
        # AI-service restart (in-memory state is lost on every deploy).
        researcher.save_last_debrief(user, course_id, state['last_debrief'])
        researcher.finish_attempt(
            state.get('exam_attempt_id'), total_correct, score_pct,
            {cid: dict(s) for cid, s in chapter_stats.items()},
        )
        return {
            'tutor_response': tutor_response,
            'display_update': display_update,
            'progress_update': {},
            'complexity_level': state['complexity_level'],
            'first_name': first_name,
            'action': None,
            'mode': 'practice_exam',
        }

    def _distractor_coaching(self, question_review):
        """Free-exam only: why each wrong pick was a tempting trap (one LLM call)."""
        distractor_coaching = {}
        wrong_reviews = [q for q in question_review if not q.get('correct')]
        if wrong_reviews:
            numbered_lines = []
            for i, q in enumerate(wrong_reviews, 1):
                options = q.get('options') or []
                selected_idx = q.get('selected_index')
                correct_idx = q.get('correct_index')
                selected_text = options[selected_idx] if selected_idx is not None and selected_idx < len(options) else 'unknown'
                correct_text = options[correct_idx] if correct_idx is not None and correct_idx < len(options) else 'unknown'
                explanation = q.get('explanation') or 'No additional context available.'
                numbered_lines.append(
                    f"{i}. Question: {q.get('question_text', '')}\n"
                    f"   Student picked: \"{selected_text}\" (wrong)\n"
                    f"   Correct answer: \"{correct_text}\"\n"
                    f"   Explanation: {explanation}"
                )
            batch_prompt = (
                "A student took a free practice exam and got these questions wrong. "
                "For each, write a 1-2 sentence note explaining why the wrong option "
                "they picked is a common trap or misconception — not just restating "
                "the correct answer, but naming the specific misunderstanding that "
                "makes the wrong option tempting.\n\n"
                + '\n\n'.join(numbered_lines)
            )
            raw_coaching = self._call_llm_for_distractor_coaching(batch_prompt, len(wrong_reviews))
            # Re-key from 1-based batch index back to the wrong question's
            # identity so the client can match coaching text to the right
            # card. question_review entries carry no explicit id (see the
            # comprehension above), so question_text is the only field
            # common to both this dict and question_review — use it unless
            # an 'id' shows up in scope later.
            for i, q in enumerate(wrong_reviews, 1):
                if i in raw_coaching:
                    key = q.get('id') or q.get('question_text')
                    distractor_coaching[key] = raw_coaching[i]

        return distractor_coaching

    def _select_exam_questions(self, state, user, course_id, researcher):
        """(questions, adaptive chapter weights or None). Decides the sitting's engine:
        leveled when the paper is in LEVELED_PAPERS and the student hasn't opted out.
        Mode (leveled only): guided (falls back to adaptive on any failure), exam or challenge
        (a failure returns no questions, so the student gets an error, never a different exam)."""
        count = state.get('exam_question_count', PRACTICE_EXAM_QUESTION_COUNT)
        lead = bool(state.get('exam_lead_magnet'))
        mode = state.get('exam_mode') or 'guided'
        if lead or mode not in ('guided', 'exam', 'challenge'):
            mode = 'guided'
        engine, store = 'adaptive', None
        if count in (25, 50, 100):
            try:
                store = self.leveled_store_factory(researcher)
                engine = store.engine_for(user, course_id, lead)
            except Exception as e:  # never block an exam on the new engine
                print(f'[leveled] engine check failed, using adaptive: {e}', flush=True)
                engine = 'adaptive'
                if mode != 'guided':
                    return [], None
        if engine != 'leveled':
            # Modes are a leveled-engine feature; the adaptive exam has no 25-question form.
            mode = 'guided'
            count = 50 if count == 25 else count
        state['exam_mode'] = mode
        if engine == 'leveled':
            try:
                qs, meta = leveled_session.start(store, user, course_id, count, lead, mode)
            except Exception as e:  # never block an exam on the new engine
                print(f'[leveled] start failed for {course_id} ({mode}): {e}', flush=True)
                qs = []
            if not qs and mode != 'guided':
                print(f'[leveled] no {mode} sitting for {course_id}; not falling back', flush=True)
                return [], None
            if qs:
                state['exam_engine'] = 'leveled'
                state['leveled'] = meta
                state['leveled_status'] = 'completed'
                state['_debrief_started'] = False
                return qs, None
            print(f'[leveled] no questions for {course_id}, using adaptive', flush=True)
        state['exam_engine'] = 'adaptive'
        weights = researcher.get_chapter_weights(user, course_id)
        qs = researcher.get_exam_questions(
            course_id=course_id,
            limit=count,
            weights=weights if weights else None,
        )
        return qs, weights

    @staticmethod
    def _mode_title(state):
        return {'exam': 'Exam-Level Practice Exam', 'challenge': 'Challenge'}.get(state.get('exam_mode'),
                                                                                  'Practice Exam')

    @staticmethod
    def _mode_blurb(state):
        return {'exam': 'every question at real-exam level',
                'challenge': 'every question at Max level, harder than the real exam'}.get(
            state.get('exam_mode'), 'each topic at your current level')

    def _time_up_after_done(self, state):
        """The results again for a time-up that arrives after the sitting ended, or a no-op
        while the results are still being built. None when the sitting isn't over."""
        if not state.get('exam_done'):
            return None
        cached = state.get('last_debrief')
        if cached:
            return {
                'tutor_response': cached.get('tutor_response', ''),
                'display_update': cached.get('display_update'),
                'progress_update': {},
                'complexity_level': state.get('complexity_level', 3),
                'first_name': state.get('first_name'),
                'action': None,
                'mode': 'practice_exam',
            }
        return self._exam_noop(state, state.get('first_name'))

    def _exam_noop(self, state, first_name):
        return {
            'tutor_response': None,
            'display_update': None,
            'progress_update': {},
            'complexity_level': state.get('complexity_level', 3),
            'first_name': first_name,
            'action': None,
            'mode': 'practice_exam',
        }

    def _leveled_time_up(self, state, user, course_id, researcher):
        """Record every question not yet answered as wrong (the shown one included)."""
        questions = state['exam_questions']
        first_unanswered = max(0, state['exam_index'] - 1)
        for i in range(first_unanswered, len(questions)):
            state['exam_index'] = i + 1
            self._record_exam_answer(state, user, course_id, '', researcher)
        state['leveled_status'] = 'timed_out'

    def _generate_leveled_debrief(self, state, user, course_id, first_name, researcher, tutor, progress):
        state['_debrief_started'] = True
        results = state.get('exam_results', [])
        questions = state.get('exam_questions', [])
        lead = bool(state.get('exam_lead_magnet'))
        if not state.get('exam_attempt_id'):
            state['exam_attempt_id'] = researcher.start_attempt(
                user, course_id, 'practice_exam', question_count=len(questions),
                exam_mode=state.get('exam_mode') or 'guided')
        leveled = leveled_session.finish(
            self.leveled_store_factory(researcher), user, course_id, state['leveled'], questions, results,
            state.get('leveled_status', 'completed'), state.get('exam_attempt_id'), lead)
        if state.get('exam_timed'):
            leveled['timing'] = leveled_session.timing_summary(state['leveled'], results, len(questions))
        total_q = len(results)
        total_correct = sum(1 for r in results if r['correct'])
        score_pct = int(total_correct / total_q * 100) if total_q else 0
        question_review = [
            {
                'question_text': r.get('question_text', ''),
                'options': r.get('options', []),
                'correct_index': r.get('correct_index'),
                'selected_index': r.get('selected_index'),
                'correct': r['correct'],
                'explanation': r.get('explanation', ''),
            }
            for r in results
        ]
        tutor_response = ''
        if course_id not in FOURTH_CLASS_COURSES:
            prompt = leveled_session.debrief_prompt(first_name, course_id, leveled)
            debrief_state = {
                'activity': 'exam_debrief',
                'debrief_unit': 'topic',
                'mode': 'practice_exam',
                'complexity_level': state.get('complexity_level', 3),
                'questions_done': total_q,
                'session_limit_reached': False,
                'chat_history': state.get('chat_history', []),
                'relevant_chunks': [],
                'display_is_question': False,
                'awaiting_next_question': False,
                'is_resume': False,
                'no_questions_available': False,
                'first_name': first_name,
                'exam_debrief_prompt': prompt,
            }
            tutor_result = tutor.respond(
                user_message=prompt,
                lesson_context={'title': f'{course_id} Practice Exam', 'summary': '', 'key_points': [],
                                'narration_text': '', 'video_transcript': ''},
                progress=progress,
                state=debrief_state,
                first_name=first_name,
            )
            tutor_response = tutor_result.get('response', '') if isinstance(tutor_result, dict) else str(tutor_result)
        distractor_coaching = self._distractor_coaching(question_review) if lead else {}
        display_update = {
            'type': 'exam_done',
            'title': f'{course_id} Exam Results',
            'score': total_correct,
            'total': total_q,
            'score_pct': score_pct,
            'question_review': question_review,
            'distractor_coaching': distractor_coaching,
            'attempt_id': state.get('exam_attempt_id'),
            'leveled': leveled,
        }
        state['last_debrief'] = {'tutor_response': tutor_response, 'display_update': display_update}
        researcher.save_last_debrief(user, course_id, state['last_debrief'])
        chapter_stats = {}
        for r in results:
            s = chapter_stats.setdefault(r['chapter_id'], {'correct': 0, 'total': 0})
            s['total'] += 1
            s['correct'] += 1 if r['correct'] else 0
        researcher.finish_attempt(state.get('exam_attempt_id'), total_correct, score_pct, chapter_stats)
        return {
            'tutor_response': tutor_response,
            'display_update': display_update,
            'progress_update': {},
            'complexity_level': state['complexity_level'],
            'first_name': first_name,
            'action': None,
            'mode': 'practice_exam',
        }

    def _answer_exam_followup(self, state, user, course_id, first_name, message,
                              researcher, tutor, lesson_context, progress):
        """
        Answer a free-form follow-up question after the exam debrief without
        regenerating the debrief or disturbing the on-screen results panel.
        Returns no display_update so the client keeps showing the results.
        """
        # Search content across the whole course (there's no single active
        # lesson here), and feed it to the tutor as context so it can actually
        # explain topics rather than claim the lesson notes are missing.
        relevant_chunks = researcher.get_course_chunks(
            course_id=course_id, context_hint=message, limit=5,
        )
        combined = '\n\n'.join(
            c.get('body') or c.get('narration') or c.get('source_content') or ''
            for c in relevant_chunks
        ).strip()
        followup_context = {
            'title': f'{course_id} Exam Review',
            'summary': combined[:2000],
            'key_points': [],
            'narration_text': combined,
            'video_transcript': '',
        } if combined else lesson_context
        followup_state = {
            'activity': 'free_discussion',
            'mode': 'practice_exam',
            'complexity_level': state.get('complexity_level', 3),
            'questions_done': state.get('questions_done', 0),
            'session_limit_reached': False,
            'chat_history': state.get('chat_history', []),
            'relevant_chunks': relevant_chunks,
            'display_is_question': False,
            'awaiting_next_question': False,
            'is_resume': False,
            'no_questions_available': False,
            'first_name': first_name,
            'exam_post_debrief': True,
        }
        tutor_result = tutor.respond(
            user_message=message,
            lesson_context=followup_context,
            progress=progress,
            state=followup_state,
            first_name=first_name,
        )
        tutor_response = (tutor_result.get('response', '')
                          if isinstance(tutor_result, dict) else str(tutor_result))
        return {
            'tutor_response': tutor_response,
            'display_update': None,  # keep the results panel as-is
            'progress_update': {},
            'complexity_level': state['complexity_level'],
            'first_name': first_name,
            'action': None,
            'mode': 'practice_exam',
        }

    # ------------------------------------------------------------------
    # Exam retry logic
    # ------------------------------------------------------------------

    def _is_exam_retry(self, message):
        # The "Retake Exam" button sends a bare affirmative. Match only short,
        # clearly-affirmative messages — NOT longer follow-up questions, which
        # the post-debrief chat now routes to the tutor (a question like
        # "can you explain that please?" must not start a new exam).
        msg = message.strip().lower().rstrip('.!?')
        exact = {
            'yes', 'yeah', 'yep', 'yup', 'sure', 'ok', 'okay', 'okay sure',
            'yes please', 'again', 'retry', 'retake', 'another', 'one more',
            'go again', "let's go", 'lets go', 'ready', 'start', 'begin',
            'do it', "let's do it", 'retake exam', 'another exam', 'start exam',
            'new exam', 'go',
        }
        if msg in exact:
            return True
        # Very short phrase with a strong retry verb (e.g. "retake please").
        if len(msg.split()) <= 3 and any(
            k in msg for k in ('retake', 'retry', 'another exam', 'go again')
        ):
            return True
        return False

    def _reset_and_start_exam(self, state, user, course_id, first_name, researcher, display):
        state['exam_questions'] = []
        qs, weights = self._select_exam_questions(state, user, course_id, researcher)

        if not qs:
            return {
                'tutor_response': (
                    f"Sorry {first_name}, I couldn't load new exam questions for {course_id} right now. "
                    "Please try again in a moment."
                ),
                'display_update': None,
                'progress_update': {},
                'complexity_level': state.get('complexity_level', 3),
                'first_name': first_name,
                'action': None,
                'mode': 'practice_exam',
            }

        state['exam_questions'] = qs
        state['exam_index'] = 0
        state['exam_results'] = []
        state['exam_phase'] = 'answering'
        state['exam_done'] = False
        state['exam_attempt_id'] = None

        display_update = self._build_exam_question_display(qs[0], 0, len(qs), state)
        state['exam_index'] = 1

        weak_text = ''
        if weights:
            weak_chapters = [cid for cid, w in weights.items() if w['accuracy'] < 0.6]
            if weak_chapters:
                weak_text = (
                    f"This set is weighted toward **{', '.join(sorted(weak_chapters)[:3])}** "
                    f"based on your last attempt. "
                )

        if state.get('exam_engine') == 'leveled':
            weak_text = f'same typical real-exam topic mix, {self._mode_blurb(state)} — '
        intro = (
            f"Here we go, {first_name}! Fresh {course_id} practice exam — "
            f"{weak_text}"
            f"**{len(qs)} questions**, same deal: pick your answer for each one "
            f"and I'll save the feedback for the end. Good luck!"
        )

        return {
            'tutor_response': intro,
            'display_update': display_update,
            'progress_update': {},
            'complexity_level': state.get('complexity_level', 3),
            'first_name': first_name,
            'action': None,
            'mode': 'practice_exam',
            'exam_progress': {'current': 1, 'total': len(qs)},
        }

    # ------------------------------------------------------------------
    # Demo helpers
    # ------------------------------------------------------------------

    def seed_demo_exam(self, user, lesson_id, researcher):
        """
        Pre-seed orchestrator state for a demo: loads real exam questions and
        marks them with a realistic 38/50 (76%) result pattern so that the very
        next chat message triggers the debrief immediately.

        Call this once via the /agent/demo/exam-debrief endpoint before opening
        the exam URL in the browser.
        """
        state_key = f'{user}:{lesson_id}'
        course_id = lesson_id

        user_info = researcher.get_user_by_email(user)
        first_name = user_info.get('first_name', 'Jordan')

        questions = researcher.get_exam_questions(course_id=course_id, limit=PRACTICE_EXAM_QUESTION_COUNT)
        if not questions:
            return {'ok': False, 'error': f'No questions found for {course_id}'}

        total = len(questions)

        # Build a realistic result set: 76% correct spread across chapters.
        # Mark the last question in each chapter group as incorrect so weak
        # chapters are visible in the debrief table.
        results = []
        chapter_seen = {}
        for i, q in enumerate(questions):
            cid = q.get('chapter_id', 'Unknown')
            chapter_seen[cid] = chapter_seen.get(cid, 0) + 1
            # Mark roughly every 4th question wrong (gives ~75% overall)
            correct = (i % 4 != 3)
            results.append({'chapter_id': cid, 'question_id': q['id'], 'correct': correct})

        self.conversation_state[state_key] = {
            'user': user,
            'lesson_id': lesson_id,
            'mode': 'practice_exam',
            'first_name': first_name,
            'initialized': True,
            'exchange_count': total,
            'complexity_level': 3,
            'activity': 'exam_debrief',
            'chat_history': [],
            'session_limit_reached': False,
            'questions_done': 0,
            'relevant_chunks': [],
            'display_is_question': False,
            'awaiting_next_question': False,
            'is_resume': False,
            'no_questions_available': False,
            # Exam-specific state
            'exam_questions': questions,
            'exam_index': total,
            'exam_results': results,
            'exam_phase': 'debrief',
            'exam_done': True,
        }

        correct_count = sum(1 for r in results if r['correct'])
        return {'ok': True, 'total': total, 'correct': correct_count, 'state_key': state_key}

    # ------------------------------------------------------------------
    # MC answer evaluation helper
    # ------------------------------------------------------------------

    def _evaluate_mc_answer(self, message, correct_index):
        """
        Returns True if the student's message matches the correct answer index.
        Handles: 'A'/'a', '1'-'4', 'My answer is B', 'option 2', etc.
        """
        msg = message.strip().lower()

        # Direct letter: a b c d
        letter_map = {'a': 0, 'b': 1, 'c': 2, 'd': 3}
        if msg in letter_map:
            return letter_map[msg] == correct_index

        # 'my answer is b' or 'i choose c'
        letter_match = re.search(r'\b([abcd])\b', msg)
        if letter_match:
            return letter_map.get(letter_match.group(1), -1) == correct_index

        # 1-4 number
        num_match = re.search(r'\b([1234])\b', msg)
        if num_match:
            return (int(num_match.group(1)) - 1) == correct_index

        return False

    def _parse_mc_selected_index(self, message):
        """
        Returns the 0-based option index the student's message selected, or
        None if unparseable. Sibling to _evaluate_mc_answer (which only
        returns whether the answer was correct) — this returns WHICH option
        was picked, needed to build a full question-review list.
        """
        msg = message.strip().lower()
        letter_map = {'a': 0, 'b': 1, 'c': 2, 'd': 3}
        if msg in letter_map:
            return letter_map[msg]

        letter_match = re.search(r'\b([abcd])\b', msg)
        if letter_match:
            return letter_map.get(letter_match.group(1))

        num_match = re.search(r'\b([1234])\b', msg)
        if num_match:
            return int(num_match.group(1)) - 1

        return None

    def _record_exam_answer(self, state, user, course_id, message, researcher):
        """Scores and persists the previous exam question's answer, and
        captures enough detail (question text, options, both indices) for
        the debrief's question_review."""
        idx = state['exam_index']
        prev_q = state['exam_questions'][idx - 1]
        correct = self._evaluate_mc_answer(message, prev_q['correct_answer'])
        selected_index = self._parse_mc_selected_index(message)
        state['exam_results'].append({
            'chapter_id': prev_q['chapter_id'],
            'question_id': prev_q['id'],
            'correct': correct,
            # Objective enrichment — already in memory, needed for debrief
            'lesson_code': prev_q.get('lesson_code', ''),
            'topic': prev_q.get('topic', ''),
            'explanation': prev_q.get('explanation', ''),
            'question_text': prev_q.get('question_text', ''),
            'options': prev_q.get('options', []),
            'correct_index': prev_q['correct_answer'],
            'selected_index': selected_index,
        })
        # One attempt per sitting, opened on the first recorded answer so a
        # served-but-never-answered exam leaves no empty attempt behind.
        if not state.get('exam_attempt_id'):
            state['exam_attempt_id'] = researcher.start_attempt(
                user, course_id, 'practice_exam',
                question_count=len(state['exam_questions']),
                **({'exam_mode': state.get('exam_mode') or 'guided'}
                   if state.get('exam_engine') == 'leveled' else {}),
            )
        researcher.record_response(
            user_email=user,
            question_id=prev_q['id'],
            session_type='practice_exam',
            course_id=course_id,
            chapter_id=prev_q['chapter_id'],
            correct=correct,
            selected_index=selected_index,
            attempt_id=state.get('exam_attempt_id'),
            position=idx,
            question_snapshot=_question_snapshot(prev_q),
        )

    # ------------------------------------------------------------------
    # Intent classification
    # ------------------------------------------------------------------

    def _classify_intent(self, message):
        """
        Classify the student's message intent using a lightweight LLM call.
        Falls back to keyword matching if API is unavailable.
        """
        # Short greetings are always 'other' — never route them to practice
        stripped = message.strip().lower()
        if stripped in ('hello', 'hi', 'hey', 'hiya', 'greetings', 'good morning',
                        'good afternoon', 'good evening', 'howdy'):
            return INTENT_OTHER

        if self._api_key:
            try:
                session = requests.Session()
                session.headers.update({
                    'Authorization': f'Bearer {self._api_key}',
                    'Content-Type': 'application/json',
                })
                response = session.post(
                    f'{self._base_url}/chat/completions',
                    json={
                        'model': self._model,
                        'max_tokens': 10,
                        'messages': [
                            {
                                'role': 'system',
                                'content': (
                                    'Classify this student message with exactly one label: '
                                    'select_practice, select_review, select_discussion, '
                                    'provide_answer, continue, stop, other. '
                                    'Return only the label, nothing else.'
                                ),
                            },
                            {'role': 'user', 'content': message},
                        ],
                    },
                    timeout=5,
                )
                response.raise_for_status()
                label = response.json()['choices'][0]['message']['content'].strip().lower()
                # Validate the label is one we know
                valid = {INTENT_SELECT_PRACTICE, INTENT_SELECT_REVIEW, INTENT_SELECT_DISCUSSION,
                         INTENT_PROVIDE_ANSWER, INTENT_CONTINUE, INTENT_STOP, INTENT_OTHER}
                return label if label in valid else INTENT_OTHER

            except Exception:
                pass  # Fall through to keyword matching

        return self._keyword_classify(message)

    def _keyword_classify(self, message):
        """Keyword-based fallback intent classification."""
        lower = message.lower()

        if any(w in lower for w in ['practice', 'question', 'quiz', 'try', '1']):
            return INTENT_SELECT_PRACTICE
        if any(w in lower for w in ['review', 'concept', 'explain', 'tell me', '3']):
            return INTENT_SELECT_REVIEW
        if any(w in lower for w in ['discuss', 'chat', 'talk', '2']):
            return INTENT_SELECT_DISCUSSION
        if any(w in lower for w in ['stop', 'done', 'finish', 'quit', 'exit', 'next lesson', 'move on']):
            return INTENT_STOP
        if any(w in lower for w in ['next', 'continue', 'yes', 'ok', 'sure', 'ready']):
            return INTENT_CONTINUE

        # If message looks like an answer (single letter, short response)
        stripped = message.strip()
        if stripped.lower() in ('a', 'b', 'c', 'd', '1', '2', '3', '4') or len(stripped) > 5:
            return INTENT_PROVIDE_ANSWER

        return INTENT_OTHER
