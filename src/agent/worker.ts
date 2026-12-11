import { createLogger, type Logger } from "../logging";
import type { Database } from "bun:sqlite";
import { recordedSubjectCancellationSafe } from "../storage/run-cancellation";
import { RunConflictError, RunFenceError, RunNotFoundError, type Claim, type RunKind, type RunRecord, type RunSources } from "../domain/run";
import type { OrdinaryCancellationJournal } from "../domain/run-protocol";
import type { Thought } from "../domain/thought";
import { SqliteAgentBindings } from "../storage/agent-binding";
import { SqliteRunOperations } from "../storage/run-operations";
import { SqliteRunProtocolRepository } from "../storage/run-protocol";
import { SqliteRunRepository } from "../storage/run";
import { SqliteRunWorkerState } from "../storage/run-worker";
import { screeningPolicy } from "../domain/connection-screening";
import { AgentBindingError, allowsNativeTools, assertBindingPermissions, managedToolAgent, normalizeBinding } from "./binding";
import type { AgentBinding, ExportCancellation, NativePhase, Observation, PersistedPrompt, WorkflowCancellation } from "./opencode-adapter";
import { initialNativeWorkflowPrompt, type MediaPath } from "./worker-prompts";
import { SqliteSearchPromptClock } from "../storage/search-prompt-clock";
import type { SearchClockDependencies } from "../domain/search-time";
import type { ExecutionOwnerLease } from "../storage/execution-owner";
import { SqliteSearchCleanup } from "../storage/search-cleanup";
import type { SearchAdmissionFact, SearchCleanupIdentity, SearchCleanupObservation } from "./search-cleanup-contract";
import { SqliteSearchRetention } from "../storage/search-retention";
import { assertRunNotRestoreFenced, isRunRestoreFenced } from "../storage/restore-fences";
import { assertRunLocallyTracked, isRunLocallyStopped } from "../storage/local-work-stop-fence";
import { SqliteEvolveExecution } from "../storage/evolve-execution";
import { initialIdeasPrompt } from "./evolve-prompts";
import { exportAgentForRun, SqliteExportTools } from "../storage/export-tools";
import { admitNativeWorkflowTools, readNativeWorkflowPolicy } from "../storage/native-workflow-tools-schema";
import { SqliteNativeWorkflowTools } from "../storage/native-workflow-tools";
import { SqliteSearchToolActions } from "../storage/search-tool-actions";
import { SqliteWeaveEvolveToolActions } from "../storage/weave-evolve-tool-actions";
import { immediate } from "../storage/transaction";
import { safeSharedOriginalPath, type NativeWorkflowActions } from "../domain/native-workflow-tools";

/** Native calls are outside SQLite transactions. Production supplies OpenCodeAdapter. */
export interface WorkerNative {
  ensureSession(claim: Claim, binding: AgentBinding): Promise<void>;
  /** Must commit the supplied bindings' "submit" phase before external dispatch. Prepared/queued therefore proves no dispatch. */
  submit(claim: Claim, binding: AgentBinding, prompt: PersistedPrompt, onAdmission?: (fact: SearchAdmissionFact) => void): Promise<void>;
  observe(claim: Claim, binding: AgentBinding, prompts: readonly PersistedPrompt[]): Promise<Observation>;
  cancel(runId: string, binding: AgentBinding, prompt: PersistedPrompt): Promise<"pending" | "settled">;
  cancelExport?(runId: string, binding: AgentBinding, prompt: PersistedPrompt): Promise<ExportCancellation>;
  cancelWorkflow?(runId: string, binding: AgentBinding, prompt: PersistedPrompt): Promise<WorkflowCancellation>;
  /** Cancellation-only sealed metadata; isolated ordinary fixtures need not implement this port. */
  cancelSearch?(identity: SearchCleanupIdentity, authorize: () => void): Promise<SearchCleanupObservation>;
}
/** Content supplied to a caller-neutral local pair judgment, not an agent read witness. */
export interface ScreeningThought {
  readonly id: string;
  readonly text: string;
}
export interface ScreeningPair {
  readonly thoughtA: ScreeningThought;
  readonly thoughtB: ScreeningThought;
}
/** The returned probability nominates a candidate; it is not evidence of a connection. */
export interface ConnectionScreeningPort {
  /** Stable identity of the judge configuration and question policy, not a process or claim identity. */
  readonly identity: string;
  judge(pair: ScreeningPair): Promise<number>;
}
const SCREENING_CONCURRENCY = 4;
interface WorkerOwnershipDependencies extends RunSources {
  readonly db: Database;
  readonly searchClock?: SearchClockDependencies;
  readonly executionOwner?: ExecutionOwnerLease;
  /** Daemon-owned resolver; the worker scopes source IDs before requesting an absolute shared-filesystem path. */
  readonly mediaPath?: (sourceId: string) => Promise<string>;
  /** Optional local pair judge. External calls must occur outside guarded storage transactions. */
  readonly connectionScreening?: ConnectionScreeningPort;
  /** No transport may claim a new workflow without its paired native tool integration. */
  readonly workflowTools?: "available" | "unavailable";
  /** Verified operator pairing, used only for new supported bindings. */
  readonly installationForNewBinding?: (run: RunRecord) => string | undefined;
}
export type WorkerDependencies = WorkerOwnershipDependencies & ({
  /** Bind the supplied bindings.assertActive to its receiver; it fences SQL claims/context and local pause around native calls. */
  readonly native: (bindings: SqliteAgentBindings) => WorkerNative;
  /** Select only for an unbound run; a persisted binding takes precedence on restart. */
  readonly bindingFor: (run: RunRecord) => AgentBinding | null;
} | {
  /** Configless runtime owns local retention/lifetime only: no native producer, selection or cleanup polling. */
  readonly native?: never;
  readonly bindingFor?: never;
});

class WorkerPaused extends RunFenceError {}
class WorkerRetired extends RunFenceError {}
/** The real adapter binds this actual method, so pause also fences its intermediate asynchronous callbacks. */
class WorkerBindings extends SqliteAgentBindings {
  constructor(db: Database, private readonly localFence: (runId: string) => void, logger: Logger,
    private readonly workflow: SqliteNativeWorkflowTools, executionOwner?: ExecutionOwnerLease) { super(db,logger,executionOwner); }
  override assertActive(claim: Claim, prompt?: PersistedPrompt, phase?: NativePhase): readonly PersistedPrompt[] | void {
    this.localFence(claim.runId);
    return super.assertActive(claim,prompt,phase);
  }
  override initialGuidance(claim: Claim, prompt: PersistedPrompt): string | null {
    this.localFence(claim.runId);
    return super.initialGuidance(claim,prompt);
  }
  override acknowledgeExportProtection(claim: Claim): void {
    this.localFence(claim.runId);
    super.acknowledgeExportProtection(claim);
  }
  acknowledgeWorkflowProtection(claim: Claim): void {
    this.localFence(claim.runId);
    this.workflow.acknowledgeProtection(claim);
  }
  override bind(runId: string, binding: AgentBinding, claim?: Claim, installationId?: string): void {
    this.localFence(runId);
    super.bind(runId,binding,claim,installationId);
  }
  override cancellationJournal(runId: string, prompt: PersistedPrompt): OrdinaryCancellationJournal {
    this.localFence(runId);
    return super.cancellationJournal(runId,prompt);
  }
  override assertCancellationJournal(journal: OrdinaryCancellationJournal): void {
    this.localFence(journal.runId);
    super.assertCancellationJournal(journal);
  }
}
const terminal = (run: RunRecord): boolean => ["completed","interrupted","failed"].includes(run.status);
interface RunFlight { readonly execution: Promise<void>; readonly cleanupTail: Promise<void>; retired: boolean }
type CancellationRetryCategory = "native-pending" | "binding-conflict" | "authority-fenced" | "native-unavailable" | "local-failure";
interface CancellationRetry {
  readonly generation: number;
  readonly delayMs: number;
  readonly finishedAt: number;
  readonly category: CancellationRetryCategory;
}
const CANCELLATION_RETRY_INITIAL_MS = 2_000;
const CANCELLATION_RETRY_MAX_MS = 60_000;

/** Manual polling seam; the daemon supervisor owns scheduling and can drive independent runs. */
export class RunWorker {
  private readonly logger: Logger;
  private readonly bindings: WorkerBindings;
  private readonly runs: SqliteRunRepository;
  private readonly steps: SqliteRunProtocolRepository;
  private readonly operations: SqliteRunOperations;
  private readonly searchClock: SqliteSearchPromptClock;
  private readonly state: SqliteRunWorkerState;
  private readonly exportTools: SqliteExportTools;
  readonly workflowToolBroker: SqliteNativeWorkflowTools;
  private readonly workflowActions: NativeWorkflowActions;
  private readonly evolve: SqliteEvolveExecution;
  private readonly owners = new Map<string,Claim>();
  private readonly flights = new Map<string,RunFlight>();
  // Technical cadence only. Durable journals remain authoritative; a new worker reconciles immediately after restart.
  private readonly cancellationRetries = new Map<string,CancellationRetry>();
  private readonly retirements = new Map<string,Promise<unknown>>();
  private readonly localStops = new Map<string,Promise<unknown>>();
  private readonly nativeMediaReads = new Map<string,Set<Promise<string>>>();
  private readonly cleanup: SqliteSearchCleanup;
  private retention: SqliteSearchRetention | undefined;
  private readonly cleanupListeners = new Set<() => void>();
  private readonly unavailable = new Set<string>();
  private readonly ensured = new Set<string>();
  private readonly sessionSubmissions = new Set<string>();
  /** Successful submit in this worker, not a saved run status or observed inbox item. */
  private readonly sessionQueueAcks = new Set<string>();
  private native: WorkerNative | undefined;
  private paused = false;
  constructor(private readonly dependencies: WorkerDependencies) {
    const {db} = dependencies;
    this.logger = dependencies.logger ?? createLogger();
    const search = new SqliteSearchToolActions(db,dependencies), writing = new SqliteWeaveEvolveToolActions(db,dependencies);
    const role = (run: RunRecord) => run.kind === "search" ? search : writing;
    this.workflowActions = {tools:run => role(run).tools(run),invoke:(context,tool,args) => role(context.run).invoke(context,tool,args),
      settle:context => role(context.run).settle(context)};
    this.searchClock = new SqliteSearchPromptClock(db,dependencies.now,dependencies.searchClock);
    this.workflowToolBroker = new SqliteNativeWorkflowTools(db,this.workflowActions,this.logger,this.searchClock);
    this.bindings = new WorkerBindings(db,runId => this.localFence(runId),this.logger,this.workflowToolBroker,dependencies.executionOwner);
    this.runs = new SqliteRunRepository(db,dependencies);
    this.steps = new SqliteRunProtocolRepository(db,this.logger,this.searchClock);
    this.operations = new SqliteRunOperations(db,dependencies);
    this.state = new SqliteRunWorkerState(db,dependencies,this.searchClock);
    this.exportTools = new SqliteExportTools(db,this.logger);
    this.evolve = new SqliteEvolveExecution(db,dependencies);
    this.cleanup = new SqliteSearchCleanup(db,dependencies.executionOwner,this.logger);
  }
  tick(runId: string, beforePoll?: () => Promise<void>): Promise<void> {
    if (this.paused || !this.dependencies.native || this.retirements.has(runId) || this.localStops.has(runId)) return Promise.resolve();
    const existing = this.flights.get(runId);
    if (existing) return existing.cleanupTail;
    // Defer execution until the in-flight entry exists; simultaneous polls share one boundary, not two submissions.
    const execution = Promise.resolve().then(async () => {
      if (this.paused) return;
      this.dependencies.executionOwner?.assertHeld();
      if (isRunRestoreFenced(this.dependencies.db,runId) || isRunLocallyStopped(this.dependencies.db,runId)) { this.forget(runId); return; }
      if (this.cleanup.isPurged(runId)) return; // Cancellation-only identity, never infer an execution run/binding from its outbox.
      if (beforePoll) await beforePoll();
      if (!this.paused && !this.flights.get(runId)?.retired) {
        this.dependencies.executionOwner?.assertHeld();
        if (isRunRestoreFenced(this.dependencies.db,runId)) { this.forget(runId); return; }
        await this.poll(runId);
      }
    });
    // The tail is registered with execution, and runs only after that actual promise settles. Never await it from poll/cancel.
    const cleanupTail = execution.then(() => this.cleanupRun(runId),async error => {
      await this.cleanupRun(runId); throw error;
    }).finally(() => this.flights.delete(runId));
    this.flights.set(runId,{execution,cleanupTail,retired:false});
    return cleanupTail;
  }
  private active(claim: Claim, prompt?: PersistedPrompt): void {
    if (this.paused) throw new WorkerPaused();
    this.bindings.assertActive(claim,prompt);
  }
  private localFence(runId: string): void {
    if (this.paused) throw new WorkerPaused();
    if (this.localStops.has(runId)) throw new RunFenceError("Local stop is joining entered work");
    if (this.flights.get(runId)?.retired) throw new WorkerRetired();
    this.dependencies.executionOwner?.assertHeld();
    assertRunNotRestoreFenced(this.dependencies.db,runId);
    assertRunLocallyTracked(this.dependencies.db,runId);
  }
  assertExportCallbackLive(runId: string): void { this.localFence(runId); }
  private sessionClaim(runId: string): Claim | null {
    const claim = this.owners.get(runId);
    if (!claim || !this.ensured.has(runId) || this.bindings.installation(runId) === null) return null;
    this.active(claim);
    const run = this.runs.get(runId), step = this.steps.steps(runId).at(-1);
    if (!run || !step || step.state !== "submitting" ||
        !(run.status === "running" || (run.status === "submitting" && this.sessionSubmissions.has(runId))) ||
        this.steps.cancellation(runId) !== "none") return null;
    return claim;
  }
  sessionToolNames(runId: string): readonly string[] | null {
    if (!this.sessionClaim(runId)) return null;
    if (this.runs.get(runId)?.kind === "export") return this.exportTools.sessionToolNames(runId);
    return this.workflowToolBroker.sessionToolNames(runId);
  }
  async invokeSessionTool(runId: string, tool: string, args: unknown): Promise<string | null> {
    const claim = this.sessionClaim(runId);
    if (!claim || !this.sessionToolNames(runId)?.includes(tool)) return null;
    if (this.runs.get(runId)?.kind === "export") return this.exportTools.invokeSession(claim,tool,args);
    return this.workflowToolBroker.invokeSession(claim,tool,args,() => {
      if (this.sessionClaim(runId) !== claim) throw new RunFenceError();
    },sourceId => this.resolveNativeMedia(runId,sourceId));
  }
  async resolveNativeMedia(runId: string, sourceId: string): Promise<string> {
    this.localFence(runId);
    const resolve = this.dependencies.mediaPath;
    if (!resolve) throw new RunConflictError("Retained original storage is unavailable");
    const reads = this.nativeMediaReads.get(runId) ?? new Set<Promise<string>>();
    const entered = Promise.resolve().then(() => {
      this.localFence(runId);
      return resolve(sourceId);
    });
    reads.add(entered);
    this.nativeMediaReads.set(runId,reads);
    try {
      const path = await entered;
      this.localFence(runId);
      return path;
    } finally {
      reads.delete(entered);
      if (reads.size === 0) this.nativeMediaReads.delete(runId);
    }
  }
  private transport(): WorkerNative {
    const factory = this.dependencies.native;
    if (!factory) throw new RunFenceError("Native execution is unconfigured");
    return this.native ??= factory(this.bindings);
  }
  private forget(runId: string): void {
    this.owners.delete(runId); this.ensured.delete(runId); this.sessionQueueAcks.delete(runId);
    this.searchClock.forget(runId);
    for (const key of this.unavailable) if (key.startsWith(`${runId}:`)) this.unavailable.delete(key);
  }
  private prompts(runId: string): readonly PersistedPrompt[] {
    return this.steps.steps(runId).map(step => {
      if (step.input === null) throw new RunConflictError("Exact historical prompt input is unavailable");
      return {promptId:step.promptId,input:step.input};
    });
  }
  private async poll(runId: string): Promise<void> {
    if (this.paused) return;
    let claim = this.owners.get(runId);
    let stage = "load-run";
    try {
      this.localFence(runId);
      const run = this.runs.get(runId);
      if (!run) { this.forget(runId); return; } // A locally deleted export/search owner cannot be reconstructed from a stale tick.
      if (run.kind !== "weave" && run.kind !== "evolve" && run.kind !== "export" && run.kind !== "search") return; // Import dispatch belongs to its separately authorized worker.
      if (terminal(run)) { this.forget(runId); return; }
      // Legacy Export retains history and explicit Stop/cancellation only. Never claim, publish, or convert it.
      if (run.kind === "export" && exportAgentForRun(this.dependencies.db,runId) === undefined) { this.forget(runId); return; }
      if (run.kind === "weave" && run.status === "queued" && !this.state.canDispatch(runId)) {
        this.logger.verbose("[worker] subject weave waiting",{runId});
        return;
      }
      if (run.kind !== "export") {
        if (this.dependencies.workflowTools !== "available") return;
        const db = this.dependencies.db;
        if (!readNativeWorkflowPolicy(db,runId)) {
          // No migration of any prepared/submitted legacy input. Seal only an untouched admission.
          if (run.status !== "queued" || run.generation !== 0 || this.steps.steps(runId).some(step => step.input !== null) ||
              this.bindings.get(runId) !== null) return;
          immediate(db,() => admitNativeWorkflowTools(db,run.id,this.workflowActions.tools(run),run.kind !== "search"));
        }
      }
      stage = "select-binding";
      let binding = this.bindings.get(runId);
      const installation = binding ? this.bindings.installation(runId) ?? undefined : this.dependencies.installationForNewBinding?.(run);
      if (!binding) {
        const selected = this.dependencies.bindingFor?.(Object.freeze({...run})) ?? null;
        if (selected === null) return; // No claim, preparation, client construction, or HTTP without configuration.
        binding = normalizeBinding(selected);
      }
      assertBindingPermissions(run.kind,binding);
      if (managedToolAgent(binding) === undefined) return;
      if (run.kind !== "export" && binding.workflowAgent !== readNativeWorkflowPolicy(this.dependencies.db,runId)?.agent) {
        throw new AgentBindingError("Selected workflow profile differs from its admitted run");
      }
      stage = "claim-run";
      if (!claim) { claim = this.runs.claim(runId); this.owners.set(runId,claim); }
      const owner = claim;
      stage = "load-step";
      this.active(owner);
      const step = this.steps.steps(runId).at(-1);
      if (!step) throw new RunConflictError("Run has no current step");
      const ideasOnly = run.kind === "evolve" && run.inputThoughtId === null; // The active claim required an explicit owner.
      if (step.input === null) {
        stage = "prepare-initial";
        if (ideasOnly) {
          this.evolve.prepare(owner,context => initialIdeasPrompt(context,binding));
          this.bindings.bind(runId,binding,owner,installation);
          return;
        }
        const context = run.kind === "search" ? null : this.state.initialContext(owner);
        const paths = context === null || (context.job.kind === "weave" && (context.job.purpose === "media-title-only" || context.job.purpose === "title-only"))
          ? [] : await this.mediaPaths(owner,run.kind,binding,context.thoughts);
        this.active(owner);
        const job = context?.job;
        const subject = context && job?.kind === "weave" && job.purpose !== "media-title-only" && job.purpose !== "title-only" && job.purpose !== "reinterpretation"
          ? context.thoughts.find(thought => thought.id === job.subjectId && thought.kind !== "media-original") : undefined;
        if (subject && this.state.ownsScreening(runId)) await this.screenConnections(owner,subject.id,this.dependencies.connectionScreening);
        this.active(owner);
        const prepared = this.state.prepareInitial(owner,context => initialNativeWorkflowPrompt(context,binding,paths),
          (context,nominations) => initialNativeWorkflowPrompt(context,binding,paths,nominations));
        if (prepared.input === null) return; // A skipped pair became unconnected; continue screening next tick.
        stage = "bind-session";
        this.bindings.bind(runId,binding,owner,installation);
        return;
      }
      stage = "bind-session";
      if (!this.bindings.get(runId)) { this.bindings.bind(runId,binding,owner,installation); return; }
      const prompt = {promptId:step.promptId,input:step.input};
      this.active(owner,prompt);
      if (step.envelope !== null || step.result !== null) throw new RunConflictError("Native workflow cannot consume assistant envelopes");
      // Entered runs remain observation-only on restart, even if their native session is now missing.
      if (!this.ensured.has(runId) && step.state === "prepared") {
        stage = "ensure-session";
        if ((await this.call(owner,prompt,"ensure session",() => this.transport().ensureSession(owner,binding))).ok) this.ensured.add(runId);
        return;
      }
      stage = "load-step";
      const current = this.runs.get(runId);
      if (!current) throw new RunConflictError();
      if (current.status === "queued" && step.state === "prepared") {
        stage = "submit";
        if (installation !== undefined) this.sessionSubmissions.add(runId);
        const submitted = await this.call(owner,prompt,"submit",() => this.transport().submit(owner,binding,prompt,
           run.kind !== "search" ? undefined : fact => {
             try { assertRunNotRestoreFenced(this.dependencies.db,runId); this.cleanup.recordAdmission(fact); }
             catch { this.logger.warning("[search cleanup] admission metadata remains uncertain",{runId,promptId:prompt.promptId}); }
           })).finally(() => this.sessionSubmissions.delete(runId));
        if (submitted.ok) {
          const status = this.runs.get(runId)?.status;
          if (status === "queued") {
            // An implementation that reports successful dispatch without durable intent violates WorkerNative's contract.
            // Fail closed instead of inventing uncertainty or allowing another dispatch on the next tick.
            throw new RunConflictError("Native submission succeeded without recording its intent");
          }
          if (installation !== undefined && status === "running") this.sessionQueueAcks.add(runId);
        }
        return;
      }
      // Recorded submission/native uncertainty is observation-only, even when native history is empty.
      stage = "observe";
      const prompts = this.prompts(runId);
      const observed = await this.call(owner,prompt,"observe",() => this.transport().observe(owner,binding,prompts));
      if (!observed.ok) {
        if (installation !== undefined) {
          this.ensured.delete(runId);
          this.sessionQueueAcks.delete(runId);
        }
        return;
      }
      const observation = observed.value;
      if (installation !== undefined) {
        // After restart, a saved running row is not a live grant until verified native history corroborates it.
        const retainQueueGrant = observation.state === "session-queued" && this.sessionQueueAcks.has(runId) && this.ensured.has(runId);
        if (!retainQueueGrant) this.sessionQueueAcks.delete(runId);
        if (observation.state === "running") this.ensured.add(runId);
        else if (!retainQueueGrant) this.ensured.delete(runId);
        if (observation.state === "session-settled") {
          stage = "settle-native-session";
          const state = run.kind === "export" ?
            this.exportTools.settleSession(owner,prompt.promptId,observation.outcome,observation.publicationReady) :
            this.workflowToolBroker.settleSession(owner,prompt.promptId,observation.outcome,observation.publicationReady);
          if (state !== "uncertain") this.forget(runId);
        }
        return;
      }
      if (binding.workflowAgent !== undefined) {
        if (observation.state === "workflow-settled") {
          stage = "settle-native-workflow";
          const state = this.workflowToolBroker.settle(owner,binding.sessionId,binding.serviceUrl,prompt.promptId,{
            outcome:observation.outcome,publicationReady:observation.publicationReady,occurrences:observation.occurrences,
          });
          if (state !== "uncertain") {
            this.logger.info("[native workflow tools] settlement committed",{runId,promptId:prompt.promptId,kind:run.kind,state});
            this.forget(runId);
          }
        }
        return;
      }
      if (binding.exportAgent !== undefined) {
        if (observation.state === "export-settled") {
          stage = "settle-native-export";
          const state = this.exportTools.settle(owner,binding.sessionId,binding.serviceUrl,prompt.promptId,observation.outcome,observation.occurrences);
          if (state !== "uncertain") {
            this.logger.info("[export tools] native Export settlement committed",{runId,promptId:prompt.promptId,state});
            this.forget(runId);
          }
        }
        return;
      }
    } catch (error) {
      if (this.paused) return;
      if (error instanceof RunNotFoundError && this.runs.get(runId) === null) { this.forget(runId); return; }
      if (error instanceof RunFenceError) {
        this.searchClock.forget(runId);
        const run = this.runs.get(runId);
        if (run && terminal(run)) this.forget(runId);
        return; // A newer worker owns an active run. This worker never reclaims it on a later poll.
      }
      if (!claim) throw error;
      const category = error instanceof AgentBindingError ? "binding"
        : error instanceof RunConflictError ? "run-conflict" : "unexpected";
      this.logger.error("[worker] local processing failed",{runId,generation:claim.generation,stage,category});
      try { this.active(claim); this.operations.fail(claim); this.forget(runId); }
      catch (failure) { if (!(failure instanceof RunFenceError)) throw failure; }
    }
  }
  private async screenConnections(claim: Claim, subjectId: string, port: ConnectionScreeningPort | undefined): Promise<void> {
    const candidateIds = this.state.beginScreening(claim,subjectId,port ? screeningPolicy(port.identity) : null);
    if (!port || candidateIds.length === 0) return;
    let next = 0, failed = false, failure: unknown;
    this.logger.verbose("[worker] screening attempt",{runId:claim.runId,generation:claim.generation});
    const consume = async () => {
      while (!failed && next < candidateIds.length) {
        const id = candidateIds[next++];
        if (id === undefined) return;
        try {
          this.localFence(claim.runId);
          const pair = this.state.screeningPair(claim,subjectId,id);
          if (!pair) { failed = true; return; }
          if ("kind" in pair) continue;
          if (pair.subject.text === null || pair.candidate.text === null) throw new Error("Screening eligibility changed");
          const score = await port.judge({thoughtA:{id:pair.subject.id,text:pair.subject.text},thoughtB:{id:pair.candidate.id,text:pair.candidate.text}});
          this.localFence(claim.runId);
          this.state.recordScreeningJudgment(claim,subjectId,id,score);
        } catch (error) {
          failed = true; failure = error;
          if (!(error instanceof RunFenceError)) {
            try { this.localFence(claim.runId); this.state.screeningFailed(claim); }
            catch (fence) { failure = fence; }
          }
        }
      }
    };
    await Promise.all(Array.from({length:Math.min(SCREENING_CONCURRENCY,candidateIds.length)},consume));
    this.active(claim);
    if (failed) {
      if (failure instanceof RunFenceError) throw failure;
      return;
    }
    this.logger.verbose("[worker] screening complete",{runId:claim.runId,generation:claim.generation});
  }
  private async mediaPaths(claim: Claim, kind: RunKind, binding: AgentBinding, thoughts: readonly Thought[]): Promise<readonly MediaPath[]> {
    if (kind !== "weave" && kind !== "evolve") return [];
    const paths: MediaPath[] = [];
    for (const thought of thoughts) {
      if (thought.kind !== "media-original") continue;
      this.active(claim);
      if (!allowsNativeTools(binding)) throw new RunConflictError("This saved session cannot open original files");
      const resolve = this.dependencies.mediaPath;
      if (!resolve) throw new RunConflictError("Retained original storage is unavailable");
      const context = {runId:claim.runId,sourceId:thought.mediaSource.id};
      this.logger.verbose("[worker] original path attempt",context);
      try {
        const path = await resolve(thought.mediaSource.id);
        this.active(claim);
        if (!safeSharedOriginalPath(path)) {
          throw new RunConflictError("Retained original path is unavailable");
        }
        paths.push({thoughtId:thought.id,path});
        this.logger.verbose("[worker] original path available",context);
      } catch (error) {
        this.active(claim);
        this.logger.warning("[worker] original path unavailable",context);
        throw error;
      }
    }
    return paths;
  }
  private async call<T>(claim: Claim, prompt: PersistedPrompt, operation: "ensure session" | "submit" | "observe", action: () => Promise<T>): Promise<{readonly ok:true;readonly value:T} | {readonly ok:false}> {
    this.active(claim,prompt);
    const key = `${claim.runId}:${operation}`;
    this.logger.verbose("[worker] native boundary attempt",{runId:claim.runId,promptId:prompt.promptId,generation:claim.generation,operation});
    try {
      const value = await action();
      this.active(claim,prompt);
      if (this.unavailable.delete(key)) this.logger.info("[worker] native service recovered", { runId: claim.runId, operation });
      this.logger.verbose("[worker] native boundary succeeded",{runId:claim.runId,promptId:prompt.promptId,generation:claim.generation,operation});
      return {ok:true,value};
    } catch (error) {
      if (this.paused || error instanceof RunFenceError) throw error;
      if (error instanceof AgentBindingError) { this.bindings.assertActive(claim,prompt,"quarantined"); throw error; }
      if (!this.unavailable.has(key)) {
        this.unavailable.add(key);
        this.logger.warning("[worker] native service unavailable", { runId: claim.runId, operation });
      } else this.logger.verbose("[worker] native boundary remains unavailable",{runId:claim.runId,operation});
      if (operation === "submit") this.state.submissionFailed(claim,prompt.promptId);
      return {ok:false};
    }
  }
  private async cancel(run: RunRecord): Promise<void> {
    // Called only by this run's registered cleanup tail after its actual execution promise has joined.
    if (run.kind === "search") return;
    if (this.paused || !["interrupted","failed"].includes(run.status)) return;
    if (isRunRestoreFenced(this.dependencies.db,run.id)) return;
    const cancellation = this.steps.cancellation(run.id);
    if (cancellation !== "pending" && !(["weave","evolve"].includes(run.kind) && cancellation === "settled" && !recordedSubjectCancellationSafe(this.dependencies.db,run.id))) {
      this.cancellationRetries.delete(run.id); return;
    }
    if (this.state.settleUnsubmitted(run.id)) { this.cancellationRetries.delete(run.id); return; }
    const binding = this.bindings.get(run.id);
    if (!binding) return;
    const step = this.steps.steps(run.id).at(-1);
    if (!step || step.input === null) return; // Unknown legacy input/binding is never fabricated for cleanup.
    const now = Date.parse(this.dependencies.now());
    if (!Number.isFinite(now)) return; // Invalid local time cannot authorize an unbounded native retry loop.
    const previous = this.cancellationRetries.get(run.id);
    const retry = previous?.generation === run.generation ? previous : undefined;
    if (!retry) this.cancellationRetries.delete(run.id);
    else if (now < retry.finishedAt) {
      // Rebase a backwards wall-clock jump instead of waiting longer than the bounded technical delay.
      this.cancellationRetries.set(run.id,{...retry,finishedAt:now}); return;
    } else if (now - retry.finishedAt < retry.delayMs) return;
    this.logger.verbose("[worker] cancellation attempt",{runId:run.id,promptId:step.promptId,generation:run.generation});
    let stage = "journal";
    try {
      const journal = this.bindings.cancellationJournal(run.id,{promptId:step.promptId,input:step.input});
      stage = "native";
      const native = this.transport(), prompt = {promptId:step.promptId,input:step.input};
      const result = this.bindings.installation(run.id) !== null ? await native.cancel(run.id,binding,prompt)
        : binding.workflowAgent !== undefined ? await native.cancelWorkflow?.(run.id,binding,prompt) ?? "pending"
        : binding.exportAgent !== undefined ? await native.cancelExport?.(run.id,binding,prompt) ?? "pending"
          : await native.cancel(run.id,binding,prompt);
      this.localFence(run.id);
      if (result !== "pending") {
        stage = "settlement";
        this.state.settleOrdinaryCancellation(journal,binding,
          result !== "settled" && result.state === "export-settled" ? result.occurrences : undefined,
          result !== "settled" && result.state === "workflow-settled" ? result.occurrences : undefined);
        this.cancellationRetries.delete(run.id);
      } else this.deferCancellation(run,now,"native-pending");
      this.logger.verbose("[worker] cancellation outcome",{runId:run.id,promptId:step.promptId,state:result === "pending" ? "pending" : "settled"});
    } catch (error) {
      if (this.paused) return;
      const category = error instanceof AgentBindingError ? "binding-conflict" : error instanceof RunFenceError ? "authority-fenced"
        : stage === "native" ? "native-unavailable" : "local-failure";
      this.deferCancellation(run,now,category);
    }
  }
  private deferCancellation(run: RunRecord, startedAt: number, category: CancellationRetryCategory): void {
    const previous = this.cancellationRetries.get(run.id);
    const delayMs = Math.min(previous ? previous.delayMs * 2 : CANCELLATION_RETRY_INITIAL_MS,CANCELLATION_RETRY_MAX_MS);
    const finishedAt = Date.parse(this.dependencies.now());
    this.cancellationRetries.set(run.id,{generation:run.generation,delayMs,finishedAt:Number.isFinite(finishedAt) ? finishedAt : startedAt,category});
    const context = {runId:run.id,generation:run.generation,category,retryAfterMs:delayMs};
    if (!previous || previous.category !== category) this.logger.warning("[worker] cancellation remains pending",context);
    else this.logger.verbose("[worker] cancellation retry deferred",context);
  }
  private async cleanupRun(runId: string): Promise<void> {
    if (this.paused || !this.dependencies.native) return;
    if (this.localStops.has(runId) || isRunLocallyStopped(this.dependencies.db,runId)) {
      this.forget(runId); this.cancellationRetries.delete(runId); return;
    }
    this.dependencies.executionOwner?.assertHeld();
    if (isRunRestoreFenced(this.dependencies.db,runId)) { this.forget(runId); this.cancellationRetries.delete(runId); return; }
    const run = this.runs.get(runId);
    if (run?.kind === "search" || !run) { this.cancellationRetries.delete(runId); await this.cleanupSearch(runId); return; }
    if (terminal(run)) { this.forget(runId); await this.cancel(run); }
    else this.cancellationRetries.delete(runId);
  }
  private async cleanupSearch(runId: string): Promise<void> {
    if (this.paused || !this.dependencies.native) return;
    try {
      assertRunNotRestoreFenced(this.dependencies.db,runId);
      const identity = this.cleanup.prepare(runId);
      if (!identity || this.paused || !this.cleanup.drained(identity)) return;
      const native = this.transport();
      if (!native.cancelSearch) return;
      const authorize = () => {
        if (this.paused) throw new WorkerPaused();
        this.localFence(runId);
        assertRunNotRestoreFenced(this.dependencies.db,runId);
        this.cleanup.authorize(identity);
      };
      authorize();
      const observed = await native.cancelSearch(identity,authorize);
      authorize();
      this.cleanup.observed(identity,observed);
    } catch {
      this.logger.verbose("[search cleanup] cancellation remains pending",{runId});
    }
  }
  /** Trusted retention hook; this is not cancellation or a change to execution ownership. */
  forgetSearchClock(runId: string): void { this.searchClock.forget(runId); }
  /** Gate synchronously, then join the captured execution AND cleanup tail; never await a newly-created lane or self. */
  stopLocalTracking<T>(runId:string,commit:()=>T):Promise<T> {
    const preceding=this.localStops.get(runId), flight=this.flights.get(runId);
    const mediaReads = [...(this.nativeMediaReads.get(runId) ?? [])];
    const operation=Promise.resolve().then(async () => {
      if (preceding) await preceding.catch(() => {});
      if (flight) await flight.cleanupTail.catch(() => {});
      if (mediaReads.length) await Promise.allSettled(mediaReads);
      if (this.paused) throw new WorkerPaused();
      this.dependencies.executionOwner?.assertHeld();
      const result=commit();
      this.forget(runId); this.cancellationRetries.delete(runId);
      return result;
    });
    this.localStops.set(runId,operation);
    return operation.finally(() => { if (this.localStops.get(runId) === operation) this.localStops.delete(runId); });
  }
  /** Join this run's real execution, then commit synchronously while new ticks are excluded. */
  retireWeave<T>(runId: string, commit: () => T): Promise<T> {
    const preceding = this.retirements.get(runId);
    const flight = this.flights.get(runId);
    const operation = Promise.resolve().then(async () => {
      if (preceding) await preceding.catch(() => {});
      if (flight) await flight.execution;
      if (this.paused) throw new RunFenceError("Worker is paused");
      this.dependencies.executionOwner?.assertHeld();
      return commit();
    });
    this.retirements.set(runId,operation);
    return operation.finally(() => { if (this.retirements.get(runId) === operation) this.retirements.delete(runId); });
  }
  /** Local ownership does not require a native port. A fixture without a deployed lease cannot authorize bound purge. */
  searchRetention(): SqliteSearchRetention | null {
    const owner = this.dependencies.executionOwner;
    if (!owner) return null;
    return this.retention ??= SqliteSearchRetention.forWorker(this.dependencies.db,owner,ids => {
      for (const id of ids) {
        const lane = this.flights.get(id);
        if (lane) lane.retired = true; // Capture/retain its existing execution and cleanup promises, never delete or self-join them.
        this.forget(id);
      }
      if (!this.paused) for (const notify of this.cleanupListeners) {
        try { notify(); } catch { this.logger.warning("[search cleanup] scanner notification deferred"); }
      }
    },this.logger);
  }
  onSearchCleanupAvailable(notify: () => void): () => void {
    if (this.paused) return () => {};
    this.cleanupListeners.add(notify);
    return () => { this.cleanupListeners.delete(notify); };
  }
  /** Join actual execution and serialized cleanup tails after admission is paused, including direct non-supervisor ticks. */
  async drain(): Promise<readonly PromiseSettledResult<void>[]> {
    if (!this.paused) throw new RunConflictError("Worker drain requires pause");
    const pathReads = [...this.nativeMediaReads.values()].flatMap(reads => [...reads]);
    return Promise.allSettled([...this.flights.values()].map(flight => flight.cleanupTail)
      .concat(pathReads.map(read => read.then(() => {},() => {})))); // Callback owns and reports path refusal.
  }
  /** Local shutdown only: never a user Stop. */
  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.cancellationRetries.clear();
    this.searchClock.clear();
    this.cleanupListeners.clear();
    this.logger.verbose("[worker] paused",{ownedRuns:this.owners.size,activeTicks:this.flights.size});
  }
}
