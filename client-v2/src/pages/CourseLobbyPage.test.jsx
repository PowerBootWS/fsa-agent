import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import CourseLobbyPage from './CourseLobbyPage';

const respond = (body, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });

// C4A shape: 12 units over 56 chapters; chapter 1 open, everything else locked.
const UNITS = [[1, 9], [10, 13], [14, 16], [17, 21], [22, 24], [25, 27], [28, 29], [30, 35], [36, 41], [42, 44], [45, 50], [51, 56]];
function progress({ active = true } = {}) {
  const chapters = [];
  UNITS.forEach(([a, b], i) => {
    for (let n = a; n <= b; n++) {
      chapters.push({ num: n, unit: i + 1, state: active && n === 1 ? 'open' : 'locked', bestPct: null, used: 0, left: 3 });
    }
  });
  return {
    courseCode: 'C4A', status: active ? 'active' : 'expired', accessExpiresAt: '2027-12-01T06:00:00Z',
    progress: {
      active, chapters,
      units: UNITS.map((_, i) => ({ num: i + 1, test: { state: 'locked', bestPct: null, used: 0, left: 3 } })),
      final: { state: 'locked', bestPct: null },
      grade: { chapterQuizPct: 0, unitTestPct: 0, finalPct: 0, overallPct: 0, complete: false },
    },
  };
}

function renderLobby(body) {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(respond(body));
  return render(
    <MemoryRouter initialEntries={['/course/C4A']}>
      <Routes><Route path="/course/:courseCode" element={<CourseLobbyPage />} /></Routes>
    </MemoryRouter>
  );
}

afterEach(() => vi.restoreAllMocks());

describe('CourseLobbyPage', () => {
  it('renders 12 units and 56 chapters; chapter 1 open, chapter 2 locked', async () => {
    renderLobby(progress());
    expect(await screen.findByText('Fourth Class Part A')).toBeTruthy();
    expect(screen.getAllByTestId('cl-unit')).toHaveLength(12);
    expect(screen.getAllByTestId('cl-chapter')).toHaveLength(56);
    const [ch1, ch2] = screen.getAllByTestId('cl-chapter');
    expect(within(ch1).getByText('Open')).toBeTruthy();
    expect(within(ch1).getByRole('link', { name: /Chapter quiz/ }).getAttribute('href')).toBe('/course/C4A/test/chapter/1');
    expect(within(ch1).getByRole('link', { name: /Lessons/ }).getAttribute('href')).toBe('/lesson/C4A-1-1');
    expect(within(ch2).getByText('Locked')).toBeTruthy();
  });

  it('no quiz or lesson link on a locked chapter', async () => {
    renderLobby(progress());
    await screen.findByText('Fourth Class Part A');
    const ch2 = screen.getAllByTestId('cl-chapter')[1];
    expect(within(ch2).queryByRole('link')).toBeNull();
  });

  it('expired access shows the banner and no actions', async () => {
    renderLobby(progress({ active: false }));
    expect(await screen.findByText(/Your access ended on/)).toBeTruthy();
    expect(screen.queryAllByRole('link', { name: /Chapter quiz|Unit test|Lessons/ })).toHaveLength(0);
  });

  it('shows syllabus unit titles and textbook chapter titles when present', async () => {
    const body = progress();
    body.progress.units[0].title = 'Elementary Mechanics and Dynamics';
    body.progress.chapters[0].title = 'Introduction to Basic Mechanics';
    renderLobby(body);
    expect(await screen.findByText('Unit 1: Elementary Mechanics and Dynamics')).toBeTruthy();
    const [ch1, ch2] = screen.getAllByTestId('cl-chapter');
    expect(within(ch1).getByText('Chapter 1: Introduction to Basic Mechanics')).toBeTruthy();
    expect(within(ch2).getByText('Chapter 2')).toBeTruthy();
    expect(screen.getByText('Unit 2')).toBeTruthy();
  });

  it('a lesson-only chapter shows its lessons and no quiz', async () => {
    const body = progress();
    body.progress.chapters[13] = { num: 14, unit: 3, lessonOnly: true, state: 'lesson_only', bestPct: null, used: 0, left: 0 };
    renderLobby(body);
    await screen.findByText('Fourth Class Part A');
    const ch14 = screen.getAllByTestId('cl-chapter')[13];
    expect(within(ch14).getByText('Lesson only, no quiz')).toBeTruthy();
    expect(within(ch14).getByRole('link', { name: /Lessons/ }).getAttribute('href')).toBe('/lesson/C4A-14-1');
    expect(within(ch14).queryByRole('link', { name: /Chapter quiz/ })).toBeNull();
  });
});
