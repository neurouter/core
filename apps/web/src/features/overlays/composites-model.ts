/**
 * Composites tab model: reads the draft's composites and shared `lib` from its YAML, and turns the editor form into the
 * `set_composite` value (empty optional fields left out).
 */
import { parse } from 'yaml';
import { OVERLAY_LIB_MAX_BYTES, type OverlayComposite } from '@/contract';

export const COMPOSITE_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;
export const SCRIPT_MAX_CHARS = 16384;
export { OVERLAY_LIB_MAX_BYTES };

export interface DraftComposites {
  composites: { name: string; value: OverlayComposite }[];
  lib: string | undefined;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const strings = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined);

/** The composites (by name, in file order) and the shared `lib` of an overlay YAML; read leniently (an invalid entry still lists). */
export function readDraftComposites(yamlText: string): DraftComposites {
  const doc: unknown = yamlText.trim() ? parse(yamlText) : {};
  const root = isObj(doc) ? doc : {};
  const comps = isObj(root.composites) ? root.composites : {};
  const composites = Object.entries(comps).map(([name, raw]) => {
    const c = isObj(raw) ? raw : {};
    const value: OverlayComposite = {
      description: typeof c.description === 'string' ? c.description : '',
      inputSchema: isObj(c.inputSchema) ? c.inputSchema : { type: 'object', properties: {} },
      write: c.write === true,
      script: typeof c.script === 'string' ? c.script : '',
      ...(typeof c.title === 'string' ? { title: c.title } : {}),
      ...(strings(c.tags) ? { tags: strings(c.tags) } : {}),
      ...(typeof c.pinned === 'boolean' ? { pinned: c.pinned } : {}),
      ...(strings(c.calls) ? { calls: strings(c.calls) } : {}),
    };
    return { name, value };
  });
  return { composites, lib: typeof root.lib === 'string' ? root.lib : undefined };
}

/** UTF-8 size of a string (the server's lib limit counts bytes). */
export function utf8Bytes(s: string): number {
  return new TextEncoder().encode(s).length;
}

export interface CompositeForm {
  name: string;
  title: string;
  description: string;
  inputSchema: string;
  write: boolean;
  tags: string;
  pinned: boolean;
  script: string;
  calls: string[];
}

export const DEFAULT_INPUT_SCHEMA = '{\n  "type": "object",\n  "properties": {}\n}';

export function emptyForm(): CompositeForm {
  return { name: '', title: '', description: '', inputSchema: DEFAULT_INPUT_SCHEMA, write: false, tags: '', pinned: false, script: '', calls: [] };
}

export function formOf(name: string, c: OverlayComposite): CompositeForm {
  return {
    name,
    title: c.title ?? '',
    description: c.description,
    inputSchema: JSON.stringify(c.inputSchema ?? { type: 'object', properties: {} }, null, 2),
    write: !!c.write,
    tags: (c.tags ?? []).join(', '),
    pinned: !!c.pinned,
    script: c.script,
    calls: c.calls ?? [],
  };
}

export type FormErrors = Partial<Record<'name' | 'description' | 'inputSchema' | 'script', string>>;

/** Validates the form and builds the `set_composite` value; optional fields that are empty are left out. */
export function compositeFromForm(f: CompositeForm, taken: readonly string[] = []): { value: OverlayComposite; errors: null } | { value: null; errors: FormErrors } {
  const errors: FormErrors = {};
  const name = f.name.trim();
  if (!COMPOSITE_NAME_RE.test(name)) errors.name = 'Use snake_case: a lowercase letter, then lowercase letters, digits or underscores (64 at most).';
  else if (taken.includes(name)) errors.name = `${name} is already a composite in this overlay.`;
  if (!f.description.trim()) errors.description = 'Describe what the composite does: agents read it to pick the tool.';
  else if (f.description.length > 4096) errors.description = 'At most 4096 characters.';
  let inputSchema: Record<string, unknown> = { type: 'object', properties: {} };
  if (f.inputSchema.trim()) {
    try {
      const v: unknown = JSON.parse(f.inputSchema);
      if (isObj(v)) inputSchema = v;
      else errors.inputSchema = 'The input schema must be a JSON object, e.g. {"type": "object", "properties": {}}.';
    } catch (e) {
      errors.inputSchema = `Not valid JSON: ${(e as Error).message}`;
    }
  }
  if (!f.script.trim()) errors.script = 'The script is required.';
  else if (f.script.length > SCRIPT_MAX_CHARS) errors.script = `At most ${SCRIPT_MAX_CHARS} characters.`;
  if (Object.keys(errors).length) return { value: null, errors };
  const tags = f.tags
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  const value: OverlayComposite = {
    ...(f.title.trim() ? { title: f.title.trim() } : {}),
    description: f.description.trim(),
    inputSchema,
    write: f.write,
    ...(tags.length ? { tags: [...new Set(tags)] } : {}),
    ...(f.pinned ? { pinned: true } : {}),
    script: f.script,
    ...(f.calls.length ? { calls: [...new Set(f.calls)] } : {}),
  };
  return { value, errors: null };
}
