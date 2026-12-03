import { describe, expect, it } from 'vitest';
import type { TimelineItem, TranscriptItem } from '@/contract';
import { mergeConversation, waterfall } from './conversation';

const t0 = Date.parse('2026-12-03T10:00:00Z');
const at = (s: number) => new Date(t0 + s * 1000).toISOString();
const gw = (id: string, s: number, over: Partial<TimelineItem>): TimelineItem => ({ id, ts: at(s), kind: 'call', summary: id, auditId: id, status: 'ok', ...over }) as TimelineItem;

describe('mergeConversation', () => {
  const timeline: TimelineItem[] = [
    gw('list', 1, { kind: 'tools_list', tool: undefined }),
    gw('search', 2, { kind: 'search', tool: 'search_tools' }),
    gw('get1', 3, { tool: 'get_order', durationMs: 200 }),
    gw('get2', 5, { tool: 'get_order', durationMs: 300, status: 'tool_error' }),
    gw('dec', 6, { kind: 'decision', tool: undefined }),
  ];
  const transcript: TranscriptItem[] = [
    { type: 'user', text: 'Find order 1' },
    { type: 'tool_call', id: 'a', tool: 'search_tools', arguments: { query: 'order' } },
    { type: 'tool_result', id: 'a', tool: 'search_tools', isError: false, content: '[get_order]' },
    { type: 'assistant', text: 'Looking it up.' },
    { type: 'tool_call', id: 'b', tool: 'get_order', arguments: { id: 1 } },
    { type: 'tool_result', id: 'b', tool: 'get_order', isError: false, content: '{}' },
    { type: 'tool_call', id: 'c', tool: 'get_order', arguments: { id: 2 } },
    { type: 'tool_result', id: 'c', tool: 'get_order', isError: true, content: 'not found' },
    { type: 'tool_call', id: 'd', tool: 'cancel_order', arguments: {} },
    { type: 'assistant', text: 'Done.' },
  ];
  it('pairs each agent call with the next gateway record of the same tool, keeping gateway-only items in place', () => {
    const steps = mergeConversation(transcript, timeline);
    expect(steps.map((s) => (s.type === 'model' ? `model:${s.item.type}` : s.type === 'gateway' ? `gw:${s.item.id}` : `call:${s.call.tool}>${s.gateway?.id ?? '-'}`))).toEqual([
      'model:user',
      'gw:list',
      'call:search_tools>search',
      'model:assistant',
      'call:get_order>get1',
      'call:get_order>get2',
      'call:cancel_order>-',
      'model:assistant',
      'gw:dec',
    ]);
    const c = steps.find((s) => s.type === 'call' && s.gateway?.id === 'get2');
    expect(c?.type === 'call' && c.result?.isError).toBe(true);
  });
  it('matches run_script to the script item', () => {
    const steps = mergeConversation([{ type: 'tool_call', id: 'x', tool: 'run_script', arguments: { code: '1' } }], [gw('scr', 1, { kind: 'script', tool: 'run_script' })]);
    expect(steps).toHaveLength(1);
    expect(steps[0]!.type === 'call' && steps[0]!.gateway?.id).toBe('scr');
  });
});

describe('waterfall', () => {
  it('places spans by offset and duration, nests script calls and marks failures', () => {
    const items: TimelineItem[] = [
      gw('a', 0, { tool: 'get_order', durationMs: 1000 }),
      gw('s', 2, { kind: 'script', tool: 'run_script', durationMs: 4000, auditId: 's', children: [gw('in', 3, { tool: 'list_orders', durationMs: 1000, decision: 'denied_policy' })] }),
      gw('d', 5, { kind: 'decision' }),
    ];
    const { rows, totalMs } = waterfall(items, at(0), at(10));
    expect(totalMs).toBe(10_000);
    expect(rows.map((r) => [r.id, r.depth, Math.round(r.startPct), Math.round(r.widthPct), r.tone])).toEqual([
      ['a', 0, 0, 10, 'ok'],
      ['s', 0, 20, 40, 'script'],
      ['in', 1, 30, 10, 'error'],
    ]);
    // scripts open through their own block, calls open the call drawer
    expect(rows[1]!.auditId).toBeUndefined();
    expect(rows[0]!.auditId).toBe('a');
  });
});
