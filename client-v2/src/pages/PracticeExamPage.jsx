import { useSearchParams, useNavigate } from 'react-router-dom';
import { ExamRouter } from '../ExamRouter';

export default function PracticeExamPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const paper = params.get('paper') || '';
  const countParam = params.get('count');
  const timed = params.get('timed') === 'true';
  // ?mode= guided | exam | challenge (2026-12-20); the server re-checks it.
  const mode = ['guided', 'exam', 'challenge'].includes(params.get('mode')) ? params.get('mode') : 'guided';
  // ?quiz=<chapterId> (e.g. 2B3-4) → straight into that chapter quiz; the
  // platform lobby's Chapter Quizzes list links here.
  const quizChapter = params.get('quiz') || null;
  // ?quiz=<PAPER>-R<attemptId> is "retry the ones I got wrong" from a past
  // attempt; Back returns to that attempt instead of the lobby.
  const retryOf = quizChapter && /^[A-Za-z0-9]{2,5}-R(\d+)$/.exec(quizChapter)?.[1];

  const user = JSON.parse(localStorage.getItem('fsa_user') || '{}');

  // No `count` in the URL → land on PracticeExamLobby (both the exam-count
  // picker AND the chapter-quiz grid) instead of auto-starting a full exam.
  // Every existing caller (LobbyPage, ExamResultsPage's retry, and
  // QuizOnlyLobbyPage's practice-exam launch) always passes an explicit
  // count, so this branch is new behavior only — nothing existing changes.
  const initialConfig = countParam ? { count: parseInt(countParam, 10), timed, mode } : null;

  return (
    // key: the results screen's "Retry the N you got wrong" links back to this
    // same page with a new ?quiz=. ExamRouter only reads it on mount, so a new
    // address must remount it or the old results stay on screen.
    <ExamRouter
      key={params.toString()}
      courseId={paper}
      learnerId={user.email}
      classCode={user.class_code}
      initialConfig={quizChapter ? null : initialConfig}
      initialChapterId={quizChapter}
      onExit={() => navigate(retryOf ? `/attempts/${retryOf}` : '/lobby')}
      exitLabel={retryOf ? '← Back to attempt' : undefined}
      onComplete={(debrief) =>
        navigate(`/exam/results?paper=${encodeURIComponent(paper)}`, { state: { debrief } })
      }
    />
  );
}
