import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from './logger.js';

describe('logger', () => {
  it('writes a severity next to the numeric level (log collectors filter on it)', () => {
    const lines: string[] = [];
    const out = new Writable({ write(chunk, _enc, cb) { lines.push(String(chunk)); cb(); } });
    const log = createLogger({ level: 'debug', pretty: false }, out);
    log.debug('d'); log.info('i'); log.warn('w'); log.error('e');
    const parsed = lines.map((l) => JSON.parse(l) as { level: number; severity: string; msg: string });
    expect(parsed.map((p) => [p.msg, p.level, p.severity])).toEqual([['d', 20, 'DEBUG'], ['i', 30, 'INFO'], ['w', 40, 'WARNING'], ['e', 50, 'ERROR']]);
  });
});
