/**
 * run_agent — the v2 work primitive. Delegates a bounded task to a named
 * subagent in an isolated git worktree and returns the agent's TaskResult.
 *
 * v2 contract (changed from v0.1):
 * - **No auto-merge.** v0.1 merged the worktree back into HEAD on success
 *   inside this handler. v2 leaves the worktree alive after the dispatch
 *   completes; the host CLI explicitly calls `merge_run` (M2) when the
 *   user approves. This is the safety boundary that keeps crew from
 *   silently mutating the user's branch.
 * - **No worktree cleanup here either.** `discard_run` (M2) and
 *   `merge_run` (M2, conditional on `defaults.cleanup_on_merge`) are the
 *   two paths that delete worktrees. A run that's neither merged nor
 *   discarded persists across crew-serve restarts.
 *
 * Ownership model: this file owns the **schema** + a pure **plan builder**.
 * The MCP server (`crew-mcp serve`, src/cli/commands/serve.ts) calls
 * `planRunAgent` to validate input + allocate a worktree, then dispatches
 * the task asynchronously through `ToolDispatcher` and returns a
 * `{ status: "running", run_id }` envelope immediately. The captain
 * surfaces terminal results out-of-band via `crew-wait` watchers (background
 * shell on Claude Code, hosted App Server wake on Codex), `get_run_status`
 * reads on later turns, or `list_runs` recovery.
 *
 * Worktree lifecycle: mint a human-readable `runId` (`<agent>-<task>-<hex>`,
 * see makeRunId) per call, allocate
 * `.crew/runs/<runId>/worktree/` via worktreeManager.createRunWorktree,
 * return the dispatch task. The host CLI is responsible for the worktree's
 * end-of-life through merge_run / discard_run.
 */

import { createHash, randomUUID } from 'crypto';
import { createReadStream } from 'fs';
import { stat } from 'fs/promises';
import { resolve, sep } from 'path';
import { z } from 'zod';
import type { AdapterRegistry } from '../../adapters/registry.js';
import { modelSelectionToWire } from '../../adapters/model-selection.js';
import { repoContextWarnings } from '../../adapters/repo-context.js';
import { assembleRepositoryContext, CONTEXT_EGRESS_SKIPPED_WARNING } from '../context-injection.js';
import type {
  AgentAdapter,
  EffortLevel,
  GoalTaskConstraint,
  ModelSelectionRecord,
  PreviousResponseSource,
  RepositoryReviewSource,
  TaskResult,
} from '../../adapters/types.js';
import { clampEffortToSupported, resolveReviewDispatchMode } from '../../adapters/types.js';
import {
  ownsWorktree,
  runModeFromInput,
  RUN_MODES,
  type RunMode,
} from '../run-mode.js';
import { AgentId } from '../../workflow/agents.js';
import type { AgentPrefsMap } from '../../agent-prefs/store.js';
import { effectiveAgentPrefs } from '../../agent-prefs/store.js';
import type { DispatchTaskContext } from '../tool-dispatcher.js';
import type { DispatchTask } from '../tool-dispatcher.js';
import type { EphemeralSnapshotSource, WorktreeManager } from '../../git/worktree.js';
import { peerMessageInputSchema } from '../peer-messages/schema.js';
import { logger } from '../../utils/logger.js';
import {
  readConfigFile,
  resolveCheckInIntervalMs,
  type DepsProvisionMode,
} from '../../utils/config-store.js';
import type {
  DepsProvisionPolicy,
  DepsProvisionRecord,
} from '../../git/deps-provision.js';
import { dispatchRunAgentInternal } from '../dispatch-run-agent-internal.js';
import { makeRunId } from '../run-id.js';
import { loadWorkflowConfig } from '../../workflow/loader.js';
import type { DispatchMcpEnv } from '../auth/sidecar-schema.js';
import type { ToolCallReturn, ToolHandlerDeps, ToolRequestExtra, FullRunEnvelope } from './shared.js';
import {
  depsToWire,
  errorContent,
  agentIdForClientKind,
  fileUrlHref,
  mergeEnvelopeWarnings,
  nextStepSentence,
  dispatchRelayFields,
  progressNotifierFrom,
  requiredNextActionForRun,
  renderDispatchMarkdown,
  structuredRunEnvelope,
} from './shared.js';
import {
  agentBannedMessage,
  banOverrideWarning,
  canonicalAgentId,
  findAgentBanMatch,
  isSameHostAgent,
  sameHostOverrideWarning,
} from './dispatch-policy.js';
import { preflightAgentDispatch } from './dispatch-preflight.js';
import { criteriaDir, readCriteriaState } from '../criteria/store.js';
import {
  goalRequestSchema,
  goalTurnToWire,
  initialGoalPlan,
  type GoalBudgetRecord,
  type GoalTurnRecord,
} from '../goals.js';

/**
 * Minimal registry surface for run_agent — anything exposing `get` (plus
 * optional lazy `load`) works, so tests can pass lightweight fakes.
 */
export interface RegistryForRunAgent {
  get(name: string): AgentAdapter | undefined;
  load?(name: string): Promise<AgentAdapter | undefined>;
  listAvailable?(): AgentAdapter[];
  list?(): { name: string; strengths: readonly string[] | string[] }[];
}

export const contextFilesInputSchema = z.array(z.string().min(1).max(4096)).max(50).optional();

export function contextFilesUnsupportedMessage(adapter: Pick<AgentAdapter, 'name'>): string {
  return `context_files.unsupported: Agent "${adapter.name}" does not accept attached repository files. `
    + 'Choose an agent with accepts_context_files:true, or omit context_files.';
}

export function contextFilesDispatchWarnings(
  adapter: Pick<AgentAdapter, 'unmetered'>,
  contextFiles: readonly string[] | undefined,
  automaticReview = false,
): string[] {
  return (contextFiles?.length || automaticReview) && !allowsNamedFileContext(adapter)
    ? [CONTEXT_EGRESS_SKIPPED_WARNING]
    : [];
}

function allowsNamedFileContext(adapter: Pick<AgentAdapter, 'unmetered'>): boolean {
  return adapter.unmetered === true || process.env.CREW_OPENAI_ALLOW_REMOTE_CONTEXT === '1';
}

export function hasAutomaticReviewContext(adapter: AgentAdapter, runMode: RunMode): boolean {
  return runMode === 'read_only' && adapter.acceptsRepoContext === true && adapter.repoContextMode === 'supplied-text';
}

function hasPreviousResponseContext(adapter: AgentAdapter, runMode: RunMode): boolean {
  return hasAutomaticReviewContext(adapter, runMode) && adapter.supportsResume !== true;
}

function storedReviewSource(value: unknown): RepositoryReviewSource | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null) return { kind: 'unavailable', reason: 'invalid_review_source' };
  const record = value as Record<string, unknown>;
  if (record.kind === 'head') return { kind: 'head' };
  if (record.kind === 'run' && typeof record.sourceRunId === 'string'
    && /^[a-zA-Z0-9._-]{1,200}$/.test(record.sourceRunId) && typeof record.baseCommit === 'string'
    && /^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(record.baseCommit)) {
    return { kind: 'run', sourceRunId: record.sourceRunId, baseCommit: record.baseCommit.toLowerCase() };
  }
  if (record.kind === 'unavailable' && typeof record.reason === 'string' && /^[a-z_]{1,80}$/.test(record.reason)) {
    return { kind: 'unavailable', reason: record.reason };
  }
  return { kind: 'unavailable', reason: 'invalid_review_source' };
}

export const runAgentInputSchema = z.object({
  agent_id: z.string().min(1),
  prompt: z.string().min(1),
  context_files: contextFilesInputSchema,
  peer_messages: z.array(peerMessageInputSchema).max(10000).optional(),
  criteria_set_id: z.string().min(1).optional(),
  working_directory: z.string().optional(),
  model: z.string().trim().min(1).max(300).optional(),
  /**
   * Per-call reasoning effort override. Wins over the user's
   * agents.json default + adapter default. codex, claude-code, and agy
   * translate to their native CLI effort flags (clamped to each CLI's
   * supported subset); adapters with no native knob (generic,
   * openai-compatible) ignore the value and log a debug breadcrumb.
   */
  effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
  /** Opt-in Claude write-implementer inner loop. The command must be safe to
   * run repeatedly; every bound is aggregate across continuations. */
  goal: goalRequestSchema.optional(),
  /**
   * Skip worktree allocation. Use for review/triage/Q&A dispatches
   * where the agent is not expected to write. `working_directory`
   * defaults to the host repo root when this is set; pass an explicit
   * path (e.g., another run's worktree) to point a reviewer at the
   * implementer's changes.
   *
   * Trade-off: there is no FS-level isolation. If the agent ignores
   * the prompt contract and writes, the changes land in
   * `working_directory`. The dispatch surfaces a `warnings` field on
   * the result if it detects post-run uncommitted changes.
   *
   * Sticky: a `continue_run` against a read-only run stays read-only.
   * `merge_run` errors with a clear reason; `discard_run` is
   * metadata-only.
   *
   * Legacy sugar for `run_mode: 'read_only'`. When both fields are
   * supplied they must agree; a disagreeing pair is rejected.
   */
  read_only: z.boolean().optional(),
  /**
   * Explicit lifecycle mode. `write` (default) allocates a mergeable
   * worktree; `read_only` runs in place (same as `read_only: true`);
   * `ephemeral_review` allocates a DISPOSABLE worktree for a
   * write-capable reviewer (agy): only its text findings are kept, the
   * run is never mergeable, `continue_run` follow-ups see a frozen
   * snapshot, and the worktree is reclaimed via discard_run / GC.
   * `ephemeral_review` requires an adapter with
   * `reviewDispatchMode: 'ephemeral-worktree'` and refuses a
   * caller-supplied `working_directory` (the worktree is crew-allocated).
   */
  run_mode: z.enum(RUN_MODES).optional(),
  /**
   * Worktree dependency provisioning (write / ephemeral_review only —
   * read_only has no owned worktree and rejects the field). `true`:
   * clonefile the host's node_modules when provably current, else
   * `npm ci --ignore-scripts` (write runs; ephemeral reviews stay
   * clone-only). `false`: skip. Omitted: the per-machine
   * `deps.provision` config decides — `auto` gives write runs the
   * clonefile fast path only, never an uninvited install.
   */
  provision_deps: z.boolean().optional(),
  ban_override: z.boolean().optional(),
  same_host_ok: z.boolean().optional(),
  dispatch_anyway: z.boolean().optional(),
}).strict();

export type RunAgentInput = z.infer<typeof runAgentInputSchema>;

export const RUN_AGENT_DESCRIPTION =
  'Start a bounded subagent run without prior-response context. Capable supplied-text read_only runs get bounded diffs; context_files adds relative files. Remote context requires CREW_OPENAI_ALLOW_REMOTE_CONTEXT=1. Models are exact-or-refuse. goal: bounded validation loop (native Claude write only). peer_messages are untrusted; criteria_set_id marks iterate policy. ban_override, same_host_ok and health/quota dispatch_anyway require approval. run_mode: write/read_only/ephemeral_review. provision_deps provisions worktree dependencies. Returns async model/goal/deps/relay/warnings and crew-wait required_next_action.';

export async function runAgentToolHandler(
  args: RunAgentInput,
  extra: ToolRequestExtra,
  deps: ToolHandlerDeps,
): Promise<ToolCallReturn> {
  const agentPrefs = deps.readAgentPrefs();
  const canonicalId = canonicalAgentId(deps.registry, args.agent_id);
  const policyWarnings: string[] = [];
  try {
    const config = (deps.loadWorkflowConfig ?? loadWorkflowConfig)(deps.projectRoot);
    const banMatch = findAgentBanMatch({
      registry: deps.registry,
      config,
      agentId: canonicalId,
      scopes: args.criteria_set_id === undefined ? ['iterate', 'panel'] : ['iterate'],
    });
    if (banMatch !== undefined) {
      if (args.ban_override !== true) {
        return errorContent(agentBannedMessage(banMatch, 'run_agent refused: '));
      }
      policyWarnings.push(banOverrideWarning(banMatch));
    }
    if (isSameHostAgent({
      registry: deps.registry,
      agentId: canonicalId,
      sameHostAgentId: agentIdForClientKind(deps.getClientKind()),
    })) {
      if (args.same_host_ok !== true) {
        return errorContent(
          `same_host_reviewer: run_agent refused agent "${canonicalId}" because it matches `
          + 'the current host. Ask the user to approve own-host dispatch, then retry with '
          + 'same_host_ok:true.',
        );
      }
      policyWarnings.push(sameHostOverrideWarning(canonicalId));
    }
    const dispatchPreflight = await preflightAgentDispatch({
      registry: deps.registry,
      agentId: canonicalId,
      quotaProbe: deps.quotaProbe,
      dispatchAnyway: args.dispatch_anyway,
    });
    if (dispatchPreflight.refuse !== undefined) {
      return errorContent(dispatchPreflight.refuse.message);
    }
    policyWarnings.push(...dispatchPreflight.warnings);
  } catch (err) {
    return errorContent(err instanceof Error ? err.message : String(err));
  }
  const requestedMode = runModeFromInput(args);
  if (
    requestedMode.ok
    && requestedMode.mode === 'ephemeral_review'
    && args.criteria_set_id !== undefined
  ) {
    try {
      const implementerRunId = readCriteriaState(
        criteriaDir(deps.crewHome, args.criteria_set_id),
      )?.implementerRunId;
      if (implementerRunId !== undefined) {
        policyWarnings.push(
          `ephemeral_review_wrong_diff: this solo ephemeral review snapshots the host repo, not `
          + `implementer run ${implementerRunId}'s worktree, so it is not seeing the implementer's `
          + 'diff and may false-APPROVE. Dispatch a bound run_panel or continue the implementer run instead.',
        );
      }
    } catch {
      // Advisory-only criteria lookup: fail open and let dispatch validation
      // report any authoritative criteria error.
    }
  }
  const normalizedArgs: RunAgentInput = { ...args, agent_id: canonicalId };
  const progress = progressNotifierFrom(extra, canonicalId, deps.progressTokenSeen);
  let dispatchResult: Awaited<ReturnType<typeof dispatchRunAgentInternal>>;
  try {
    dispatchResult = await dispatchRunAgentInternal({
      input: normalizedArgs,
      ctx: {
        registry: deps.registry,
        worktreeManager: deps.worktreeManager,
        runStateStore: deps.runStateStore,
        agentPrefs,
        dispatcher: deps.dispatcher,
        crewHome: deps.crewHome,
        repoRoot: deps.runStateStore.repoRoot,
        projectRoot: deps.projectRoot,
        onTerminalPersisted: deps.onTerminalPersisted,
      },
      progress,
    });
  } catch (err) {
    return errorContent(err instanceof Error ? err.message : String(err));
  }

  const clientKind = deps.getClientKind();
  const crewWaitCommand = deps.getCrewWaitCommand(extra);
  const summary = `Dispatched as "${dispatchResult.runId}". ${nextStepSentence(
    clientKind,
    crewWaitCommand !== undefined,
  )}`;
  const eventsLogPath = deps.runStateStore.eventsLogPath(dispatchResult.runId);
  const requiredNextAction = requiredNextActionForRun(
    clientKind,
    crewWaitCommand,
    dispatchResult.runId,
    deps.crewHome,
    deps.projectRoot,
    1,
    args.criteria_set_id !== undefined && dispatchResult.runMode === 'write'
      ? resolveCheckInIntervalMs(deps.crewHome)
      : undefined,
  );
  const depsState = deps.runStateStore.read(dispatchResult.runId)?.deps;
  const env: FullRunEnvelope = {
    run_id: dispatchResult.runId,
    agent_id: canonicalId,
    worktree_path: dispatchResult.worktreePath,
    events_log_path: eventsLogPath,
    tail_command_path: dispatchResult.tailCommandPath,
    tail_command_url: fileUrlHref(dispatchResult.tailCommandPath),
    tail_url: dispatchResult.tailUrl,
    status: 'running',
    summary,
    files_changed: [],
    model_selection: modelSelectionToWire(dispatchResult.modelSelection),
    goal: goalTurnToWire(dispatchResult.goal),
    ...(depsState !== undefined ? { deps: depsToWire(depsState) } : {}),
    ...dispatchRelayFields({
      agentId: canonicalId,
      runId: dispatchResult.runId,
      runMode: dispatchResult.runMode,
      tailUrl: dispatchResult.tailUrl,
      modelSelection: dispatchResult.modelSelection,
    }),
    ...(requiredNextAction !== undefined ? { required_next_action: requiredNextAction } : {}),
    ...mergeEnvelopeWarnings(
      deps.runStateStore.read(dispatchResult.runId)?.warnings,
      dispatchResult.warnings,
      policyWarnings,
    ),
  };
  return {
    content: [{ type: 'text' as const, text: renderDispatchMarkdown(env, clientKind) }],
    structuredContent: structuredRunEnvelope(env) as unknown as Record<string, unknown>,
  };
}

export interface RunAgentHandlerContext {
  readonly registry: AdapterRegistry | RegistryForRunAgent;
  readonly worktreeManager: WorktreeManager;
  /**
   * Snapshot of the per-machine agent prefs (`~/.crew/agents.json`).
   * Read once per dispatch by the caller (serve.ts) and passed in here
   * so `planRunAgent` stays pure — no hidden FS reads in a hot path,
   * tests inject directly. Omitted = no overrides; adapter defaults win.
   */
  readonly agentPrefs?: AgentPrefsMap;
  /**
   * Optional hook for tests or future UI. Fires immediately after a
   * runId+worktree is allocated so callers can display "Agent X is running"
   * indicators before the first streaming token.
   */
  readonly onStart?: (
    info: { agentName: string; runId: string; worktreePath: string },
  ) => void | Promise<void>;
  /**
   * INTERNAL (run_panel only, never part of the public run_agent input):
   * snapshot an ephemeral_review worktree from this source worktree
   * (implementer HEAD + dirty state) instead of the host repo. Only valid
   * with `run_mode: 'ephemeral_review'` — supplying it for any other mode
   * is a plan-layer error, so a stray source can never redirect a write
   * run. See WorktreeManager.createRunWorktreeFromSource for the
   * source-mutation guard semantics.
   */
  readonly ephemeralReviewSnapshot?: EphemeralSnapshotSource;
  /** Internal source identity for a panel's in-place implementer reviewer. */
  readonly reviewSourceRunId?: string;
  /**
   * Per-user crew home, used to read the `deps.provision` config default.
   * Optional so plan-level tests can omit it (built-in default applies).
   */
  readonly crewHome?: string;
}

export interface RunAgentDispatchPlan {
  readonly kind: 'dispatched';
  readonly runId: string;
  /**
   * The agent's CWD for this dispatch. For an editing run this is the
   * allocated worktree; for a read-only run it's `working_directory`
   * if the caller supplied one, else the host repo root. Read by
   * serve.ts to populate state.json's `worktreePath` field — yes, the
   * field name is a misnomer for read-only runs (no worktree exists),
   * but renaming it would mean a state-schema migration.
   */
  readonly worktreePath: string;
  /**
   * Dirty paths copied while allocating a fresh host-snapshot worktree.
   * Fresh dispatches can seed their branch-point signature from this list
   * instead of re-deriving the same host dirty set from git. Undefined for
   * read-only, ephemeral source snapshots, pre-existing worktrees, and
   * continue_run tasks, which must keep deriving from the live worktree.
   */
  readonly branchPointSeedPaths?: readonly string[];
  /**
   * Resolved lifecycle mode for this dispatch (see run-mode.ts). The
   * dispatch layer persists it into RunStateV1 so continue_run stays
   * sticky, and branches cleanup/merge behavior through the
   * `ownsWorktree`/`isMergeable` resolvers.
   */
  readonly runMode: RunMode;
  /**
   * True iff this dispatch skipped worktree allocation
   * (`runMode === 'read_only'`). Legacy convenience; new code should
   * route through `runMode` + the resolvers. Distinct from
   * `worktreePath === host repo root` because a read-only run can also
   * point at someone else's worktree.
   */
  readonly readOnly: boolean;
  readonly dispatchWarnings: readonly string[];
  /** Worktree dependency-provisioning outcome; persisted onto RunStateV1. */
  readonly deps?: DepsProvisionRecord;
  readonly modelSelection: ModelSelectionRecord;
  readonly goal: GoalTurnRecord;
  readonly goalBudget?: GoalBudgetRecord;
  readonly goalConstraint?: GoalTaskConstraint;
  readonly adapter: AgentAdapter;
  readonly toolCallId: string;
  readonly buildTask: (
    composedPrompt: string,
    dispatchMcpEnv?: DispatchMcpEnv,
    onReviewSourceResolved?: (source: RepositoryReviewSource) => Promise<void>,
  ) => DispatchTask;
}

export interface RunAgentErrorPlan {
  readonly kind: 'error';
  readonly message: string;
}

export type RunAgentPlan = RunAgentDispatchPlan | RunAgentErrorPlan;

/**
 * Resolve a run_agent call into either a dispatch plan or a synchronous
 * error. The serve handler (via dispatch-run-agent-internal) starts the
 * plan's task on the ToolDispatcher; an error plan becomes a synchronous
 * error tool_result.
 *
 * The returned task's `run()` returns the raw `TaskResult` — including
 * output + filesModified + status — so the captain sees exactly what the
 * subagent produced.
 */
export async function planRunAgent(
  input: RunAgentInput,
  ctx: RunAgentHandlerContext,
): Promise<RunAgentPlan> {
  const adapter = await getRegistryAdapter(ctx.registry, input.agent_id);
  if (!adapter) {
    const reg = ctx.registry as { listAvailable?: () => AgentAdapter[]; list?: () => Array<{ name: string }> };
    const fromListAvailable =
      typeof reg.listAvailable === 'function'
        ? reg.listAvailable().map((a) => a.name)
        : undefined;
    const fromList =
      typeof reg.list === 'function'
        ? reg.list().map((a) => a.name)
        : undefined;
    const available = (fromListAvailable ?? fromList ?? []).slice().sort();
    return {
      kind: 'error',
      message:
        `Unknown agent_id "${input.agent_id}". Available agents: ${available.join(', ') || '(none registered)'}`,
    };
  }

  if (input.context_files?.length && adapter.acceptsRepoContext !== true) {
    return { kind: 'error', message: contextFilesUnsupportedMessage(adapter) };
  }

  const modeResolution = runModeFromInput(input);
  if (!modeResolution.ok) {
    return { kind: 'error', message: modeResolution.message };
  }
  const runMode = modeResolution.mode;
  const readOnly = runMode === 'read_only';
  if (readOnly && input.provision_deps !== undefined) {
    return {
      kind: 'error',
      message:
        'provision_deps.read_only: read_only runs have no owned worktree to provision. '
        + 'Drop provision_deps, or dispatch with run_mode:"write".',
    };
  }
  const goalPlan = initialGoalPlan({
    adapter,
    runMode,
    request: input.goal,
  });

  // Fail-closed read-only reject. Adapters that cannot enforce read-only by any
  // means (rejectsReadOnly) are refused the IN-PLACE read-only path at the plan
  // layer BEFORE allocation or dispatch, so the run never starts and the generic
  // read-only advisory below is never emitted (it would contradict the reject).
  // The reject message redirects to run_mode:'ephemeral_review' when the adapter
  // supports the disposable-worktree review route (agy); otherwise review/triage
  // routes to an adapter that can sandbox (codex) or to the host.
  if (readOnly && adapter.rejectsReadOnly === true) {
    return { kind: 'error', message: readOnlyRejectMessage(adapter.name, adapter) };
  }
  // A snapshot source is panel-internal plumbing for ephemeral reviews; on
  // any other mode it would silently redirect the run's checkout, so fail
  // loudly instead of ignoring it.
  if (ctx.ephemeralReviewSnapshot !== undefined && runMode !== 'ephemeral_review') {
    return {
      kind: 'error',
      message:
        `run_agent internal: an ephemeral review snapshot source was supplied for run_mode:"${runMode}". `
        + "Snapshot sources are only valid with run_mode:'ephemeral_review'.",
    };
  }
  if (runMode === 'ephemeral_review') {
    // Only adapters that opted into the disposable-worktree review route may
    // be dispatched ephemeral — for everyone else the cheap in-place
    // read-only path is the honest review surface.
    if (resolveReviewDispatchMode(adapter) !== 'ephemeral-worktree') {
      return { kind: 'error', message: ephemeralReviewUnsupportedMessage(adapter.name) };
    }
    // The disposable worktree is always crew-allocated: a caller-supplied
    // working_directory is exactly the redirect vector the mode exists to
    // remove (consistent with the requiresCrewWorktree write-mode guard).
    if (input.working_directory !== undefined) {
      return {
        kind: 'error',
        message: ephemeralWorkingDirectoryRejectMessage(adapter.name, input.working_directory),
      };
    }
  }
  // Crew-owned-worktree enforcement (write mode). An adapter that an untrusted
  // prompt can steer to write outside its working directory (requiresCrewWorktree)
  // must run in its OWN crew-allocated worktree; refuse a caller-supplied
  // working_directory override, which is the redirect vector.
  if (runMode === 'write' && adapter.requiresCrewWorktree === true && input.working_directory !== undefined) {
    return { kind: 'error', message: crewWorktreeRejectMessage(adapter.name, input.working_directory) };
  }

  const modelSelection = await resolveFreshModelSelection(
    adapter,
    input.model,
    ctx.agentPrefs,
  );
  if (!modelSelection.ok) {
    return { kind: 'error', message: modelSelection.message };
  }

  // Model resolution is deliberately complete before a run id is minted or
  // any worktree/state is allocated. An invalid pin is an exact-or-refuse
  // preflight failure, never a partially-created run that silently falls back.
  const runId = makeRunId(input.agent_id, input.prompt);

  const dispatchWarnings: string[] = readOnly && adapter.enforcesReadOnly !== true
    ? [readOnlyAdvisoryWarning(adapter.name)]
    : [];
  dispatchWarnings.push(...repoContextWarnings(adapter));
  dispatchWarnings.push(...contextFilesDispatchWarnings(adapter, input.context_files, hasAutomaticReviewContext(adapter, runMode)));
  if (goalPlan.warning !== undefined) dispatchWarnings.push(goalPlan.warning);
  let worktreePath: string;
  let branchPointSeedPaths: readonly string[] | undefined;
  if (!ownsWorktree(runMode)) {
    // No FS isolation: working_directory is either what the caller
    // specified (e.g., another run's worktree for the reviewer
    // pattern) or the host repo root. The "worktreePath" stored in
    // RunStateV1 mirrors that — it is informational, not a worktree
    // we own.
    worktreePath = input.working_directory ?? ctx.worktreeManager.getProjectRoot();
    if (input.working_directory === undefined && adapter.repoContextMode !== 'supplied-text') {
      try {
        await ctx.worktreeManager.assertHostRepoReadyForDispatch(runId);
      } catch (err: unknown) {
        return {
          kind: 'error',
          message: `Failed to prepare host checkout for run ${runId}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
  } else {
    try {
      // An ephemeral review with a panel-supplied snapshot source copies the
      // IMPLEMENTER's worktree (its HEAD + dirty state, mutation-guarded);
      // everything else — write runs and solo ephemeral reviews — snapshots
      // the host repo via the standard allocation path.
      worktreePath =
        runMode === 'ephemeral_review' && ctx.ephemeralReviewSnapshot !== undefined
          ? await ctx.worktreeManager.createRunWorktreeFromSource(runId, ctx.ephemeralReviewSnapshot)
          : '';
      if (!worktreePath) {
        const created = await ctx.worktreeManager.createRunWorktree(runId, {
          includeCopiedDirtyPaths: true,
        });
        worktreePath = created.worktreePath;
        branchPointSeedPaths = created.copiedDirtyPaths;
      }
    } catch (err: unknown) {
      return {
        kind: 'error',
        message: `Failed to allocate worktree for run ${runId}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  // Worktree dependency provisioning — after allocation, before the
  // adapter task is built, so the worker's first command already sees a
  // ready node_modules. Best-effort: a failed provision warns and the
  // dispatch proceeds (mirrors the dirty-sync contract); a 'skip' policy
  // records nothing at all.
  let depsRecord: DepsProvisionRecord | undefined;
  if (ownsWorktree(runMode)) {
    const configMode: DepsProvisionMode = ctx.crewHome !== undefined
      ? readConfigFile(ctx.crewHome).deps.provision
      : 'auto';
    const depsPolicy = resolveDepsProvisionPolicy({
      runMode,
      provisionDeps: input.provision_deps,
      configMode,
    });
    if (depsPolicy !== 'skip') {
      try {
        depsRecord = await ctx.worktreeManager.provisionRunDeps(runId, depsPolicy);
      } catch (err) {
        depsRecord = {
          method: 'failed',
          ms: 0,
          policy: depsPolicy,
          detail: err instanceof Error ? err.message : String(err),
        };
      }
      if (depsRecord.method === 'failed') {
        dispatchWarnings.push(
          `deps.provision_failed: ${depsRecord.detail ?? 'unknown failure'} — the worker starts `
          + 'without node_modules and may need to install deps itself.',
        );
      } else if (depsRecord.scriptsSkipped === true) {
        dispatchWarnings.push(
          'deps.scripts_skipped: dependencies installed with --ignore-scripts; native packages '
          + 'may need a worker-side `npm rebuild`.',
        );
      }
    }
  }

  const effectiveWorkingDirectory = input.working_directory ?? worktreePath;

  const effectiveEffort = resolveEffectiveEffort(adapter, input.effort, ctx.agentPrefs);
  const toolCallId = randomUUID();
  await ctx.onStart?.({ agentName: input.agent_id, runId, worktreePath });

  const buildTask = (
    composedPrompt: string,
    dispatchMcpEnv?: DispatchMcpEnv,
    onReviewSourceResolved?: (source: RepositoryReviewSource) => Promise<void>,
  ): DispatchTask =>
    buildAdapterDispatchTask({
      toolCallId,
      runId,
      adapter,
      prompt: composedPrompt,
      contextFiles: input.context_files,
      reviewSourceRunId: ctx.reviewSourceRunId,
      onReviewSourceResolved,
      dispatchMcpEnv,
      effectiveWorkingDirectory,
      worktreePath,
      runMode,
      dispatchWarnings,
      modelSelection: modelSelection.record,
      effectiveEffort,
      goalConstraint: goalPlan.constraint,
      worktreeManager: ctx.worktreeManager,
      branchPointSeedPaths,
      input: { ...input },
    });

  return {
    kind: 'dispatched',
    runId,
    worktreePath,
    ...(branchPointSeedPaths !== undefined ? { branchPointSeedPaths } : {}),
    runMode,
    readOnly,
    dispatchWarnings,
    ...(depsRecord !== undefined ? { deps: depsRecord } : {}),
    modelSelection: modelSelection.record,
    goal: goalPlan.record,
    ...(goalPlan.budget !== undefined ? { goalBudget: goalPlan.budget } : {}),
    ...(goalPlan.constraint !== undefined ? { goalConstraint: goalPlan.constraint } : {}),
    adapter,
    toolCallId,
    buildTask,
  };
}

/**
 * Map the run_agent `provision_deps` input + per-machine config default
 * onto a provisioning policy. read_only never reaches here (rejected at
 * plan time). Ephemeral reviews never install — a reviewer worktree is
 * disposable and reviews rarely execute code; an explicit `true` still
 * grants the free clone path.
 */
export function resolveDepsProvisionPolicy(args: {
  readonly runMode: RunMode;
  readonly provisionDeps: boolean | undefined;
  readonly configMode: DepsProvisionMode;
}): DepsProvisionPolicy {
  if (args.runMode === 'ephemeral_review') {
    return args.provisionDeps === true ? 'clone-only' : 'skip';
  }
  if (args.provisionDeps === true) return 'clone-or-install';
  if (args.provisionDeps === false) return 'skip';
  return args.configMode === 'auto' ? 'clone-only' : 'skip';
}

async function getRegistryAdapter(
  registry: AdapterRegistry | RegistryForRunAgent,
  name: string,
): Promise<AgentAdapter | undefined> {
  if (typeof registry.load === 'function') {
    return registry.load(name);
  }
  return registry.get(name);
}

/**
 * Resolve the effort that actually goes to the adapter:
 *   1. per-call override (input.effort)
 *   2. user's agents.json override for this agent
 *   3. adapter's defaultEffort
 *   4. undefined (adapter has no native effort concept)
 *
 * Then clamp into `adapter.supportedEfforts` if declared, so a captain
 * passing `max` against codex doesn't have to know codex 0.130 rejects
 * `max` — we silently translate to the nearest supported level
 * (`xhigh` today) and log a debug breadcrumb. This keeps the canonical
 * five-level vocabulary in captain-facing surfaces (skill body, MCP
 * schema, agents.json) decoupled from per-CLI quirks.
 *
 * Exported for tests that want to verify the precedence + clamp
 * without driving the full dispatch.
 */
export function resolveEffectiveEffort(
  adapter: AgentAdapter,
  perCall: EffortLevel | undefined,
  prefs: AgentPrefsMap | undefined,
): EffortLevel | undefined {
  let resolved: EffortLevel | undefined;
  if (perCall) {
    resolved = perCall;
  } else {
    const merged = effectiveAgentPrefs(
      adapter.name,
      { effort: adapter.defaultEffort },
      prefs ?? {},
    );
    resolved = merged.effort;
  }
  if (resolved === undefined) return undefined;
  const clamped = clampEffortToSupported(resolved, adapter.supportedEfforts);
  if (clamped !== resolved) {
    logger.debug('[run-agent] clamped effort to adapter supported set', {
      agent: adapter.name,
      requested: resolved,
      clamped,
      supported: adapter.supportedEfforts,
    });
  }
  return clamped;
}

export type ModelSelectionResolution =
  | { readonly ok: true; readonly record: ModelSelectionRecord }
  | { readonly ok: false; readonly message: string };

export async function resolveRequestedModelSelection(
  adapter: AgentAdapter,
  requestedModel: string,
  source: 'per_call' | 'agent_default',
): Promise<ModelSelectionResolution> {
  const requested = requestedModel.trim();
  if (!adapter.resolveModel) {
    return {
      ok: false,
      message: `model_selection.unsupported: agent "${adapter.name}" does not support explicit model selection`,
    };
  }
  const resolved = await adapter.resolveModel(requested, { refreshOnMiss: true });
  if (!resolved.ok) {
    return {
      ok: false,
      message: resolved.message.startsWith(`${resolved.code}:`)
        ? resolved.message
        : `${resolved.code}: ${resolved.message}`,
    };
  }
  return {
    ok: true,
    record: {
      source,
      requestedModel: requested,
      modelArgument: resolved.argument,
      ...(resolved.displayName !== undefined ? { displayName: resolved.displayName } : {}),
      validation: resolved.validation,
    },
  };
}

export async function resolveFreshModelSelection(
  adapter: AgentAdapter,
  perCall: string | undefined,
  prefs: AgentPrefsMap | undefined,
): Promise<ModelSelectionResolution> {
  if (perCall !== undefined) {
    return resolveRequestedModelSelection(adapter, perCall, 'per_call');
  }
  const configured = prefs?.[adapter.name]?.model;
  if (configured !== undefined) {
    return resolveRequestedModelSelection(adapter, configured, 'agent_default');
  }
  return {
    ok: true,
    record: { source: 'cli_default', validation: 'cli_default' },
  };
}

/**
 * Build a dispatch task that drives the adapter against an existing worktree
 * and returns the adapter's TaskResult enriched with filesModified discovered
 * from the worktree status. Used by `planRunAgent` (fresh runs) and by
 * `continue_run` in serve.ts (reusing an existing worktree).
 *
 * No merge, no cleanup — v2's host CLI owns worktree lifecycle.
 */
export function buildAdapterDispatchTask(args: {
  readonly toolCallId: string;
  readonly runId: string;
  readonly adapter: AgentAdapter;
  readonly prompt: string;
  readonly contextFiles?: readonly string[];
  readonly previousResponseSource?: PreviousResponseSource;
  readonly reviewSource?: RepositoryReviewSource;
  readonly reviewSourceRunId?: string;
  readonly onReviewSourceResolved?: (source: RepositoryReviewSource) => Promise<void>;
  readonly dispatchMcpEnv?: DispatchMcpEnv;
  readonly effectiveWorkingDirectory: string;
  readonly worktreePath: string;
  /**
   * The run's lifecycle mode. Changes the post-run probe:
   *   - `read_only` (no worktree allocated): instead of enriching
   *     filesModified from the worktree, run a best-effort
   *     `git status --porcelain` in the working_directory and surface a
   *     `warnings` entry if the agent dirtied the tree against the
   *     prompt's contract.
   *   - `ephemeral_review`: suppress filesModified entirely (the
   *     worktree is disposable; its changes are never output) — at most
   *     a single pathless warning that the reviewer wrote.
   *   - `write`: enrich filesModified from worktree git status.
   */
  readonly runMode: RunMode;
  readonly dispatchWarnings?: readonly string[];
  readonly modelSelection: ModelSelectionRecord;
  /**
   * Effort already resolved upstream via `resolveEffectiveEffort`.
   * Threading it as a separate field (vs. picking it back out of
   * `input.effort`) keeps the per-machine prefs override visible to
   * the adapter.
   */
  readonly effectiveEffort?: EffortLevel;
  /**
   * Provider conversation/session id to RESUME on this dispatch. Threaded by
   * continue_run from the prior run's persisted sessionId so a stateful adapter
   * (agy) continues server-side context. Undefined for a fresh run_agent
   * dispatch (no prior session) and for adapters that don't resume.
   */
  readonly resumeSessionId?: string;
  readonly goalConstraint?: GoalTaskConstraint;
  readonly worktreeManager: WorktreeManager;
  readonly branchPointSeedPaths?: readonly string[];
  readonly input: Record<string, unknown>;
}): DispatchTask {
  return {
    toolCallId: args.toolCallId,
    toolName: 'run_agent' as const,
    runId: args.runId,
    streamsIncrementally: args.adapter.streamsIncrementally === true,
    input: args.input,
    run: async (taskCtx: DispatchTaskContext): Promise<TaskResult> => {
      if (args.contextFiles?.length && args.adapter.acceptsRepoContext !== true) {
        throw new Error(contextFilesUnsupportedMessage(args.adapter));
      }
      const readOnly = args.runMode === 'read_only';
      const suppliedText = args.adapter.repoContextMode === 'supplied-text';
      let writablePaths: readonly string[] | undefined;
      let branchPointBefore: ReadonlyMap<string, string> | undefined;
      if (ownsWorktree(args.runMode)) {
        try {
          writablePaths = args.worktreeManager.getRunGitCommitWritablePaths(args.runId).paths;
          branchPointBefore =
            args.effectiveWorkingDirectory === args.worktreePath
              ? await captureRunBranchPointSnapshot(
                  args.worktreeManager,
                  args.runId,
                  args.worktreePath,
                  args.branchPointSeedPaths,
                )
              : undefined;
        } catch (err) {
          return {
            output: '',
            filesModified: [],
            status: 'error',
            metadata: {},
            warnings: [
              `Failed to derive git writable paths for run ${args.runId}: ${err instanceof Error ? err.message : String(err)}`,
            ],
          };
        }
      }

      // Read-only contract probe — pre-snapshot. Captures the host
      // repo's existing dirty state BEFORE the agent runs so the
      // post-dispatch warning only fires on agent-introduced changes,
      // not on whatever the user was already editing. Without this,
      // every read-only dispatch against a dirty host repo (the common
      // case during development) returns a false-positive warning
      // listing files the agent never touched.
      const dirtyBefore = readOnly && !suppliedText
        ? await capturePathSignatureSnapshot(
            args.effectiveWorkingDirectory,
            await detectDirtyTree(args.effectiveWorkingDirectory).catch(() => []),
          )
        : undefined;
      if (taskCtx.signal.aborted) {
        throw taskCtx.signal.reason ?? new Error('cancelled');
      }
      const automaticReview = hasAutomaticReviewContext(args.adapter, args.runMode);
      const previousResponse = hasPreviousResponseContext(args.adapter, args.runMode)
        ? args.previousResponseSource
        : undefined;
      const allowRead = allowsNamedFileContext(args.adapter);
      let reviewSource: RepositoryReviewSource | undefined;
      if (automaticReview) {
        // A defined source requests automatic context even when remote reads
        // are denied. The assembler checks allowRead before any Git operation.
        reviewSource = { kind: 'unavailable', reason: 'remote_context_disabled' };
        if (allowRead) {
          const stored = storedReviewSource(args.reviewSource);
          if (stored?.kind === 'run') {
            const current = args.worktreeManager.resolveRepositoryReviewSource(args.effectiveWorkingDirectory, stored.sourceRunId);
            reviewSource = current.kind === 'run' && current.baseCommit === stored.baseCommit
              ? stored
              : { kind: 'unavailable', reason: 'run_baseline_changed_or_unavailable' };
          } else {
            reviewSource = stored ?? args.worktreeManager.resolveRepositoryReviewSource(args.effectiveWorkingDirectory, args.reviewSourceRunId);
          }
          await args.onReviewSourceResolved?.(reviewSource);
          taskCtx.signal.throwIfAborted();
        }
      }
      const assembled = args.contextFiles?.length || automaticReview || previousResponse !== undefined
        ? await assembleRepositoryContext({
            workingDirectory: args.effectiveWorkingDirectory,
            contextFiles: args.contextFiles ?? [],
            prompt: args.prompt,
            allowRead,
            previousResponseSource: previousResponse,
            reviewSource,
            signal: taskCtx.signal,
          })
        : undefined;
      let result: TaskResult;
      try {
        result = await args.adapter.execute({
          prompt: args.prompt,
          dispatchMcpEnv: args.dispatchMcpEnv,
          context: {
            workingDirectory: args.effectiveWorkingDirectory,
            ...(assembled !== undefined ? { repoContext: assembled.context } : {}),
          },
          constraints: {
            signal: taskCtx.signal,
            model: args.modelSelection.modelArgument,
            effort: args.effectiveEffort,
            resumeSessionId: args.resumeSessionId,
            goal: args.goalConstraint,
            // ephemeral_review deliberately dispatches workspace-write: the
            // reviewer runs write-capable in its disposable worktree (agy would
            // hard-error on sandbox:'read-only'); containment is disposal.
            sandbox: readOnly ? 'read-only' : 'workspace-write',
            // Findings-only contract for disposable-worktree reviews — the
            // adapter (agy) swaps its operational preamble on this.
            reviewIntent: args.runMode === 'ephemeral_review' ? true : undefined,
            writablePaths,
            // Allow localhost egress so tests that hit a local DB or
            // devserver actually exercise the change. Without this,
            // Codex's workspace-write sandbox blocks connect() and the
            // run reports "tests passed" without having tested anything
            // that touches the network — verified failure mode 2026-05.
            // FS isolation still comes from the worktree (write-mode) +
            // the dirty-tree probe (read-only mode); enabling network
            // does not weaken either contract.
            networkAccess: true,
          },
          onOutput: taskCtx.onStream,
        });
      } catch (error) {
        // A failed request still needs the file-omission receipt. Preserve the
        // dispatcher's abort path and the behavior of calls without attachments.
        if (taskCtx.signal.aborted || assembled === undefined) throw error;
        result = {
          status: 'error',
          output: 'Repository-context request failed before returning a result.',
          filesModified: [],
          metadata: {},
        };
      }

      const resumeChecked = enforceRequestedResumeSessionId({
        result,
        adapter: args.adapter,
        requestedSessionId: args.resumeSessionId,
      });

      return finalizeAdapterResult({
        result: resumeChecked,
        dirtyBefore,
        runMode: args.runMode,
        dispatchWarnings: [...new Set([
          ...(args.dispatchWarnings ?? []),
          ...(assembled?.warnings ?? []),
        ])],
        effectiveWorkingDirectory: args.effectiveWorkingDirectory,
        worktreePath: args.worktreePath,
        branchPointBefore,
        worktreeManager: args.worktreeManager,
        runId: args.runId,
        adapterName: args.adapter.name,
        skipReadOnlyProbe: suppliedText,
      });
    },
  };
}

function enforceRequestedResumeSessionId(args: {
  readonly result: TaskResult;
  readonly adapter: AgentAdapter;
  readonly requestedSessionId: string | undefined;
}): TaskResult {
  if (!args.requestedSessionId || args.adapter.supportsResume !== true) {
    return args.result;
  }
  if (typeof args.result.sessionId === 'string' && args.result.sessionId.trim().length > 0) {
    return args.result;
  }
  if (args.result.failure?.providerCode === 'resume_id_missing') {
    return args.result;
  }
  const adapterSignal = [
    args.result.failure?.rawSignal,
    args.result.output,
  ]
    .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
    .filter((part, idx, all) => all.indexOf(part) === idx)
    .join('\n');
  const message =
    `resume_id_missing: ${args.adapter.name} was asked to resume provider session `
    + `${args.requestedSessionId} but returned no session id for this turn. Refusing `
    + 'to treat this as a successful continuation because it may be a cold start.'
    + (adapterSignal ? `\nAdapter diagnostic:\n${adapterSignal}` : '');
  return {
    ...args.result,
    output: message,
    filesModified: args.result.filesModified,
    status: 'error',
    failure: {
      kind: 'unknown',
      confidence: 'high',
      providerCode: 'resume_id_missing',
      recommendation: 'ask_user',
      rawSignal: message,
    },
  };
}

async function finalizeAdapterResult(args: {
  readonly result: TaskResult;
  readonly dirtyBefore: ReadonlyMap<string, string> | undefined;
  readonly runMode: RunMode;
  readonly dispatchWarnings: readonly string[] | undefined;
  readonly effectiveWorkingDirectory: string;
  readonly worktreePath: string;
  readonly branchPointBefore: ReadonlyMap<string, string> | undefined;
  readonly worktreeManager: WorktreeManager;
  readonly runId: string;
  readonly adapterName: string;
  readonly skipReadOnlyProbe?: boolean;
}): Promise<TaskResult> {
  const resultWithDispatchWarnings =
    args.dispatchWarnings && args.dispatchWarnings.length > 0
      ? { ...args.result, warnings: [...(args.result.warnings ?? []), ...args.dispatchWarnings] }
      : args.result;

  // ephemeral_review: filesModified is suppressed AT THE DATA LAYER, before
  // terminal persistence copies it into state.filesChanged and before any
  // reader sees it — for success, partial, AND error results. The worktree is
  // disposable; listing the reviewer's stray writes would invite treating them
  // as output. At most one pathless advisory when the reviewer did write
  // (best-effort probe against the dispatch-time branch-point signature so the
  // host's pre-existing dirty state, mirrored into the worktree at allocation,
  // doesn't false-positive).
  if (args.runMode === 'ephemeral_review') {
    const suppressed = { ...resultWithDispatchWarnings, filesModified: [] };
    try {
      const fromWorktree = await args.worktreeManager.getModifiedFilesByRun(args.runId);
      const before = args.branchPointBefore ?? new Map<string, string>();
      const after = await capturePathSignatureSnapshot(args.worktreePath, fromWorktree);
      const changed = fromWorktree.filter((path) => before.get(path) !== after.get(path));
      if (changed.length === 0 && resultWithDispatchWarnings.filesModified.length === 0) {
        return suppressed;
      }
      if (changed.length === 0) {
        // The adapter's own result claimed modifications, but nothing landed
        // in the review worktree: the writes went somewhere OUTSIDE the
        // disposable snapshot (e.g. an agy scratch dir), so the containment
        // notice below would be false reassurance (agy review catch).
        return {
          ...suppressed,
          warnings: [ephemeralReviewEscapedWriteNotice(), ...(suppressed.warnings ?? [])],
        };
      }
      return {
        ...suppressed,
        warnings: [ephemeralReviewWriteNotice(), ...(suppressed.warnings ?? [])],
      };
    } catch {
      return suppressed;
    }
  }

  if (args.runMode === 'read_only') {
    if (args.skipReadOnlyProbe) return resultWithDispatchWarnings;
    // Best-effort: detect contract violations (the agent edited
    // despite being told not to) and surface as a warning. Never
    // fail the dispatch on probe errors — the run completed; the
    // probe is purely advisory.
    //
    // Compares bounded content signatures against the pre-dispatch
    // snapshot, so pre-existing host-repo dirt is ignored unless
    // the agent changes that already-dirty file during the run.
    try {
      const dirtyAfter = await detectDirtyTree(args.effectiveWorkingDirectory);
      const before = args.dirtyBefore ?? new Map<string, string>();
      const after = await capturePathSignatureSnapshot(args.effectiveWorkingDirectory, dirtyAfter);
      const changed = dirtyAfter.filter((path) => before.get(path) !== after.get(path));
      if (changed.length === 0) return resultWithDispatchWarnings;
      const warning =
        `Read-only run produced uncommitted changes in ${args.effectiveWorkingDirectory}: ` +
        `${changed.join(', ')}. Review with \`git status\` in that directory.`;
      const existing = Array.isArray(resultWithDispatchWarnings.warnings)
        ? resultWithDispatchWarnings.warnings
        : [];
      return { ...resultWithDispatchWarnings, warnings: [warning, ...existing] };
    } catch {
      return resultWithDispatchWarnings;
    }
  }

  // v2: enrich filesModified from worktree status when the adapter ran
  // inside its dedicated worktree. We do NOT merge — host CLI does that
  // explicitly via merge_run.
  if (args.effectiveWorkingDirectory !== args.worktreePath) {
    return resultWithDispatchWarnings;
  }
  try {
    const fromWorktree = await args.worktreeManager.getModifiedFilesByRun(args.runId);
    const before = args.branchPointBefore ?? new Map<string, string>();
    const after = await capturePathSignatureSnapshot(args.worktreePath, fromWorktree);
    const changedSinceDispatch = fromWorktree.filter((path) => before.get(path) !== after.get(path));
    if (changedSinceDispatch.length === 0) {
      return maybeWarnAgyScratchEscape(resultWithDispatchWarnings, args.adapterName);
    }
    const merged = Array.from(
      new Set([...resultWithDispatchWarnings.filesModified, ...changedSinceDispatch].filter((f) => f.trim().length > 0)),
    );
    return { ...resultWithDispatchWarnings, filesModified: merged };
  } catch {
    // Probing the worktree shouldn't fail the dispatch.
    return resultWithDispatchWarnings;
  }
}

/**
 * Past-tense write verbs an agy response uses when it believes it edited files.
 * Deliberately past/participle forms ("created", not "create") to avoid firing
 * on prose that merely describes an intended-but-skipped action.
 */
const AGY_WRITE_CLAIM_REGEX =
  /\b(created|wrote|modified|edited|updated|saved|added|deleted|removed|appended|generated)\b/i;

/**
 * agy-only backstop for the scratch-escape failure mode: agy can silently write
 * to its internal scratch dir instead of the crew worktree (see
 * withAgyWorkspacePreamble). The workspace-contract preamble makes that rare,
 * but it is prompt-level mitigation, not a sandbox — so when a WRITE-mode agy
 * run reports success, its output claims it wrote files, yet the worktree shows
 * ZERO changes, warn that the writes may have escaped to scratch rather than
 * letting the empty diff read as a clean no-op. Warning-only (not a failure):
 * a legitimately no-op run — inspection, "nothing to change" — must still
 * succeed, and false positives here cost only a cautionary note. Scoped to agy
 * so no other adapter's honest no-op run is second-guessed; the scratch dir is
 * deliberately NOT scanned (global, concurrent, weak attribution).
 */
function maybeWarnAgyScratchEscape(result: TaskResult, adapterName: string): TaskResult {
  if (adapterName !== AgentId.AGY) return result;
  if (result.status !== 'success') return result;
  if (!AGY_WRITE_CLAIM_REGEX.test(result.output ?? '')) return result;
  const warning =
    'agy reported a successful write task, but crew detected no changes in the run worktree. '
    + 'agy may have written to its internal scratch project instead of the worktree (this happens '
    + 'when it uses relative paths). Inspect ~/.gemini/antigravity-cli/scratch and re-run before '
    + 'trusting this result.';
  return { ...result, warnings: [warning, ...(result.warnings ?? [])] };
}

/**
 * Message for a fail-closed read-only reject (adapter.rejectsReadOnly). Used by
 * planRunAgent / continue_run when an adapter that cannot enforce read-only is
 * dispatched read-only. This is a terminal config refusal — the run never
 * starts — NOT the advisory below (which means "we'll run it anyway"). When the
 * adapter supports the disposable-worktree review route (agy), the message
 * redirects the captain to `run_mode: 'ephemeral_review'` instead of leaving
 * them stuck.
 */
export function readOnlyRejectMessage(
  adapterName: string,
  adapter?: Pick<AgentAdapter, 'reviewDispatchMode'>,
): string {
  const redirect =
    adapter !== undefined && resolveReviewDispatchMode(adapter) === 'ephemeral-worktree'
      ? ` For a review, dispatch it with run_mode: 'ephemeral_review' instead: it runs write-capable `
        + 'in a disposable crew worktree, only its text findings are kept, and the run is never mergeable.'
      : ' Route read-only review/triage to an agent with a real sandbox (codex) or to the host.';
  return `Agent "${adapterName}" cannot run read-only and crew refuses to dispatch it read-only: `
    + 'it has no enforceable read-only sandbox (no OS sandbox, no tool-deny policy), so a review/triage '
    + `prompt carrying untrusted content could make it write outside any boundary.${redirect} `
    + 'This is a configuration refusal, not a transient error — it will not be retried.';
}

/**
 * Message for an `ephemeral_review` dispatch to an adapter that has not opted
 * into the disposable-worktree review route. In-place read-only dispatch is
 * the honest (and cheaper) review surface for everyone else.
 */
export function ephemeralReviewUnsupportedMessage(adapterName: string): string {
  return `Agent "${adapterName}" does not support run_mode: 'ephemeral_review' `
    + "(its reviewDispatchMode is not 'ephemeral-worktree'). Dispatch it as a reviewer with "
    + "read_only: true instead — the disposable-worktree route exists only for agents that "
    + 'cannot honestly enforce read-only (agy).';
}

/**
 * Message for an `ephemeral_review` dispatch that supplies a
 * working_directory: the disposable worktree is always crew-allocated.
 */
export function ephemeralWorkingDirectoryRejectMessage(
  adapterName: string,
  workingDirectory: string,
): string {
  return `Agent "${adapterName}" runs ephemeral reviews only inside a crew-allocated disposable `
    + `worktree; refusing the working_directory override "${workingDirectory}". Omit `
    + 'working_directory — crew snapshots the host repo (including uncommitted changes) into the '
    + "review worktree automatically.";
}

/**
 * The single, deliberately pathless advisory attached when an ephemeral
 * reviewer modified its disposable worktree. Paths are never listed —
 * that would invite treating discarded writes as run output.
 */
export function ephemeralReviewWriteNotice(): string {
  return 'ephemeral_review note: the reviewer modified files in its disposable review worktree. '
    + 'Those changes are NOT part of the run output, will never be merged, and are discarded with '
    + 'the worktree (discard_run / GC). Only the text findings above survive.';
}

/**
 * Variant for the escaped-write case: the adapter's result claimed file
 * modifications but the review worktree shows none, so the writes went
 * somewhere OUTSIDE the disposable snapshot. Saying "contained and
 * discarded" would be false reassurance — this notice says what is
 * actually known. Unreachable for agy today (its adapter never reports
 * filesModified); guards any future ephemeral-worktree adapter.
 */
export function ephemeralReviewEscapedWriteNotice(): string {
  return 'ephemeral_review note: the reviewer reported file modifications, but none landed in its '
    + 'disposable review worktree — the writes may have gone somewhere OUTSIDE the snapshot '
    + '(e.g. an adapter scratch directory). Nothing was captured as run output and nothing will be '
    + 'merged; treat only the text findings above as the deliverable.';
}

/**
 * Message for a write-mode crew-worktree reject (adapter.requiresCrewWorktree).
 * Used when a write dispatch supplies a working_directory override for an
 * adapter that must stay inside its own allocated worktree.
 */
export function crewWorktreeRejectMessage(adapterName: string, workingDirectory: string): string {
  return `Agent "${adapterName}" runs write-mode dispatches only inside its own crew-allocated worktree; `
    + `refusing the working_directory override "${workingDirectory}". Write dispatches always get a fresh `
    + 'isolated worktree — omit working_directory. (Use read_only with working_directory to point a '
    + 'reviewer at another run, but this agent does not support read-only.)';
}

export function readOnlyAdvisoryWarning(adapterName: string): string {
  return `read_only advisory: adapter "${adapterName}" does not enforce a read-only filesystem sandbox. `
    + 'Crew will run it anyway for review/triage workflows, but the no-write contract relies on the prompt '
    + 'and the best-effort dirty-tree probe after the run.';
}

export async function captureRunBranchPointSnapshot(
  worktreeManager: WorktreeManager,
  runId: string,
  worktreePath: string,
  seedPaths?: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  return capturePathSignatureSnapshot(
    worktreePath,
    seedPaths ?? await worktreeManager.getModifiedFilesByRun(runId).catch(() => []),
  );
}

/**
 * Best-effort dirty-tree probe for read-only dispatches. Uses
 * `simple-git` so the call is cheap and matches the rest of the
 * codebase's git plumbing. Returns an empty array if the directory
 * isn't a git checkout (the agent had nothing to dirty in any
 * trackable way) or if status fails — the warning is purely
 * advisory.
 */
async function detectDirtyTree(workingDirectory: string): Promise<string[]> {
  // Lazy import to keep the planning path tree-shake-friendly.
  const { default: simpleGit } = await import('simple-git');
  try {
    const git = simpleGit(workingDirectory);
    const status = await git.status();
    const all = [
      ...status.modified,
      ...status.created,
      ...status.not_added,
      ...(status.deleted ?? []),
      ...(status.renamed ?? []).map((r) => r.to),
    ];
    return Array.from(new Set(all.filter((f) => f.length > 0)));
  } catch {
    return [];
  }
}

const SNAPSHOT_PATH_LIMIT = 1000;
const HASH_FILE_MAX_BYTES = 1024 * 1024;

async function capturePathSignatureSnapshot(
  workingDirectory: string,
  paths: readonly string[],
): Promise<Map<string, string>> {
  const snapshot = new Map<string, string>();
  const unique = Array.from(new Set(paths.filter((p) => p.trim().length > 0)))
    .sort()
    .slice(0, SNAPSHOT_PATH_LIMIT);
  const entries = await mapWithConcurrency(unique, 8, async (path) =>
    [path, await pathSignature(workingDirectory, path)] as const,
  );
  for (const [path, signature] of entries) snapshot.set(path, signature);
  return snapshot;
}

async function pathSignature(workingDirectory: string, relativePath: string): Promise<string> {
  const root = resolve(workingDirectory);
  const abs = resolve(root, relativePath);
  if (abs !== root && !abs.startsWith(`${root}${sep}`)) {
    return 'outside-worktree';
  }
  try {
    const st = await stat(abs);
    if (!st.isFile()) return `non-file:${st.size}:${Math.trunc(st.mtimeMs)}`;
    if (st.size > HASH_FILE_MAX_BYTES) {
      return `large-file:${st.size}:${Math.trunc(st.mtimeMs)}`;
    }
    const digest = await hashFileContent(abs);
    return `sha256:${digest}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    return `error:${err instanceof Error ? err.message : String(err)}`;
  }
}

function hashFileContent(path: string): Promise<string> {
  return new Promise((resolveHash, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolveHash(hash.digest('hex')));
  });
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await mapper(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}
