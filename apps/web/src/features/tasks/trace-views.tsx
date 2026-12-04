import { useState, type ReactNode } from "react";
import type { TaskRunDetail, TranscriptItem } from "@/contract";
import { JsonViewer } from "@/components/code/json-viewer";
import { Pill } from "@/components/status/status";
import { formatNumber } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { TraceStep, WaterfallRow } from "./conversation";
import { compactDuration } from "./timeline";

const WATERFALL_CAP = 60;

/** Timing waterfall (one bar per audited item, script calls nested); clicking a call opens its details. */
export function TraceWaterfall({
  rows,
  totalMs,
  active,
  onCall,
}: {
  rows: WaterfallRow[];
  totalMs: number;
  active: string | undefined;
  onCall: (auditId: string, el: HTMLElement) => void;
}) {
  const [all, setAll] = useState(false);
  if (!rows.length) return null;
  const shown = all ? rows : rows.slice(0, WATERFALL_CAP);
  return (
    <section
      aria-labelledby="waterfall-title"
      className="flex flex-col gap-2 rounded-xl border bg-card px-4 py-3.5"
    >
      <div className="flex items-baseline gap-2">
        <h2 id="waterfall-title" className="text-sm font-semibold">
          Timing
        </h2>
        <span className="text-xs text-muted-foreground">
          {formatNumber(rows.length)} spans over {compactDuration(totalMs)}
        </span>
      </div>
      <ol aria-label="Timing waterfall" className="flex flex-col gap-0.5">
        {shown.map((r) => {
          const bar = (
            <>
              <span
                className="flex w-[38%] shrink-0 flex-col"
                style={{ paddingLeft: `${r.depth * 14}px` }}
              >
                <span className="truncate font-mono text-xs">{r.label}</span>
                {r.error ? (
                  <span
                    className="truncate text-[11.5px] text-destructive"
                    title={`${r.error.code ? `${r.error.code}: ` : ""}${r.error.message}`}
                  >
                    {r.error.code ? (
                      <span className="font-mono">{r.error.code}</span>
                    ) : null}
                    {r.error.code ? " · " : ""}
                    {r.error.message}
                  </span>
                ) : null}
              </span>
              <span
                aria-hidden="true"
                className="relative h-3 flex-1 rounded-sm bg-muted/60"
              >
                <span
                  className={cn(
                    "absolute inset-y-0 rounded-sm",
                    r.tone === "error"
                      ? "bg-destructive"
                      : r.tone === "script"
                        ? "bg-mode-code"
                        : "bg-mode-tool",
                  )}
                  style={{
                    left: `${r.startPct}%`,
                    width: `${Math.min(r.widthPct, 100 - r.startPct)}%`,
                    minWidth: "2px",
                  }}
                />
              </span>
              <span className="w-14 shrink-0 text-right text-xs text-muted-foreground tabular-nums">
                {compactDuration(r.ms)}
              </span>
            </>
          );
          const label = `${r.label}${r.tone === "error" ? `, failed${r.error ? `: ${r.error.message}` : ""}` : ""}, ${compactDuration(r.ms)}`;
          return (
            <li key={r.id}>
              {r.auditId ? (
                <button
                  type="button"
                  aria-label={`Open call ${label}`}
                  aria-pressed={active === r.auditId}
                  onClick={(e) => onCall(r.auditId!, e.currentTarget)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded px-1 py-0.5 text-left hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                    active === r.auditId && "bg-brand-muted",
                  )}
                >
                  {bar}
                </button>
              ) : (
                <div
                  className="flex items-center gap-2 px-1 py-0.5"
                  aria-label={label}
                >
                  {bar}
                </div>
              )}
            </li>
          );
        })}
      </ol>
      {rows.length > WATERFALL_CAP ? (
        <button
          type="button"
          className="self-start text-xs text-primary hover:underline"
          onClick={() => setAll(!all)}
        >
          {all ? "Show fewer" : `Show all ${formatNumber(rows.length)} spans`}
        </button>
      ) : null}
    </section>
  );
}

/** Eval attempt summary: pass/fail, judge, assertions, tokens, latency. */
export function AttemptSummary({ run }: { run: TaskRunDetail }) {
  const failed = run.assertionResults.filter((a) => !a.passed);
  return (
    <section
      aria-labelledby="attempt-title"
      className="flex flex-col gap-2 rounded-xl border bg-card px-4 py-3.5"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="attempt-title" className="text-sm font-semibold">
          Eval attempt
        </h2>
        <Pill tone={run.passed ? "ok" : "err"}>
          {run.passed ? "passed" : "failed"}
        </Pill>
        <span className="font-mono text-xs">{run.task.key}</span>
        <span className="text-xs text-muted-foreground">
          {run.model} · {run.mode} mode · attempt {run.attempt}
        </span>
      </div>
      <div className="flex flex-wrap gap-x-3.5 gap-y-1 text-[13px] text-muted-foreground">
        <span>{compactDuration(run.latencyMs)}</span>
        <span>
          {formatNumber(run.tokens.inputTokens)} in ·{" "}
          {formatNumber(run.tokens.outputTokens)} out tokens
        </span>
        <span>
          {run.toolCalls} tool calls · {run.scripts} scripts
        </span>
        {run.failureCause ? <span>cause: {run.failureCause}</span> : null}
      </div>
      {run.judge ? (
        <p className="text-[13px]">
          <span className="text-muted-foreground">
            Judge ({run.judge.verdict}, {Math.round(run.judge.score * 100)}%):
          </span>{" "}
          {run.judge.reasons.join(" ")}
        </p>
      ) : null}
      {run.assertionResults.length ? (
        <p className="text-[13px]">
          <span className="text-muted-foreground">Assertions:</span>{" "}
          {run.assertionResults.length - failed.length}/
          {run.assertionResults.length} passed
          {failed.length ? (
            <span>. Failed: {failed.map((a) => a.detail).join("; ")}</span>
          ) : null}
        </p>
      ) : null}
    </section>
  );
}

const box = "flex-1 rounded-[10px] border px-3.5 py-2.5";

function Clamp({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 600;
  return (
    <span className="flex flex-col gap-1">
      <span className="text-[13.5px] whitespace-pre-wrap">
        {long && !open ? `${text.slice(0, 600)}…` : text}
      </span>
      {long ? (
        <button
          type="button"
          className="self-start text-xs text-primary hover:underline"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
        >
          {open ? "Show less" : "Show all"}
        </button>
      ) : null}
    </span>
  );
}

/** A model-side turn: the prompt, the agent's text, or a runner note. */
export function ModelEntry({
  item,
}: {
  item: Exclude<TranscriptItem, { type: "tool_call" | "tool_result" }>;
}) {
  const label =
    item.type === "user"
      ? "Prompt"
      : item.type === "assistant"
        ? "Agent"
        : "Note";
  return (
    <div
      className={cn(
        box,
        "flex flex-col gap-1",
        item.type === "user"
          ? "border-brand-border bg-brand-muted"
          : item.type === "note"
            ? "border-dashed text-muted-foreground"
            : "bg-card",
      )}
    >
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      <Clamp text={item.text} />
    </div>
  );
}

/** What the agent sent and got back for one call (model side), under the gateway's record of it. */
export function AgentView({
  step,
  children,
}: {
  step: Extract<TraceStep, { type: "call" }>;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-1 flex-col gap-1.5">
      {children}
      <details className="rounded-md border border-dashed px-3 py-1.5 text-[13px]">
        <summary className="cursor-pointer text-xs text-muted-foreground">
          What the agent sent and got back
          {step.result?.isError ? " (error)" : ""}
        </summary>
        <div className="flex flex-col gap-1.5 pt-1.5">
          <span className="text-xs text-muted-foreground">Arguments</span>
          <JsonViewer
            value={step.call.arguments}
            label="Agent arguments"
            collapseAfter={20}
          />
          {step.result ? (
            <>
              <span className="text-xs text-muted-foreground">
                Result{step.result.truncated ? " (truncated)" : ""}
              </span>
              <pre className="max-h-64 overflow-auto rounded bg-muted p-2 font-mono text-xs whitespace-pre-wrap">
                {step.result.content}
              </pre>
            </>
          ) : null}
        </div>
      </details>
    </div>
  );
}

/** An agent call the gateway has no record of (e.g. rejected before it reached the server). */
export function UnmatchedCall({
  step,
}: {
  step: Extract<TraceStep, { type: "call" }>;
}) {
  return (
    <AgentView step={step}>
      <div className={cn(box, "border-dashed")}>
        <span className="font-mono text-[13px] font-medium">
          {step.call.tool}
        </span>
        <span className="text-[13px] text-muted-foreground">
          {" "}
          · no gateway record
        </span>
      </div>
    </AgentView>
  );
}
