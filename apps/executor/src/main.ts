#!/usr/bin/env node
/**
 * Neurouter code-mode executor (§10.6). Usage:
 *   node dist/main.js --socket /path/executor.sock     (embedded: spawned by the server)
 *   node dist/main.js --tcp 127.0.0.1:7777             (sidecar / separate deployment)
 *   node dist/main.js --ws :8080                       (WebSocket, for HTTP-only platforms such as Cloud Run;
 *                                                       `--ws` alone listens on $PORT or 8080, all interfaces)
 * Env: NEUROUTER_EXECUTOR_TOKEN (required; ≥ 32 chars for --tcp and --ws), NEUROUTER_EXECUTOR_POOL_MAX (4),
 * NEUROUTER_EXECUTOR_PREWARM (2), NEUROUTER_EXECUTOR_NETWORK_ISOLATION (auto | required | off), MONTY_BINARY_PATH,
 * MONTY_BINARY_SHA256, LOG_LEVEL.
 */
import { createStderrLogger } from './logger.js';
import { WorkerIsolationError } from './isolation.js';
import { MontyRunner } from './monty-runner.js';
import { ExecutorServer, type ListenAddress } from './server.js';

function parseArgs(argv: string[]): ListenAddress {
  const i = argv.indexOf('--socket');
  if (i >= 0 && argv[i + 1]) return { socketPath: argv[i + 1]! };
  const j = argv.indexOf('--tcp');
  if (j >= 0 && argv[j + 1]) {
    const m = /^(.+):(\d+)$/.exec(argv[j + 1]!);
    if (m) return { host: m[1]!, port: Number(m[2]) };
  }
  const k = argv.indexOf('--ws');
  if (k >= 0) {
    const v = argv[k + 1] && !argv[k + 1]!.startsWith('--') ? argv[k + 1]! : `:${process.env.PORT ?? 8080}`;
    const m = /^(?:(.*):)?(\d+)$/.exec(v);
    if (m) return { host: m[1] || '0.0.0.0', port: Number(m[2]), ws: true };
  }
  throw new Error('usage: neurouter-executor --socket <path> | --tcp <host:port> | --ws [host]:<port>');
}

async function main(): Promise<void> {
  const log = createStderrLogger(process.env.LOG_LEVEL ?? 'info');
  const addr = parseArgs(process.argv.slice(2));
  const token = process.env.NEUROUTER_EXECUTOR_TOKEN ?? '';
  if (!token) throw new Error('NEUROUTER_EXECUTOR_TOKEN is required');
  if ('host' in addr && token.length < 32) throw new Error(`NEUROUTER_EXECUTOR_TOKEN must be at least 32 characters for ${addr.ws ? '--ws' : '--tcp'}`);
  let runner: MontyRunner | null = null;
  let unavailable: string | undefined;
  let montyBinarySha256: string | undefined;
  try {
    runner = await MontyRunner.create({
      poolMax: Number(process.env.NEUROUTER_EXECUTOR_POOL_MAX ?? 4),
      prewarm: Number(process.env.NEUROUTER_EXECUTOR_PREWARM ?? 2),
      ...(process.env.MONTY_BINARY_PATH ? { binaryPath: process.env.MONTY_BINARY_PATH } : {}),
      ...(process.env.MONTY_BINARY_SHA256 ? { binarySha256: process.env.MONTY_BINARY_SHA256 } : {}),
      logger: log,
    });
  } catch (err) {
    // fail closed: keep answering (so health shows why) but refuse every script
    if (!(err instanceof WorkerIsolationError)) throw err;
    unavailable = err.message;
    montyBinarySha256 = err.binarySha256;
    log.error({ reason: err.message }, 'executor refuses scripts: worker network isolation is required but unavailable');
  }
  const server = new ExecutorServer({ runner, token, logger: log, ...(unavailable ? { unavailable } : {}), ...(montyBinarySha256 ? { montyBinarySha256 } : {}) });
  const where = await server.listen(addr);
  log.info({ address: where, poolMax: runner?.poolMax ?? 0, montyVersion: runner?.montyVersion, workerNetwork: runner?.workerNetwork ?? null, refusing: !runner }, 'executor listening');
  const stop = async (signal: string) => {
    log.info({ signal }, 'executor shutting down');
    await server.close();
    await runner?.close();
    process.exit(0);
  };
  process.once('SIGTERM', () => void stop('SIGTERM'));
  process.once('SIGINT', () => void stop('SIGINT'));
  process.once('disconnect', () => void stop('disconnect'));
}

main().catch((err: unknown) => {
  process.stderr.write(JSON.stringify({ level: 60, time: Date.now(), name: 'neurouter-executor', msg: 'fatal', err: err instanceof Error ? err.message : String(err) }) + '\n');
  process.exit(1);
});
