import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import InvigilatePage from './InvigilatePage';

const respond = (body, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
const TOKEN = 'a'.repeat(64);
const view = (over = {}) => ({ studentName: 'Robin Writer', courseName: 'Fourth Class Part A', sittingDate: '2026-12-20', status: 'finished', canAttest: true, ...over });

function renderPage() {
  return render(
    <MemoryRouter initialEntries={[`/invigilate/${TOKEN}`]}>
      <Routes><Route path="/invigilate/:token" element={<InvigilatePage />} /></Routes>
    </MemoryRouter>
  );
}

afterEach(() => { vi.restoreAllMocks(); });

describe('InvigilatePage', () => {
  it('invigilate: posts the attestation', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => (init?.method === 'POST'
      ? respond({ status: 'accepted' }) : respond(view())));
    renderPage();
    expect(await screen.findByText(/Robin Writer/)).toBeTruthy();
    expect(screen.getByText(/Fourth Class Part A/)).toBeTruthy();
    fireEvent.click(screen.getByLabelText("I checked the candidate's government photo ID"));
    fireEvent.click(screen.getByLabelText('The exam was written under the required conditions'));
    fireEvent.change(screen.getByLabelText('ID type'), { target: { value: "Driver's licence" } });
    fireEvent.change(screen.getByLabelText('Your full name (signature)'), { target: { value: 'Ivy Invig' } });
    fireEvent.click(screen.getByRole('button', { name: 'Submit attestation' }));
    expect(await screen.findByText(/Thank you/)).toBeTruthy();
    const post = fetch.mock.calls.find(([, i]) => i?.method === 'POST');
    expect(post[0]).toBe(`/api/invigilate/${TOKEN}/attestation`);
    expect(JSON.parse(post[1].body)).toEqual({
      idChecked: true, conditionsMet: true, idType: "Driver's licence", incidents: '', invigilatorName: 'Ivy Invig',
    });
  });

  it('invigilate: already-attested message', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => respond(view({ status: 'attested', canAttest: false })));
    renderPage();
    expect(await screen.findByText(/already been received/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Submit attestation' })).toBeNull();
  });

  it('invigilate: expired message', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => respond(view({ status: 'expired', canAttest: false })));
    renderPage();
    expect(await screen.findByText(/link has expired/)).toBeTruthy();
  });
});
