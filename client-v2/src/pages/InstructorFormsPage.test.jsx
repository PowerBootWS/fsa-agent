import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import InstructorFormsPage from './InstructorFormsPage';

const respond = (body, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
const form = (over = {}) => ({
  id: 9, kind: 'final', unitNum: null, label: 'F01', version: 1, status: 'draft', itemCount: 100, timeLimitMinutes: 180, ...over,
});

const renderPage = () => render(<MemoryRouter><InstructorFormsPage /></MemoryRouter>);
afterEach(() => { vi.restoreAllMocks(); });

describe('InstructorFormsPage', () => {
  it('forms page lists forms and freezes after confirm', async () => {
    let status = 'draft';
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (init?.method === 'POST') { status = 'frozen'; return respond({ id: 9, status: 'frozen' }); }
      return respond([form({ status })]);
    });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderPage();
    expect(await screen.findByText('F01')).toBeTruthy();
    expect(fetch.mock.calls[0][0]).toBe('/api/course/admin/forms?course=C4A');
    expect(screen.getByRole('link', { name: 'Print paper' }).getAttribute('href')).toBe('/instructor/forms/9/print?key=0');
    expect(screen.getByRole('link', { name: 'Print key' }).getAttribute('href')).toBe('/instructor/forms/9/print?key=1');
    fireEvent.click(screen.getByRole('button', { name: 'Freeze' }));
    expect(confirm).toHaveBeenCalledWith('Frozen forms can never be edited. Continue?');
    await waitFor(() => expect(fetch.mock.calls.some(([u, i]) => u === '/api/course/admin/forms/9/freeze' && i?.method === 'POST')).toBe(true));
    expect(await screen.findByText('frozen')).toBeTruthy();
  });

  it('freeze is not sent when the dialog is cancelled; 422 reasons shown inline', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => (init?.method === 'POST'
      ? respond({ error: 'This form cannot be frozen yet.', reasons: ['Every question must be approved.'] }, 422)
      : respond([form()])));
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Freeze' }));
    expect(fetch.mock.calls.some(([, i]) => i?.method === 'POST')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Freeze' }));
    expect(await screen.findByText('Every question must be approved.')).toBeTruthy();
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it('create shows shortfall on 422', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => (init?.method === 'POST'
      ? respond({ error: 'Not enough approved questions for this blueprint.', shortfall: { 3: 4 } }, 422)
      : respond([])));
    renderPage();
    fireEvent.change(await screen.findByLabelText('Label'), { target: { value: 'F02' } });
    fireEvent.change(screen.getByLabelText('Unit 3'), { target: { value: '10' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create draft' }));
    expect(await screen.findByText('Not enough approved questions for this blueprint.')).toBeTruthy();
    expect(screen.getByText('Unit 3: 4 short')).toBeTruthy();
    const post = fetch.mock.calls.find(([, i]) => i?.method === 'POST');
    expect(JSON.parse(post[1].body)).toEqual({
      courseCode: 'C4A', kind: 'final', unitNum: null, label: 'F02', blueprint: { units: { 3: 10 }, timeLimitMinutes: 180 },
    });
  });

  it('non-admin sees Instructor access only', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => respond({ error: 'Forbidden' }, 403));
    renderPage();
    expect(await screen.findByText('Instructor access only.')).toBeTruthy();
  });
});
