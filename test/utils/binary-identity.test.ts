import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  binaryIdentityCacheEnabled,
  resolveBinaryIdentity,
} from '../../src/utils/binary-identity.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'crew-binary-identity-'));
  roots.push(root);
  const binA = join(root, 'a');
  const binB = join(root, 'b');
  mkdirSync(binA);
  mkdirSync(binB);
  return { root, binA, binB, env: { PATH: [binA, binB].join(delimiter) } };
}

function writeExecutable(path: string, body: string): void {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

describe('resolveBinaryIdentity', () => {
  it('resolves the first executable on PATH and skips non-executables', () => {
    const { binA, binB, env } = fixture();
    writeFileSync(join(binA, 'tool'), 'not executable');
    writeExecutable(join(binB, 'tool'), '#!/bin/sh\n');
    const identity = resolveBinaryIdentity('tool', env);
    expect(identity).toContain(join(binB, 'tool'));
  });

  it('returns undefined when the command is not on PATH', () => {
    const { env } = fixture();
    expect(resolveBinaryIdentity('missing-tool', env)).toBeUndefined();
  });

  it('changes when the resolved binary is replaced or a symlink is repointed', () => {
    const { root, binA, env } = fixture();
    const v1 = join(root, 'tool-1.0.0');
    const v2 = join(root, 'tool-2.0.0');
    writeExecutable(v1, '#!/bin/sh\necho 1\n');
    writeExecutable(v2, '#!/bin/sh\necho 2\n');
    symlinkSync(v1, join(binA, 'tool'));
    const first = resolveBinaryIdentity('tool', env);
    expect(first).toContain(v1);

    rmSync(join(binA, 'tool'));
    symlinkSync(v2, join(binA, 'tool'));
    const second = resolveBinaryIdentity('tool', env);
    expect(second).toContain(v2);
    expect(second).not.toBe(first);

    writeExecutable(v2, '#!/bin/sh\necho 2 reinstalled with a longer body\n');
    expect(resolveBinaryIdentity('tool', env)).not.toBe(second);
  });
});

describe('binaryIdentityCacheEnabled', () => {
  it('is disabled only by CREW_PROBE_CACHE=off', () => {
    const original = process.env.CREW_PROBE_CACHE;
    try {
      process.env.CREW_PROBE_CACHE = 'off';
      expect(binaryIdentityCacheEnabled()).toBe(false);
      process.env.CREW_PROBE_CACHE = 'OFF ';
      expect(binaryIdentityCacheEnabled()).toBe(false);
      delete process.env.CREW_PROBE_CACHE;
      expect(binaryIdentityCacheEnabled()).toBe(true);
    } finally {
      if (original === undefined) delete process.env.CREW_PROBE_CACHE;
      else process.env.CREW_PROBE_CACHE = original;
    }
  });
});
