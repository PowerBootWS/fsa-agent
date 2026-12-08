import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import CourseTestPage from './CourseTestPage';

const respond = (body, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
const started = (startedAt = new Date().toISOString()) => ({
  attemptId: 41, attemptNo: 1, kind: 'chapter_quiz', chapterNum: 3, unitNum: null, limitSeconds: 900, startedAt, resumed: false,
  questions: Array.from({ length: 10 }, (_, i) => ({ position: i + 1, text: `Question ${i + 1}?`, options: ['Alpha', 'Bravo'] })),
});
const graded = { scorePct: 70, passed: true, results: Array.from({ length: 10 }, (_, i) => ({ position: i + 1, correct: i < 7 })) };

function mockApi(start = started()) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
    respond(String(url).endsWith('/submit') ? graded : start));
}

function renderTest() {
  return render(
    <MemoryRouter initialEntries={['/course/C4A/test/chapter/3']}>
      <Routes><Route path="/course/:courseCode/test/:kind/:num" element={<CourseTestPage />} /></Routes>
    </MemoryRouter>
  );
}

afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); });

async function begin() {
  fireEvent.click(await screen.findByRole('button', { name: /Start/ }));
  return screen.findByText('Question 1?');
}

describe('CourseTestPage', () => {
  it('starts the attempt, submits answers and shows the result', async () => {
    const fetch = mockApi();
    renderTest();
    expect(await begin()).toBeTruthy();
    expect(screen.getAllByTestId('ct-question')).toHaveLength(10);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('/api/course/C4A/attempts');
    expect(JSON.parse(init.body)).toEqual({ kind: 'chapter_quiz', chapterNum: 3 });

    for (let i = 1; i <= 10; i++) fireEvent.click(screen.getAllByLabelText('Alpha')[i - 1]);
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText('70%')).toBeTruthy();
    expect(screen.getByText('Passed')).toBeTruthy();
    const submit = fetch.mock.calls.find(([u]) => String(u).endsWith('/submit'));
    expect(submit[0]).toBe('/api/course/C4A/attempts/41/submit');
    expect(JSON.parse(submit[1].body).answers[0]).toEqual({ position: 1, chosen: 0 });
    expect(screen.getByRole('link', { name: 'Back to course' }).getAttribute('href')).toBe('/course/C4A');
  });

  it('auto-submits when the clock reaches 0', async () => {
    // Real timers: started 899 s into a 900 s limit, so the clock hits 0 within ~1 s.
    const fetch = mockApi(started(new Date(Date.now() - 899 * 1000).toISOString()));
    renderTest();
    await begin();
    await waitFor(() => expect(fetch.mock.calls.some(([u]) => String(u).endsWith('/submit'))).toBe(true), { timeout: 4000 });
    expect(await screen.findByText('70%')).toBeTruthy();
  });

  it('renders no tutor', async () => {
    mockApi();
    const { container } = renderTest();
    await begin();
    expect(container.querySelector('.tutor-panel, [data-testid="tutor-panel"]')).toBeNull();
    expect(screen.queryByText(/AI Tutor/i)).toBeNull();
  });

  it('opening the page starts nothing until the student clicks Start', async () => {
    const fetch = mockApi();
    renderTest();
    await screen.findByRole('button', { name: /Start/ });
    expect(fetch).not.toHaveBeenCalled();
    expect(screen.getByText(/uses one of your attempts/)).toBeTruthy();
  });

  it('answers chosen so far survive a page reload', async () => {
    mockApi();
    const first = renderTest();
    await begin();
    fireEvent.click(screen.getAllByLabelText('Bravo')[0]);
    first.unmount();
    renderTest();
    await begin();
    expect(screen.getAllByLabelText('Bravo')[0].checked).toBe(true);
    expect(screen.getAllByLabelText('Alpha')[0].checked).toBe(false);
  });
});
