import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import InstructorFinalsPage from './InstructorFinalsPage';

const respond = (body, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
const data = {
  nominations: [{ id: 4, name: 'Pat Proctor', organization: 'Lakeland', email: 'pat@x.ca', phone: '1', address: 'a', status: 'nominated', studentName: 'Robin Writer', studentEmail: 'r@x.ca', courseCode: 'C4A' }],
  sittings: [{
    id: 11, enrollmentId: 3, sittingDate: '2026-12-20', status: 'flagged', invigilatorName: 'Pat Proctor', courseCode: 'C4A',
    studentName: 'Robin Writer', studentEmail: 'r@x.ca', scorePct: 72,
    attestation: { invigilatorName: 'Pat Proctor', idChecked: true, conditionsMet: false, idType: 'Passport', incidents: 'Phone rang' },
  }],
};

const renderPage = () => render(<MemoryRouter><InstructorFinalsPage /></MemoryRouter>);
afterEach(() => { vi.restoreAllMocks(); });

describe('InstructorFinalsPage', () => {
  it('finals page approves a nomination and voids a flagged sitting', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => (init?.method === 'POST'
      ? respond({ ok: true }) : respond(data)));
    vi.spyOn(window, 'prompt').mockReturnValue('Unclear ID');
    renderPage();
    const nomination = (await screen.findByText('Pat Proctor', { selector: '.if-nom-name' })).closest('li');
    fireEvent.click(within(nomination).getByRole('button', { name: 'Approve' }));
    await waitFor(() => {
      const call = fetch.mock.calls.find(([u]) => u === '/api/course/admin/invigilators/4/decision');
      expect(JSON.parse(call[1].body)).toMatchObject({ approve: true });
    });
    expect(screen.getByText(/Phone rang/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Void' }));
    await waitFor(() => {
      const call = fetch.mock.calls.find(([u]) => u === '/api/course/admin/sittings/11/decision');
      expect(JSON.parse(call[1].body)).toEqual({ accept: false, note: 'Unclear ID' });
    });
    expect(screen.queryByRole('button', { name: 'Reissue code' })).toBeNull();
  });

  it('a finished sitting without a report can be voided from in_progress', async () => {
    const stuck = { ...data, nominations: [], sittings: [{ ...data.sittings[0], status: 'in_progress', attestation: null }] };
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => (init?.method === 'POST'
      ? respond({ ok: true }) : respond(stuck)));
    vi.spyOn(window, 'prompt').mockReturnValue('Time ran out, no report');
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Void' }));
    await waitFor(() => expect(fetch.mock.calls.some(([u]) => u === '/api/course/admin/sittings/11/decision')).toBe(true));
  });

  it('grants a free rewrite with a reason', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => (init?.method === 'POST'
      ? respond({ id: 1 }, 201) : respond(data)));
    vi.spyOn(window, 'prompt').mockReturnValue('Illness');
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Grant free rewrite' }));
    await waitFor(() => {
      const call = fetch.mock.calls.find(([u]) => u === '/api/course/admin/rewrites');
      expect(JSON.parse(call[1].body)).toEqual({ enrollmentId: 3, reason: 'Illness' });
    });
  });

  it('non-admin sees Instructor access only', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => respond({ error: 'Forbidden' }, 403));
    renderPage();
    expect(await screen.findByText('Instructor access only.')).toBeTruthy();
  });
});
