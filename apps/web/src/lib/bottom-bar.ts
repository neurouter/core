/**
 * Sticky bottom action bars (overlay draft bar, import wizard footer) publish how much of the viewport bottom they
 * occupy (bar top → viewport bottom) as `--bottom-bar-h` on <html>, so floating elements (the "Report an issue"
 * link) sit above them instead of covering their buttons. Kept current on resize and scroll while a bar is mounted.
 * Use as a React 19 callback ref: `<div ref={bottomBarRef} …>`.
 */
const bars = new Set<HTMLElement>();
let frame = 0;
let published = '';

function measure(): void {
  frame = 0;
  const vh = window.innerHeight;
  let h = 0;
  for (const el of bars) {
    const r = el.getBoundingClientRect();
    if (r.height > 0 && r.top < vh && r.bottom > 0) h = Math.max(h, vh - r.top);
  }
  const value = h > 0 ? `${Math.ceil(h)}px` : '';
  if (value === published) return;
  published = value;
  if (value) document.documentElement.style.setProperty('--bottom-bar-h', value);
  else document.documentElement.style.removeProperty('--bottom-bar-h');
}

function schedule(): void {
  if (!frame) frame = requestAnimationFrame(measure);
}

export function bottomBarRef(el: HTMLElement | null): (() => void) | undefined {
  if (!el) return undefined;
  if (bars.size === 0) {
    window.addEventListener('resize', schedule, { passive: true });
    document.addEventListener('scroll', schedule, { passive: true, capture: true });
  }
  bars.add(el);
  const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
  ro?.observe(el);
  measure();
  return () => {
    ro?.disconnect();
    bars.delete(el);
    if (bars.size === 0) {
      window.removeEventListener('resize', schedule);
      document.removeEventListener('scroll', schedule, { capture: true });
    }
    measure();
  };
}
