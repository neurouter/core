import { buildLayeredSet, failClosedSet } from '../../kernel/policy/native.js';
import type { PolicyLayersRuntime } from '../../kernel/runtime-config.js';
import type { EngineSet, NativeSets, PolicyEvaluator } from './cedar.js';

/**
 * The engine's `native` hook backed by stored policy sets: the published revisions of an environment's layers (org
 * layer, native Cedar, `defaultEffect`) become one set — built-ins, org shorthand, org Cedar, env shorthand, env Cedar,
 * then the default. A stored set that can't be built denies every call (`nr:policy-error`). With policies off the hook
 * is never read.
 *
 * Sets are cached per loaded layers object, so a publish (new bundle, new object) rebuilds them.
 */

type Log = { warn(o: object, msg: string): void };

const sets = new WeakMap<PolicyLayersRuntime, EngineSet>();

export function publishedNativeSets(ev: () => PolicyEvaluator, layersOf: (environmentId: string) => PolicyLayersRuntime | undefined, log?: Log): NativeSets {
  return (environmentId) => {
    const l = layersOf(environmentId);
    if (!l) return null;
    const engine = ev().engine;
    if (!engine) return null;
    const hit = sets.get(l);
    if (hit) return hit;
    let set: EngineSet;
    try {
      set = buildLayeredSet(engine.host.cedar, l);
    } catch (err) {
      log?.warn({ err, environment: environmentId, orgRev: l.orgRev, envRev: l.envRev }, 'stored policies could not be built; every call of the environment is denied');
      set = failClosedSet((err as Error).message);
    }
    sets.set(l, set);
    return set;
  };
}
