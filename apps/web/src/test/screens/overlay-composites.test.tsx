/** Overlay page → Composites tab: list, add (with a hidden tool in calls), edit, remove, shared code (lib), validation. */
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { OverlayComposite } from '@/contract';
import { createDb, type MockDb } from '@/mocks/db';
import { contractFixtures, type Resolver } from '@/mocks/fixtures';
import { renderRoute } from '@/test/render';

// CodeMirror needs layout APIs jsdom lacks: a textarea stands in for the Python editor
vi.mock('@/features/overlays/python-editor', () => ({
  default: ({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) => <textarea aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} />,
}));

const PATH = '/servers/srv_acme_orders/overlay?tab=composites';

const SUMMARY: OverlayComposite = {
  title: 'Order summary',
  description: 'Summarize one order with its local creation time.',
  inputSchema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] },
  write: false,
  script: 'o = acme.get_order(order_id=order_id)\nreturn {"status": o["status"], "at": ops.to_local(o["created_at"], "Europe/Berlin")}\n',
  calls: ['get_order', 'legacy_export_orders'],
};

/** A fresh db whose Acme server has one published composite, and the draft PATCH bodies the console sends. */
function setup(opts: { composites?: Record<string, OverlayComposite>; lib?: string } = {}) {
  const db: MockDb = createDb({ speed: 0 });
  db.servers[0]!.composites = { published: opts.composites ?? { order_summary: SUMMARY }, draft: {} };
  if (opts.lib !== undefined) db.servers[0]!.lib = { published: opts.lib };
  const bodies: unknown[] = [];
  const base = contractFixtures(db)['overlays.updateDraft'] as Resolver;
  const record: Resolver = async (ctx) => {
    bodies.push(await ctx.request.clone().json());
    return base(ctx);
  };
  return { db, bodies, fixtures: { 'overlays.updateDraft': record } };
}

describe('composites tab', () => {
  it('lists the draft composites with title, write badge and number of calls', async () => {
    const { db, fixtures } = setup();
    db.servers[0]!.composites!.draft.refund_digest = { description: 'Refund and read back.', inputSchema: { type: 'object', properties: {} }, write: true, script: 'return 1' };
    await renderRoute(PATH, { db, fixtures });
    expect(await screen.findByRole('tab', { name: 'Composites' })).toHaveAttribute('aria-selected', 'true');
    const list = await screen.findByRole('list', { name: 'Composites' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByText('order_summary')).toBeInTheDocument();
    expect(within(rows[0]!).getByText('Order summary')).toBeInTheDocument();
    expect(within(rows[0]!).getByText('2 calls')).toBeInTheDocument();
    expect(within(rows[0]!).getByText('read')).toBeInTheDocument();
    expect(within(rows[1]!).getByText('refund_digest')).toBeInTheDocument();
    expect(within(rows[1]!).getByText('write')).toBeInTheDocument();
    expect(within(rows[1]!).getByText('0 calls')).toBeInTheDocument();
  });

  it('adds a composite that calls a hidden tool, sending set_composite without empty optional fields', async () => {
    const { db, bodies, fixtures } = setup({ composites: {} });
    const { user } = await renderRoute(PATH, { db, fixtures });
    expect(await screen.findByText('No composites')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Add composite' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add composite' });
    await user.type(within(dialog).getByLabelText('Name'), 'export_digest');
    await user.type(within(dialog).getByLabelText('Description'), 'Export recent orders as a digest.');
    fireEvent.change(within(dialog).getByLabelText('Script (Python)'), { target: { value: 'return legacy_export_orders()' } });
    // hidden tools are offered, with a badge; composites are not
    const hidden = await within(dialog).findByRole('checkbox', { name: 'legacy_export_orders' });
    expect(within(hidden.closest('label')!).getByText('hidden')).toBeInTheDocument();
    expect(within(within(dialog).getByRole('checkbox', { name: 'get_order' }).closest('label')!).queryByText('hidden')).not.toBeInTheDocument();
    await user.click(hidden);
    await user.click(within(dialog).getByRole('button', { name: 'Add composite' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add composite' })).not.toBeInTheDocument());
    expect(bodies).toEqual([
      { ops: [{ op: 'set_composite', name: 'export_digest', value: { description: 'Export recent orders as a digest.', inputSchema: { type: 'object', properties: {} }, write: false, script: 'return legacy_export_orders()', calls: ['legacy_export_orders'] } }] },
    ]);
    const list = await screen.findByRole('list', { name: 'Composites' });
    expect(within(list).getByText('export_digest')).toBeInTheDocument();
    expect(within(list).getByText('1 call')).toBeInTheDocument();
    expect(db.servers[0]!.composites!.draft.export_digest?.calls).toEqual(['legacy_export_orders']);
  });

  it('edits a composite: the name is read-only and the other fields round-trip', async () => {
    const { db, bodies, fixtures } = setup();
    const { user } = await renderRoute(PATH, { db, fixtures });
    await user.click(await screen.findByRole('button', { name: 'Edit order_summary' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit order_summary' });
    expect(within(dialog).getByLabelText('Name')).toHaveAttribute('readonly');
    expect(within(dialog).getByRole('checkbox', { name: 'legacy_export_orders' })).toBeChecked();
    const title = within(dialog).getByLabelText('Title');
    await user.clear(title);
    await user.type(title, 'Order at a glance');
    await user.type(within(dialog).getByLabelText('Tags'), 'orders, reports');
    await user.click(within(dialog).getByRole('switch', { name: 'Pinned' }));
    await user.click(within(dialog).getByRole('button', { name: 'Save composite' }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toEqual({ ops: [{ op: 'set_composite', name: 'order_summary', value: { ...SUMMARY, title: 'Order at a glance', tags: ['orders', 'reports'], pinned: true } }] });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit order_summary' })).not.toBeInTheDocument());
    expect(await screen.findByText('Order at a glance')).toBeInTheDocument();
  });

  it('removes a composite after confirming', async () => {
    const { db, bodies, fixtures } = setup();
    const { user } = await renderRoute(PATH, { db, fixtures });
    await user.click(await screen.findByRole('button', { name: 'Remove order_summary' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Remove order_summary?' });
    await user.click(within(confirm).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(bodies).toEqual([{ ops: [{ op: 'remove_composite', name: 'order_summary' }] }]));
    expect(await screen.findByText('No composites')).toBeInTheDocument();
    expect(db.servers[0]!.composites!.draft).toEqual({ order_summary: null });
  });

  it('saves and clears the shared code (lib), showing its size against 16 KiB', async () => {
    const { db, bodies, fixtures } = setup();
    const { user } = await renderRoute(PATH, { db, fixtures });
    const lib = await screen.findByRole('textbox', { name: 'Shared code (lib)' });
    expect(screen.getByRole('button', { name: 'Save shared code' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Clear shared code' })).toBeDisabled();
    const code = 'TZ = "America/New_York"\n\ndef local(iso):\n    return ops.to_local(iso, TZ)\n';
    fireEvent.change(lib, { target: { value: code } });
    expect(screen.getByText(/0\.1 KiB of 16 KiB/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save shared code' }));
    await waitFor(() => expect(bodies).toEqual([{ ops: [{ op: 'set_lib', value: code }] }]));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Clear shared code' })).toBeEnabled());
    expect(db.servers[0]!.lib?.draft).toBe(code);
    await user.click(screen.getByRole('button', { name: 'Clear shared code' }));
    await waitFor(() => expect(bodies[1]).toEqual({ ops: [{ op: 'unset_lib' }] }));
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Shared code (lib)' })).toHaveValue(''));
  });

  it('blocks saving over 16 KiB of shared code', async () => {
    const { db, fixtures } = setup();
    await renderRoute(PATH, { db, fixtures });
    fireEvent.change(await screen.findByRole('textbox', { name: 'Shared code (lib)' }), { target: { value: 'x'.repeat(16 * 1024 + 1) } });
    expect(screen.getByText(/too large to save/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save shared code' })).toBeDisabled();
  });

  it('does not save an input schema that is not a JSON object', async () => {
    const { db, bodies, fixtures } = setup({ composites: {} });
    const { user } = await renderRoute(PATH, { db, fixtures });
    await user.click(await screen.findByRole('button', { name: 'Add composite' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add composite' });
    await user.type(within(dialog).getByLabelText('Name'), 'bad_schema');
    await user.type(within(dialog).getByLabelText('Description'), 'Has a broken schema.');
    fireEvent.change(within(dialog).getByLabelText('Script (Python)'), { target: { value: 'return 1' } });
    const schema = within(dialog).getByLabelText('Input schema (JSON)');
    fireEvent.change(schema, { target: { value: '{"type": "object",' } });
    await user.click(within(dialog).getByRole('button', { name: 'Add composite' }));
    expect(await within(dialog).findByText(/^Not valid JSON/)).toBeInTheDocument();
    expect(schema).toHaveAttribute('aria-invalid', 'true');
    fireEvent.change(schema, { target: { value: '[1, 2]' } });
    await user.click(within(dialog).getByRole('button', { name: 'Add composite' }));
    expect(await within(dialog).findByText(/must be a JSON object/)).toBeInTheDocument();
    expect(bodies).toEqual([]);
    expect(screen.getByRole('dialog', { name: 'Add composite' })).toBeInTheDocument();
  });

  it('checks the name client-side and shows the server validation errors in the dialog', async () => {
    const { db, bodies, fixtures } = setup({ composites: { order_summary: { ...SUMMARY, calls: ['gone_tool'] } } });
    const { user } = await renderRoute(PATH, { db, fixtures });
    await user.click(await screen.findByRole('button', { name: 'Add composite' }));
    let dialog = await screen.findByRole('dialog', { name: 'Add composite' });
    await user.type(within(dialog).getByLabelText('Name'), 'Order-Summary');
    await user.click(within(dialog).getByRole('button', { name: 'Add composite' }));
    expect(await within(dialog).findByText(/Use snake_case/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(bodies).toEqual([]);
    // a listed tool the build no longer has stays selected and the server's diagnostics show
    await user.click(await screen.findByRole('button', { name: 'Edit order_summary' }));
    dialog = await screen.findByRole('dialog', { name: 'Edit order_summary' });
    const gone = within(dialog).getByRole('checkbox', { name: 'gone_tool' });
    expect(within(gone.closest('label')!).getByText('not in the current build')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Save composite' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('composites.order_summary.calls: no tool named gone_tool');
    expect(screen.getByRole('dialog', { name: 'Edit order_summary' })).toBeInTheDocument();
  });
});

describe('changes tab: composites and the lib', () => {
  it('names composite and shared code changes and discards them with the matching op', async () => {
    const { db, bodies, fixtures } = setup({ lib: 'A = 1' });
    db.servers[0]!.lib!.draft = 'A = 2';
    db.servers[0]!.composites!.draft.order_summary = { ...SUMMARY, title: 'Changed' };
    const { user } = await renderRoute('/servers/srv_acme_orders/overlay', { db, fixtures });
    expect(await screen.findByText('Shared code (lib) changed')).toBeInTheDocument();
    expect(screen.getByText('Composite order_summary changed')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Discard: Shared code (lib) changed' }));
    await waitFor(() => expect(bodies).toEqual([{ ops: [{ op: 'set_lib', value: 'A = 1' }] }]));
    await user.click(await screen.findByRole('button', { name: 'Discard: Composite order_summary changed' }));
    await waitFor(() => expect(bodies[1]).toEqual({ ops: [{ op: 'set_composite', name: 'order_summary', value: SUMMARY }] }));
    await waitFor(() => expect(screen.queryByText('Composite order_summary changed')).not.toBeInTheDocument());
    expect(screen.queryByText('Shared code (lib) changed')).not.toBeInTheDocument();
    expect(db.servers[0]!.composites!.draft).toEqual({});
    expect(db.servers[0]!.lib).toEqual({ published: 'A = 1' });
  });
});
