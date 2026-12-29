/** The tool form's Response section: path lists, strict, flatten, limits, the GraphQL selection and path warnings. */
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { createDb } from '@/mocks/db';
import { renderRoute } from '@/test/render';

const search = '/servers/srv_acme_orders/tools/srv_acme_orders__customersSearch';
const KEY = 'operationId:customersSearch';

describe('tool form: response', () => {
  it('adds and removes exclude paths (the rest of the response entry stays) and refuses a bad path', async () => {
    const { user, db } = await renderRoute(search);
    const add = await screen.findByLabelText('Add a path to exclude');
    await user.type(add, 'internal_notes{Enter}');
    await waitFor(() => expect(db.servers[0]!.draft[KEY]?.response).toEqual({ maxItems: 20, exclude: ['internal_notes'] }));
    expect(await screen.findByRole('button', { name: 'Remove internal_notes from exclude' })).toBeInTheDocument();
    await user.type(screen.getByLabelText('Add a path to exclude'), 'a..b{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent(/Use dot paths/);
    expect(screen.getByLabelText('Add a path to exclude')).toHaveAttribute('aria-invalid', 'true');
    await user.click(screen.getByRole('button', { name: 'Remove internal_notes from exclude' }));
    await waitFor(() => expect(db.servers[0]!.draft[KEY]?.response).toEqual({ maxItems: 20 }));
  });

  it('strict needs include: disabled and explained without it, then saved with it', async () => {
    const { user, db } = await renderRoute('/servers/srv_acme_orders/tools/srv_acme_orders__listCustomers');
    const key = 'operationId:listCustomers';
    const strict = await screen.findByRole('switch', { name: /Strict: include is the most a call returns/ });
    expect(strict).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByText('Add include paths first: strict limits calls to them.')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Add a path to include'), 'id{Enter}');
    await waitFor(() => expect(db.servers[0]!.draft[key]?.response?.include).toEqual(['id']));
    await waitFor(() => expect(screen.getByRole('switch', { name: /Strict/ })).not.toHaveAttribute('aria-disabled'));
    await user.click(screen.getByRole('switch', { name: /Strict/ }));
    await waitFor(() => expect(db.servers[0]!.draft[key]?.response).toMatchObject({ include: ['id'], strict: true }));
    expect(screen.getByText(/Agents cannot ask for fields outside include/)).toBeInTheDocument();
    // the field quick picks follow include
    expect(screen.getByRole('checkbox', { name: 'Keep id' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('checkbox', { name: 'Keep email' })).toHaveAttribute('aria-checked', 'false');
  });

  it('keeps strict when the entry has no include of its own (it may come from a broader rule) and says so', async () => {
    const db = createDb({ speed: 0 });
    const lc = 'operationId:listCustomers';
    db.servers[0]!.draft[lc] = { response: { strict: true } };
    const { user } = await renderRoute('/servers/srv_acme_orders/tools/srv_acme_orders__listCustomers', { db });
    const strict = await screen.findByRole('switch', { name: /Strict/ });
    expect(strict).toHaveAttribute('aria-checked', 'true');
    expect(strict).not.toHaveAttribute('aria-disabled');
    expect(screen.getByText(/strict limits nothing until there is one/)).toBeInTheDocument();
    // another edit keeps it
    await user.type(screen.getByLabelText('Add a path to exclude'), 'audit{Enter}');
    await waitFor(() => expect(db.servers[0]!.draft[lc]?.response).toEqual({ strict: true, exclude: ['audit'] }));
  });

  it('quick edits do not overwrite each other (each builds on the previous save)', async () => {
    const { db } = await renderRoute('/servers/srv_acme_orders/tools/srv_acme_orders__listCustomers');
    const lc = 'operationId:listCustomers';
    // three clicks before any save answers
    fireEvent.click(await screen.findByRole('button', { name: 'Mark email secret' }));
    fireEvent.click(screen.getByRole('button', { name: 'Mark phone secret' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Keep audit' }));
    await waitFor(() => expect(db.servers[0]!.draft[lc]?.response).toEqual({ redact: ['email', 'phone'], include: ['id', 'email', 'name', 'phone', 'addresses', 'internal_notes', 'segments'] }));
  });

  it('after a draft conflict the edit is applied again to the draft as it is now (not a stale whole value)', async () => {
    const { user, db } = await renderRoute('/servers/srv_acme_orders/tools/srv_acme_orders__listCustomers');
    const lc = 'operationId:listCustomers';
    await screen.findByRole('button', { name: 'Mark email secret' });
    // someone else saves meanwhile: our cached etag is stale
    const srv = db.servers[0]!;
    srv.draft[lc] = { response: { exclude: ['audit'] } };
    srv.draftRev++;
    await user.click(screen.getByRole('button', { name: 'Mark email secret' }));
    await waitFor(() => expect(srv.draft[lc]?.response).toEqual({ exclude: ['audit'], redact: ['email'] }));
  });

  it('field quick picks recognise [].id-style includes', async () => {
    const db = createDb({ speed: 0 });
    db.servers[0]!.draft['operationId:listCustomers'] = { response: { include: ['[].id', '[].name'] } };
    await renderRoute('/servers/srv_acme_orders/tools/srv_acme_orders__listCustomers', { db });
    expect(await screen.findByRole('checkbox', { name: 'Keep id' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('checkbox', { name: 'Keep email' })).toHaveAttribute('aria-checked', 'false');
  });

  it('shows the draft warning for a path that matches nothing', async () => {
    const { user } = await renderRoute(search);
    await user.type(await screen.findByLabelText('Add a path to redact'), 'emial{Enter}');
    const warnings = await screen.findByRole('list', { name: 'Response warnings' });
    expect(within(warnings).getByText(/response.redact "emial" matches nothing in the response of search_customers/)).toBeInTheDocument();
  });

  it('flatten pairs, the byte cap, and reset to the spec', async () => {
    const { user, db } = await renderRoute(search);
    await user.type(await screen.findByLabelText('Flatten path'), 'audit.created_by');
    await user.type(screen.getByLabelText('Flatten to field'), 'creator');
    await user.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(db.servers[0]!.draft[KEY]?.response?.flatten).toEqual({ 'audit.created_by': 'creator' }));
    await user.type(screen.getByLabelText('Max response bytes'), '100');
    expect(await screen.findByText('Max bytes is between 256 and 16777216.')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Max response bytes'), '00');
    await waitFor(() => expect(db.servers[0]!.draft[KEY]?.response?.maxBytes).toBe(10000), { timeout: 3000 });
    await user.click(screen.getByRole('button', { name: 'Reset response to the spec' }));
    await waitFor(() => expect(db.servers[0]!.draft[KEY]?.response).toBeUndefined());
  });

  it('GraphQL tools: edits the selection (field graphql); other tools have none', async () => {
    const { user, db } = await renderRoute('/servers/srv_lumen/tools/srv_lumen__stockLevel');
    const sel = await screen.findByLabelText('GraphQL selection');
    await user.type(sel, '{{ sku warehouse }');
    const lumen = db.servers.find((x) => x.seed.id === 'srv_lumen')!;
    await waitFor(() => expect(lumen.draft['graphql:Query.stockLevel']?.graphql).toEqual({ selection: '{ sku warehouse }' }), { timeout: 3000 });
    await user.click(screen.getByRole('button', { name: 'Advanced' }));
    expect(screen.getByText(/Idempotency header and mock order: edit them in the YAML editor/)).toBeInTheDocument();
  });

  it('an HTTP tool has no GraphQL selection field', async () => {
    await renderRoute(search);
    await screen.findByRole('heading', { name: 'Response' });
    expect(screen.queryByLabelText('GraphQL selection')).not.toBeInTheDocument();
  });
});
