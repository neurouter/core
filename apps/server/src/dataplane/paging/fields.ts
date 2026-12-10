import { includePaths } from '@neurouter/compiler';
import { itemsOf } from './plan.js';

/**
 * `fields` projection (contract-v2 §4.5, H-03/H-08): keeps only the requested dot paths. On list tools the paths
 * are per item and the list wrapper's other keys (totals, cursors) stay; dot paths cross arrays (`items.sku` keeps
 * `sku` of every line item).
 */
export function projectFields(value: unknown, fields: string[], list: boolean): unknown {
  if (!fields.length) return value;
  if (list) {
    if (Array.isArray(value)) return includePaths(value, fields);
    const items = itemsOf(value);
    if (items && value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = v === items ? includePaths(v, fields) : v;
      return out;
    }
  }
  return includePaths(value, wrappedPaths(value, fields));
}

/**
 * A single object in a one-key envelope (Asana `{"data": {…}}`), or the single object field of a mutation payload
 * (`{lastSyncId, issue: {…}, success}`): paths the value itself does not have are read inside that object
 * (`name` → `data.name`, `identifier` → `issue.identifier`), so `fields` applies to the object the way it does to list
 * items (P1b-09, P3-01). Paths that name a key of the value, and values with no or several object fields, stay as
 * they are.
 */
export function wrappedPaths(value: unknown, fields: string[]): string[] {
  if (!isPlainObject(value)) return fields;
  const objects = Object.keys(value).filter((k) => isPlainObject(value[k]));
  if (objects.length !== 1) return fields;
  const key = objects[0]!;
  const inner = value[key] as Record<string, unknown>;
  const top = (f: string) => f.split(/[.[]/, 1)[0]!;
  return fields.map((f) => (top(f) in value || !(top(f) in inner) ? f : `${key}.${f}`));
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Clipped paths (`items[3].body`, `name`) as `fields` arguments (`items.body`, `name`). */
export function clippedFields(paths: string[]): string[] {
  return [...new Set(paths.map((p) => p.replace(/\[\d+\]/g, '').replace(/^\./, '')).filter(Boolean))];
}
