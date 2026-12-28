import { describe, expect, it } from 'vitest';
import { settleResidual } from './policy-marks.js';

/** The context record as Cedar's partial evaluation leaves it: known fields next to unknown ones. */
const ctx = { Record: { scopes: { Set: [{ Value: 'admin:read' }, { Value: 'admin:write' }] }, target: { Record: { security: { Value: false }, prod: { Value: true } } }, args: { unknown: [{ Value: 'args' }] } } };
const get = (left: unknown, attr: string) => ({ '.': { left, attr } });

describe('settleResidual (policy marks)', () => {
  it('reads known fields of a context record that also holds unknowns', () => {
    expect(settleResidual({ '!': { arg: { contains: { left: get(ctx, 'scopes'), right: { Value: 'admin:write' } } } } })).toEqual({ v: false });
    expect(settleResidual({ contains: { left: get(ctx, 'scopes'), right: { Value: 'admin:keys' } } })).toEqual({ v: false });
    expect(settleResidual(get(get(ctx, 'target'), 'security'))).toEqual({ v: false });
    expect(settleResidual({ '==': { left: get(get(ctx, 'target'), 'prod'), right: { Value: true } } })).toEqual({ v: true });
    expect(settleResidual({ has: { left: ctx, attr: 'scopes' } })).toEqual({ v: true });
  });
  it('short-circuits only on the left, like Cedar', () => {
    const unknownArg = get(get(ctx, 'args'), 'x');
    expect(settleResidual({ '&&': { left: { Value: false }, right: unknownArg } })).toEqual({ v: false });
    expect(settleResidual({ '||': { left: { Value: true }, right: unknownArg } })).toEqual({ v: true });
    expect(settleResidual({ '&&': { left: unknownArg, right: { Value: false } } })).toBeNull();
    expect(settleResidual({ '&&': { left: { Value: true }, right: get(get(ctx, 'target'), 'security') } })).toEqual({ v: false });
  });
  it('leaves anything that depends on an unknown, or on an unhandled operator, unsettled', () => {
    expect(settleResidual(get(ctx, 'args'))).toBeNull();
    expect(settleResidual(get(get(ctx, 'args'), 'url'))).toBeNull();
    expect(settleResidual({ like: { left: { Value: 'a' }, pattern: [] } })).toBeNull();
    expect(settleResidual({ '==': { left: { Value: { __entity: { type: 'User', id: 'u' } } }, right: { Value: 'u' } } })).toBeNull();
  });
});
