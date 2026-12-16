import { compileShorthand, layerText, type DerivedRegex, type ShorthandPolicy } from '@neurouter/shared/policy';
import { hashCanonical } from '../lib/jcs.js';

/** What one revision of a policy layer holds (org or environment). */
export interface PolicyLayerContent {
  /** The environment's answer when nothing decides (always `allow` for the org layer). */
  defaultEffect: 'allow' | 'deny';
  shorthand: ShorthandPolicy[];
  /** Native Cedar text (null: none). */
  cedar: string | null;
}

/** The compile artifact stored with a revision (display and audit; the engine compiles again from the content). */
export interface LayerArtifact {
  /** Cedar text of the layer: compiled shorthand rules, then the native text as written. */
  text: string;
  derived: DerivedRegex[];
  zones: string[];
  warnings: string[];
}

/** Content hash of a revision (unchanged content is not published again, e.g. by config-sync). */
export function policyContentHash(c: PolicyLayerContent): string {
  return hashCanonical({ v: 1, defaultEffect: c.defaultEffect, shorthand: c.shorthand, cedar: c.cedar ?? null });
}

/** The artifact of a layer: its shorthand compiled with layered ids, then its native text. */
export function layerArtifact(scope: 'org' | 'env', c: Pick<PolicyLayerContent, 'shorthand' | 'cedar'>): LayerArtifact {
  const set = compileShorthand(c.shorthand, { scope });
  const parts = [layerText(set, scope), c.cedar?.trim() ?? ''].filter(Boolean);
  return { text: parts.join('\n\n'), derived: set.derived, zones: set.needs.zones, warnings: set.warnings };
}
