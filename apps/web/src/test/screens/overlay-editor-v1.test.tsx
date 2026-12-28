/** Overlay editor v1: the tool form (risk, arguments), the YAML editor, the publish dialog and following a tool across builds. */
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { createDb, keyOf, toolDetail } from '@/mocks/db';
import { contractFixtures, meFixture, problem, type ContractFixtures, type Resolver } from '@/mocks/fixtures';
import { renderRoute } from '@/test/render';

// CodeMirror needs layout APIs jsdom lacks: the YAML tab is tested with a textarea standing in for the editor
vi.mock('@/features/overlays/yaml-editor', () => ({
  default: ({ value, onChange, label, diagnostics }: { value: string; onChange: (v: string) => void; label: string; diagnostics: { line?: number; message: string }[] }) => (
    <div>
      <textarea aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} />
      <ul aria-label="Editor marks">
        {diagnostics.map((d, i) => (
          <li key={i}>
            mark line {d.line}: {d.message}
          </li>
        ))}
      </ul>
    </div>
  ),
}));

const refund = '/servers/srv_acme_orders/tools/srv_acme_orders__postRefund';

describe('tool form: risk', () => {
  it('sets a flag to on, says what the coupled flag does and resets it to the spec', async () => {
    const { user, db } = await renderRoute('/servers/srv_acme_orders/tools/srv_acme_orders__customersSearch');
    const group = await screen.findByRole('radiogroup', { name: 'Write' });
    expect(within(group).getByRole('radio', { name: 'Spec (off)' })).toHaveAttribute('aria-checked', 'true');
    await user.click(within(group).getByRole('radio', { name: 'On' }));
    expect(await screen.findByText('Write on also sets read-only = off')).toBeInTheDocument();
    await waitFor(() => expect(db.servers[0]!.draft['operationId:customersSearch']?.risk).toEqual({ write: true }));
    await waitFor(() => expect(within(screen.getByRole('radiogroup', { name: 'Write' })).getByRole('radio', { name: 'On' })).toHaveAttribute('aria-checked', 'true'));
    await user.click(within(screen.getByRole('radiogroup', { name: 'Write' })).getByRole('radio', { name: /^Spec/ }));
    await waitFor(() => expect(db.servers[0]!.draft['operationId:customersSearch']?.risk).toBeUndefined());
    expect(screen.queryByText('Write on also sets read-only = off')).not.toBeInTheDocument();
  });
});

describe('tool form: arguments', () => {
  it('disables hide for a required argument without a default and enables it once a default is set', async () => {
    const { user, db } = await renderRoute(refund);
    const hide = await screen.findByRole('checkbox', { name: 'Hide order_id' });
    // a base-ui checkbox is a span: disabled = aria-disabled
    expect(hide).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getAllByText(/Required with no default/).length).toBeGreaterThan(0);
    await user.type(screen.getByLabelText('Default of order_id'), 'ORD-1');
    await waitFor(() => expect(db.servers[0]!.draft['operationId:postRefund']?.args).toEqual({ defaults: { order_id: 'ORD-1' } }), { timeout: 3000 });
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Hide order_id' })).not.toHaveAttribute('aria-disabled'));
    await user.click(screen.getByRole('checkbox', { name: 'Hide order_id' }));
    await waitFor(() => expect(db.servers[0]!.draft['operationId:postRefund']?.args).toEqual({ defaults: { order_id: 'ORD-1' }, hide: ['order_id'] }));
  });

  it('rejects a reserved tool name', async () => {
    const { user } = await renderRoute(refund);
    const name = await screen.findByLabelText('Name');
    await user.clear(name);
    await user.type(name, 'search_tools');
    expect(await screen.findByText("search_tools is reserved for Neurouter's own tools", {}, { timeout: 3000 })).toBeInTheDocument();
  });
});

describe('publish dialog', () => {
  it('says which environments move and why prod does not, then shows the outcome with Undo', async () => {
    const { user } = await renderRoute('/servers/srv_acme_orders/overlay?publish=1');
    const dialog = await screen.findByRole('dialog');
    const where = await within(dialog).findByRole('region', { name: 'Where it applies' });
    expect(within(where).getByText('stays on its build until you promote it (prod without auto-promote)')).toBeInTheDocument();
    expect(within(where).getAllByText('moves to the new build').length).toBeGreaterThan(0);
    await user.type(within(dialog).getByLabelText('Change note'), 'Tidy names');
    await user.click(within(dialog).getByRole('button', { name: 'Publish v5' }));
    expect(await within(dialog).findByText('Published overlay v5')).toBeInTheDocument();
    const after = within(dialog).getByRole('list', { name: 'Environments after the publish' });
    expect(within(after).getByText(/stays on its build until you promote it/)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Undo' })).toBeInTheDocument();
    expect(within(dialog).getByRole('link', { name: 'Run the eval suite on dev' })).toBeInTheDocument();
  });

  it('offers Undo after the first publish too, which goes back to no overlay', async () => {
    const db = createDb({ speed: 0 });
    db.servers[0]!.versions = [];
    const { user } = await renderRoute('/servers/srv_acme_orders/overlay?publish=1', { db });
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Change note'), 'First');
    await user.click(await within(dialog).findByRole('button', { name: 'Publish v1' }));
    expect(await within(dialog).findByText('Published overlay v1')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(db.servers[0]!.versions[0]).toMatchObject({ rev: 2, source: 'revert', message: 'Undo v1' }));
  });

  it('blocks a rename that a write allowlist still names until "Also update these references" is checked', async () => {
    const db = createDb({ speed: 0 });
    const s = db.servers[0]!;
    const dev = s.envs.find((e) => e.kind === 'dev')!;
    dev.writes.enabledToolNames = [...dev.writes.enabledToolNames, 'create_refund'];
    s.draft['operationId:postRefund'] = { name: 'refund_order' };
    const { user } = await renderRoute('/servers/srv_acme_orders/overlay?publish=1', { db });
    const dialog = await screen.findByRole('dialog');
    const renamed = await within(dialog).findByRole('region', { name: 'Renamed tools' });
    expect(within(renamed).getAllByText('blocks publish').length).toBeGreaterThan(0);
    await user.type(within(dialog).getByLabelText('Change note'), 'Rename refunds');
    expect(within(dialog).getByRole('button', { name: 'Publish v5' })).toBeDisabled();
    await user.click(within(dialog).getByRole('checkbox', { name: /Also update these references/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Publish v5' }));
    const fixed = await within(dialog).findByRole('region', { name: 'References updated' });
    expect(within(fixed).getAllByText(/write allowlist: create_refund → refund_order/).length).toBeGreaterThan(0);
    expect(dev.writes.enabledToolNames).toContain('refund_order');
  });

  it('explains an overlay conflict and offers a reload', async () => {
    const { user } = await renderRoute('/servers/srv_acme_orders/overlay?publish=1', {
      fixtures: { 'overlays.publish': () => problem(409, 'overlay_conflict', 'Overlay changed', 'Overlay v5 was published after v4.') },
    });
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Change note'), 'x');
    await user.click(within(dialog).getByRole('button', { name: 'Publish v5' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/Overlay v5 was published after v4/);
    expect(within(dialog).getByRole('button', { name: 'Reload' })).toBeInTheDocument();
  });
});

describe('tool page follows its tool to the new build', () => {
  it('publishes from the draft bar and replaces the URL with the new tool row', async () => {
    const db = createDb({ speed: 0 });
    const base = contractFixtures(db, {});
    const s = db.servers[0]!;
    const seed = s.tools.find((t) => t.orig === 'customersSearch')!;
    // the mock keeps tool ids stable across builds; the real server does not: hand out a new row after the publish
    const fixtures: ContractFixtures = {
      'tools.byKey': () => ({ ...toolDetail(s, seed), id: 'srv_acme_orders__customersSearch_v5' }),
      'tools.get': (ctx) => (ctx.params.id === 'srv_acme_orders__customersSearch_v5' ? { ...toolDetail(s, seed), id: 'srv_acme_orders__customersSearch_v5' } : (base['tools.get'] as Resolver)(ctx)),
    };
    const { user, router } = await renderRoute('/servers/srv_acme_orders/tools/srv_acme_orders__customersSearch', { db, fixtures });
    await user.click(await screen.findByRole('button', { name: 'Review & publish' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Change note'), 'Shape search');
    await user.click(within(dialog).getByRole('button', { name: 'Publish v5' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/servers/srv_acme_orders/tools/srv_acme_orders__customersSearch_v5'));
    expect(keyOf(seed)).toBe('operationId:customersSearch');
    // the dialog shows the outcome and Undo, not an empty publish form (the draft is empty now)
    const after = await screen.findByRole('dialog');
    expect(await within(after).findByText('Published overlay v5')).toBeInTheDocument();
    expect(within(after).getByRole('button', { name: 'Undo' })).toBeInTheDocument();
  });

  it('resolves /tools/by-key/<key> to the tool row', async () => {
    const { router } = await renderRoute('/servers/srv_acme_orders/tools/by-key/operationId%3ApostRefund?tab=preview');
    await waitFor(() => expect(router.state.location.pathname).toBe('/servers/srv_acme_orders/tools/srv_acme_orders__postRefund'));
    expect((router.state.location.search as { tab?: string }).tab).toBe('preview');
  });

  it('accepts ?tab=diff as the Preview tab', async () => {
    await renderRoute('/servers/srv_acme_orders/tools/srv_acme_orders__customersSearch?tab=diff');
    expect(await screen.findByRole('region', { name: 'Search effect' })).toBeInTheDocument();
  });
});

describe('managed by code', () => {
  it('shows the banner and turns Publish into Export draft', async () => {
    const db = createDb({ speed: 0 });
    const s = db.servers.find((x) => x.seed.id === 'srv_lumen')!;
    const t = s.tools[0]!;
    s.draft[keyOf(t)] = { description: 'Changed in the console.' };
    const { user } = await renderRoute('/servers/srv_lumen/overlay', { db });
    expect((await screen.findAllByText(/overlays\/lumen\.overlay\.yaml/)).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/\(line 42\)/).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Publish' })).not.toBeInTheDocument();
    await user.click(screen.getAllByRole('button', { name: 'Export draft' })[0]!);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText('Draft patch')).toHaveTextContent('Changed in the console.');
    expect(within(dialog).getByRole('button', { name: /Download lumen\.overlay\.yaml/ })).toBeInTheDocument();
  });
});

describe('Edit YAML', () => {
  it('validates after typing, lists problems with lines and keeps an invalid buffer unsaved', async () => {
    const { user, db } = await renderRoute('/servers/srv_acme_orders/overlay?tab=yaml');
    const editor = (await screen.findByLabelText('Overlay draft YAML')) as HTMLTextAreaElement;
    const original = editor.value;
    fireEvent.change(editor, { target: { value: `${original}  "operationId:getOrder":\n    hidden: maybe\n` } });
    const problems = await screen.findByRole('list', { name: 'Problems' }, { timeout: 3000 });
    const line = original.split('\n').length + 1;
    expect(within(problems).getByText('hidden must be true or false')).toBeInTheDocument();
    expect(within(problems).getByText(`line ${line}`)).toBeInTheDocument();
    expect(screen.getByText(`mark line ${line}: hidden must be true or false`)).toBeInTheDocument();
    const rev = db.servers[0]!.draftRev;
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(screen.getByText(/unsaved edits/)).toBeInTheDocument());
    expect(db.servers[0]!.draftRev).toBe(rev);
    expect((screen.getByLabelText('Overlay draft YAML') as HTMLTextAreaElement).value).toContain('hidden: maybe');
  });

  it('shows the three-way conflict view when someone else saved the draft, and takes theirs', async () => {
    const { user, db } = await renderRoute('/servers/srv_acme_orders/overlay?tab=yaml');
    const editor = (await screen.findByLabelText('Overlay draft YAML')) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: `${editor.value}# mine\n` } });
    // someone else saves meanwhile
    db.servers[0]!.draftYaml = 'overlay: 1\ntools:\n  "operationId:getOrder":\n    hidden: true\n';
    db.servers[0]!.draftRev++;
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    const conflict = await screen.findByRole('region', { name: 'Draft conflict' });
    expect(within(conflict).getByText('Yours vs published')).toBeInTheDocument();
    expect(within(conflict).getByText('Server draft vs published')).toBeInTheDocument();
    await user.click(within(conflict).getByRole('button', { name: 'Take theirs' }));
    await waitFor(() => expect((screen.getByLabelText('Overlay draft YAML') as HTMLTextAreaElement).value).toBe(db.servers[0]!.draftYaml));
    expect(screen.queryByRole('region', { name: 'Draft conflict' })).not.toBeInTheDocument();
  });

  it('keeps mine: saves the local buffer over the server draft', async () => {
    const { user, db } = await renderRoute('/servers/srv_acme_orders/overlay?tab=yaml');
    const editor = (await screen.findByLabelText('Overlay draft YAML')) as HTMLTextAreaElement;
    const mine = `${editor.value}# mine\n`;
    fireEvent.change(editor, { target: { value: mine } });
    db.servers[0]!.draftYaml = 'overlay: 1\ntools: {}\n';
    db.servers[0]!.draftRev++;
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    await user.click(await screen.findByRole('button', { name: 'Keep mine' }));
    await waitFor(() => expect(db.servers[0]!.draftYaml).toBe(mine));
  });
});

describe('versions table', () => {
  it('shows the source, author and where each version runs', async () => {
    await renderRoute('/servers/srv_acme_orders/overlay');
    const table = await screen.findByRole('table');
    await waitFor(() => expect(within(table).getAllByText('suggestion').length).toBeGreaterThan(0));
    const current = within(table).getAllByRole('row')[1]!;
    expect(within(current).getByText('prod')).toBeInTheDocument();
  });
});

describe('draft watch', () => {
  it('says when someone else edited the draft, but not after an own discard', async () => {
    const { user, db, queryClient } = await renderRoute('/servers/srv_acme_orders/overlay', { me: meFixture('admin') });
    expect(await screen.findByText(/Last edited by Maya Lindqvist/)).toBeInTheDocument();
    // another user saves (the draft's author is Maya; this session is Jon)
    db.servers[0]!.draft['operationId:getOrder'] = { hidden: true };
    db.servers[0]!.draftRev++;
    await queryClient.refetchQueries({ queryKey: ['overlay', 'srv_acme_orders', 'draft'] });
    expect(await screen.findByText(/The draft was edited by Maya Lindqvist/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    await user.click(screen.getByRole('button', { name: 'Discard draft' }));
    await waitFor(() => expect(db.servers[0]!.draft).toEqual({}));
    await waitFor(() => expect(screen.getByText('The draft matches the published overlay.')).toBeInTheDocument());
    expect(screen.queryByText(/The draft was edited by/)).not.toBeInTheDocument();
  });
});
