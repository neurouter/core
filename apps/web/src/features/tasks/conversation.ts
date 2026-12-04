import type { TimelineItem, TranscriptItem } from "@/contract";

type ToolCall = Extract<TranscriptItem, { type: "tool_call" }>;
type ToolResult = Extract<TranscriptItem, { type: "tool_result" }>;

/** One step of an eval trace: a model turn, an agent tool call (with what the gateway recorded for it), or a gateway-only item. */
export type TraceStep =
  | {
      type: "model";
      id: string;
      item: Exclude<TranscriptItem, ToolCall | ToolResult>;
    }
  | {
      type: "call";
      id: string;
      call: ToolCall;
      result: ToolResult | null;
      gateway: TimelineItem | null;
    }
  | { type: "gateway"; id: string; item: TimelineItem };

/** Whether a gateway timeline item is what the gateway recorded for the agent's call of `tool`. */
export function sameCall(tool: string, item: TimelineItem): boolean {
  if (
    item.kind === "gap" ||
    item.kind === "decision" ||
    item.kind === "unmet_need" ||
    item.kind === "issue"
  )
    return item.tool === tool;
  if (tool === "run_script") return item.kind === "script";
  if (tool === "search_tools") return item.kind === "search";
  return (
    item.tool === tool &&
    item.kind !== "script" &&
    item.kind !== "search" &&
    item.kind !== "tools_list"
  );
}

/**
 * Merges the model-side transcript of an eval attempt with the gateway timeline of its trace.
 * Both are in order but the transcript has no timestamps, so each agent tool call is matched to the
 * next gateway item for the same tool; gateway items without a matching agent call (tools/list,
 * decisions, reports) are kept in place, before the next matched call.
 */
export function mergeConversation(
  transcript: TranscriptItem[],
  timeline: TimelineItem[],
): TraceStep[] {
  const gateway = [...timeline]
    .filter((i) => i.kind !== "gap")
    .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  const results = new Map<string, ToolResult>();
  for (const t of transcript)
    if (t.type === "tool_result") results.set(t.id, t);
  const out: TraceStep[] = [];
  let cursor = 0;
  transcript.forEach((t, n) => {
    if (t.type === "tool_result") return;
    if (t.type !== "tool_call") {
      out.push({ type: "model", id: `m${n}`, item: t });
      return;
    }
    let j = cursor;
    while (j < gateway.length && !sameCall(t.tool, gateway[j]!)) j++;
    if (j < gateway.length) {
      for (const g of gateway.slice(cursor, j))
        out.push({ type: "gateway", id: g.id, item: g });
      cursor = j + 1;
    }
    out.push({
      type: "call",
      id: `c${n}`,
      call: t,
      result: results.get(t.id) ?? null,
      gateway: j < gateway.length ? gateway[j]! : null,
    });
  });
  for (const g of gateway.slice(cursor))
    out.push({ type: "gateway", id: g.id, item: g });
  return out;
}

export type WaterfallRow = {
  id: string;
  label: string;
  depth: number;
  startPct: number;
  widthPct: number;
  ms: number;
  tone: "ok" | "error" | "script";
  auditId?: string;
  /** A failed span: its error code and message (P1-17). */
  error?: { code?: string; message: string };
};

/** Spans for the timing waterfall: every audited item with its offset and duration, a script's inner calls nested under it. */
export function waterfall(
  items: TimelineItem[],
  startedAt: string,
  endedAt: string | null,
): { rows: WaterfallRow[]; totalMs: number } {
  const start = Date.parse(startedAt);
  const flat: { item: TimelineItem; depth: number }[] = [];
  const walk = (list: TimelineItem[], depth: number) => {
    for (const i of [...list].sort(
      (a, b) => Date.parse(a.ts) - Date.parse(b.ts),
    )) {
      if (
        i.kind === "gap" ||
        i.kind === "decision" ||
        i.kind === "unmet_need" ||
        i.kind === "issue"
      )
        continue;
      flat.push({ item: i, depth });
      if (i.children?.length) walk(i.children, depth + 1);
    }
  };
  walk(items, 0);
  const end = Math.max(
    endedAt ? Date.parse(endedAt) : 0,
    ...flat.map(({ item }) => Date.parse(item.ts) + (item.durationMs ?? 0)),
    start + 1,
  );
  const totalMs = end - start;
  const rows = flat.map(({ item, depth }) => {
    const ms = item.durationMs ?? 0;
    const failed =
      (item.decision?.startsWith("denied_") ?? false) ||
      (item.status !== undefined &&
        item.status !== "ok" &&
        item.status !== "running");
    return {
      id: item.id,
      label:
        item.kind === "tools_list"
          ? "tools/list"
          : item.kind === "task_begin" || item.kind === "task_end"
            ? (item.tool ?? item.kind)
            : (item.tool ?? item.kind),
      depth,
      startPct: Math.max(
        0,
        Math.min(100, ((Date.parse(item.ts) - start) / totalMs) * 100),
      ),
      widthPct: Math.max(0.4, Math.min(100, (ms / totalMs) * 100)),
      ms,
      tone: failed
        ? ("error" as const)
        : item.kind === "script"
          ? ("script" as const)
          : ("ok" as const),
      ...(item.auditId && item.kind !== "script"
        ? { auditId: item.auditId }
        : {}),
      ...(failed && item.error ? { error: item.error } : {}),
    };
  });
  return { rows, totalMs };
}
