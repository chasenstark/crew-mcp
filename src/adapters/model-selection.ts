import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { atomicWrite } from '../utils/atomic-write.js';
import {
  BINARY_IDENTITY_CACHE_TTL_MS,
  binaryIdentityCacheEnabled,
  resolveBinaryIdentity,
} from '../utils/binary-identity.js';
import { resolveCrewHome } from '../utils/crew-home.js';
import type {
  AdapterModelCatalog,
  AgentAdapter,
  ModelSelectionRecord,
  ModelSelectionSupport,
} from './types.js';

export interface WireModelSelection {
  readonly source: ModelSelectionRecord['source'];
  readonly requested_model?: string;
  readonly model_argument?: string;
  readonly display_name?: string;
  readonly validation: ModelSelectionRecord['validation'];
  readonly inherited_from_turn?: number;
  readonly observed_model?: string;
}

/** Optional on legacy/test adapters means honestly unsupported. */
export function modelSelectionSupport(
  adapter: Pick<AgentAdapter, 'modelSelectionSupport'>,
): ModelSelectionSupport {
  return adapter.modelSelectionSupport ?? 'unsupported';
}

export function modelSelectionToWire(
  record: ModelSelectionRecord,
): WireModelSelection {
  return {
    source: record.source,
    ...(record.requestedModel !== undefined
      ? { requested_model: record.requestedModel }
      : {}),
    ...(record.modelArgument !== undefined
      ? { model_argument: record.modelArgument }
      : {}),
    ...(record.displayName !== undefined
      ? { display_name: record.displayName }
      : {}),
    validation: record.validation,
    ...(record.inheritedFromTurn !== undefined
      ? { inherited_from_turn: record.inheritedFromTurn }
      : {}),
    ...(record.observedModel !== undefined
      ? { observed_model: record.observedModel }
      : {}),
  };
}

export function latestModelSelection(
  prompts: readonly { readonly modelSelection?: ModelSelectionRecord }[],
): ModelSelectionRecord | undefined {
  return prompts.at(-1)?.modelSelection;
}

export interface ModelCatalogCacheOptions {
  /**
   * Command whose resolved executable identity keys a catalog persisted
   * under CREW_HOME, shared by every serve process, until the binary
   * changes or 24h pass. Provider-side catalog changes inside that window
   * are picked up by resolveModel's refresh-on-miss.
   */
  readonly binary?: string;
  readonly persistKey?: string;
}

interface PersistedCatalogEntry {
  readonly identity: string;
  readonly expiresAt: number;
  readonly catalog: AdapterModelCatalog;
}

interface PersistedCatalogFile {
  readonly schemaVersion: 1;
  readonly entries: Record<string, PersistedCatalogEntry>;
}

export function modelCatalogCachePath(): string {
  return process.env.CREW_MODEL_CATALOG_CACHE_PATH
    ?? join(resolveCrewHome(), 'model-catalog-cache.json');
}

/** Small per-adapter successful-catalog cache; refresh always bypasses it. */
export class ModelCatalogCache {
  private cached: AdapterModelCatalog | undefined;
  private cachedIdentity: string | undefined;
  private cachedExpiresAt = Number.POSITIVE_INFINITY;
  private inFlight: Promise<AdapterModelCatalog> | undefined;

  constructor(private readonly options: ModelCatalogCacheOptions = {}) {}

  async get(
    options: { readonly refresh?: boolean } | undefined,
    load: () => Promise<AdapterModelCatalog>,
  ): Promise<AdapterModelCatalog> {
    const identity = this.identity();
    const now = Date.now();
    if (
      options?.refresh !== true
      && this.cached !== undefined
      && this.cachedIdentity === identity
      && this.cachedExpiresAt > now
    ) {
      return this.cached;
    }
    if (options?.refresh !== true && identity !== undefined && this.options.persistKey) {
      const persisted = readPersistedCatalog(this.options.persistKey, identity, now);
      if (persisted !== undefined) {
        this.cached = persisted.catalog;
        this.cachedIdentity = identity;
        this.cachedExpiresAt = persisted.expiresAt;
        return persisted.catalog;
      }
    }
    if (this.inFlight !== undefined) return this.inFlight;

    const request = load().then((catalog) => {
      if (isCacheableCatalog(catalog)) {
        this.cached = catalog;
        this.cachedIdentity = identity;
        if (identity !== undefined && this.options.persistKey) {
          this.cachedExpiresAt = Date.now() + BINARY_IDENTITY_CACHE_TTL_MS;
          writePersistedCatalog(this.options.persistKey, {
            identity,
            expiresAt: this.cachedExpiresAt,
            catalog,
          });
        } else {
          this.cachedExpiresAt = Number.POSITIVE_INFINITY;
        }
      }
      return catalog;
    });
    this.inFlight = request;
    try {
      return await request;
    } finally {
      if (this.inFlight === request) this.inFlight = undefined;
    }
  }

  peek(): AdapterModelCatalog | undefined {
    return this.cached;
  }

  clear(): void {
    this.cached = undefined;
    this.cachedIdentity = undefined;
    this.cachedExpiresAt = Number.POSITIVE_INFINITY;
  }

  private identity(): string | undefined {
    const { binary, persistKey } = this.options;
    if (binary === undefined || persistKey === undefined || !binaryIdentityCacheEnabled()) {
      return undefined;
    }
    return resolveBinaryIdentity(binary);
  }
}

function readPersistedCatalogFile(): PersistedCatalogFile | undefined {
  try {
    const parsed = JSON.parse(readFileSync(modelCatalogCachePath(), 'utf-8')) as PersistedCatalogFile;
    if (parsed?.schemaVersion !== 1 || !parsed.entries || typeof parsed.entries !== 'object') {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

function readPersistedCatalog(
  key: string,
  identity: string,
  now: number,
): PersistedCatalogEntry | undefined {
  const entry = readPersistedCatalogFile()?.entries[key];
  if (
    !entry
    || entry.identity !== identity
    || typeof entry.expiresAt !== 'number'
    || entry.expiresAt <= now
    || !entry.catalog
    || !Array.isArray(entry.catalog.models)
  ) return undefined;
  return entry;
}

function writePersistedCatalog(key: string, entry: PersistedCatalogEntry): void {
  try {
    const now = Date.now();
    const current = readPersistedCatalogFile()?.entries ?? {};
    const retained = Object.fromEntries(
      Object.entries(current).filter(([k, v]) => k !== key && v && v.expiresAt > now),
    );
    const next: PersistedCatalogFile = {
      schemaVersion: 1,
      entries: { ...retained, [key]: entry },
    };
    atomicWrite(modelCatalogCachePath(), `${JSON.stringify(next)}\n`, { fsync: false });
  } catch {
    // Persistence is an optimization; the in-process cache still holds.
  }
}

function isCacheableCatalog(catalog: AdapterModelCatalog): boolean {
  if (catalog.support === 'unsupported' || catalog.authoritative) return true;
  // Claude's successful documented-alias catalog is deliberately
  // non-authoritative because account entitlement remains provider-owned.
  // Cache that stable result, but never pin a degraded partial catalog with a
  // discovery warning (for example missing fable after a transient --help
  // failure, or only the configured OpenAI-compatible default after /models
  // was unavailable).
  return catalog.models.length > 0 && (catalog.warnings?.length ?? 0) === 0;
}

export function findCatalogModel(
  catalog: AdapterModelCatalog,
  requested: string,
) {
  return catalog.models.find((descriptor) =>
    descriptor.model === requested || descriptor.aliases?.includes(requested));
}
