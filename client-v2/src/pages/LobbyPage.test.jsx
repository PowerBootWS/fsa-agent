/**
 * ProtectedRoute lets anyone with an `fsa_user` in localStorage onto /lobby,
 * but the session itself is the httpOnly `fsa_session` cookie. When those two
 * disagree — cookie dropped by an in-app browser, session displaced by a login
 * on another device — `/api/platform/me` 401s and the old code rendered a bare
 * "Failed to load your account" string with nothing to click. A student who
 * has just set a password and lands there has no way to tell whether anything
 * worked, and the obvious next move is to go back to the welcome email and tap
 * the (now spent) setup link again — which is what happened on 2026-09-04.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import LobbyPage from './LobbyPage';

const mockNavigate = vi.fn();
vi.mock('react-router-dom', async () => ({
  ...(await vi.importActual('react-router-dom')),
  useNavigate: () => mockNavigate,
}));

const respond = (body, status = 200) => ({
  ok: status < 400,
  status,
  json: async () => body,
});

function renderLobby() {
  return render(<MemoryRouter><LobbyPage /></MemoryRouter>);
}

beforeEach(() => {
  // jsdom has no matchMedia; useInstall (PWA install prompt) calls it on mount.
  window.matchMedia = vi.fn().mockReturnValue({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  globalThis.fetch = vi.fn();
  mockNavigate.mockClear();
  localStorage.setItem('fsa_user', JSON.stringify({ id: 1, class_code: 'second', active_paper: '2A1' }));
});
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('LobbyPage — session and account state disagree', () => {
  it('clears the stale user and redirects to /login on a 401', async () => {
    globalThis.fetch.mockResolvedValue(respond({ error: 'Not authenticated' }, 401));

    renderLobby();

    await vi.waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/login', { replace: true }));
    expect(localStorage.getItem('fsa_user')).toBeNull();
  });

  it('never leaves a 401 sitting on the dead-end error card', async () => {
    globalThis.fetch.mockResolvedValue(respond({ error: 'Not authenticated' }, 401));

    renderLobby();

    await vi.waitFor(() => expect(mockNavigate).toHaveBeenCalled());
    expect(screen.queryByText(/failed to load your account/i)).not.toBeInTheDocument();
  });

  it('gives a non-401 failure a Try Again button instead of a bare message', async () => {
    globalThis.fetch.mockResolvedValue(respond({ error: 'Boom' }, 500));

    renderLobby();

    expect(await screen.findByText(/failed to load your account/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /try again/i })).toBeInTheDocument();
    expect(mockNavigate).not.toHaveBeenCalled();
  });
});

describe('LobbyPage — browser copy saved before payment (Elliot, 2026-11-23)', () => {
  it('refreshes class_code in localStorage before sending a paid, paperless account to the picker', async () => {
    // Saved at signup, before the Stripe payment provisioned a subscription.
    localStorage.setItem('fsa_user', JSON.stringify({ id: 1, email: 'a@b.c', class_code: null, active_paper: null }));
    globalThis.fetch.mockResolvedValue(respond({ class_code: 'second', active_paper: null }));

    renderLobby();

    await vi.waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/select-paper', { replace: true }));
    // ProtectedRoute(requireCourse) on /select-paper reads this; stale null
    // bounced the student straight back to /lobby in an endless loop.
    const stored = JSON.parse(localStorage.getItem('fsa_user'));
    expect(stored.class_code).toBe('second');
    expect(stored.email).toBe('a@b.c');
  });
});

describe('LobbyPage — practice exam modes', () => {
  const lobbyData = {
    paper: '2B1', progress: { last_visited: null, completed: 0, total: 10 },
    stats: { total_chapters: 2 }, chapter_quizzes: [], next_quiz_chapter_id: null, last_exam: null,
  };
  function mockAccount(engine, extra = {}) {
    globalThis.fetch.mockImplementation(async (url) => {
      if (url.startsWith('/api/platform/me')) {
        return respond({ class_code: 'second', active_paper: '2B1', exam_engine_effective: engine });
      }
      if (url.startsWith('/api/platform/lobby-data')) return respond({ ...lobbyData, ...extra });
      return respond({ chapters: [] });
    });
  }

  it('shows the mode picker on the leveled engine and sends the mode, with Challenge lengths', async () => {
    mockAccount('leveled');
    renderLobby();
    const challenge = await screen.findByRole('radio', { name: 'Challenge' });
    fireEvent.click(challenge);
    expect(screen.getByText('50').className).toContain('lb-count-btn--active');   // still valid: kept
    expect(screen.queryByText('100')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('25'));
    fireEvent.click(screen.getByText('Start Practice Exam'));
    expect(mockNavigate).toHaveBeenLastCalledWith('/practice-exam?paper=2B1&count=25&timed=false&mode=challenge');
    fireEvent.click(screen.getByRole('radio', { name: 'Exam-Level' }));
    expect(screen.getByText('50').className).toContain('lb-count-btn--active');   // 25 isn't offered: reset
    fireEvent.click(screen.getByText('100'));
    fireEvent.click(screen.getByText('Start Practice Exam'));
    expect(mockNavigate).toHaveBeenLastCalledWith('/practice-exam?paper=2B1&count=100&timed=false&mode=exam');
  });

  it('hides the picker and always starts guided on the adaptive engine', async () => {
    mockAccount('adaptive');
    renderLobby();
    fireEvent.click(await screen.findByText('Start Practice Exam'));
    expect(screen.queryByRole('radio', { name: 'Challenge' })).not.toBeInTheDocument();
    expect(mockNavigate).toHaveBeenLastCalledWith('/practice-exam?paper=2B1&count=50&timed=false&mode=guided');
  });

  it('names a Challenge on the review button when the latest sitting was one', async () => {
    const lastExam = { score: 80, date: '2026-12-20T10:00:00Z', chapters: [] };
    mockAccount('leveled', { last_exam: lastExam, last_sitting_mode: 'challenge' });
    const { unmount } = renderLobby();
    expect(await screen.findByRole('button', { name: 'Review most recent results (Challenge)' })).toBeInTheDocument();
    unmount();
    mockAccount('leveled', { last_exam: lastExam, last_sitting_mode: 'guided' });
    renderLobby();
    expect(await screen.findByRole('button', { name: 'Review most recent results' })).toBeInTheDocument();
  });
});
