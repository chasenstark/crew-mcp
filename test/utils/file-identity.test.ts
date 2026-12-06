import { mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  FileIdentityMemo,
  RACY_WINDOW_MS,
  statFileIdentity,
} from '../../src/utils/file-identity.js';

const fileIdentity = (path: string) => statFileIdentity(path)?.identity;

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'crew-file-identity-'));
  roots.push(root);
  return root;
}

describe('fileIdentity', () => {
  it('is undefined for a missing file and stable while the file is unchanged', () => {
    const path = join(tempRoot(), 'state.json');
    expect(fileIdentity(path)).toBeUndefined();
    writeFileSync(path, '{"a":1}');
    expect(fileIdentity(path)).toBe(fileIdentity(path));
    expect(statFileIdentity(path)?.size).toBe(7);
  });

  it('changes on an atomic rename replacement with identical size', () => {
    const root = tempRoot();
    const path = join(root, 'state.json');
    writeFileSync(path, '{"a":1}');
    const before = fileIdentity(path);
    const tmp = join(root, 'state.json.tmp');
    writeFileSync(tmp, '{"a":2}');
    renameSync(tmp, path);
    expect(fileIdentity(path)).not.toBe(before);
  });

  it('changes on an in-place rewrite and on an append', () => {
    const path = join(tempRoot(), 'events.jsonl');
    writeFileSync(path, 'one\n');
    const first = fileIdentity(path);
    writeFileSync(path, 'one\ntwo\n');
    const second = fileIdentity(path);
    expect(second).not.toBe(first);
    writeFileSync(path, 'one\ntwo\nthree\n', { flag: 'w' });
    expect(fileIdentity(path)).not.toBe(second);
  });
});

describe('racy window', () => {
  it('marks a just-written file racy and an older one stable', () => {
    const path = join(tempRoot(), 'state.json');
    writeFileSync(path, '{"status":"running"}');
    expect(statFileIdentity(path)?.racy).toBe(true);
    const old = new Date(Date.now() - 10 * RACY_WINDOW_MS);
    utimesSync(path, old, old);
    // utimes bumps ctime to now, so judge as of a later moment.
    expect(statFileIdentity(path, Date.now() + 2 * RACY_WINDOW_MS)?.racy).toBe(false);
  });
});

describe('FileIdentityMemo', () => {
  it('returns a value only for the identity it was stored under and evicts oldest first', () => {
    const memo = new FileIdentityMemo<number>(2);
    memo.set('/a', 'id-1', 1);
    expect(memo.get('/a', 'id-1')).toBe(1);
    expect(memo.get('/a', 'id-2')).toBeUndefined();
    memo.set('/b', 'id', 2);
    memo.set('/c', 'id', 3);
    expect(memo.get('/a', 'id-1')).toBeUndefined();
    expect(memo.get('/b', 'id')).toBe(2);
    expect(memo.get('/c', 'id')).toBe(3);
  });
});
