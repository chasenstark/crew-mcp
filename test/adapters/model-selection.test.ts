import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ModelCatalogCache } from '../../src/adapters/model-selection.js';
import type { AdapterModelCatalog } from '../../src/adapters/types.js';

function catalog(overrides: Partial<AdapterModelCatalog> = {}): AdapterModelCatalog {
  return {
    support: 'catalog',
    source: 'provider-api',
    authoritative: true,
    models: [{ model: 'model-a', displayName: 'Model A' }],
    checkedAt: '2026-08-20T00:00:00.000Z',
    ...overrides,
  };
}

describe('ModelCatalogCache', () => {
  it('does not cache a degraded partial catalog', async () => {
    const cache = new ModelCatalogCache();
    const load = vi.fn()
      .mockResolvedValueOnce(catalog({
        authoritative: false,
        models: [{ model: 'configured-default', displayName: 'Configured default' }],
        warnings: ['provider temporarily unavailable'],
      }))
      .mockResolvedValueOnce(catalog());

    const degraded = await cache.get(undefined, load);
    const recovered = await cache.get(undefined, load);

    expect(degraded.warnings).toEqual(['provider temporarily unavailable']);
    expect(recovered.authoritative).toBe(true);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent cold loads and caches the successful result', async () => {
    const cache = new ModelCatalogCache();
    let resolveLoad!: (value: AdapterModelCatalog) => void;
    const load = vi.fn(() => new Promise<AdapterModelCatalog>((resolve) => {
      resolveLoad = resolve;
    }));

    const first = cache.get(undefined, load);
    const second = cache.get(undefined, load);
    expect(load).toHaveBeenCalledOnce();

    const loaded = catalog();
    resolveLoad(loaded);
    await expect(Promise.all([first, second])).resolves.toEqual([loaded, loaded]);
    await expect(cache.get(undefined, load)).resolves.toBe(loaded);
    expect(load).toHaveBeenCalledOnce();
  });
});

describe('ModelCatalogCache persistence', () => {
  let root: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'crew-model-catalog-'));
    const binDir = join(root, 'bin');
    mkdirSync(binDir);
    for (const key of ['PATH', 'CREW_PROBE_CACHE', 'CREW_MODEL_CATALOG_CACHE_PATH']) {
      saved[key] = process.env[key];
    }
    process.env.PATH = binDir;
    process.env.CREW_PROBE_CACHE = 'on';
    process.env.CREW_MODEL_CATALOG_CACHE_PATH = join(root, 'model-catalog-cache.json');
    writeFileSync(join(binDir, 'fake-cli'), '#!/bin/sh\n');
    chmodSync(join(binDir, 'fake-cli'), 0o755);
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  const options = { binary: 'fake-cli', persistKey: 'fake' };

  it('shares a cacheable catalog across instances until the binary changes', async () => {
    const loaded = catalog();
    await new ModelCatalogCache(options).get(undefined, async () => loaded);

    const second = vi.fn(async () => catalog({ models: [] }));
    await expect(new ModelCatalogCache(options).get(undefined, second)).resolves.toEqual(loaded);
    expect(second).not.toHaveBeenCalled();

    writeFileSync(join(root, 'bin', 'fake-cli'), '#!/bin/sh\n# upgraded\n');
    const upgraded = catalog({ models: [{ model: 'model-b', displayName: 'Model B' }] });
    const third = vi.fn(async () => upgraded);
    await expect(new ModelCatalogCache(options).get(undefined, third)).resolves.toEqual(upgraded);
    expect(third).toHaveBeenCalledOnce();
  });

  it('never persists a degraded catalog and refresh always reloads', async () => {
    await new ModelCatalogCache(options).get(undefined, async () => catalog({
      authoritative: false,
      models: [],
      warnings: ['discovery failed'],
    }));
    const load = vi.fn(async () => catalog());
    await new ModelCatalogCache(options).get(undefined, load);
    expect(load).toHaveBeenCalledOnce();

    const refreshed = vi.fn(async () => catalog());
    await new ModelCatalogCache(options).get({ refresh: true }, refreshed);
    expect(refreshed).toHaveBeenCalledOnce();
  });

  it('does not persist when CREW_PROBE_CACHE=off', async () => {
    process.env.CREW_PROBE_CACHE = 'off';
    await new ModelCatalogCache(options).get(undefined, async () => catalog());
    const load = vi.fn(async () => catalog());
    await new ModelCatalogCache(options).get(undefined, load);
    expect(load).toHaveBeenCalledOnce();
  });
});
