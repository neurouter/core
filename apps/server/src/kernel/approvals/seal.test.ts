import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { EnvKeyring } from '../secrets/keyring.js';
import { openSuspension, sealSuspension, SuspensionSealError, type SuspensionBinding } from './seal.js';

const keyring = new EnvKeyring(new Map([['k1', randomBytes(32)], ['k2', randomBytes(32)]]), 'k1');
const binding: SuspensionBinding = { v: 1, approvalId: 'a1', runId: 'r1', tenantId: 't1', envId: 'e1', codeHash: 'c', inputsHash: 'i', planHash: 'p', credentialKey: 'key1', principalId: 'pk1', buildHash: 'b', policyRev: { org: null, env: 'h' }, montyVersion: '1.7.0', executorVersion: '0.2.0', executorBinarySha256: 'f'.repeat(64), exp: 123 };
const payload = { code: 'return 1', inputs: { a: 1 }, osPolicy: { datetime: '2026-12-16T00:00:00.000Z', seed: 7 }, elapsedMs: 40, contract: 2 as const, writes: [{ tool: 'update_order', argsHash: 'h1', arguments: { order_id: 'o1' }, approval: ['env:x'] }], snapshot: randomBytes(5000) };

describe('suspension seal (AES-256-GCM, bound to its run)', () => {
  it('round-trips with the same binding', () => {
    const { kekId, sealed } = sealSuspension(keyring, binding, payload);
    expect(openSuspension(keyring, kekId, sealed, binding)).toEqual({ ...payload, snapshot: payload.snapshot });
  });
  it.each([['credentialKey', 'key2'], ['planHash', 'p2'], ['montyVersion', '1.8.0'], ['exp', 124], ['approvalId', 'a2'], ['envId', 'e2']] as const)('a different %s does not open', (k, v) => {
    const { kekId, sealed } = sealSuspension(keyring, binding, payload);
    expect(() => openSuspension(keyring, kekId, sealed, { ...binding, [k]: v })).toThrow(SuspensionSealError);
  });
  it('a flipped byte does not open; an unknown key is refused', () => {
    const { kekId, sealed } = sealSuspension(keyring, binding, payload);
    const bad = Buffer.from(sealed);
    bad[bad.length - 20]! ^= 1;
    expect(() => openSuspension(keyring, kekId, bad, binding)).toThrow(SuspensionSealError);
    expect(() => openSuspension(keyring, 'k9', sealed, binding)).toThrow(/no longer configured/);
  });
});
