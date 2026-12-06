import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  HealthCheckCache,
  HealthCheckCacheMissError,
} from '../../src/utils/health-check-cache.js';
import type { HealthCheckResult } from '../../src/adapters/types.js';

describe('HealthCheckCache', () => {
  let tempDir: string;
  let originalCachePath: string | undefined;
  let originalTtl: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'crew-health-cache-'));
    originalCachePath = process.env.CREW_HEALTHCHECK_CACHE_PATH;
    originalTtl = process.env.CREW_HEALTHCHECK_TTL_MS;
    process.env.CREW_HEALTHCHECK_CACHE_PATH = join(tempDir, 'healthcheck-cache.json');
    process.env.CREW_HEALTHCHECK_TTL_MS = '60000';
  });

  afterEach(() => {
    if (originalCachePath === undefined) {
      delete process.env.CREW_HEALTHCHECK_CACHE_PATH;
    } else {
      process.env.CREW_HEALTHCHECK_CACHE_PATH = originalCachePath;
    }
    if (originalTtl === undefined) {
      delete process.env.CREW_HEALTHCHECK_TTL_MS;
    } else {
      process.env.CREW_HEALTHCHECK_TTL_MS = originalTtl;
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('persists a keyed health check result across cache instances', async () => {
    const result: HealthCheckResult = {
      available: true,
      authenticated: true,
      version: 'claude 1.0.12',
    };
    const firstProbe = vi.fn(async () => result);
    const secondProbe = vi.fn(async () => {
      throw new Error('should not probe when persisted cache is valid');
    });

    await new HealthCheckCache().get(undefined, firstProbe, {
      cacheKey: 'claude-code:claude 1.0.12',
      cliVersion: 'claude 1.0.12',
    });
    const cached = await new HealthCheckCache().get(undefined, secondProbe, {
      cacheKey: 'claude-code:claude 1.0.12',
      cliVersion: 'claude 1.0.12',
    });

    expect(cached).toEqual(result);
    expect(firstProbe).toHaveBeenCalledOnce();
    expect(secondProbe).not.toHaveBeenCalled();
  });

  it('cachedOnly returns warm state and never probes on a cold cache', async () => {
    const cache = new HealthCheckCache();
    const result: HealthCheckResult = { available: false, authenticated: false, error: 'offline' };
    const warmProbe = vi.fn(async () => result);
    await cache.get(undefined, warmProbe);

    const forbiddenProbe = vi.fn(async () => {
      throw new Error('must not probe');
    });
    await expect(cache.get({ cachedOnly: true }, forbiddenProbe)).resolves.toEqual(result);
    expect(forbiddenProbe).not.toHaveBeenCalled();

    const coldProbe = vi.fn(async () => result);
    await expect(
      new HealthCheckCache().get({ cachedOnly: true }, coldProbe),
    ).rejects.toBeInstanceOf(HealthCheckCacheMissError);
    expect(coldProbe).not.toHaveBeenCalled();
  });

  describe('binary-identity keying', () => {
    let binDir: string;
    let originalPath: string | undefined;
    let originalProbeCache: string | undefined;

    beforeEach(() => {
      binDir = join(tempDir, 'bin');
      mkdirSync(binDir);
      originalPath = process.env.PATH;
      originalProbeCache = process.env.CREW_PROBE_CACHE;
      process.env.PATH = binDir;
      process.env.CREW_PROBE_CACHE = 'on';
      delete process.env.CREW_HEALTHCHECK_TTL_MS;
      writeExecutable(join(binDir, 'fake-cli'), '#!/bin/sh\necho 1.0.0\n');
    });

    afterEach(() => {
      process.env.PATH = originalPath;
      if (originalProbeCache === undefined) delete process.env.CREW_PROBE_CACHE;
      else process.env.CREW_PROBE_CACHE = originalProbeCache;
    });

    const ok: HealthCheckResult = { available: true, authenticated: true, version: '1.0.0' };

    it('shares a version probe across processes until the binary changes', async () => {
      const options = { binary: 'fake-cli', persistKey: 'fake:version' };
      const firstProbe = vi.fn(async () => ok);
      await new HealthCheckCache(options).get(undefined, firstProbe);

      const secondProbe = vi.fn(async () => ok);
      await expect(new HealthCheckCache(options).get(undefined, secondProbe)).resolves.toEqual(ok);
      expect(secondProbe).not.toHaveBeenCalled();

      writeExecutable(join(binDir, 'fake-cli'), '#!/bin/sh\necho 2.0.0 upgraded build\n');
      const upgraded: HealthCheckResult = { ...ok, version: '2.0.0' };
      const thirdProbe = vi.fn(async () => upgraded);
      await expect(new HealthCheckCache(options).get(undefined, thirdProbe)).resolves.toEqual(upgraded);
      expect(thirdProbe).toHaveBeenCalledOnce();
    });

    it('keeps every entry when several agents probe in parallel', async () => {
      const keys = ['a:version', 'b:version', 'c:version', 'd:version'];
      await Promise.all(keys.map((persistKey) =>
        new HealthCheckCache({ binary: 'fake-cli', persistKey }).get(undefined, async () => ok)));
      const file = JSON.parse(readFileSync(process.env.CREW_HEALTHCHECK_CACHE_PATH!, 'utf-8'));
      expect(Object.keys(file.entries).sort()).toEqual(keys);
    });

    it('uses a 24h success TTL for identity-keyed entries', async () => {
      const options = { binary: 'fake-cli', persistKey: 'fake:version' };
      const before = Date.now();
      await new HealthCheckCache(options).get(undefined, async () => ok);
      const file = JSON.parse(readFileSync(process.env.CREW_HEALTHCHECK_CACHE_PATH!, 'utf-8'));
      expect(file.entries['fake:version'].expiresAt).toBeGreaterThanOrEqual(before + 23 * 60 * 60 * 1000);
    });

    it('falls back to per-process caching when disabled or the binary is missing', async () => {
      process.env.CREW_PROBE_CACHE = 'off';
      await new HealthCheckCache({ binary: 'fake-cli', persistKey: 'fake:version' })
        .get(undefined, async () => ok);
      process.env.CREW_PROBE_CACHE = 'on';
      await new HealthCheckCache({ binary: 'absent-cli', persistKey: 'absent:version' })
        .get(undefined, async () => ok);
      expect(existsSync(process.env.CREW_HEALTHCHECK_CACHE_PATH!)).toBe(false);
    });

    it('refresh bypasses the persisted identity entry', async () => {
      const options = { binary: 'fake-cli', persistKey: 'fake:version' };
      await new HealthCheckCache(options).get(undefined, async () => ok);
      const probe = vi.fn(async () => ok);
      await new HealthCheckCache(options).get({ refresh: true }, probe);
      expect(probe).toHaveBeenCalledOnce();
    });
  });

  it('prunes expired entries when persisting', async () => {
    writeFileSync(process.env.CREW_HEALTHCHECK_CACHE_PATH!, JSON.stringify({
      schemaVersion: 1,
      entries: {
        'claude-code:old': { result: { available: true, authenticated: true }, expiresAt: 1, cliVersion: 'old' },
      },
    }));
    await new HealthCheckCache().get(undefined, async () => ({ available: true, authenticated: true }), {
      cacheKey: 'claude-code:new',
      cliVersion: 'new',
    });
    const file = JSON.parse(readFileSync(process.env.CREW_HEALTHCHECK_CACHE_PATH!, 'utf-8'));
    expect(Object.keys(file.entries)).toEqual(['claude-code:new']);
  });

  it('defaults the persisted cache under CREW_HOME', async () => {
    const { healthCheckCachePath } = await import('../../src/utils/health-check-cache.js');
    const originalHome = process.env.CREW_HOME;
    delete process.env.CREW_HEALTHCHECK_CACHE_PATH;
    process.env.CREW_HOME = join(tempDir, 'crew-home');
    try {
      expect(healthCheckCachePath()).toBe(join(tempDir, 'crew-home', 'healthcheck-cache.json'));
    } finally {
      if (originalHome === undefined) delete process.env.CREW_HOME;
      else process.env.CREW_HOME = originalHome;
    }
  });
});

function writeExecutable(path: string, body: string): void {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}
