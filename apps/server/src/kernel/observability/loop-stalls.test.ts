import { afterEach, describe, expect, it, vi } from 'vitest';
import { watchLoopStalls } from './loop-stalls.js';

describe('watchLoopStalls (R-04)', () => {
  afterEach(() => vi.useRealTimers());

  it('logs a stall of the event loop over the threshold, with its length, and nothing for normal ticks', () => {
    vi.useFakeTimers();
    let t = 0;
    const warn = vi.fn();
    const stop = watchLoopStalls({ warn }, { thresholdMs: 1000, intervalMs: 250, now: () => t });
    for (let i = 0; i < 4; i++) {
      t += 260;
      vi.advanceTimersByTime(250);
    }
    expect(warn).not.toHaveBeenCalled();
    // the thread was held for 3 s: the next tick runs 3 s late
    t += 250 + 3000;
    vi.advanceTimersByTime(250);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toEqual({ stallMs: 3000 });
    stop();
    t += 10_000;
    vi.advanceTimersByTime(10_000);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('a real blocked loop is reported', async () => {
    const warn = vi.fn();
    const stop = watchLoopStalls({ warn }, { thresholdMs: 150, intervalMs: 20 });
    await new Promise((r) => setTimeout(r, 30));
    const until = Date.now() + 300;
    while (Date.now() < until) {
      // busy: the event loop is held
    }
    await new Promise((r) => setTimeout(r, 50));
    stop();
    expect(warn).toHaveBeenCalled();
    expect(warn.mock.calls[0]![0].stallMs).toBeGreaterThanOrEqual(150);
  });
});
