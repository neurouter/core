import { buildLayeredSet, failClosedSet, legacyCanEnforce } from '../../kernel/policy/native.js';
import type { PolicyLayersRuntime } from '../../kernel/runtime-config.js';
import type { EngineSet, NativeSets, PolicyEvaluator } from './cedar.js';

/**
 * The engine's `native` hook backed by stored policy sets: the published revisions of an environment's layers (org
 * layer, native Cedar, `defaultEffect`) become one set — built-ins, org shorthand, org Cedar, env shorthand, env Cedar,
 * then the default.
 *
 * - `cedar`: that whole set decides. A stored set that can't be built denies every call (`nr:policy-error`).
 * - `shadow`: null, so Cedar evaluates the compiled shorthand rules (org then environment), exactly what the legacy
 *   evaluator decides on: the comparison stays like with like. Native Cedar and a default deny are not compared.
 * - `legacy`: the hook is never read.
 *
 * Native Cedar and `defaultEffect: deny` are enforced only by `cedar`; shadow logs that once per published set (the
 * boot check and the API say so in every mode). Sets are cached per loaded layers object, so a publish (new bundle,
 * new object) rebuilds them.
 */

type Log = { warn(o: object, msg: string): void };

const sets = new WeakMap<PolicyLayersRuntime, { emptyLists: boolean; set: EngineSet }>();
const warned = new Set<string>();

export function publishedNativeSets(ev: () => PolicyEvaluator, layersOf: (environmentId: string) => PolicyLayersRuntime | undefined, log?: Log): NativeSets {
  return (environmentId) => {
    const l = layersOf(environmentId);
    if (!l) return null;
    const e = ev();
    if (e.mode !== 'cedar' || !e.engine) {
      if (!legacyCanEnforce(l)) {
        const key = `${environmentId}|${l.orgRev}|${l.envRev}|${e.mode}`;
        if (!warned.has(key)) {
          if (warned.size > 10_000) warned.clear();
          warned.add(key);
          log?.warn({ environment: environmentId, orgRev: l.orgRev, envRev: l.envRev, engine: e.mode }, 'native Cedar policies and defaultEffect: deny are not enforced by this policy engine (NEUROUTER_POLICY_ENGINE=cedar enforces them); shorthand rules are');
        }
      }
      return null;
    }
    const emptyLists = e.fixes.emptyLists;
    const hit = sets.get(l);
    if (hit && hit.emptyLists === emptyLists) return hit.set;
    let set: EngineSet;
    try {
      set = buildLayeredSet(e.engine.host.cedar, l, { emptyLists });
    } catch (err) {
      log?.warn({ err, environment: environmentId, orgRev: l.orgRev, envRev: l.envRev }, 'stored policies could not be built; every call of the environment is denied');
      set = failClosedSet((err as Error).message);
    }
    sets.set(l, { emptyLists, set });
    return set;
  };
}
