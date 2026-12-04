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
 * A single object in a one-key envelope (Asana `{"data": {…}}`): paths the envelope does not have are read inside
 * it (`name` → `data.name`), so `fields` applies to the object the way it does to list items (P1b-09). Paths that
 * already name the envelope, and values of any other shape, stay as they are.
 */
export function wrappedPaths(value: unknown, fields: string[]): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fields;
  const keys = Object.keys(value);
  if (keys.length !== 1) return fields;
  const key = keys[0]!;
  const inner = (value as Record<string, unknown>)[key];
  if (!inner || typeof inner !== 'object' || Array.isArray(inner)) return fields;
  const top = (f: string) => f.split(/[.[]/, 1)[0];
  return fields.map((f) => (top(f) === key || !(top(f)! in (inner as Record<string, unknown>)) ? f : `${key}.${f}`));
}

/** Clipped paths (`items[3].body`, `name`) as `fields` arguments (`items.body`, `name`). */
export function clippedFields(paths: string[]): string[] {
  return [...new Set(paths.map((p) => p.replace(/\[\d+\]/g, '').replace(/^\./, '')).filter(Boolean))];
}
