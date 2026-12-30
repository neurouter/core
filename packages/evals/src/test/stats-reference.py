#!/usr/bin/env python3
"""
Reference values for stats.test.ts (evals spec C3), written independently of stats.ts: Python stdlib only, its own
mulberry32 port and bootstrap loop. Not shipped (the package publishes dist/ only). Re-run after changing the method:

    python3 -I packages/evals/src/test/stats-reference.py

and paste the printed numbers into stats.test.ts.
"""
import json
import math

M = 0xFFFFFFFF


def mulberry32(seed):
    state = [seed & M]

    def rand():
        state[0] = (state[0] + 0x6D2B79F5) & M
        t = state[0]
        t = ((t ^ (t >> 15)) * (t | 1)) & M
        t = (t ^ ((t + (((t ^ (t >> 7)) * (t | 61)) & M)) & M)) & M
        return ((t ^ (t >> 14)) & M) / 4294967296

    return rand


def bounds(sorted_vals, level):
    b = len(sorted_vals)
    lo = min(b - 1, max(0, math.floor((1 - level) / 2 * b)))
    hi = min(b - 1, max(0, math.ceil((1 + level) / 2 * b) - 1))
    return sorted_vals[lo], sorted_vals[hi]


def clusters(items):
    order, by = [], {}
    for task, ok in items:
        if task not in by:
            by[task] = [0, 0]
            order.append(task)
        by[task][1] += 1
        by[task][0] += 1 if ok else 0
    return [by[t] for t in order]


def rate_interval(items, resamples=2000, level=0.95, seed=1):
    cs = clusters(items)
    k = len(cs)
    rand = mulberry32(seed)
    rates = []
    for _ in range(resamples):
        s = n = 0
        for _ in range(k):
            c = cs[math.floor(rand() * k)]
            s += c[0]
            n += c[1]
        rates.append(s / n)
    rates.sort()
    lo, hi = bounds(rates, level)
    return {"rate": sum(c[0] for c in cs) / sum(c[1] for c in cs), "low": lo, "high": hi}


def paired_diff(before, after, resamples=2000, level=0.95, seed=1):
    def per(items):
        order, by = [], {}
        for task, ok in items:
            if task not in by:
                by[task] = [0, 0]
                order.append(task)
            by[task][1] += 1
            by[task][0] += 1 if ok else 0
        return order, by

    ob, b = per(before)
    _, a = per(after)
    d = [a[t][0] / a[t][1] - b[t][0] / b[t][1] for t in ob if t in a]
    k = len(d)
    rand = mulberry32(seed)
    means = []
    for _ in range(resamples):
        s = 0.0
        for _ in range(k):
            s += d[math.floor(rand() * k)]
        means.append(s / k)
    means.sort()
    lo, hi = bounds(means, level)
    total = 0.0
    for x in d:  # left to right, like stats.ts (Python's sum() of floats is compensated since 3.12)
        total += x
    return {"diff": total / k, "low": lo, "high": hi}


# 15 tasks x 3 attempts; task i passes (i % 4) of its 3 attempts (capped at 3)
DATA_A = [(f"t{i}", j < min(3, i % 4)) for i in range(15) for j in range(3)]
# 8 tasks x 1 attempt, 5 pass
DATA_B = [(f"t{i}", i < 5) for i in range(8)]
BEFORE = [(f"t{i}", j < (i % 3)) for i in range(10) for j in range(3)]
AFTER = [(f"t{i}", j < min(3, (i % 3) + (1 if i % 2 == 0 else 0))) for i in range(10) for j in range(3)]

print(json.dumps({
    "mulberry32_seed1_first3": (lambda r: [r(), r(), r()])(mulberry32(1)),
    "A_seed1": rate_interval(DATA_A),
    "A_seed42": rate_interval(DATA_A, seed=42),
    "B_seed1": rate_interval(DATA_B),
    "A_seed1_90": rate_interval(DATA_A, level=0.9),
    "paired_seed1": paired_diff(BEFORE, AFTER),
}, indent=1))
