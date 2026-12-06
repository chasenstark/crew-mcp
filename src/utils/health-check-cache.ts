import type { HealthCheckOptions, HealthCheckResult } from '../adapters/types.js';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

import {
  BINARY_IDENTITY_CACHE_TTL_MS,
  binaryIdentityCacheEnabled,
  resolveBinaryIdentity,
} from './binary-identity.js';
import { resolveCrewHome } from './crew-home.js';

// Success TTL: probes are expensive (claude's is a real LLM round-trip) and
// availability rarely flips outside a deliberate login/logout, so successes
// cache for 5 minutes; a stale "available" self-corrects at dispatch time
// with a classified auth failure. Failures stay short so a fresh login is
// picked up quickly. Override via CREW_HEALTHCHECK_TTL_MS.
const DEFAULT_SUCCESS_TTL_MS = 5 * 60_000;
const FAILURE_TTL_MS = 5_000;
const CACHE_SCHEMA_VERSION = 1;

export function healthCheckTtlMs(): number {
  return healthCheckTtlOverrideMs() ?? DEFAULT_SUCCESS_TTL_MS;
}

/**
 * Success TTL for probes keyed on the binary's identity (`--version`
 * probes): the result is a function of the installed binary, so it can live
 * until the binary changes, capped at 24h. CREW_HEALTHCHECK_TTL_MS still
 * overrides (0 disables caching).
 */
export function binaryIdentityHealthCheckTtlMs(): number {
  return healthCheckTtlOverrideMs() ?? BINARY_IDENTITY_CACHE_TTL_MS;
}

function healthCheckTtlOverrideMs(): number | undefined {
  const raw = process.env.CREW_HEALTHCHECK_TTL_MS;
  if (raw === undefined || raw.trim() === '') return undefined;

  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return parsed;
}

interface PersistentHealthCheckCacheEntry {
  readonly result: HealthCheckResult;
  readonly expiresAt: number;
  readonly cliVersion: string;
}

interface PersistentHealthCheckCacheFile {
  readonly schemaVersion: typeof CACHE_SCHEMA_VERSION;
  readonly entries: Record<string, PersistentHealthCheckCacheEntry>;
}

export interface PersistentHealthCheckCacheOptions {
  readonly cacheKey: string;
  readonly cliVersion: string;
}

export class HealthCheckCacheMissError extends Error {
  readonly code = 'health_check.cache_miss';

  constructor(agentName?: string) {
    super(
      agentName === undefined
        ? 'No cached health state is available.'
        : `No cached health state is available for agent "${agentName}".`,
    );
    this.name = 'HealthCheckCacheMissError';
  }
}

export function isHealthCheckCacheMissError(err: unknown): boolean {
  return err instanceof HealthCheckCacheMissError
    || (
      typeof err === 'object'
      && err !== null
      && (err as { code?: unknown }).code === 'health_check.cache_miss'
    );
}

export interface HealthCheckCacheOptions {
  /**
   * Command whose resolved executable identity keys this cache. When set
   * (and `CREW_PROBE_CACHE` is not `off`), results persist across serve
   * processes under `persistKey` until the binary changes or 24h pass.
   * Only use for probes whose result is a function of the binary itself.
   */
  readonly binary?: string;
  readonly persistKey?: string;
}

export class HealthCheckCache {
  private cached?: {
    result: HealthCheckResult;
    expiresAt: number;
    cacheKey?: string;
    cliVersion?: string;
  };

  constructor(private readonly cacheOptions: HealthCheckCacheOptions = {}) {}

  async get(
    options: HealthCheckOptions | undefined,
    probe: () => Promise<HealthCheckResult>,
    explicitPersistent?: PersistentHealthCheckCacheOptions,
  ): Promise<HealthCheckResult> {
    const identityPersistent = explicitPersistent === undefined
      ? this.binaryIdentityPersistence()
      : undefined;
    const persistent = explicitPersistent ?? identityPersistent;
    const successTtlMs = identityPersistent !== undefined
      ? binaryIdentityHealthCheckTtlMs()
      : healthCheckTtlMs();
    const now = Date.now();

    if (
      !options?.refresh
      && successTtlMs > 0
      && this.cached
      && this.cached.expiresAt > now
      && (
        persistent === undefined
          ? this.cached.cacheKey === undefined
          : this.cached.cacheKey === persistent.cacheKey && this.cached.cliVersion === persistent.cliVersion
      )
    ) {
      return this.cached.result;
    }
    if (!options?.refresh && successTtlMs > 0 && persistent !== undefined) {
      const persisted = await readPersistentHealthCheck(persistent.cacheKey, now);
      if (persisted !== undefined && persisted.cliVersion === persistent.cliVersion) {
        this.cached = {
          result: persisted.result,
          expiresAt: persisted.expiresAt,
          cacheKey: persistent.cacheKey,
          cliVersion: persistent.cliVersion,
        };
        return persisted.result;
      }
    }

    if (options?.cachedOnly === true) {
      throw new HealthCheckCacheMissError();
    }

    const result = await probe();
    if (successTtlMs > 0) {
      // Failed probes, including unauthenticated CLIs, are cached briefly to
      // avoid repeated subprocesses while still recovering quickly after
      // install or login.
      const ttlMs = result.available && result.authenticated
        ? successTtlMs
        : Math.min(FAILURE_TTL_MS, successTtlMs);
      this.cached = {
        result,
        expiresAt: now + ttlMs,
        ...(persistent !== undefined
          ? { cacheKey: persistent.cacheKey, cliVersion: persistent.cliVersion }
          : {}),
      };
      if (persistent !== undefined) {
        await writePersistentHealthCheck(persistent.cacheKey, {
          result,
          expiresAt: now + ttlMs,
          cliVersion: persistent.cliVersion,
        }).catch(() => undefined);
      }
    } else {
      this.cached = undefined;
    }

    return result;
  }

  private binaryIdentityPersistence(): PersistentHealthCheckCacheOptions | undefined {
    const { binary, persistKey } = this.cacheOptions;
    if (binary === undefined || persistKey === undefined || !binaryIdentityCacheEnabled()) {
      return undefined;
    }
    const identity = resolveBinaryIdentity(binary);
    return identity === undefined ? undefined : { cacheKey: persistKey, cliVersion: identity };
  }
}

export function healthCheckCachePath(): string {
  return process.env.CREW_HEALTHCHECK_CACHE_PATH
    ?? join(resolveCrewHome(), 'healthcheck-cache.json');
}

/** Bound on persisted entries; old claude version keys used to accumulate forever. */
const MAX_PERSISTED_ENTRIES = 64;

async function readPersistentHealthCheck(
  cacheKey: string,
  now: number,
): Promise<PersistentHealthCheckCacheEntry | undefined> {
  let parsed: PersistentHealthCheckCacheFile;
  try {
    parsed = JSON.parse(await readFile(healthCheckCachePath(), 'utf-8')) as PersistentHealthCheckCacheFile;
  } catch {
    return undefined;
  }
  if (parsed.schemaVersion !== CACHE_SCHEMA_VERSION || !parsed.entries || typeof parsed.entries !== 'object') {
    return undefined;
  }
  const entry = parsed.entries[cacheKey];
  if (!entry || entry.expiresAt <= now) return undefined;
  return entry;
}

/**
 * Probes for different agents run in parallel within one serve process, and
 * each rewrites the whole shared file. Chain the read-modify-write steps so a
 * concurrent write cannot drop another agent's fresh entry.
 */
let persistentWriteChain: Promise<void> = Promise.resolve();

function writePersistentHealthCheck(
  cacheKey: string,
  entry: PersistentHealthCheckCacheEntry,
): Promise<void> {
  const run = persistentWriteChain.then(() => writePersistentHealthCheckNow(cacheKey, entry));
  persistentWriteChain = run.catch(() => undefined);
  return run;
}

async function writePersistentHealthCheckNow(
  cacheKey: string,
  entry: PersistentHealthCheckCacheEntry,
): Promise<void> {
  const path = healthCheckCachePath();
  const dir = dirname(path);
  let current: PersistentHealthCheckCacheFile = {
    schemaVersion: CACHE_SCHEMA_VERSION,
    entries: {},
  };
  try {
    const parsed = JSON.parse(await readFile(path, 'utf-8')) as PersistentHealthCheckCacheFile;
    if (parsed.schemaVersion === CACHE_SCHEMA_VERSION && parsed.entries && typeof parsed.entries === 'object') {
      current = parsed;
    }
  } catch {
    // Missing or corrupt cache files are replaced atomically below.
  }
  const now = Date.now();
  const retained = Object.entries(current.entries)
    .filter(([key, value]) => key !== cacheKey && value && value.expiresAt > now)
    .sort((a, b) => b[1].expiresAt - a[1].expiresAt)
    .slice(0, MAX_PERSISTED_ENTRIES - 1);
  const next: PersistentHealthCheckCacheFile = {
    schemaVersion: CACHE_SCHEMA_VERSION,
    entries: {
      ...Object.fromEntries(retained),
      [cacheKey]: entry,
    },
  };
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.healthcheck-cache.${process.pid}.${randomUUID()}.tmp`);
  await writeFile(tmp, JSON.stringify(next, null, 2), 'utf-8');
  await rename(tmp, path);
}
