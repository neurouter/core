import { compile } from '@neurouter/compiler';
import type { ToolDef } from '@neurouter/shared';
import { describe, expect, it } from 'vitest';
import { writePlan } from './confirm-token.js';
import { writeReversible } from './reversible.js';

const obj = { type: 'object', properties: { id: { type: 'string' } } };
const ok = (summary: string, extra: Record<string, unknown> = {}) => ({ summary, ...extra, responses: { '200': { description: 'ok', content: { 'application/json': { schema: obj } } } } });
const form = { content: { 'application/x-www-form-urlencoded': { schema: { type: 'object', required: ['To'], properties: { To: { type: 'string' }, Body: { type: 'string' } } } } } };

/** A REST API with messages (sent, deletable records), customers (deletable), charges and comments (deleted elsewhere). */
const SPEC = {
  openapi: '3.0.3',
  info: { title: 'Reversibility', version: '1' },
  paths: {
    '/v1/Accounts/{AccountSid}/Messages.json': { parameters: [{ name: 'AccountSid', in: 'path', required: true, schema: { type: 'string' } }], post: ok('Send a message', { operationId: 'CreateMessage', requestBody: form }) },
    '/v1/Accounts/{AccountSid}/Messages/{Sid}.json': { parameters: [{ name: 'AccountSid', in: 'path', required: true, schema: { type: 'string' } }, { name: 'Sid', in: 'path', required: true, schema: { type: 'string' } }], delete: { operationId: 'DeleteMessage', summary: 'Delete a message record', responses: { '204': { description: 'gone' } } } },
    '/v1/customers': { post: ok('Create a customer', { operationId: 'PostCustomers' }) },
    '/v1/customers/{customer}': { parameters: [{ name: 'customer', in: 'path', required: true, schema: { type: 'string' } }], post: ok('Update a customer', { operationId: 'PostCustomersCustomer' }), delete: ok('Delete a customer', { operationId: 'DeleteCustomersCustomer' }) },
    '/v1/charges': { post: ok('Create a charge', { operationId: 'PostCharges' }) },
    '/v1/payment_intents/{intent}/capture': { parameters: [{ name: 'intent', in: 'path', required: true, schema: { type: 'string' } }], post: ok('Capture a PaymentIntent', { operationId: 'PostPaymentIntentsIntentCapture' }) },
    '/repos/{owner}/{repo}/issues/{issue_number}/comments': { parameters: ['owner', 'repo', 'issue_number'].map((name) => ({ name, in: 'path', required: true, schema: { type: 'string' } })), post: ok('Create an issue comment', { operationId: 'issues/create-comment' }) },
    '/repos/{owner}/{repo}/issues/comments/{comment_id}': { parameters: ['owner', 'repo', 'comment_id'].map((name) => ({ name, in: 'path', required: true, schema: { type: 'string' } })), delete: { operationId: 'issues/delete-comment', summary: 'Delete an issue comment', responses: { '204': { description: 'gone' } } } },
    '/v1/payouts/schedule': { put: ok('Update the payout schedule', { operationId: 'PutPayoutSchedule' }) },
    '/v1/billing/meters/{id}/reactivate': { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], post: ok('Reactivate a billing meter', { operationId: 'PostBillingMetersIdReactivate' }) },
  },
};

/** An RPC-style API: every operation is a POST to its own path (`/conversations.create`). */
const RPC = {
  openapi: '3.0.3',
  info: { title: 'RPC', version: '1' },
  paths: Object.fromEntries(
    [
      ['conversations.create', 'Initiates a public or private channel-based conversation.'],
      ['conversations.archive', 'Archives a conversation.'],
      ['conversations.rename', 'Renames a conversation.'],
      ['chat.postMessage', 'Sends a message to a channel.'],
      ['chat.delete', 'Deletes a message.'],
      ['reminders.add', 'Creates a reminder.'],
      ['pins.add', 'Pins an item to a channel.'],
      ['pins.remove', 'Un-pins an item from a channel.'],
    ].map(([op, description]) => [`/${op}`, { post: { operationId: op, description, responses: { '200': { description: 'ok', content: { 'application/json': { schema: obj } } } } } }]),
  ),
};

const SDL = `
type Query { issue(id: ID!): Issue }
type Mutation {
  "Create an issue."
  issueCreate(title: String!): IssuePayload!
  "Archive an issue."
  issueArchive(id: String!): IssuePayload!
  "Update an issue."
  issueUpdate(id: String!, title: String): IssuePayload!
  "Create an attachment link."
  attachmentLinkCreate(url: String!): IssuePayload!
}
type IssuePayload { success: Boolean! issue: Issue }
type Issue { id: ID! title: String! }
`;

async function toolsOf(bytes: string): Promise<{ all: ToolDef[]; by: (op: string) => ToolDef }> {
  const r = await compile({ spec: { bytes: new TextEncoder().encode(bytes) }, namespace: 'x' });
  const by = (name: string) => r.tools.find((t) => t.name === name) ?? (() => { throw new Error(`${name} not in ${r.tools.map((t) => t.name).join(', ')}`); })();
  return { all: r.tools, by };
}

describe('write plans: reversible', () => {
  it('a create is reversible only when the API deletes what it creates; sends, charges and captures never are', async () => {
    const { all } = await toolsOf(JSON.stringify(SPEC));
    const at = (method: string, path: string) => all.find((t) => t.binding.type === 'http' && t.binding.method === method && t.binding.pathTemplate === path)!;
    // sending a message: deleting the record does not unsend it (the dry-run plan said "reversible: true")
    const send = at('POST', '/v1/Accounts/{AccountSid}/Messages.json');
    expect(writeReversible(send, all)).toBe(false);
    expect(writePlan(send, { AccountSid: 'AC1', body: { To: '+1' } }, all).reversible).toBe(false);
    // a create with a delete for the same collection; an update of an item
    expect(writeReversible(at('POST', '/v1/customers'), all)).toBe(true);
    expect(writeReversible(at('POST', '/v1/customers/{customer}'), all)).toBe(true);
    // a create with no delete, and an action path (capture) with none
    expect(writeReversible(at('POST', '/v1/charges'), all)).toBe(false);
    expect(writeReversible(at('POST', '/v1/payment_intents/{intent}/capture'), all)).toBe(false);
    // a comment created under an issue is deleted by its own id elsewhere (the same collection: repos/issues/comments)
    expect(writeReversible(at('POST', '/repos/{owner}/{repo}/issues/{issue_number}/comments'), all)).toBe(true);
    // a noun in the summary is no verb: an update of the payout schedule can be set back
    expect(writeReversible(at('PUT', '/v1/payouts/schedule'), all)).toBe(true);
    // an action on an item is no create
    expect(writeReversible(at('POST', '/v1/billing/meters/{id}/reactivate'), all)).toBe(true);
    // destructive stays irreversible
    expect(writeReversible(at('DELETE', '/v1/customers/{customer}'), all)).toBe(false);
  });

  it('RPC-style paths: a create or add is reversible when an operation removes the same thing; updates are; sends are not', async () => {
    const { all, by } = await toolsOf(JSON.stringify(RPC));
    const names = all.map((t) => t.name);
    const named = (frag: string) => by(names.find((n) => n.replace(/_/g, '').toLowerCase() === frag.replace(/[._]/g, '').toLowerCase())!);
    expect(writeReversible(named('conversations.create'), all)).toBe(true);
    expect(writeReversible(named('conversations.rename'), all)).toBe(true);
    expect(writeReversible(named('pins.add'), all)).toBe(true);
    expect(writeReversible(named('chat.postMessage'), all)).toBe(false);
    expect(writeReversible(named('reminders.add'), all)).toBe(false);
  });

  it('GraphQL: a create mutation is reversible when a delete or archive mutation of the same type exists', async () => {
    const { all, by } = await toolsOf(SDL);
    expect(writeReversible(by('issue_create'), all)).toBe(true);
    expect(writeReversible(by('issue_update'), all)).toBe(true);
    expect(writeReversible(by('attachment_link_create'), all)).toBe(false);
  });
});
