import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import ExamModePicker from './ExamModePicker';

describe('ExamModePicker', () => {
  it('offers Guided, Exam-Level and Challenge with their descriptions', () => {
    render(<ExamModePicker value="guided" onChange={() => {}} />);
    const radios = screen.getAllByRole('radio');
    expect(radios.map(r => r.getAttribute('aria-label'))).toEqual(['Guided', 'Exam-Level', 'Challenge']);
    expect(screen.getByText('Adapts to you. Builds weak topics up to exam level.')).toBeInTheDocument();
    expect(screen.getByText('Every question at real-exam level.')).toBeInTheDocument();
    expect(screen.getByText('Harder than the real exam. 25 or 50 questions.')).toBeInTheDocument();
    expect(radios[0]).toHaveAttribute('aria-checked', 'true');
    expect(radios[2]).toHaveAttribute('aria-checked', 'false');
  });

  it('reports the choice', () => {
    const onChange = vi.fn();
    render(<ExamModePicker value="guided" onChange={onChange} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Challenge' }));
    expect(onChange).toHaveBeenCalledWith('challenge');
  });

  it('leaves Challenge out where the paper has none', () => {
    render(<ExamModePicker value="guided" onChange={() => {}} challenge={false} />);
    expect(screen.getAllByRole('radio').map(r => r.getAttribute('aria-label'))).toEqual(['Guided', 'Exam-Level']);
  });
});
