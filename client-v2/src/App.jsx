// fsa-agent/client-v2/src/App.jsx
import { useEffect } from 'react';
import { Routes, Route, Navigate } from 'react-router-dom';
import useScreenView from './hooks/useScreenView';
import { startUsageFlushing } from './utils/usage';
import LoginPage from './pages/LoginPage';
import SignupPage from './pages/SignupPage';
import SetupPage from './pages/SetupPage';
import ForgotPasswordPage from './pages/ForgotPasswordPage';
import ResetPasswordPage from './pages/ResetPasswordPage';
import SelectPaperPage from './pages/SelectPaperPage';
import LobbyPage from './pages/LobbyPage';
import QuizOnlyLobbyPage from './pages/QuizOnlyLobbyPage';
import AllChaptersPage from './pages/AllChaptersPage';
import LessonPlayerPage from './pages/LessonPlayerPage';
import ExamResultsPage from './pages/ExamResultsPage';
import PracticeExamPage from './pages/PracticeExamPage';
import ProfilePage from './pages/ProfilePage';
import GoalsPage from './pages/GoalsPage';
import ProtectedRoute from './components/ProtectedRoute';
import AppShell from './components/AppShell';
import JobsPage from './pages/JobsPage';
import JobsCapturePage from './pages/JobsCapturePage';
import CreditsPage from './pages/CreditsPage';
import FreePracticeExamPage from './pages/FreePracticeExamPage';
import AdminUsagePage from './pages/AdminUsagePage';
import HomePage from './pages/HomePage';
import AffiliatePage from './pages/AffiliatePage';
import AttemptsPage from './pages/AttemptsPage';
import AttemptDetailPage from './pages/AttemptDetailPage';
import CourseLobbyPage from './pages/CourseLobbyPage';
import CourseTestPage from './pages/CourseTestPage';
import CourseFinalPage from './pages/CourseFinalPage';
import CourseFinalExamPage from './pages/CourseFinalExamPage';
import InvigilatePage from './pages/InvigilatePage';
import InstructorFormsPage from './pages/InstructorFormsPage';
import InstructorFinalsPage from './pages/InstructorFinalsPage';
import FormPrintPage from './pages/FormPrintPage';
import ExplainedPage from './pages/ExplainedPage';
import { LessonPlayer } from './LessonPlayer';
import { ExamRouter } from './ExamRouter';
import { isFourthClassCode } from './utils/fourthClass';

// 4th Class has no lesson content — it gets a dedicated quiz-only lobby at the
// same /lobby route path instead of a class_code branch inside LobbyPage itself.
function LobbyRoute() {
  const user = JSON.parse(localStorage.getItem('fsa_user') || 'null');
  return isFourthClassCode(user?.class_code) ? <QuizOnlyLobbyPage /> : <LobbyPage />;
}

export default function App() {
  useScreenView();
  useEffect(() => startUsageFlushing(), []);

  // Legacy iframe mode — fsachat.fullsteamahead.ca or localhost dev with lessonId param
  const isLegacyMode =
    window.location.hostname.includes('fsachat') ||
    (window.location.hostname === 'localhost' &&
      new URLSearchParams(window.location.search).has('lessonId'));

  if (isLegacyMode) {
    const params = new URLSearchParams(window.location.search);
    const lessonCode = params.get('lessonId') || params.get('lesson_code') || params.get('lesson');
    const learnerId = params.get('contact_id') || params.get('learner_id') || params.get('user');
    const mode = params.get('mode');
    if (!lessonCode)
      return <div style={{ padding: '32px', color: '#c92a2a' }}>No lesson code provided.</div>;
    if (mode === 'exam') return <ExamRouter courseId={lessonCode} learnerId={learnerId} />;
    return <LessonPlayer lessonCode={lessonCode} learnerId={learnerId} />;
  }

  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/signup" element={<SignupPage />} />
      <Route path="/setup" element={<SetupPage />} />
      <Route path="/forgot-password" element={<ForgotPasswordPage />} />
      <Route path="/reset-password" element={<ResetPasswordPage />} />
      <Route
        path="/select-paper"
        element={
          <ProtectedRoute requirePaper={false} requireCourse={true}>
            <SelectPaperPage />
          </ProtectedRoute>
        }
      />
      <Route
        path="/home"
        element={
          <ProtectedRoute requirePaper={false}>
            <AppShell>
              <HomePage />
            </AppShell>
          </ProtectedRoute>
        }
      />
      <Route
        path="/lobby"
        element={
          <ProtectedRoute requirePaper={false}>
            <AppShell>
              <LobbyRoute />
            </AppShell>
          </ProtectedRoute>
        }
      />
      <Route
        path="/jobs"
        element={
          <ProtectedRoute requirePaper={false}>
            <AppShell>
              <JobsPage />
            </AppShell>
          </ProtectedRoute>
        }
      />
      <Route
        path="/affiliate"
        element={
          <ProtectedRoute requirePaper={false}>
            <AppShell>
              <AffiliatePage />
            </AppShell>
          </ProtectedRoute>
        }
      />
      <Route path="/jobs/capture" element={<JobsCapturePage />} />
      {/* Public mini lesson: no login, no shell. */}
      <Route path="/explained/:slug" element={<ExplainedPage />} />
      <Route path="/free-practice-exam" element={<FreePracticeExamPage />} />
      <Route
        path="/chapters"
        element={
          <ProtectedRoute>
            <AllChaptersPage />
          </ProtectedRoute>
        }
      />
      <Route
        path="/lesson/:lessonCode"
        element={
          <ProtectedRoute>
            <LessonPlayerPage />
          </ProtectedRoute>
        }
      />
      <Route
        path="/practice-exam"
        element={
          <ProtectedRoute>
            <PracticeExamPage />
          </ProtectedRoute>
        }
      />
      <Route
        path="/exam/results"
        element={
          <ProtectedRoute>
            <ExamResultsPage />
          </ProtectedRoute>
        }
      />
      <Route
        path="/goals"
        element={
          <ProtectedRoute requirePaper={false}>
            <AppShell>
              <GoalsPage />
            </AppShell>
          </ProtectedRoute>
        }
      />
      <Route
        path="/profile"
        element={
          <ProtectedRoute requirePaper={false}>
            <AppShell>
              <ProfilePage />
            </AppShell>
          </ProtectedRoute>
        }
      />
      <Route
        path="/credits"
        element={
          <ProtectedRoute requirePaper={false}>
            <AppShell>
              <CreditsPage />
            </AppShell>
          </ProtectedRoute>
        }
      />
      {/* Attempt history (Phase C). Reachable by URL only until Russ turns the links on. */}
      {/* Fourth Class course (C4A/C4B): enrollment, not a paper, is the gate. */}
      <Route
        path="/course/:courseCode"
        element={
          <ProtectedRoute requirePaper={false}>
            <AppShell>
              <CourseLobbyPage />
            </AppShell>
          </ProtectedRoute>
        }
      />
      <Route
        path="/course/:courseCode/final"
        element={
          <ProtectedRoute requirePaper={false}>
            <AppShell>
              <CourseFinalPage />
            </AppShell>
          </ProtectedRoute>
        }
      />
      {/* Exam mode: no AppShell, no nav, no links out until submitted. */}
      <Route
        path="/course/:courseCode/final/exam"
        element={
          <ProtectedRoute requirePaper={false}>
            <CourseFinalExamPage />
          </ProtectedRoute>
        }
      />
      {/* Instructor screens (ADMIN_EMAILS; the API answers 403 to everyone else). */}
      <Route
        path="/instructor/forms"
        element={<ProtectedRoute requirePaper={false}><AppShell><InstructorFormsPage /></AppShell></ProtectedRoute>}
      />
      <Route
        path="/instructor/finals"
        element={<ProtectedRoute requirePaper={false}><AppShell><InstructorFinalsPage /></AppShell></ProtectedRoute>}
      />
      <Route
        path="/instructor/forms/:id/print"
        element={<ProtectedRoute requirePaper={false}><FormPrintPage /></ProtectedRoute>}
      />
      {/* Invigilator attestation: public, the emailed token is the credential. */}
      <Route path="/invigilate/:token" element={<InvigilatePage />} />
      <Route
        path="/course/:courseCode/test/:kind/:num"
        element={
          <ProtectedRoute requirePaper={false}>
            <CourseTestPage />
          </ProtectedRoute>
        }
      />
      <Route
        path="/attempts"
        element={
          <ProtectedRoute requirePaper={false}>
            <AppShell>
              <AttemptsPage />
            </AppShell>
          </ProtectedRoute>
        }
      />
      <Route
        path="/attempts/:id"
        element={
          <ProtectedRoute requirePaper={false}>
            <AppShell>
              <AttemptDetailPage />
            </AppShell>
          </ProtectedRoute>
        }
      />
      <Route path="/admin/usage" element={<AdminUsagePage />} />
      <Route path="/" element={<DefaultRedirect />} />
      <Route path="*" element={<DefaultRedirect />} />
    </Routes>
  );
}

// Everyone lands on Home; it links onward to the course lobby, jobs and profile.
function DefaultRedirect() {
  return <Navigate to="/home" replace />;
}
