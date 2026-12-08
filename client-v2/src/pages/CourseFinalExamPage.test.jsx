import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import CourseFinalExamPage from './CourseFinalExamPage';

const respond = (body, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
const started = {
  attemptId: 77, attemptNo: 1, kind: 'final', limitSeconds: 10800, startedAt: new Date().toISOString(), resumed: false,
  questions: Array.from({ length: 3 }, (_, i) => ({ position: i + 1, text: `Final question ${i + 1}?`, options: ['Alpha', 'Bravo'] })),
};

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/course/C4A/final/exam']}>
      <Routes><Route path="/course/:courseCode/final/exam" element={<CourseFinalExamPage />} /></Routes>
    </MemoryRouter>
  );
}

afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); });

describe('CourseFinalExamPage', () => {
  it('exam page: wrong code shows the error; right code shows the questions without a nav', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const { code } = JSON.parse(init.body);
      return code === 'GOODCODE' ? respond(started, 201) : respond({ error: 'That code is not right.' }, 403);
    });
    renderPage();
    const field = await screen.findByLabelText('Invigilator: enter the release code');
    fireEvent.change(field, { target: { value: 'BADCODE1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start final' }));
    expect(await screen.findByText('That code is not right.')).toBeTruthy();
    fireEvent.change(field, { target: { value: 'GOODCODE' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start final' }));
    expect(await screen.findByText('Final question 1?')).toBeTruthy();
    expect(fetch.mock.calls[0][0]).toBe('/api/course/C4A/final/start');
    expect(screen.queryAllByRole('link')).toHaveLength(0);
    expect(screen.queryByRole('navigation')).toBeNull();
  });

  it('exam submit shows provisional score and no per-question list', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => (String(url).endsWith('/submit')
      ? respond({ scorePct: 67, passed: false, provisional: true })
      : respond(started, 201)));
    renderPage();
    fireEvent.change(await screen.findByLabelText('Invigilator: enter the release code'), { target: { value: 'GOODCODE' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start final' }));
    await screen.findByText('Final question 1?');
    for (const r of screen.getAllByLabelText('Alpha')) fireEvent.click(r);
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText("Submitted. Your score: 67% (provisional until your invigilator's report is received).")).toBeTruthy();
    expect(screen.queryByText(/Question 1:/)).toBeNull();
    expect(screen.queryByText('Final question 1?')).toBeNull();
  });
});
