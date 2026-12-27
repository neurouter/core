import type { OverlaySelector, ToolDef } from '@neurouter/shared';

/**
 * The selectors an overlay can use on a compiled tool set (the YAML editor's completion): each source tool's
 * `operationId:` (or `graphql:` field) and `"METHOD /path"`, every tag, and `"*"`. Composites are left out: they are
 * defined by the overlay, not selected.
 */
export function overlaySelectors(tools: readonly ToolDef[]): OverlaySelector[] {
  const out: OverlaySelector[] = [{ selector: '*', kind: 'all', detail: 'every tool' }];
  const seen = new Set<string>(['*']);
  const add = (s: OverlaySelector) => {
    if (seen.has(s.selector)) return;
    seen.add(s.selector);
    out.push(s);
  };
  const tags = new Map<string, number>();
  for (const t of tools) {
    if (t.kind === 'composite') continue;
    const ref = t.sourceRef as { operationId?: string; method?: string; path?: string; rootType?: string; field?: string };
    if (ref.rootType && ref.field) add({ selector: `graphql:${ref.rootType}.${ref.field}`, kind: 'graphql', detail: t.name });
    if (ref.operationId) add({ selector: `operationId:${ref.operationId}`, kind: 'operationId', detail: t.name });
    if (ref.method && ref.path) add({ selector: `${ref.method.toUpperCase()} ${ref.path}`, kind: 'path', detail: t.name });
    if (!ref.operationId && !(ref.method && ref.path) && !(ref.rootType && ref.field)) add({ selector: t.key, kind: 'path', detail: t.name });
    for (const g of t.tags) tags.set(g, (tags.get(g) ?? 0) + 1);
  }
  for (const [g, n] of [...tags].sort((a, b) => a[0].localeCompare(b[0]))) add({ selector: `tag:${g}`, kind: 'tag', detail: `${n} tool${n === 1 ? '' : 's'}` });
  return out;
}
