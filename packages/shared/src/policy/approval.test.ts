import { describe, expect, it } from 'vitest';
import { approvalSpecOf, parseApprover, parseIsoDuration, strongestAssurance } from './approval.js';

describe('approval annotations', () => {
  it('defaults: quorum 1, 30 minutes, human assurance, no self-approval', () => {
    expect(approvalSpecOf({ approval: 'group:finance' }, 'forbid', 'env:x')).toEqual({ approver: 'group:finance', quorum: 1, ttlMs: 30 * 60_000, assurance: 'human', selfApprove: false });
  });
  it('reads quorum, ttl, assurance and self_approve', () => {
    expect(approvalSpecOf({ approval: 'role:owner', quorum: '2', ttl: 'PT2H', assurance: 'client', self_approve: 'true' }, 'forbid', 'env:x')).toEqual({ approver: 'role:owner', quorum: 2, ttlMs: 2 * 3600_000, assurance: 'client', selfApprove: true });
  });
  it('no @approval: null; stray annotations without it are an error', () => {
    expect(approvalSpecOf({ id: 'x' }, 'forbid', 'env:x')).toBeNull();
    expect(() => approvalSpecOf({ quorum: '2' }, 'forbid', 'env:x')).toThrow(/@quorum needs @approval/);
  });
  it.each([
    [{ approval: 'group:f' }, 'permit', /forbid policy/],
    [{ approval: 'principal' }, 'forbid', /must be/],
    [{ approval: 'role:viewer' }, 'forbid', /must be/],
    [{ approval: 'group:f', quorum: '0' }, 'forbid', /1 to 99/],
    [{ approval: 'group:f', ttl: '30m' }, 'forbid', /ISO-8601/],
    [{ approval: 'group:f', ttl: 'P2D' }, 'forbid', /24 hour/],
    [{ approval: 'group:f', assurance: 'strong' }, 'forbid', /assurance/],
    [{ approval: 'group:f', self_approve: 'yes' }, 'forbid', /self_approve/],
  ] as const)('refuses %j on a %s', (ann, effect, re) => {
    expect(() => approvalSpecOf(ann, effect, 'env:x')).toThrow(re);
  });
  it('approvers, durations, strongest assurance', () => {
    expect(parseApprover('group:ops team')).toEqual({ kind: 'group', group: 'ops team' });
    expect(parseApprover('group: x')).toBeNull();
    expect(parseIsoDuration('PT1H30M')).toBe(90 * 60_000);
    expect(parseIsoDuration('PT')).toBeNull();
    expect(strongestAssurance([{ assurance: 'client' }, { assurance: 'step_up' }, { assurance: 'human' }])).toBe('step_up');
  });
});
