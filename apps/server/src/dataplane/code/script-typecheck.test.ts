import { compile, NR_HOST_STUBS, scriptApi, scriptCommonTypeStubs, scriptPrelude, generateOpsStubV2 } from '@neurouter/compiler';
import { LocalExecutor, type HostCallResult, type RunRequest } from '@neurouter/executor';
import type { ToolDef } from '@neurouter/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { wrapScript } from './wrap.js';

/** A weather-style API: string coordinates that take comma lists, a list of variables, numbers and an enum. */
const SPEC = JSON.stringify({
  openapi: '3.1.0',
  info: { title: 'Weather', version: '1' },
  servers: [{ url: 'https://weather.example.test' }],
  paths: {
    '/forecast': {
      get: {
        operationId: 'getForecast',
        summary: 'Get the forecast for one or more coordinates',
        parameters: [
          { name: 'latitude', in: 'query', required: true, schema: { type: 'string' }, description: 'Comma separated for several locations' },
          { name: 'longitude', in: 'query', required: true, schema: { type: 'string' } },
          { name: 'hourly', in: 'query', schema: { type: 'array', items: { type: 'string' } } },
          { name: 'forecast_days', in: 'query', schema: { type: 'integer' } },
          { name: 'order', in: 'query', schema: { type: 'string', enum: ['asc', 'desc'] } },
          { name: 'filter', in: 'query', style: 'deepObject', schema: { type: 'object', properties: { name: { type: 'string' } } } },
        ],
        responses: { '200': { description: 'ok', content: { 'application/json': { schema: { type: 'object', properties: { latitude: { type: 'number' } } } } } } },
      },
    },
  },
});

let tools: ToolDef[];

function request(body: string, ts: ToolDef[] = tools, ns = 'wx'): RunRequest {
  const w = wrapScript(body);
  const api = scriptApi(ts, ns, {});
  const fns = ts.map((t) => t.pyName.split('.').slice(1).join('.'));
  return {
    runId: `run_${Math.random().toString(36).slice(2)}`,
    capability: 'rc_test',
    code: w.code,
    lineOffset: w.lineOffset,
    colOffset: w.colOffset,
    prelude: scriptPrelude([{ ns, functions: fns }], [], false),
    typeStubs: `${scriptCommonTypeStubs([], false)}${api.typeStubs}`,
    modules: { [ns]: { functions: fns, stubs: api.stubs }, ops: { functions: [], stubs: generateOpsStubV2([], false) }, _nr: { functions: ['call'], stubs: NR_HOST_STUBS } },
    inputs: {},
    limits: { cpuTimeSec: 5, wallTimeSec: 20, maxMemoryMb: 64, maxToolCalls: 20, maxConcurrentCalls: 4, maxResultBytes: 1024 * 1024 },
    osPolicy: { datetime: '2026-11-26T12:00:00.000Z', seed: 1 },
    typeCheck: true,
  };
}

/** Records each `_nr.call` and answers `{ok, data: args}`. */
function host(calls: Array<Record<string, unknown>>) {
  return {
    async call(fn: string, kwargs: Record<string, unknown>): Promise<HostCallResult> {
      if (fn !== '_nr.call') return { ok: true, value: null };
      calls.push(kwargs.args as Record<string, unknown>);
      return { ok: true, value: { ok: true, data: kwargs.args } };
    },
  };
}

/** The run_script type check against the contract-2 type stubs, in the real Monty executor. */
describe('run_script type check: what the gateway accepts passes (P1-14, P1b-11)', () => {
  let ex: LocalExecutor;
  const sig = () => new AbortController().signal;
  beforeAll(async () => {
    tools = (await compile({ spec: { bytes: new TextEncoder().encode(SPEC) }, namespace: 'wx' })).tools;
    ex = await LocalExecutor.create({ poolMax: 1, prewarm: 1 });
  });
  afterAll(async () => {
    await ex.close();
  });

  it('a list of numbers, a number and a list variable for comma-list strings; numeric strings for numbers; one value for a list; a dict variable for an object', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const code = 'lats = [60.17, 61.5]\nf = {"name": "x"}\na = wx.get_forecast(latitude=[60.17, 61.5], longitude=[24.94, 23.76])\nb = wx.get_forecast(latitude=lats, longitude=24.94, hourly="temperature_2m", forecast_days="3", filter=f)\nreturn [a, b]';
    const r = await ex.run(request(code), host(calls), sig());
    expect(r.status, JSON.stringify(r.error)).toBe('ok');
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ latitude: [60.17, 61.5], filter: { name: 'x' } });
  }, 30_000);

  it('a `**mapping` that mixes value types type-checks; the call gets its keys', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const code = 'f = {"name": "x"}\nargs = {"filter": f, "forecast_days": 2, "latitude": "1", "longitude": "2"}\nreturn wx.get_forecast(**args)';
    const r = await ex.run(request(code), host(calls), sig());
    expect(r.status, JSON.stringify(r.error)).toBe('ok');
    expect(calls[0]).toMatchObject({ filter: { name: 'x' }, forecast_days: 2 });
  }, 30_000);

  it('still catches a wrong keyword name and a value the gateway would refuse, before any call', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const wrongName = await ex.run(request('return wx.get_forecast(lat=1, longitude=2)'), host(calls), sig());
    expect(wrongName.status).toBe('type_error');
    const nested = await ex.run(request('return wx.get_forecast(latitude=[[1, 2]], longitude=2)'), host(calls), sig());
    expect(nested.status).toBe('type_error');
    // a wrong name next to a `**mapping` is still reported
    const mixed = await ex.run(request('args = {"filter": {"name": "x"}, "forecast_days": 2}\nreturn wx.get_forecast(latitude=1, longtitude=2, **args)'), host(calls), sig());
    expect(mixed.status).toBe('type_error');
    expect(calls).toHaveLength(0);
  }, 30_000);
});

/**
 * A response item typed by the spec as `oneOf: [string, object]` (an issue's labels: names on input, objects
 * in every response) rendered as `str | IssueLabelsItem2`, so `label["name"]` and `label.get("name")` failed the
 * type check although the data is objects. A result union of a scalar and a structure is `Any` in the stubs.
 */
describe('run_script type check: results typed with a scalar-or-object oneOf', () => {
  let ex: LocalExecutor;
  let gh: ToolDef[];
  const sig = () => new AbortController().signal;
  const label = { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' }, color: { type: 'string', nullable: true } } };
  const ISSUES = JSON.stringify({
    openapi: '3.0.3',
    info: { title: 'Issues', version: '1' },
    servers: [{ url: 'https://issues.example.test' }],
    paths: {
      '/repos/{owner}/{repo}/issues/{issue_number}': {
        get: {
          operationId: 'issues/get',
          summary: 'Get an issue',
          parameters: ['owner', 'repo'].map((name) => ({ name, in: 'path', required: true, schema: { type: 'string' } })).concat([{ name: 'issue_number', in: 'path', required: true, schema: { type: 'integer' } as never }]),
          responses: { '200': { description: 'ok', content: { 'application/json': { schema: { type: 'object', properties: { number: { type: 'integer' }, title: { type: 'string' }, labels: { type: 'array', items: { oneOf: [{ type: 'string' }, label] } } } } } } } },
        },
      },
    },
  });
  beforeAll(async () => {
    gh = (await compile({ spec: { bytes: new TextEncoder().encode(ISSUES) }, namespace: 'gh' })).tools;
    ex = await LocalExecutor.create({ poolMax: 1, prewarm: 1 });
  });
  afterAll(async () => {
    await ex.close();
  });

  it('label["name"] and label.get("name") on the items type-check', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const fn = gh[0]!.pyName.split('.').slice(1).join('.');
    const code = `i = gh.${fn}(owner="o", repo="r", issue_number=1)\nnames = [l["name"] for l in i["labels"]]\ncolors = [l.get("color") for l in i["labels"]]\nreturn [names, colors]`;
    const r = await ex.run(request(code, gh, 'gh'), host(calls), sig());
    expect(r.status, JSON.stringify(r.error)).not.toBe('type_error');
    expect(calls).toHaveLength(1);
  }, 30_000);
});
