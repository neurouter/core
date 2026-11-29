/**
 * Contract 2: how `call_tool` arguments are read. `{name, arguments}` is the call; `{calls: [{name, arguments}]}` is
 * a batch (1–10). A misplaced shape whose intent is unambiguous is read as the call it means (and the answer says
 * so); anything else stays `invalid_args` with one valid call.
 *
 * Unambiguous misplacements seen from agents:
 * - the call nested one level down: `{arguments: {name, arguments}}` or `{arguments: {name, ...args}}`;
 * - the arguments next to the name: `{name, status: "failed"}` (no `arguments` key);
 * - `tool` / `tool_name` for `name`, `args` / `parameters` / `input` for `arguments` (one of each at most).
 */

export const BATCH_MAX = 10;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

const NAME_KEYS = ['name', 'tool', 'tool_name'] as const;
const ARGS_KEYS = ['arguments', 'args', 'parameters', 'input'] as const;

export type CallShape =
  /** a single call; `misplaced`: the agent's shape was read as this call */
  | { kind: 'call'; name: string; arguments: Obj; misplaced: boolean }
  | { kind: 'batch'; calls: Array<{ name: string; arguments: Obj }> }
  /** not readable as a call; `name`: the tool the agent seems to mean, when one is clear */
  | { kind: 'invalid'; problem: string; path: string; name?: string };

/** Reads `call_tool` arguments (contract 2). */
export function readCallShape(args: Obj): CallShape {
  if (args.calls !== undefined) {
    if (NAME_KEYS.some((k) => args[k] !== undefined)) return { kind: 'invalid', problem: 'pass name + arguments for one call, or calls for several, not both', path: '/calls' };
    return readBatch(args.calls);
  }
  const names = NAME_KEYS.filter((k) => typeof args[k] === 'string' && (args[k] as string).length > 0);
  const argKeys = ARGS_KEYS.filter((k) => args[k] !== undefined);
  // the well-formed call
  if (names.length === 1 && names[0] === 'name' && argKeys.every((k) => k === 'arguments')) {
    const a = args.arguments === undefined ? {} : args.arguments;
    const extra = Object.keys(args).filter((k) => k !== 'name' && k !== 'arguments');
    if (!isObj(a)) return { kind: 'invalid', problem: 'arguments must be an object', path: '/arguments', name: args.name as string };
    // `{name, status: "failed"}`: the arguments were written next to the name
    if (extra.length && args.arguments === undefined) return { kind: 'call', name: args.name as string, arguments: Object.fromEntries(extra.map((k) => [k, args[k]])), misplaced: true };
    if (extra.length) return { kind: 'invalid', problem: `unexpected ${extra.slice(0, 3).join(', ')} next to arguments`, path: `/${extra[0]}`, name: args.name as string };
    return { kind: 'call', name: args.name as string, arguments: a, misplaced: false };
  }
  // an alias for name or arguments (one of each)
  if (names.length === 1 && argKeys.length <= 1) {
    const a = argKeys.length ? args[argKeys[0]!] : {};
    const extra = Object.keys(args).filter((k) => k !== names[0] && k !== argKeys[0]);
    if (isObj(a) && !extra.length) return { kind: 'call', name: args[names[0]!] as string, arguments: a, misplaced: true };
    return { kind: 'invalid', problem: isObj(a) ? `unexpected ${extra.slice(0, 3).join(', ')}` : 'arguments must be an object', path: isObj(a) ? `/${extra[0]}` : `/${argKeys[0]}`, name: args[names[0]!] as string };
  }
  if (names.length > 1) return { kind: 'invalid', problem: `several tool names (${names.join(', ')})`, path: '/name' };
  // no name at the top: the call nested inside `arguments` (or an alias); other keys at the top make it unclear
  if (argKeys.length === 1) {
    const inner = args[argKeys[0]!];
    if (isObj(inner)) {
      const innerNames = NAME_KEYS.filter((k) => typeof inner[k] === 'string' && (inner[k] as string).length > 0);
      if (innerNames.length === 1 && Object.keys(args).length > 1) return { kind: 'invalid', problem: `unexpected ${Object.keys(args).filter((k) => k !== argKeys[0]).slice(0, 3).join(', ')} next to the nested call`, path: '', name: inner[innerNames[0]!] as string };
      if (innerNames.length === 1) {
        const nk = innerNames[0]!;
        const name = inner[nk] as string;
        const innerArgKeys = ARGS_KEYS.filter((k) => inner[k] !== undefined);
        const rest = Object.fromEntries(Object.entries(inner).filter(([k]) => k !== nk && !(ARGS_KEYS as readonly string[]).includes(k)));
        if (innerArgKeys.length === 0) return { kind: 'call', name, arguments: rest, misplaced: true };
        if (innerArgKeys.length === 1 && isObj(inner[innerArgKeys[0]!]) && !Object.keys(rest).length) return { kind: 'call', name, arguments: inner[innerArgKeys[0]!] as Obj, misplaced: true };
        return { kind: 'invalid', problem: 'the nested call has both arguments and other keys', path: `/${argKeys[0]}`, name };
      }
    }
  }
  return { kind: 'invalid', problem: 'name is required', path: '/name' };
}

function readBatch(calls: unknown): CallShape {
  if (!Array.isArray(calls) || calls.length < 1 || calls.length > BATCH_MAX) return { kind: 'invalid', problem: `calls must be an array of 1–${BATCH_MAX} {name, arguments}`, path: '/calls' };
  const out: Array<{ name: string; arguments: Obj }> = [];
  for (let i = 0; i < calls.length; i++) {
    const c = calls[i];
    if (!isObj(c)) return { kind: 'invalid', problem: `calls[${i}] must be {name, arguments}`, path: `/calls/${i}` };
    const one = readCallShape(c);
    if (one.kind !== 'call') return { kind: 'invalid', problem: `calls[${i}]: ${one.kind === 'invalid' ? one.problem : 'a batch cannot be nested'}`, path: `/calls/${i}`, ...(one.kind === 'invalid' && one.name ? { name: one.name } : {}) };
    out.push({ name: one.name, arguments: one.arguments });
  }
  return { kind: 'batch', calls: out };
}
