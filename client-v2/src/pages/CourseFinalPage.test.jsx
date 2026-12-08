import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import CourseFinalPage from './CourseFinalPage';

const respond = (body, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
const inv = (id, status, name) => ({ id, name, organization: 'Lakeland', email: `${id}@x.ca`, phone: '1', address: 'a', status });
const base = (over = {}) => ({
  courseCode: 'C4A', active: true,
  final: { state: 'open', bestPct: null, used: 0, left: 1, eligibleFrom: null },
  grade: { overallPct: 70 }, invigilators: [], sittings: [], ...over,
});

function renderPage(path = '/course/C4A/final') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes><Route path="/course/:courseCode/final" element={<CourseFinalPage />} /></Routes>
    </MemoryRouter>
  );
}

afterEach(() => { vi.restoreAllMocks(); });

describe('CourseFinalPage', () => {
  it('nomination form posts and lists the invigilator', async () => {
    let data = base();
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (init?.method === 'POST') {
        data = base({ invigilators: [inv(5, 'nominated', 'Pat Proctor')] });
        return respond({ id: 5 }, 201);
      }
      return respond(data);
    });
    renderPage();
    fireEvent.change(await screen.findByLabelText('Full name'), { target: { value: 'Pat Proctor' } });
    fireEvent.change(screen.getByLabelText('Organization'), { target: { value: 'Lakeland' } });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'pat@lakeland.ca' } });
    fireEvent.change(screen.getByLabelText('Phone'), { target: { value: '780-555-0100' } });
    fireEvent.change(screen.getByLabelText('Address'), { target: { value: '1 College Dr' } });
    fireEvent.click(screen.getByRole('button', { name: 'Nominate' }));
    expect(await screen.findByText(/Pat Proctor/)).toBeTruthy();
    const post = fetch.mock.calls.find(([, i]) => i?.method === 'POST');
    expect(post[0]).toBe('/api/course/C4A/final/invigilators');
    expect(JSON.parse(post[1].body)).toMatchObject({ name: 'Pat Proctor', email: 'pat@lakeland.ca', organization: 'Lakeland' });
  });

  it('book form only offers approved invigilators', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => respond(base({
      invigilators: [inv(5, 'approved', 'Ada Approved'), inv(6, 'nominated', 'Nate Nominated'), inv(7, 'rejected', 'Rex Rejected')],
    })));
    renderPage();
    const select = await screen.findByLabelText('Invigilator');
    const options = Array.from(select.querySelectorAll('option')).map(o => o.textContent);
    expect(options.some(o => o.includes('Ada Approved'))).toBe(true);
    expect(options.some(o => o.includes('Nate Nominated') || o.includes('Rex Rejected'))).toBe(false);
  });

  it('payment_required shows Pay and redirects to the checkout url', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign });
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => (init?.method === 'POST'
      ? respond({ url: 'https://checkout.stripe.test/s' }, 201)
      : respond(base({ final: { state: 'payment_required', bestPct: 50, used: 1, left: 0 } }))));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Pay for a rewrite' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://checkout.stripe.test/s'));
    expect(fetch.mock.calls.find(([, i]) => i?.method === 'POST')[0]).toBe('/api/course/C4A/final/rewrite-checkout');
    vi.unstubAllGlobals();
  });

  it('shows the rewrite payment banner', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => respond(base({ final: { state: 'waiting', used: 1, left: 1, eligibleFrom: '2027-02-01T00:00:00.000Z' } })));
    renderPage('/course/C4A/final?rewrite=success');
    expect(await screen.findByText('Payment received. Your rewrite is ready to book once the waiting period ends.')).toBeTruthy();
    expect(screen.getByText(/You can book your rewrite from/)).toBeTruthy();
  });
});
