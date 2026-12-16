import { createRequire } from 'node:module';
import type * as CedarWasm from '@cedar-policy/cedar-wasm/nodejs';

export type Cedar = typeof CedarWasm;

const requireCjs = createRequire(import.meta.url);
const CEDAR_MODULE = '@cedar-policy/cedar-wasm/nodejs';

/** A fresh wasm instance (the require cache entry is dropped first, so this instance is nobody else's). */
function load(): Cedar {
  const id = requireCjs.resolve(CEDAR_MODULE);
  delete requireCjs.cache[id];
  return requireCjs(id) as Cedar;
}

let instance: Cedar | null = null;

/**
 * The control plane's own Cedar instance (validation on save and on rebuild, schema export, the CLI), loaded on first
 * use: a server that never validates a policy never loads the wasm. It is separate from the data plane's engine, so a
 * trap here (a pathological policy text) never poisons the instance that decides calls.
 */
export function policyWasm(): Cedar {
  instance ??= load();
  return instance;
}

/** Runs `fn` on the instance; a wasm trap drops the instance (the next call loads a fresh one) and rethrows. */
export function withPolicyWasm<T>(fn: (cedar: Cedar) => T): T {
  const cedar = policyWasm();
  try {
    return fn(cedar);
  } catch (err) {
    if ((err as Error)?.name === 'RuntimeError') instance = null;
    throw err;
  }
}
