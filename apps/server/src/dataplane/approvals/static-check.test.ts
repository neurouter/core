import { describe, expect, it } from 'vitest';
import { literalNames } from './static-check.js';

describe('batch approvals: literal function names', () => {
  it('collects literal names from getattr, ops.* and _nr.call', () => {
    const r = literalNames(`f = getattr(acme, "update_order")
rs = ops.parallel([("acme.update_order", {"order_id": o}) for o in ids])
ops.pages("acme.list_orders", {})
_nr.call(fn="acme.get_order", args={})
acme.cancel_order(order_id="x")`);
    expect(r.dynamic).toEqual([]);
    expect(r.literals).toEqual(['update_order', 'acme.update_order', 'acme.list_orders', 'acme.get_order']);
  });
  it('flags computed names', () => {
    const r = literalNames(`name = "update_" + "order"
f = getattr(acme, name)
g = getattr(acme, f"{name}")
ops.parallel(calls)
ops.parallel([(n, {}) for n in names])
_nr.call(fn=name, args={})`);
    expect(r.dynamic.map((d) => [d.line, d.call])).toEqual([[2, 'getattr'], [3, 'getattr'], [4, 'ops.parallel'], [5, 'ops.parallel'], [6, '_nr.call']]);
  });
  it('a literal list of several calls is fine; one computed element is not', () => {
    expect(literalNames('ops.parallel([("a.x", {}), ("a.y", {"k": 1})])').dynamic).toEqual([]);
    expect(literalNames('ops.parallel([("a.x", {}), (other, {})])').dynamic).toHaveLength(1);
  });
});
