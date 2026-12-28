/**
 * A bounded `text/event-stream` reader (WHATWG server-sent events): `event`, `data`, `id` and `retry` fields, one
 * event per blank line. Upstream streams are untrusted: one event is capped (4 MiB) and so is the number of events.
 */
export interface SseEvent {
  event: string;
  data: string;
  id?: string;
  retry?: number;
}

export const SSE_LIMITS = { maxEventBytes: 4 * 1024 * 1024, maxEvents: 10_000 } as const;

export class SseLimitError extends Error {}

export interface SseReadOptions {
  maxEventBytes: number;
  maxEvents: number;
  maxTotalBytes?: number;
  /** bytes left across several streams (resumed streams share one budget); decremented as bytes arrive */
  budget?: { left: number };
  /** every `id` and `retry` field as it is read, dispatched or not (resumption needs the last event id) */
  onMeta?: (m: { id?: string; retry?: number }) => void;
}

export async function* readSse(body: ReadableStream<Uint8Array>, limits: SseReadOptions = SSE_LIMITS): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buf = '';
  let data: string[] = [];
  let dataBytes = 0;
  let event = '';
  let id: string | undefined;
  let retry: number | undefined;
  let count = 0;
  let total = 0;
  let first = true;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value) {
        total += value.byteLength;
        if (limits.maxTotalBytes !== undefined && total > limits.maxTotalBytes) throw new SseLimitError(`the stream is larger than ${limits.maxTotalBytes} bytes`);
        if (limits.budget && (limits.budget.left -= value.byteLength) < 0) throw new SseLimitError('the streams are larger than the response limit');
        buf += decoder.decode(value, { stream: !done });
      } else if (done) buf += decoder.decode();
      if (first && buf.length) {
        if (buf.charCodeAt(0) === 0xfeff) buf = buf.slice(1);
        first = false;
      }
      let nl: number;
      while ((nl = buf.search(/\r\n|\r|\n/)) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + (buf[nl] === '\r' && buf[nl + 1] === '\n' ? 2 : 1));
        if (line === '') {
          if (data.length || event) {
            if (++count > limits.maxEvents) throw new SseLimitError(`the stream sent more than ${limits.maxEvents} events`);
            yield { event: event || 'message', data: data.join('\n'), ...(id !== undefined ? { id } : {}), ...(retry !== undefined ? { retry } : {}) };
          }
          data = [];
          dataBytes = 0;
          event = '';
          retry = undefined;
          continue;
        }
        if (line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        let v = colon < 0 ? '' : line.slice(colon + 1);
        if (v.startsWith(' ')) v = v.slice(1);
        if (field === 'data') {
          dataBytes += v.length + 1;
          if (dataBytes > limits.maxEventBytes) throw new SseLimitError(`an event is larger than ${limits.maxEventBytes} bytes`);
          data.push(v);
        } else if (field === 'event') event = v;
        else if (field === 'id' && !v.includes('\0')) {
          id = v;
          limits.onMeta?.({ id });
        } else if (field === 'retry' && /^\d+$/.test(v)) {
          retry = Number(v);
          limits.onMeta?.({ retry });
        }
      }
      if (buf.length > limits.maxEventBytes) throw new SseLimitError(`a line is longer than ${limits.maxEventBytes} bytes`);
      if (done) break;
    }
    // an event without its closing blank line is not dispatched (WHATWG)
  } finally {
    await reader.cancel().catch(() => {});
  }
}
