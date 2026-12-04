/** Naming of an imported spec before the server exists (shared by the preview route and the compile worker). */

/** A server slug from an API title (null when the title gives none). */
export function slugify(title: string): string | null {
  const s = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
  return /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/.test(s) ? s : null;
}

/** The draft's title: an introspection result carries no API title, so it is named after the endpoint's host. */
export function previewTitle(title: string, graphqlEndpointHost: string | null): string {
  return graphqlEndpointHost && (!title || title === 'GraphQL API') ? `${graphqlEndpointHost} GraphQL` : title;
}

/** The Python namespace a server created with the suggested slug gets (`preview` when the title gives no slug). */
export function previewNamespace(title: string, graphqlEndpointHost: string | null): string {
  return (slugify(previewTitle(title, graphqlEndpointHost)) ?? 'preview').replace(/-/g, '_');
}
