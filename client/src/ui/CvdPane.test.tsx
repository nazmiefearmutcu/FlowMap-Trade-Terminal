/**
 * CvdPane idle behaviour. The pane used to re-arm `requestAnimationFrame`
 * unconditionally — a 60 fps spin even with nothing to paint. Pinned here: a
 * CHANGED frame runs at full frame rate, while an idle pane backs off to a slow
 * poll (measured as rAF wakeup count under fake timers — the honest metric, since
 * the whole defect is wakeups, not paint calls).
 *
 * jsdom has no 2D canvas, so the context is a stub and the canvas is given a
 * fake client size; neither affects the scheduling under test.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Renderer } from '../gl/renderer';
import { OVERLAY } from '../gl/overlays/palette';
import { CvdPane, resolveCvdInk } from './CvdPane';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Every 2D method the pane touches; property writes land on the object. */
function stubCtx(): CanvasRenderingContext2D {
  const grad = { addColorStop: vi.fn() };
  return {
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    fillText: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    arc: vi.fn(),
    setLineDash: vi.fn(),
    createLinearGradient: vi.fn(() => grad),
  } as unknown as CanvasRenderingContext2D;
}

const mounted: Array<{ container: HTMLElement; root: Root }> = [];
let fillRect: ReturnType<typeof vi.fn>;
let clearRect: ReturnType<typeof vi.fn>;
let rafCount: number;

beforeEach(() => {
  vi.useFakeTimers();
  rafCount = 0;
  fillRect = vi.fn();
  clearRect = vi.fn();
  const ctx = { ...stubCtx(), fillRect, clearRect };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx);
  // jsdom lays nothing out: give the pane a fixed CSS box.
  Object.defineProperty(HTMLCanvasElement.prototype, 'clientWidth', { configurable: true, get: () => 800 });
  Object.defineProperty(HTMLCanvasElement.prototype, 'clientHeight', { configurable: true, get: () => 120 });
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback): number => {
    rafCount += 1;
    return setTimeout(() => cb(0), 16) as unknown as number;
  });
  vi.stubGlobal('cancelAnimationFrame', (h: number) => clearTimeout(h));
});

afterEach(() => {
  while (mounted.length > 0) {
    const { container, root } = mounted.pop()!;
    act(() => root.unmount());
    container.remove();
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (HTMLCanvasElement.prototype as { clientWidth?: unknown }).clientWidth;
  delete (HTMLCanvasElement.prototype as { clientHeight?: unknown }).clientHeight;
  vi.useRealTimers();
});

function renderWith(rendererRef: { current: Renderer | null }): void {
  const container = document.createElement('div');
  document.body.appendChild(container);
  let root!: Root;
  act(() => {
    root = createRoot(container);
    root.render(<CvdPane rendererRef={rendererRef} />);
  });
  mounted.push({ container, root });
}

/** A fake renderer whose `newestSeq` grows on every read — a live feed. */
function liveRenderer(): Renderer {
  let seq = 0;
  return {
    timeline: () => ({ viewStartCol: 0, viewEndCol: 10, newestSeq: ++seq, timeBase: null }),
    cvdValueAt: () => 5,
    cvdSeries: () => [{ col: 1, cvd: 2 }],
  } as unknown as Renderer;
}

describe('CvdPane loop pacing', () => {
  it('historical CVD corrections repaint a stationary window with an unchanged live tip', () => {
    let revision = 0;
    let value = 2;
    const renderer = {
      timeline: () => ({ viewStartCol: 0, viewEndCol: 10, newestSeq: 100, timeBase: null }),
      cvdValueAt: () => 5,
      cvdSeries: () => [{ col: 1, cvd: value }],
      get cvdRevision() { return revision; },
    } as unknown as Renderer;
    renderWith({ current: renderer });
    vi.advanceTimersByTime(500);
    expect(clearRect).toHaveBeenCalledTimes(1);
    value = 9;
    revision++;
    vi.advanceTimersByTime(300);
    expect(clearRect).toHaveBeenCalledTimes(2);
  });

  it('clears CVD ink when the current market frame is unavailable', () => {
    let ready = true;
    const series = vi.fn(() => [{ col: 1, cvd: 2 }]);
    const renderer = {
      timeline: () => ({ viewStartCol: 0, viewEndCol: 10, newestSeq: 100, timeBase: null }),
      cvdValueAt: () => 5,
      cvdSeries: series,
      get marketFrameReady() { return ready; },
    } as unknown as Renderer;
    renderWith({ current: renderer });
    vi.advanceTimersByTime(500);
    expect(series).toHaveBeenCalledTimes(1);
    ready = false;
    vi.advanceTimersByTime(300);
    expect(clearRect).toHaveBeenCalledTimes(2);
    expect(series).toHaveBeenCalledTimes(1);
  });
  it('an idle pane paints once and stops spinning rAF (slow poll, not 60 fps)', () => {
    renderWith({ current: null });
    vi.advanceTimersByTime(500); // half a second of a completely idle chart
    // One paint (the first frame), then the signature never changes. Paints are
    // counted via clearRect (once per repaint), not fillRect (ground + plates).
    expect(clearRect).toHaveBeenCalledTimes(1);
    // The old unconditional loop woke rAF ~31 times in 500 ms; the backed-off
    // idle poll stays far below that.
    expect(rafCount).toBeLessThan(20);
    expect(rafCount).toBeGreaterThan(0);
  });

  it('a live signature resumes full-rate painting immediately', () => {
    const rendererRef: { current: Renderer | null } = { current: null };
    renderWith(rendererRef);
    vi.advanceTimersByTime(500); // idle warm-up
    const idleWakeups = rafCount;

    rendererRef.current = liveRenderer();
    const before = rafCount;
    vi.advanceTimersByTime(480); // a live, changing feed
    // The signature changes every frame → back at the 16 ms cadence (~30 wakes
    // in 480 ms; the idle poll would manage only one or two).
    expect(rafCount - before).toBeGreaterThanOrEqual(12);
    expect(rafCount).toBeGreaterThan(idleWakeups);
    // And it actually repainted the changing series.
    expect(fillRect.mock.calls.length).toBeGreaterThan(1);
  });

  it('a theme switch re-inks a quiet pane (signature carries documentElement theme)', () => {
    // A STATIC renderer: every view/value field constant, so only the theme can
    // change the signature. Before the fix a quiet pane kept the old theme's
    // ink until the next data mutation.
    const staticRenderer = {
      timeline: () => ({ viewStartCol: 0, viewEndCol: 10, newestSeq: 7, timeBase: null }),
      cvdValueAt: () => 5,
      cvdSeries: () => [{ col: 1, cvd: 2 }],
    } as unknown as Renderer;
    renderWith({ current: staticRenderer });
    vi.advanceTimersByTime(500); // paints once, then the poll idles
    expect(clearRect).toHaveBeenCalledTimes(1);

    document.documentElement.dataset.theme = 'paper';
    try {
      vi.advanceTimersByTime(300);
      expect(clearRect.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      delete document.documentElement.dataset.theme;
    }
  });

  it('wakes immediately from idle backoff on renderer onViewChanged', () => {
    const listeners = new Set<() => void>();
    let startCol = 0;
    const renderer = {
      following: false,
      timeline: () => ({ viewStartCol: startCol, viewEndCol: startCol + 10, newestSeq: 100, timeBase: null }),
      cvdValueAt: () => 5,
      cvdSeries: () => [{ col: 1, cvd: 2 }],
      onViewChanged: (cb: () => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    } as unknown as Renderer;
    renderWith({ current: renderer });
    vi.advanceTimersByTime(500);
    expect(clearRect).toHaveBeenCalledTimes(1);

    startCol = 25;
    for (const cb of listeners) cb();
    vi.advanceTimersByTime(16);
    expect(clearRect).toHaveBeenCalledTimes(2);
  });

  it('caches getComputedStyle tokens per theme instead of reading styles every pan frame', () => {
    const styleSpy = vi.spyOn(window, 'getComputedStyle');
    const listeners = new Set<() => void>();
    let startCol = 0;
    const renderer = {
      following: false,
      timeline: () => ({ viewStartCol: startCol, viewEndCol: startCol + 10, newestSeq: 100, timeBase: null }),
      cvdValueAt: () => 5,
      cvdSeries: () => [{ col: 1, cvd: 2 }],
      onViewChanged: (cb: () => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    } as unknown as Renderer;
    renderWith({ current: renderer });
    vi.advanceTimersByTime(16);
    expect(clearRect).toHaveBeenCalledTimes(1);
    const initialStyleCalls = styleSpy.mock.calls.length;

    for (let i = 1; i <= 5; i++) {
      startCol = i;
      for (const cb of listeners) cb();
      vi.advanceTimersByTime(16);
    }
    expect(clearRect).toHaveBeenCalledTimes(6);
    expect(styleSpy.mock.calls.length).toBe(initialStyleCalls);

    document.documentElement.dataset.theme = 'paper';
    try {
      startCol = 99;
      for (const cb of listeners) cb();
      vi.advanceTimersByTime(16);
      expect(clearRect).toHaveBeenCalledTimes(7);
      expect(styleSpy.mock.calls.length).toBeGreaterThan(initialStyleCalls);
    } finally {
      delete document.documentElement.dataset.theme;
    }
  });
});

describe('CvdPane ink tokens', () => {
  it('dark ground keeps the midnight/amber ink (byte-identical)', () => {
    const ink = resolveCvdInk(
      (name) =>
        ({
          '--chart-bg': '#05080e',
          '--chart-axis': '#a3b0c2',
          '--chart-grid': '#788496',
          '--chart-price': '#f5f8fc',
        })[name] ?? '',
    );
    expect(ink.ground).toBe('#05080e');
    expect(ink.axis).toBe('rgba(163, 176, 194, 0.75)');
    expect(ink.zero).toBe('rgba(120, 132, 150, 0.28)');
    expect(ink.series).toBe(OVERLAY.cvd.css);
    expect(ink.fillTop).toBe('rgba(232, 176, 74, 0.26)');
    expect(ink.fillMid).toBe('rgba(232, 176, 74, 0.10)');
    expect(ink.fillBottom).toBe('rgba(232, 176, 74, 0.02)');
    expect(ink.lineCasing).toBe('rgba(5, 8, 14, 0.55)');
    expect(ink.pillText).toBe('rgba(5, 8, 14, 1)');
    expect(ink.tagPlate).toBe('rgba(5, 8, 14, 0.72)');
  });

  it('light ground follows --chart-price / -axis / -grid', () => {
    const ink = resolveCvdInk(
      (name) =>
        ({
          '--chart-bg': '#f3f1ea',
          '--chart-axis': '#3a414d',
          '--chart-grid': '#5a6472',
          '--chart-price': '#0a6158',
        })[name] ?? '',
    );
    expect(ink.axis).toBe('rgba(58, 65, 77, 0.75)');
    expect(ink.zero).toBe('rgba(90, 100, 114, 0.28)');
    expect(ink.series).toBe('rgba(10, 97, 88, 1)');
    expect(ink.fillTop).toBe('rgba(10, 97, 88, 0.26)');
    expect(ink.fillMid).toBe('rgba(10, 97, 88, 0.1)');
    expect(ink.fillBottom).toBe('rgba(10, 97, 88, 0.02)');
    expect(ink.lineCasing).toBe('rgba(243, 241, 234, 0.55)');
    expect(ink.pillText).toBe('rgba(243, 241, 234, 1)');
  });

  it('unresolvable tokens fall back to the fallback literals', () => {
    const ink = resolveCvdInk(() => '');
    expect(ink.axis).toBe('rgba(163, 176, 194, 0.75)');
    expect(ink.zero).toBe('rgba(120, 132, 150, 0.28)');
    expect(ink.series).toBe(OVERLAY.cvd.css);
    expect(ink.lineCasing).toBe('rgba(9, 12, 16, 0.55)');
    expect(ink.pillText).toBe('rgba(9, 12, 16, 1)');
    expect(ink.tagPlate).toBe('rgba(9, 12, 16, 0.72)');
  });

  it('places the baseline 0 label clear of the CVD badge when all values are negative', () => {
    const fillTextCalls: Array<[string, number, number]> = [];
    const ctx = stubCtx();
    ctx.fillText = ((txt: string, x: number, y: number) => {
      fillTextCalls.push([txt, x, y]);
    }) as CanvasRenderingContext2D['fillText'];
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx);
    const negRenderer = {
      timeline: () => ({ viewStartCol: 0, viewEndCol: 10, newestSeq: 10, timeBase: null }),
      cvdValueAt: () => -657,
      cvdSeries: () => [{ col: 1, cvd: -400 }, { col: 10, cvd: -657 }],
    } as unknown as Renderer;
    renderWith({ current: negRenderer });
    vi.advanceTimersByTime(100);
    const cvdText = fillTextCalls.find((c) => c[0] === 'CVD');
    const zeroText = fillTextCalls.find((c) => c[0] === '0');
    expect(cvdText).toBeDefined();
    expect(zeroText).toBeDefined();
    expect(zeroText![1]).toBeGreaterThanOrEqual(36);
  });
});
