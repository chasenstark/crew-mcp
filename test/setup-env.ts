import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Vitest setup file — runs once per test worker before any test code.
 *
 * Forces `CREW_OS_NOTIFICATIONS=off` for the entire test process so a
 * test that exercises the orchestrator's terminal-status path can't
 * accidentally fire a real macOS / Windows / Linux toast on the
 * developer's machine. Unconditional assignment, not `??=`: a
 * developer running `CREW_OS_NOTIFICATIONS=on npm test` should not be
 * able to defeat the safety default. Individual tests that need to
 * exercise the enabled branch clear the env var themselves and
 * restore it (the notifications test already does this).
 */
process.env.CREW_OS_NOTIFICATIONS = 'off';

/**
 * Binary-identity probe caches (provider `--version` health and model
 * catalogs) persist across processes in production. Tests mock the CLIs, so
 * a persisted entry from one test (or from the developer's real installs)
 * would silently satisfy another test's probe. Off for the whole suite;
 * tests that cover the persistence enable it explicitly.
 */
process.env.CREW_PROBE_CACHE = 'off';

/**
 * Keep persisted probe caches (claude's per-version health entry, and any
 * test that re-enables the probe cache) out of the developer's real `~/.crew`
 * when a test leaves CREW_HOME unset.
 */
const probeCacheDir = mkdtempSync(join(tmpdir(), 'crew-test-probecache-'));
process.env.CREW_HEALTHCHECK_CACHE_PATH ??= join(probeCacheDir, 'healthcheck-cache.json');
process.env.CREW_MODEL_CATALOG_CACHE_PATH ??= join(probeCacheDir, 'model-catalog-cache.json');
