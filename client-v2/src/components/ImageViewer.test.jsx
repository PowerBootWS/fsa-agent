/**
 * Enlarging a slide's image (student request, 2026-12-30): the narration keeps
 * playing, and autoplay never leaves a slide whose image is, or was, being studied
 * when the narration ran out.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { ContentPanel, AUTO_ADVANCE_DELAY_MS } from './ContentPanel';

const slide = (n, over = {}) => ({
  slide_number: n, title: `Slide ${n}`, body: '- point', chunk_type: 'principle',
  audio_url: `/s${n}.mp3`, image_url: `/s${n}.webp`, narration_timing: null, ...over,
});

let audio;
let RealAudio;
beforeEach(() => {
  vi.useFakeTimers();
  RealAudio = globalThis.Audio;
  window.HTMLMediaElement.prototype.pause = vi.fn(function pause() { this.dispatchEvent(new Event('pause')); });
  window.HTMLMediaElement.prototype.play = vi.fn(function play() {
    this.dispatchEvent(new Event('play'));
    return Promise.resolve();
  });
  globalThis.Audio = function Audio() { audio = document.createElement('audio'); return audio; };
});
afterEach(() => { vi.useRealTimers(); globalThis.Audio = RealAudio; });

function setup(over = {}) {
  const onNext = vi.fn();
  const ui = (section, extra = {}) => (
    <ContentPanel section={section} sectionIndex={section.slide_number} totalSections={5} autoPlay autoAdvance
      onToggleAutoAdvance={() => {}} onNext={onNext} onBack={() => {}} isComplete={false} hideNarration {...over} {...extra} />
  );
  const view = render(ui(slide(1)));
  return { onNext, go: (s, extra) => view.rerender(ui(s, extra)) };
}
const open = () => fireEvent.click(screen.getByRole('button', { name: 'Enlarge image' }));
const close = () => fireEvent.click(screen.getByRole('button', { name: /close/i }));
const finish = () => act(() => { audio.dispatchEvent(new Event('ended')); });
const wait = (ms = AUTO_ADVANCE_DELAY_MS * 4) => act(() => { vi.advanceTimersByTime(ms); });

describe('enlarging a slide image', () => {
  it('opens the same image and leaves the narration playing', () => {
    setup();
    window.HTMLMediaElement.prototype.pause.mockClear();
    open();
    const dialog = screen.getByRole('dialog', { name: 'Enlarged image: Slide 1' });
    expect(dialog.querySelector('img').getAttribute('src')).toBe('/s1.webp');
    expect(window.HTMLMediaElement.prototype.pause).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole('button', { name: 'Pause narration' }).at(-1));
    expect(window.HTMLMediaElement.prototype.pause).toHaveBeenCalled();
  });

  it('closes on the button, Escape and a click outside, but not on the image', () => {
    setup();
    open(); close();
    expect(screen.queryByRole('dialog')).toBeNull();
    open(); fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    open(); fireEvent.click(screen.getByRole('dialog').querySelector('img'));
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.click(document.querySelector('.image-viewer-backdrop'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('still autoplays to the next slide when no image was opened', () => {
    const { onNext } = setup();
    finish(); wait();
    expect(onNext).toHaveBeenCalledTimes(1);
  });

  it('does not advance while open, nor after closing, until Next; then autoplay resumes', () => {
    const { onNext, go } = setup();
    open(); finish(); wait();
    expect(onNext).not.toHaveBeenCalled();
    close(); wait();
    expect(onNext).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(onNext).toHaveBeenCalledTimes(1);
    go(slide(2));
    expect(screen.queryByRole('dialog')).toBeNull();
    finish(); wait();
    expect(onNext).toHaveBeenCalledTimes(2);
  });

  it('advances as usual when closed before the narration ends', () => {
    const { onNext } = setup();
    open(); wait(); close(); finish(); wait();
    expect(onNext).toHaveBeenCalledTimes(1);
  });

  it('cancels an advance already counting down when the image is opened', () => {
    const { onNext } = setup();
    finish(); wait(AUTO_ADVANCE_DELAY_MS / 2); open(); wait();
    expect(onNext).not.toHaveBeenCalled();
  });

  it('enlarges formula images, and offers nothing on a slide without an image', () => {
    const { go } = setup();
    go(slide(2, { chunk_type: 'formula' }));
    expect(screen.getByRole('button', { name: 'Enlarge image' })).toBeTruthy();
    go(slide(3, { image_url: null }));
    expect(screen.queryByRole('button', { name: 'Enlarge image' })).toBeNull();
  });
});
