import { describe, expect, it } from 'vitest';
import { fixCedarActions, widenCedarAction } from './overlay-impact.js';

describe('widenCedarAction', () => {
  it('adds the new name next to the old one in the action scope and in conditions', () => {
    expect(widenCedarAction('forbid (principal, action == Action::"a", resource);', 'a', 'b')).toEqual({ state: 'fixable', text: 'forbid (principal, action in [Action::"a", Action::"b"], resource);' });
    expect(widenCedarAction('forbid (principal, action in Action::"a", resource);', 'a', 'b').text).toBe('forbid (principal, action in [Action::"a", Action::"b"], resource);');
    expect(widenCedarAction('forbid (principal, action in [Action::"x", Action::"a"], resource);', 'a', 'b').text).toBe('forbid (principal, action in [Action::"x", Action::"a", Action::"b"], resource);');
    expect(widenCedarAction('forbid (principal, action, resource) when { action == Action::"a" && context.args.n == 1 };', 'a', 'b').text).toBe('forbid (principal, action, resource) when { action in [Action::"a", Action::"b"] && context.args.n == 1 };');
  });

  it('leaves policies that already name both (the revert of a rename), or do not name the old one, alone', () => {
    const both = '@id("p") forbid (principal, action in [Action::"a", Action::"b"], resource);';
    expect(widenCedarAction(both, 'b', 'a')).toEqual({ state: 'covered', text: both });
    expect(widenCedarAction(both, 'c', 'd')).toEqual({ state: 'none', text: both });
    const two = `${both}\n@id("q") forbid (principal, action == Action::"a", resource);`;
    expect(widenCedarAction(two, 'a', 'b')).toEqual({ state: 'fixable', text: `${both}\n@id("q") forbid (principal, action in [Action::"a", Action::"b"], resource);` });
  });

  it('is manual when the old name is used some other way (left to a person, nothing changed)', () => {
    const t = 'forbid (principal, action, resource) when { action != Action::"a" };';
    expect(widenCedarAction(t, 'a', 'b')).toEqual({ state: 'manual', text: t });
    expect(fixCedarActions(t, [{ from: 'a', to: 'b' }])).toEqual({ text: t, changed: [] });
  });

  it('splits policies outside strings and comments', () => {
    const t = '// a; b\n@id("p") @message("no; really") forbid (principal, action == Action::"a", resource);\n@id("q") forbid (principal, action, resource) when { context.args.s == "Action::\\"z\\";" };';
    expect(widenCedarAction(t, 'a', 'b').text).toContain('action in [Action::"a", Action::"b"]');
  });
});
