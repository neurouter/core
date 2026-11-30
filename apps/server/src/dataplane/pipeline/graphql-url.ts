/**
 * The URL a GraphQL tool call posts to: the environment's base URL plus the build's endpoint path,
 * unless the base URL already ends with that path. People paste the full endpoint as the base URL
 * (`https://api.example.com/api/graphql`); appending the path again would post to `/api/graphql/graphql`.
 */
export function graphqlCallUrl(baseUrl: string, endpointPath: string | undefined): URL {
  const base = new URL(baseUrl);
  const basePath = base.pathname.replace(/\/+$/, '');
  const ep = (endpointPath ?? '').replace(/\/+$/, '');
  const path = ep && !basePath.endsWith(ep) ? basePath + ep : basePath || '/';
  return new URL(base.origin + path);
}
