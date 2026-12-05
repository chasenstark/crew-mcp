import type { z } from 'zod';

export interface CaptainCapabilities {
  supportsStructuredDecisions: boolean;
  supportsPauseForUserInput: boolean;
}

export type ModelSelectionSupport =
  | 'catalog'
  | 'catalog-and-provider-id'
  | 'provider-validated'
  | 'unsupported';

/** Provider-native worker-goal capability. Codex stays unsupported until its
 * exec lifecycle can autonomously continue and emit a stable terminal event. */
export type GoalSupport = 'claude-native' | 'unsupported';

export type GoalOutcome =
  | 'not_requested'
  | 'unsupported'
  | 'achieved'
  | 'impossible'
  | 'turn_capped'
  | 'watchdog_timeout'
  | 'cancelled'
  | 'provider_error'
  | 'evaluator_error';

/** A deliberately mechanical, explicitly repeat-safe validation request. */
export interface GoalRequest {
  readonly validationCommand: string;
  readonly repeatSafe: true;
  /** Aggregate native-turn budget for this run, not a per-resume allowance. */
  readonly maxTurns: number;
  /** Aggregate wall-clock budget for this run, below Crew's watchdog. */
  readonly maxWallClockMs: number;
}

export type GoalContinuationPolicy = 'inherit' | 'clear' | 'replace';
export type GoalTaskAction = 'start' | GoalContinuationPolicy;

export interface GoalTaskConstraint {
  readonly request?: GoalRequest;
  readonly action: GoalTaskAction;
  /** Remaining aggregate allowance after prior continuation turns. */
  readonly maxTurns: number;
  readonly maxWallClockMs: number;
}

export interface GoalExecutionResult {
  readonly outcome: GoalOutcome;
  /** True only when the outcome came from provider output or Crew's watchdog. */
  readonly authoritative: boolean;
  readonly reason?: string;
  readonly turnsUsed: number;
  readonly wallClockMsUsed: number;
}

export interface ModelDescriptor {
  /** Exact string a caller passes as `model`. */
  readonly model: string;
  readonly displayName: string;
  /** Provider-native identifier when `model` must instead be a label. */
  readonly providerId?: string;
  readonly aliases?: readonly string[];
  readonly isDefault?: boolean;
}

export interface AdapterModelCatalog {
  readonly support: ModelSelectionSupport;
  readonly source:
    | 'provider-cli'
    | 'provider-api'
    | 'documented-aliases'
    | 'configured';
  readonly authoritative: boolean;
  readonly models: readonly ModelDescriptor[];
  readonly checkedAt: string;
  readonly warnings?: readonly string[];
}

export type AdapterModelResolution =
  | {
      readonly ok: true;
      readonly argument: string;
      readonly displayName?: string;
      readonly validation: 'catalog' | 'syntax' | 'configured';
    }
  | {
      readonly ok: false;
      readonly code:
        | 'model_selection.unsupported'
        | 'model_selection.unknown'
        | 'model_selection.discovery_unavailable';
      readonly message: string;
    };

export interface ModelSelectionRecord {
  readonly source: 'per_call' | 'agent_default' | 'inherited' | 'cli_default';
  readonly requestedModel?: string;
  /** Exact value Crew passed to the provider. */
  readonly modelArgument?: string;
  readonly displayName?: string;
  readonly validation: 'catalog' | 'syntax' | 'configured' | 'cli_default';
  readonly inheritedFromTurn?: number;
  /** Populated only from provider output, never inferred from the argument. */
  readonly observedModel?: string;
}

export interface AgentAdapter {
  readonly name: string;
  /**
   * Alternative ids that resolve to this adapter via the registry. The
   * captain may use any alias as `agent_id` in `mcp__crew__run_agent` /
   * `continue_run` calls and the registry will resolve to this adapter.
   * `list_agents` surfaces the alias array so the captain knows the
   * shorthand exists. Aliases must NOT collide with any other adapter's
   * name or alias (registry construction throws on collision).
   */
  readonly aliases?: readonly string[];
  /**
   * Soft routing hints surfaced via `list_agents`. NOT enforced anywhere
   * — the captain reads them as nudges ("good for code review", "fast
   * iteration") when picking between adapters. Free-form strings; users
   * override per-machine via `~/.crew/agents.json`, so adapter defaults
   * are seeds, not contracts.
   *
   * Replaced the v1 `capabilities` enum (`implement|review|refactor|...`)
   * which every adapter declared identically and no code consumed.
   */
  readonly strengths: AgentStrength[];
  /**
   * Primary captain-facing routing hint surfaced via `list_agents`.
   * `useWhen` is prose, not a filter: captains should prefer it over
   * strengths when deciding which agent to dispatch, then use strengths
   * as secondary tags. Users override per-machine via `~/.crew/agents.json`.
   */
  readonly useWhen?: string;
  /**
   * Default reasoning effort for dispatches to this adapter. Omitted when
   * the underlying CLI has no reasoning-effort knob
   * (openai-compatible/generic by definition). Surfaced via `list_agents`
   * so the captain can see the per-machine default; users override via
   * `~/.crew/agents.json`. The captain may also pass a per-call `effort`
   * to `run_agent` / `continue_run`, which wins over both.
   */
  readonly defaultEffort?: EffortLevel;
  /**
   * Canonical effort levels this adapter's CLI actually accepts. The
   * captain always passes one of the five canonical levels
   * (`low|medium|high|xhigh|max`); `resolveEffectiveEffort` clamps that
   * value into this set before it reaches `execute()` so the captain
   * never has to memorize per-CLI vocabulary (e.g., codex 0.130 rejects
   * `max` with an `unknown variant` error).
   *
   * Clamp rule: walk DOWN the canonical order from the requested level
   * and return the first supported level. Falling back upward only
   * happens when no supported level is `≤ requested`, which is a
   * theoretical case we don't expect to hit today.
   *
   * Omit when the adapter has no native effort knob (claude-code,
   * generic, openai-compatible) — those ignore the value
   * regardless, so the clamp would be wasted work.
   */
  readonly supportedEfforts?: readonly EffortLevel[];
  readonly supportsJsonSchema: boolean;
  /**
   * True only when this adapter's execution environment can enforce a
   * read-only FILESYSTEM sandbox itself (e.g. codex `--sandbox read-only`,
   * kernel-enforced). False means `read_only` is not OS-sandboxed: it relies
   * on the dispatch layer's dirty-tree probe plus a prompt contract
   * (claude-code, generic, openai-compatible) — so the dirty-tree probe
   * stays on and the dispatch surfaces an advisory describing the actual
   * posture.
   */
  readonly enforcesReadOnly?: boolean;
  /**
   * True when this adapter must refuse a read-only dispatch outright rather
   * than run it. Set by adapters whose read-only contract cannot be enforced
   * by any means (no OS sandbox like `enforcesReadOnly`, no tool-level
   * denial) — running them read-only would be fail-open. The dispatch PLAN layer (`planRunAgent` / `continue_run`)
   * short-circuits to an error before allocating or running anything, and the
   * generic read-only advisory is NOT emitted (the run never starts). agy is
   * the first such adapter; review/triage routes to codex/claude instead.
   */
  readonly rejectsReadOnly?: boolean;
  /**
   * HOW this adapter is placed for a review dispatch — orthogonal to
   * whether read-only is actually ENFORCED (that truth stays in
   * `enforcesReadOnly`; claude-code is `read-only-dispatch` yet
   * enforces nothing at the FS level).
   *
   *   - `read-only-dispatch` (default when omitted): reviews run in
   *     place via `run_mode:'read_only'` — no owned worktree.
   *   - `ephemeral-worktree`: reviews run via
   *     `run_mode:'ephemeral_review'` — write-capable inside a
   *     crew-allocated disposable worktree whose changes are never
   *     merged (agy: absolute-path writes make honest read-only
   *     impossible, so containment-by-disposal replaces denial).
   *   - `unsupported`: this adapter cannot be dispatched as a reviewer
   *     at all.
   *
   * Resolve via `resolveReviewDispatchMode`, never by reading the field
   * with your own default. Must be computed identically for the lazy
   * registry proxy and the loaded instance (proxy/instance parity).
   */
  readonly reviewDispatchMode?: ReviewDispatchMode;
  /**
   * True when a WRITE dispatch for this adapter must run inside its own
   * crew-allocated run worktree, so the planner refuses a caller-supplied
   * `working_directory` override in write mode. Set by adapters that can be
   * steered to write outside their working directory by an untrusted prompt
   * (agy: absolute paths escape `--add-dir`), where the worktree boundary is
   * the only containment. No effect on read-only dispatches (those are handled
   * by `rejectsReadOnly` / the dirty-tree probe).
   */
  readonly requiresCrewWorktree?: boolean;
  /**
   * True when this adapter targets a genuinely-local, unmetered backend
   * (no cloud usage quota). Drives list_agents `local_unmetered` synthesis.
   * Conservative: a metered cloud adapter MUST be falsy. generic => true;
   * openai-compatible => true only for a loopback apiBase; cloud builtins => undefined.
   */
  readonly unmetered?: boolean;
  /**
   * True when `TaskResult.filesModified` is authoritative for this adapter,
   * so the dispatch layer can skip its post-run git status fallback. A
   * reliable adapter returning `[]` means "no files changed", not "unknown".
   *
   * This is about the adapter's observed terminal-result channel. For CLIs
   * that only report in-band tool-use file changes, out-of-band shell edits
   * may still be invisible and should keep the flag false unless the adapter
   * has another complete source of truth.
   */
  readonly filesModifiedReliable?: boolean;
  /**
   * True when the adapter emits useful stdout progress during long-running
   * dispatches. The dispatcher uses this to choose idle-stall protection.
   * Buffering adapters look idle until completion and must use an absolute cap
   * instead. Must be static enough for lazy registry proxy/loaded parity.
   */
  readonly streamsIncrementally?: boolean;
  /**
   * True when `execute()` consumes `constraints.resumeSessionId` and is
   * expected to return a provider session id for every requested resume turn.
   */
  readonly supportsResume?: boolean;
  /** Static capability surfaced through list_agents; lazy proxies must match. */
  readonly goalSupport?: GoalSupport;
  /** Static capability surfaced cheaply through `list_agents`. */
  readonly modelSelectionSupport?: ModelSelectionSupport;
  /** Repository access capability; lazy metadata must match the loaded adapter. */
  readonly repoContextMode?: RepoContextMode;
  /** Consumes bounded repository text assembled by Crew; lazy metadata must match. */
  readonly acceptsRepoContext?: boolean;
  readonly captainCapabilities?: CaptainCapabilities;
  execute(task: Task): Promise<TaskResult>;
  getCliVersionTag?(): Promise<string | undefined>;
  listModels?(options?: { refresh?: boolean }): Promise<AdapterModelCatalog>;
  resolveModel?(
    requested: string,
    options?: { refreshOnMiss?: boolean },
  ): Promise<AdapterModelResolution>;
  healthCheck(options?: HealthCheckOptions): Promise<HealthCheckResult>;
}

/**
 * How an adapter is placed when dispatched as a reviewer. See the
 * `AgentAdapter.reviewDispatchMode` doc for the semantics of each value.
 */
export type ReviewDispatchMode = 'read-only-dispatch' | 'ephemeral-worktree' | 'unsupported';

/**
 * `workspace` means the adapter can access its working directory, not that it
 * inspected any particular file. Undeclared/external-command capabilities are
 * `unknown`; only `supplied-text` proves the worker cannot inspect the checkout.
 */
export type RepoContextMode = 'workspace' | 'supplied-text' | 'unknown';

/** Internal review baseline. Host HEAD refreshes; an owned run's base stays fixed. */
export type RepositoryReviewSource =
  | { readonly kind: 'head' }
  | { readonly kind: 'run'; readonly sourceRunId: string; readonly baseCommit: string }
  | { readonly kind: 'unavailable'; readonly reason: string };

/** The immediate prior turn, captured before continuation resets its run status. */
export type PreviousResponseSource =
  | {
      readonly kind: 'response';
      readonly runId: string;
      readonly turn: number;
      readonly status: 'success' | 'partial';
      readonly text: string;
    }
  | {
      readonly kind: 'unavailable';
      readonly reason: 'previous_turn_failed' | 'previous_turn_cancelled'
        | 'previous_response_missing' | 'invalid_previous_response';
    };

export type PreviousResponseContext =
  | {
      readonly kind: 'response';
      readonly runId: string;
      readonly turn: number;
      readonly status: 'success' | 'partial';
      readonly text: string;
      /** Whether the entire persisted response fits; partial status is separate. */
      readonly complete: boolean;
    }
  | { readonly kind: 'omitted'; readonly reason: string };

/** Per-call, bounded evidence assembled by Crew; never provider instructions. */
export interface RepositoryFileContext {
  readonly files: readonly { readonly path: string; readonly content: string }[];
  readonly omissions: readonly { readonly path: string; readonly reason: string }[];
  readonly previousResponse?: PreviousResponseContext;
  readonly diff?: {
    readonly baseCommit?: string;
    readonly source: 'host-head' | 'run-branch-point' | 'unavailable';
    readonly files: readonly {
      readonly path: string;
      readonly status: 'added' | 'modified' | 'deleted' | 'mode_changed';
      readonly patch: string;
    }[];
    readonly omissions: readonly { readonly path: string; readonly reason: string }[];
    readonly complete: boolean;
  };
}

export function resolveRepoContextMode(
  adapter: Pick<AgentAdapter, 'repoContextMode'>,
): RepoContextMode {
  return adapter.repoContextMode ?? 'unknown';
}

/**
 * Canonical accessor for an adapter's review placement. An adapter that
 * doesn't declare `reviewDispatchMode` defaults to `read-only-dispatch`
 * (in-place review) — ONLY an explicit `ephemeral-worktree` opts into the
 * disposable-worktree route.
 */
export function resolveReviewDispatchMode(
  adapter: Pick<AgentAdapter, 'reviewDispatchMode'>,
): ReviewDispatchMode {
  return adapter.reviewDispatchMode ?? 'read-only-dispatch';
}

/**
 * Soft strength tag surfaced via `list_agents` to nudge the captain's
 * adapter pick. Free-form lowercase string; convention is kebab-case
 * descriptors of *what the adapter is good at* (e.g., `"code-review"`,
 * `"long-context"`, `"fast-iteration"`) rather than verbs the adapter
 * supports — every modern coding agent can implement, review, refactor,
 * etc., so verb-tags carried no signal.
 *
 * No enum; any string is valid at runtime. The curated vocabulary in
 * `src/adapters/strengths.ts` is only the default picker/suggestion set.
 * Users tune per-machine via `~/.crew/agents.json`.
 */
export type AgentStrength = string;

/**
 * Adapter-agnostic reasoning-depth knob threaded through `Task.constraints`
 * and translated by adapters with a native concept: codex
 * (`-c model_reasoning_effort=…`), claude-code (`--effort`), and agy
 * (`--effort`). Adapters with no native knob (generic, openai-compatible)
 * ignore the value (and log a debug breadcrumb so the captain's pick isn't
 * silently swallowed).
 *
 * Canonical five-level scale used everywhere captain-facing. Adapters
 * whose CLI accepts only a subset declare `supportedEfforts` and the
 * dispatch layer clamps automatically — captain never has to think about
 * which CLI accepts which slice. Today codex (0.130) accepts
 * `low|medium|high|xhigh` (`max` clamps to `xhigh`), agy accepts
 * `low|medium|high` (`xhigh`/`max` clamp to `high`), and claude-code
 * accepts the full scale.
 */
export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/**
 * Canonical ascending order for `EffortLevel`. Used by
 * `clampEffortToSupported` to translate an arbitrary canonical level into
 * an adapter's supported set, and as the single source of truth for "is
 * X stronger than Y" comparisons. Keep in sync with the `EffortLevel`
 * union — there is no compile-time check that the array matches.
 */
export const EFFORT_ORDER: readonly EffortLevel[] = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

/**
 * Map a canonical effort level into an adapter's supported set. Used by
 * `resolveEffectiveEffort` so per-CLI vocabulary stays out of the
 * captain's prompt. Returns `undefined` when the canonical level can't
 * be expressed at all (caller treats it as "no effort flag").
 *
 * Algorithm:
 *   1. If `supported` is undefined → no constraint, return `level`
 *      unchanged. Adapters that omit `supportedEfforts` either accept
 *      everything or ignore the field entirely.
 *   2. If `level` is already in `supported` → return it.
 *   3. Walk DOWN the canonical order from `level`'s index; return the
 *      first supported level. (codex `max` → `xhigh`.)
 *   4. If nothing is found stepping down, walk UP from `level+1` and
 *      return the first supported level. Defensive; not exercised
 *      today (no adapter declares only high-tier efforts).
 *   5. If `supported` is empty, return undefined.
 */
export function clampEffortToSupported(
  level: EffortLevel,
  supported: readonly EffortLevel[] | undefined,
): EffortLevel | undefined {
  if (!supported) return level;
  if (supported.length === 0) return undefined;
  const set = new Set<EffortLevel>(supported);
  if (set.has(level)) return level;
  const idx = EFFORT_ORDER.indexOf(level);
  if (idx < 0) return level;
  for (let i = idx - 1; i >= 0; i--) {
    const candidate = EFFORT_ORDER[i];
    if (set.has(candidate)) return candidate;
  }
  for (let i = idx + 1; i < EFFORT_ORDER.length; i++) {
    const candidate = EFFORT_ORDER[i];
    if (set.has(candidate)) return candidate;
  }
  return undefined;
}

export interface Task {
  prompt: string;
  /**
   * Per-dispatch MCP identity for worker-scoped crew-mcp servers. Phase 1
   * issues and stores these values; adapter argv/config serializers consume
   * them in Phase 2.
   */
  dispatchMcpEnv?: {
    CREW_RUN_ID: string;
    CREW_RUN_TOKEN: string;
  };
  context: {
    workingDirectory: string;
    files?: string[];
    repoContext?: RepositoryFileContext;
    previousResults?: TaskResult[];
  };
  constraints?: {
    timeout?: number;
    maxTurns?: number;
    model?: string;
    /**
     * Reasoning effort for this dispatch. Adapters with native support
     * (codex, claude-code, agy) translate to their CLI flag; others log +
     * ignore. Resolved upstream by `planRunAgent`: per-call value >
     * per-machine prefs file > adapter default > undefined.
     */
    effort?: EffortLevel;
    /**
     * Sandbox policy for adapters that natively sandbox shell commands
     * (codex). Mirrors Codex's `--sandbox` enum verbatim — keep these
     * strings in sync with the CLI or the spawn fails. Other adapters
     * (claude-code, generic) ignore this.
     */
    sandbox?: 'read-only' | 'workspace-write' | 'danger-full-access';
    /**
     * Allow network egress from inside the sandbox. Codex's
     * `workspace-write` default blocks localhost, which silently breaks
     * tests that hit a local DB/devserver — they "pass" without
     * exercising the change. Setting this true threads
     * `-c sandbox_workspace_write.network_access=true`. No effect under
     * `read-only` (Codex has no read-only network toggle) or for
     * non-codex adapters.
     */
    networkAccess?: boolean;
    /**
     * Additional filesystem roots that should be writable alongside the
     * adapter's working directory. Codex maps these to a single
     * `-c sandbox_workspace_write.writable_roots=[...]` config override
     * (not `--add-dir`, which 0.128.0 routes through a runtime-approval
     * path that doesn't auto-approve in non-interactive `codex exec` —
     * `git commit` to a linked-worktree gitdir was silently failing
     * before the switch). This means crew's grant **replaces** the
     * user's per-machine `writable_roots` for the dispatch; that's
     * acceptable because the user's interactive codex config has no
     * business leaking into a worktree-isolated run. This is
     * intentionally path-based instead of a boolean so callers can
     * grant narrow git internals for an isolated worktree without
     * opening the parent repository's entire `.git/` directory.
     */
    writablePaths?: readonly string[];
    /**
     * True when this dispatch is an `ephemeral_review`: the agent runs
     * write-capable in a disposable worktree but is expected to REPORT
     * FINDINGS ONLY — any file changes are discarded, never merged. An
     * adapter that injects an operational preamble (agy's workspace
     * contract) must swap in its review variant: keep the absolute
     * worktree-root path pin (load-bearing for locating files), replace
     * the write instructions with findings-only ones, never stack both.
     * Adapters without such a preamble ignore this.
     */
    reviewIntent?: boolean;
    /**
     * Provider conversation/session id to RESUME on this dispatch. Threaded by
     * `continue_run` from the prior turn's persisted `TaskResult.sessionId` so
     * a stateful adapter (agy `--conversation <id>`) continues server-side
     * context instead of starting fresh. Adapters that don't resume via
     * execute() ignore it. Undefined on a fresh `run_agent` dispatch.
     */
    resumeSessionId?: string;
    /** Provider-native bounded goal/control action for this worker turn. */
    goal?: GoalTaskConstraint;
    signal?: AbortSignal;
  };
  onOutput?: (chunk: string) => void;
}

export interface TaskResult {
  output: string;
  filesModified: string[];
  status: 'success' | 'error' | 'partial';
  sessionId?: string;
  failure?: TaskFailure;
  /** Authoritative provider/Crew goal result for this turn, when requested. */
  goal?: GoalExecutionResult;
  /**
   * Advisory messages attached by the dispatch layer (not the
   * adapter itself). Today's only producer is the read-only run
   * post-dispatch dirty-tree probe in run-agent.ts, which surfaces a
   * warning when an agent edited despite the read-only contract.
   * Adapters should not populate this field.
   */
  warnings?: readonly string[];
  metadata: {
    costUsd?: number;
    durationMs?: number;
    numTurns?: number;
    /** Primary model reported by the provider for this conversation turn. */
    observedModel?: string;
    rawEvents?: unknown[];
    droppedLines?: number;
  };
}

// Keep this interface in lockstep with the strict taskFailureSchema in
// src/orchestrator/panels/schema.ts. Adding a field, especially an optional
// one that still satisfies z.ZodType<TaskFailure>, requires updating that
// schema or readPanelState will reject persisted panel snapshots at .strict().
export interface TaskFailure {
  kind: 'quota_exhausted' | 'rate_limited' | 'auth' | 'transient' | 'process' | 'unknown';
  confidence: 'high' | 'low';
  providerCode?: string;
  retryAfterSeconds?: number;
  resetAt?: string;
  rawSignal?: string;
  recommendation?: 'reroute' | 'backoff' | 'downgrade' | 'ask_user';
}

export interface HealthCheckResult {
  available: boolean;
  version?: string;
  authenticated: boolean;
  error?: string;
}

export interface HealthCheckOptions {
  /**
   * Bypass the in-process health-check cache for this call. Used by
   * list_agents refresh requests when the captain needs current CLI/auth
   * state immediately.
   */
  refresh?: boolean;
  /**
   * Return only an unexpired cached result. Implementations must not start a
   * subprocess or network probe when no cached state exists; they signal a
   * cache miss so dispatch preflight can fail open.
   */
  cachedOnly?: boolean;
}
