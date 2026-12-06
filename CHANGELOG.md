# Changelog

These entries describe repository versions. Registry publication is a separate
step; check npm dist-tags for the version available through `latest`.

## 0.29.1 — 2026-12-05

- Cut the fixed cost of every captain tool call from ~75–100 ms to ~3–4 ms on a
  machine with real PR-watch history. Per-call diagnostics now reuse verified
  PR-watch and run-state reads until the underlying files change, and skip
  remedy surfaces that cannot be claimed instead of locking each watch.
- Share provider `--version` health and model catalogs across serve processes,
  keyed on the installed binary, for up to 24 hours. `list_agents` and
  `list_models` no longer start the provider CLIs on almost every call.
  `CREW_PROBE_CACHE=off` restores per-process caching.
- Resolve `sonnet`, `opus` and `haiku` without running `claude --help`.
- Bound the OpenAI-compatible health probe at 5 seconds.
- Store the health cache under `CREW_HOME` and prune expired entries.

## 0.28.0 — 2026-11-04

- Supply bounded automatic diffs to OpenAI-compatible read-only reviewers,
  including committed changes when reviewing an existing Crew run.
- Refresh diff contents on continuation while retaining the run's starting
  commit. Give explicit files priority within the shared context budget.
- Report missing baselines, scan limits and omitted patches. Require remote
  opt-in before context reads and prevent Git filters from executing during
  automatic collection.

## 0.27.0 — 2026-11-04

- Attach explicit `context_files` to OpenAI-compatible dispatches, continuations,
  and panel reviewers, with bounded reads and visible omissions.
- Expose file-attachment support in agent inventory. Require remote-endpoint
  opt-in before reading selected files and reject attachment-request redirects.
- Keep source data separate from task instructions and omit provider error
  bodies that could echo attached contents.

## 0.26.2 — 2026-11-03

- Include startup Git worktree pruning in background-cleanup draining, so
  temporary repositories remain available until pruning finishes.
- Await panel fixture cleanup before ending tests.

## 0.26.1 — 2026-11-03

- Find active native reviewers with Codex's public parent-scoped thread lookup,
  retaining strict identity checks and native collection when unsupported.
- Wait for dispatches and terminal writes before removing server test fixtures.

## 0.26.0 — 2026-11-03

- Expose repository-context capabilities in agent inventory: workspace access,
  supplied text only, or unknown.
- Warn when dispatching or continuing supplied-text workers, including panel
  reviewers, so a worktree binding is not mistaken for access to its contents.
- Preserve supplied-text execution and prompts; automatic file/diff injection
  remains unimplemented.

## 0.25.0 — 2026-11-02

- Accept canonical Codex task names when registering native reviewer wake
  claims, resolving them through bounded public parent/repository metadata.
- Keep reviewer collection on the native wait path when identity cannot be
  verified; use the returned UUID for successful registration lifecycles.

## 0.24.0 — 2026-09-02

- Record bounded per-poll diagnostics for PR watches, including polling mode,
  API cost, changed PRs, timing, and incomplete-evidence reasons.
- Add `crew-pr-watch polls` and expose recent diagnostics in watch status.
- Add Linux and macOS CI on Node 20 and 22 for tests, type checking, builds,
  and a packed-package install/verify smoke using temporary host configuration.
  Published 2026-11-02.

## 0.23.0 — 2026-09-02

- Detect review-bot comment edits and review-thread resolution changes during
  delta polling, including edits that do not change the PR's update timestamp.
- Add configurable bot detection and ignore rules, and supersede older pending
  events when a comment is edited.
- Correct backward-pagination completeness checks and allow acknowledged bot
  comments to stop blocking terminal-green evaluation.
- Existing watches with a changed policy must be cancelled and started again.

## 0.22.0 — 2026-09-02

- Reduce API cost for large PR stacks with lightweight probes, cached detail
  observations, changed-PR refreshes, and periodic full refreshes.
- Require a fresh complete observation before declaring terminal green.
- Account for forced refresh costs and fall back to actual poll costs when
  observation-cache persistence fails.

## 0.21.0 — 2026-09-02

- Provision write-run worktree dependencies at dispatch through `provision_deps`
  and the per-machine `deps.provision` setting.
- In automatic mode, clone compatible `node_modules` with copy-on-write support;
  dependency installation requires an explicit policy choice.
- Report provisioning outcomes, skipped install scripts, and dependency drift
  on continuation in run state and captain-facing warnings.
