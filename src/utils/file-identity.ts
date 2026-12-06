import { statSync } from 'node:fs';

/**
 * A file modified this recently is not memoized. Some filesystems stamp
 * mtime/ctime at coarse (tick) granularity and reuse inode numbers, so a
 * same-size rewrite inside one tick could keep an identical identity. Once a
 * file is older than this window, any later write gets a visibly newer
 * timestamp. Same idea as Git's racy-index handling.
 */
export const RACY_WINDOW_MS = 2_000;

export interface FileIdentityStat {
  readonly identity: string;
  readonly size: number;
  /** True when the file changed within RACY_WINDOW_MS; do not memoize it. */
  readonly racy: boolean;
}

/**
 * Cheap content-change key for a file: inode, size, and nanosecond mtime and
 * ctime. Atomic rename writes produce a new inode and in-place appends change
 * size and mtime, so an unchanged key on a non-racy file means the bytes a
 * previous read parsed are still the bytes on disk. Returns undefined when
 * the file is absent.
 *
 * Callers must take the key BEFORE reading the file. A write that races the
 * read then stores newer bytes under an older key, which only causes one
 * extra re-read on the next call.
 */
export function statFileIdentity(path: string, nowMs = Date.now()): FileIdentityStat | undefined {
  const stats = statSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stats) return undefined;
  const changedMs = Number((stats.mtimeNs > stats.ctimeNs ? stats.mtimeNs : stats.ctimeNs) / 1_000_000n);
  return {
    identity: `${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`,
    size: Number(stats.size),
    racy: nowMs - changedMs < RACY_WINDOW_MS,
  };
}

/** Small insertion-ordered memo keyed by path and validated by file identity. */
export class FileIdentityMemo<T> {
  private readonly entries = new Map<string, { readonly identity: string; readonly value: T }>();

  constructor(private readonly maxEntries = 1_024) {}

  get(path: string, identity: string): T | undefined {
    const entry = this.entries.get(path);
    return entry !== undefined && entry.identity === identity ? entry.value : undefined;
  }

  set(path: string, identity: string, value: T): void {
    this.entries.delete(path);
    this.entries.set(path, { identity, value });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  delete(path: string): void {
    this.entries.delete(path);
  }

  clear(): void {
    this.entries.clear();
  }
}
