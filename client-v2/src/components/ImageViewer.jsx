// client-v2/src/components/ImageViewer.jsx
import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

/**
 * A slide's image, enlarged over the lesson (student request, 2026-12-30).
 * The narration keeps playing underneath; ContentPanel holds autoplay while
 * this is open. Closes on ✕, Escape or a click outside the image.
 */
export function ImageViewer({ src, title, playing, onTogglePlay, onClose }) {
  const closeRef = useRef(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => { onCloseRef.current = onClose; });

  useEffect(() => {
    const previous = document.activeElement;
    closeRef.current?.focus();
    const onKey = (e) => {
      if (e.key === 'Escape') onCloseRef.current();
      if (e.key !== 'Tab') return;
      // Keep Tab inside the dialog.
      const buttons = [...closeRef.current.closest('.image-viewer').querySelectorAll('button')];
      const i = buttons.indexOf(document.activeElement);
      e.preventDefault();
      buttons[(i + (e.shiftKey ? -1 : 1) + buttons.length) % buttons.length].focus();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      previous?.focus?.();
    };
  }, []);

  return createPortal(
    <div className="image-viewer-backdrop" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="image-viewer" role="dialog" aria-modal="true" aria-label={`Enlarged image: ${title || 'slide'}`}>
        <div className="image-viewer-bar">
          {onTogglePlay && (
            <button type="button" className="image-viewer-play" onClick={onTogglePlay}>
              {playing ? 'Pause narration' : 'Play narration'}
            </button>
          )}
          <button type="button" className="image-viewer-close" ref={closeRef} onClick={onClose}>✕ Close</button>
        </div>
        <img className="image-viewer-img" src={src} alt="" />
      </div>
    </div>,
    document.body,
  );
}
