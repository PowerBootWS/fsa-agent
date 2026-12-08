import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import FormPrintPage from './FormPrintPage';

const respond = (body, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
const form = (over = {}) => ({
  id: 9, courseCode: 'C4A', kind: 'final', unitNum: null, label: 'F01', version: 2, status: 'frozen',
  blueprint: { units: { 1: 1, 2: 1 } }, timeLimitMinutes: 180, frozenAt: '2026-12-10T18:00:00Z',
  items: [
    { position: 1, itemId: 101, unitNum: 1, text: 'What is a boiler?', options: ['A vessel', 'A pump', 'A valve', 'A pipe'], correctAnswer: 0 },
    { position: 2, itemId: 102, unitNum: 2, text: 'Units of pressure?', options: ['kg', 'kPa', 'm', 's'], correctAnswer: 1 },
  ],
  ...over,
});

function renderPage(key) {
  return render(
    <MemoryRouter initialEntries={[`/instructor/forms/9/print?key=${key}`]}>
      <Routes><Route path="/instructor/forms/:id/print" element={<FormPrintPage />} /></Routes>
    </MemoryRouter>
  );
}
afterEach(() => { vi.restoreAllMocks(); });

describe('FormPrintPage', () => {
  it('print page shows lettered options and no answers without key', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => respond(form()));
    renderPage(0);
    expect(await screen.findByText('Full Steam Ahead · Fourth Class Part A · Final examination · Form F01 v2')).toBeTruthy();
    expect(screen.getByText('What is a boiler?')).toBeTruthy();
    expect(screen.getAllByText('A.').length).toBe(2);
    expect(screen.getAllByText('D.').length).toBe(2);
    expect(screen.queryByText(/Answer:/)).toBeNull();
    expect(screen.queryByText('Blueprint')).toBeNull();
    expect(screen.queryByText(/DRAFT, NOT FOR USE/)).toBeNull();
  });

  it('print key shows answer letters and blueprint', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => respond(form({ status: 'draft' })));
    renderPage(1);
    expect(await screen.findByText('Answer: A')).toBeTruthy();
    expect(screen.getByText('Answer: B')).toBeTruthy();
    expect(screen.getByText('Blueprint')).toBeTruthy();
    expect(screen.getByText('DRAFT, NOT FOR USE')).toBeTruthy();
  });

  it('non-admin sees Instructor access only', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => respond({ error: 'Forbidden' }, 403));
    renderPage(0);
    expect(await screen.findByText('Instructor access only.')).toBeTruthy();
  });
});
