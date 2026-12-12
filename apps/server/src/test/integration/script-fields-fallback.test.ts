import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSchema, graphql } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunningServer } from '../../server.js';
import { assertEnvelope } from '../fakes/envelope-assert.js';
import { rawMcp } from '../fakes/golden.js';
import { bootServer, keyFor } from '../fakes/server.js';

const V2 = { 'x-neurouter-contract': '2' };
type Env = Record<string, any>;

const TYPES = `type Query {
  "One issue."
  issue(id: ID!): Issue
  "All teams."
  teams(first: Int, after: String): TeamConnection!
}
type Mutation {
  "Create an issue."
  issueCreate(input: IssueCreateInput!): IssuePayload!
  "Update an issue."
  issueUpdate(id: String!, input: IssueUpdateInput!): IssuePayload!
}
input IssueCreateInput { title: String! priority: Int }
input IssueUpdateInput { priority: Int }
type IssuePayload { lastSyncId: Float! issue: Issue success: Boolean! }
type Issue { id: ID! identifier: String! title: String! priority: Int! assignee: User creator: User state: WorkflowState team: Team }
type User { id: ID! name: String! email: String! }
type WorkflowState { id: ID! name: String! type: String! color: String! description: String position: Float! }
type Team { id: ID! key: String! name: String! description: String color: String icon: String timezone: String private: Boolean! cyclesEnabled: Boolean! issueCount: Int! organization: Organization }
type Organization { id: ID! name: String! urlKey: String! }
type TeamConnection { edges: [TeamEdge!]! nodes: [Team!]! pageInfo: PageInfo! }
type TeamEdge { node: Team! cursor: String! }
type PageInfo { hasNextPage: Boolean! endCursor: String }
`;

/**
 * P3-01: `fields` in scripts. Fields that match nothing fall back to the default value with a hint (as tool mode
 * does) instead of a silent `{}`; on a mutation payload (`{lastSyncId, issue, success}`) the requested fields are
 * read inside its single object field, in scripts and in tool mode.
 */
describe('run_script fields: fallback and mutation payloads', () => {
  let s: RunningServer;
  let api: Server;
  let dir: string;
  let live: ReturnType<typeof rawMcp>;
  const queries: string[] = [];

  beforeAll(async () => {
    const schema = buildSchema(TYPES);
    const rootValue = {
      issue: ({ id }: { id: string }) => ({ id: 'u-19', identifier: id, title: 'Seed issue', priority: 2 }),
      teams: () => ({ nodes: [{ id: 't-1', key: 'ENG', name: 'Engineering', description: 'd', color: '#fff', icon: null, timezone: 'UTC', private: false, cyclesEnabled: true, issueCount: 3, organization: { id: 'o-1', name: 'Org', urlKey: 'org' } }], pageInfo: { hasNextPage: false, endCursor: null } }),
      issueUpdate: ({ id, input }: { id: string; input: { priority?: number } }) => ({ lastSyncId: 874, success: true, issue: { id: 'u-19', identifier: id, title: 'Seed issue', priority: input.priority ?? 2, state: { id: 's-2', name: 'In Progress', type: 'started', color: '#0f0', description: null, position: 2 }, team: { id: 't-1', key: 'ENG', name: 'Engineering', private: false, cyclesEnabled: true, issueCount: 3 } } }),
      issueCreate: ({ input }: { input: { title: string; priority?: number } }) => ({ lastSyncId: 873, success: true, issue: { id: 'u-67', identifier: 'ENG-67', title: input.title, priority: input.priority ?? 0 } }),
    };
    api = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { query: string; variables?: Record<string, unknown> };
        queries.push(body.query);
        void graphql({ schema, source: body.query, rootValue, ...(body.variables ? { variableValues: body.variables } : {}) }).then((r) => {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify(r));
        });
      });
    });
    await new Promise<void>((r) => api.listen(0, '127.0.0.1', () => r()));
    const port = (api.address() as { port: number }).port;
    dir = mkdtempSync(join(tmpdir(), 'nr-script-fields-'));
    writeFileSync(join(dir, 'schema.graphql'), TYPES);
    writeFileSync(
      join(dir, 'neurouter.yaml'),
      [
        'version: 1',
        'servers:',
        '  - slug: tracker',
        '    name: Tracker',
        `    spec: { path: ${JSON.stringify(join(dir, 'schema.graphql'))}, format: graphql-sdl }`,
        '    exposure: { contract: 2 }',
        '    environments:',
        `      - { slug: live, kind: dev, baseUrl: "http://127.0.0.1:${port}/graphql", allowHttp: true, writes: { enabled: true }, codeMode: true }`,
      ].join('\n'),
    );
    s = await bootServer({ NEUROUTER_CONFIG: join(dir, 'neurouter.yaml'), UPSTREAM_ALLOW_PRIVATE_NETWORKS: 'true' });
    live = rawMcp(`${s.url}/mcp/tracker/live`, await keyFor(s, 'tracker', 'live', ['tools:read', 'tools:write', 'code:run']), { headers: V2 });
    await live.initialize();
  }, 90_000);
  afterAll(async () => {
    await s?.close();
    api?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Env> => assertEnvelope((await live.call(name, args)).result, name);
  const run = (code: string) => call('run_script', { code, mode: 'execute' });

  it('fields that match nothing return the default value and say so (not a silent {})', async () => {
    const none = await run('return tracker.issue(id="ENG-19", fields=["nope"])');
    expect(none.ok, JSON.stringify(none.error)).toBe(true);
    expect(none.data).toMatchObject({ identifier: 'ENG-19', title: 'Seed issue' });
    expect(none.hint).toContain('none of nope exists; showing the default fields');
    // partial matches keep projecting, as before
    const some = await run('return tracker.issue(id="ENG-19", fields=["identifier", "nope"])');
    expect(some.ok, JSON.stringify(some.error)).toBe(true);
    expect(some.data).toEqual({ identifier: 'ENG-19' });
    // through ops.parallel too
    const par = await run('r = ops.parallel([("tracker.issue", {"id": "ENG-19", "fields": ["nope"]})])\nreturn r[0]["value"]');
    expect(par.ok, JSON.stringify(par.error)).toBe(true);
    expect(par.data).toMatchObject({ identifier: 'ENG-19' });
  });

  it('a mutation payload: the requested fields are read inside its single object field', async () => {
    const made = await run('return tracker.issue_create(input={"title": "From a script", "priority": 2}, fields=["id", "identifier", "title"])');
    expect(made.ok, JSON.stringify(made.error)).toBe(true);
    expect(made.data).toEqual({ issue: { id: 'u-67', identifier: 'ENG-67', title: 'From a script' } });
    // fields that name the payload keep working
    const both = await run('return tracker.issue_create(input={"title": "Again"}, fields=["success", "identifier"])');
    expect(both.ok, JSON.stringify(both.error)).toBe(true);
    expect(both.data).toEqual({ success: true, issue: { identifier: 'ENG-67' } });
    // tool mode: the same projection, and the query sent upstream selects the field inside the payload
    queries.length = 0;
    const tool = await call('issue_create', { input: { title: 'From a tool' }, fields: ['success', 'identifier'] });
    expect(tool.ok, JSON.stringify(tool.error)).toBe(true);
    expect(tool.data).toEqual({ success: true, issue: { identifier: 'ENG-67' } });
    expect(queries[0]).toMatch(/issue \{\s+identifier\s+\}/);
  });

  it('P3b-02: script fields narrow the selection of a connection (nodes) the API computes', async () => {
    queries.length = 0;
    const r = await run('return tracker.teams(first=100, fields=["id", "key", "name"])');
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(JSON.stringify(r.data)).toContain('"key":"ENG"');
    expect(JSON.stringify(r.data)).not.toContain('Engineering","description');
    // the query sent upstream selects only the requested fields of each node (and the page info)
    const q = queries.at(-1)!;
    expect(q).toMatch(/nodes \{\s+id\s+key\s+name\s+\}/);
    expect(q).not.toMatch(/cyclesEnabled|issueCount|timezone/);
    expect(q).toContain('pageInfo');
  });

  it('P3b-01: dotted fields resolve under a mutation payload in scripts (selected upstream and projected)', async () => {
    queries.length = 0;
    const r = await run('return tracker.issue_update(id="ENG-19", input={"priority": 3}, fields=["identifier", "state.name", "team.key"])');
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(r.data).toEqual({ issue: { identifier: 'ENG-19', state: { name: 'In Progress' }, team: { key: 'ENG' } } });
    expect(r.hint ?? '').not.toContain('not found');
    expect(queries.at(-1)).toMatch(/state \{\s+name\s+\}/);
    // tool mode: the same
    const tool = await call('issue_update', { id: 'ENG-19', input: { priority: 3 }, fields: ['identifier', 'state.name'] });
    expect(tool.ok, JSON.stringify(tool.error)).toBe(true);
    expect(tool.data).toEqual({ issue: { identifier: 'ENG-19', state: { name: 'In Progress' } } });
  });
});
