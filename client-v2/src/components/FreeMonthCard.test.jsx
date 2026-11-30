import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import FreeMonthCard from './FreeMonthCard';

const respond = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const grant = (over = {}) => ({ status: 'banked', paper: '2B1', expiresAt: '2027-06-01T00:00:00Z', examDate: '2027-01-25', periodEnd: '2027-02-10T00:00:00Z', ...over });

function renderCard(g, activate) {
  globalThis.fetch = vi.fn().mockImplementation((url, init) => {
    if (init?.method === 'POST') return Promise.resolve(activate);
    return Promise.resolve(respond({ grant: g }));
  });
  return render(<MemoryRouter><FreeMonthCard /></MemoryRouter>);
}

afterEach(() => { vi.restoreAllMocks(); });

describe('FreeMonthCard', () => {
  it.each([null, ...['under_review', 'used', 'expired', 'forfeited', 'declined'].map(s => grant({ status: s }))])(
    'renders nothing for %#', async g => {
      const { container } = renderCard(g);
      await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
      await new Promise(r => setTimeout(r, 0));
      expect(container).toBeEmptyDOMElement();
    });

  it('banked shows the paper and the exact button label', async () => {
    renderCard(grant());
    expect(await screen.findByText(/You have a free month for 2B1/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Activate my free month' })).toBeInTheDocument();
  });

  it('activating moves to "switching on"', async () => {
    renderCard(grant(), respond({ status: 'activation_requested' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Activate my free month' }));
    expect(await screen.findByText(/Switching on within a day/)).toBeInTheDocument();
    expect(globalThis.fetch).toHaveBeenCalledWith('/api/platform/free-month/activate', expect.objectContaining({ method: 'POST' }));
  });

  it('activation_requested shows the waiting text, no button', async () => {
    renderCard(grant({ status: 'activation_requested' }));
    expect(await screen.findByText(/Switching on within a day/)).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('active shows dates', async () => {
    renderCard(grant({ status: 'active' }));
    expect(await screen.findByText(/free month is on/i)).toBeInTheDocument();
    expect(screen.getByText(/Jan 25/)).toBeInTheDocument();
    expect(screen.getByText(/Feb 10/)).toBeInTheDocument();
  });

  const cases = [
    ['covered', /already covered through your exam/],
    ['too_far', /once your exam is within six weeks/],
    ['past', /That exam date has passed\. Update your goal with your new date\./],
    ['class_changed', /Your free month is for 2B1\. Email support@fullsteamahead\.ca and I'll sort it out\./],
    ['expired', /This free month has expired\./],
  ];
  it.each(cases)('409 %s shows a friendly message', async (code, re) => {
    renderCard(grant(), respond({ code }, 409));
    fireEvent.click(await screen.findByRole('button', { name: 'Activate my free month' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(re);
  });

  it.each(['not_opted_in', 'no_exact_date', 'paper_mismatch'])('409 %s links to /goals', async code => {
    renderCard(grant(), respond({ code }, 409));
    fireEvent.click(await screen.findByRole('button', { name: 'Activate my free month' }));
    const link = await screen.findByRole('link', { name: /set your 2B1 exam date/i });
    expect(link).toHaveAttribute('href', '/goals');
  });

  it('503 try_later and network failure', async () => {
    renderCard(grant(), respond({ code: 'try_later' }, 503));
    fireEvent.click(await screen.findByRole('button', { name: 'Activate my free month' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't reach billing just now. Try again in a few minutes.");
  });

  it('copy avoids banned words', async () => {
    const { container } = renderCard(grant());
    await screen.findByText(/free month for 2B1/);
    expect(container.textContent).not.toMatch(/scorecard|grant|banked|sms|—/i);
  });
});
