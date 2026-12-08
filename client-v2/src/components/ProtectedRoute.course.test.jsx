import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import ProtectedRoute from './ProtectedRoute';

function renderAt(path) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/select-paper" element={<div>picker</div>} />
        <Route path="/lesson/:lessonCode" element={<ProtectedRoute><div>lesson</div></ProtectedRoute>} />
      </Routes>
    </MemoryRouter>
  );
}

describe('ProtectedRoute and Fourth Class course lessons', () => {
  beforeEach(() => {
    localStorage.clear();
    // A course-only student: no subscription, so no class_code or active_paper.
    localStorage.setItem('fsa_user', JSON.stringify({ class_code: null, active_paper: null }));
  });

  it('a course lesson opens without an active paper', () => {
    renderAt('/lesson/C4A-1-1');
    expect(screen.getByText('lesson')).toBeTruthy();
  });

  it('a subscription lesson still needs a paper', () => {
    renderAt('/lesson/2B1-1-1');
    expect(screen.getByText('picker')).toBeTruthy();
  });
});
