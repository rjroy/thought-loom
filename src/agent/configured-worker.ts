import { createLogger, type Logger } from "../logging";
import type { Database } from "bun:sqlite";
import { getNativeTools, type AgentConfig, type NativeToolsConfig } from "../daemon/agent-config";
import { RunFenceError, type RunSources } from "../domain/run";
import { normalizeBinding, validateServiceUrl } from "./binding";
import { AgentUnavailableError } from "./errors";
import { OpenCodeAdapter, type AgentBinding, type PublicClient, type ResolvedAgentService } from "./opencode-adapter";
import type { SupervisedWorker } from "./supervisor";
import { RunWorker, type ConnectionScreeningPort, type WorkerNative } from "./worker";
import { SqliteAgentBindings } from "../storage/agent-binding";
import { SqliteRunRepository } from "../storage/run";
import { SqliteAgenticExports } from "../storage/agentic-export";
import { MarkdownImportWorker, type ImportNative } from "./import-worker";
import { searchRunEffort } from "../storage/search-initial-context";
import type { SearchClockDependencies } from "../domain/search-time";
import type { ExecutionOwnerLease } from "../storage/execution-owner";
import type { SqliteSearchRetention } from "../storage/search-retention";
import { assertRunNotRestoreFenced, isRunRestoreFenced } from "../storage/restore-fences";
import { assertImportRunNotRestoreFenced } from "../storage/import-authority";
import { exportAgentForRun } from "../storage/export-tools";
import { exportToolPermissions } from "../domain/export-tools";
import { nativeWorkflowPermissions } from "../domain/native-workflow-tools";
import { readNativeWorkflowPolicy } from "../storage/native-workflow-tools-schema";
import { isProvenUnmanagedNativeSession, lookupNativeSessionOwnership } from "../storage/native-session-ownership";

export interface ConfiguredWorkerDependencies extends RunSources {
  readonly db: Database;
  readonly config: AgentConfig;
  readonly resolve: (config: AgentConfig) => Promise<ResolvedAgentService>;
  readonly client: (service: ResolvedAgentService) => PublicClient;
  readonly searchClock?: SearchClockDependencies;
  /** Runtime-owned capability. Direct isolated worker fixtures do not acquire a deployed daemon lease. */
  readonly executionOwner?: ExecutionOwnerLease;
  /** Resolve originals from the daemon-owned store shared with OpenCode. */
  readonly mediaPath?: (sourceId: string) => Promise<string>;
  readonly connectionScreening?: ConnectionScreeningPort;
}

/** One worker and one lazy attachment snapshot; no SDK/service work at construction or daemon readiness. */
export class ConfiguredRunWorker implements SupervisedWorker {
  readonly importWorker: MarkdownImportWorker;
  private readonly logger: Logger;
  private unavailable = false;
  private readonly worker: RunWorker;
  private readonly bindings: SqliteAgentBindings;
  private readonly runs: SqliteRunRepository;
  private readonly exports: SqliteAgenticExports;
  private readonly pairing: NativeToolsConfig | undefined;
  private service: ResolvedAgentService | undefined;
  private resolving: Promise<void> | undefined;
  private paused = false;
  constructor(private readonly dependencies: ConfiguredWorkerDependencies) {
    this.logger = dependencies.logger ?? createLogger();
    this.bindings = new SqliteAgentBindings(dependencies.db,this.logger,dependencies.executionOwner);
    this.runs = new SqliteRunRepository(dependencies.db,dependencies);
    this.exports = new SqliteAgenticExports(dependencies.db,dependencies);
    const pairing = getNativeTools(dependencies.config);
    this.pairing = pairing;
    this.importWorker=new MarkdownImportWorker({...dependencies,native:(bindings,localFence) => {
      let adapter: OpenCodeAdapter | undefined;
      const owned=async (runId: string, binding: AgentBinding): Promise<OpenCodeAdapter> => {
        assertImportRunNotRestoreFenced(dependencies.db,runId);
        localFence({runId}); this.assertOwner(); await this.resolve(); localFence({runId}); this.assertOwner();
        assertImportRunNotRestoreFenced(dependencies.db,runId);
        const service=this.service;
        if (this.paused || !service || service.url!==binding.serviceUrl) throw new AgentUnavailableError("Import-owned service is unavailable");
        if (!adapter) {
          try { adapter=new OpenCodeAdapter(dependencies.client(service),bindings,{ordinary:bindings.assertActive.bind(bindings),import:localFence,runtime:() => this.assertOwner()},this.logger); }
          catch { throw new AgentUnavailableError("Import client is unavailable"); }
        }
        return adapter;
      };
      const native: ImportNative={
        bindingFor:async run => {
          assertImportRunNotRestoreFenced(dependencies.db,run.id);
          localFence({runId:run.id}); this.assertOwner(); await this.resolve(); localFence({runId:run.id}); this.assertOwner();
          assertImportRunNotRestoreFenced(dependencies.db,run.id);
          const service=this.service, config=dependencies.config;
          if (!service || this.paused) throw new AgentUnavailableError("Import agent service is unavailable");
          const variant=config.effort.standard;
          return normalizeBinding({sessionId:run.sessionId,serviceUrl:service.url,location:{directory:config.directory},
            model:{...config.model,...(variant===null ? {} : {variant})},permissions:[{action:"*",resource:"*",effect:"deny"}],protocolVersion:1});
        },
        ensureSession:async (claim,binding,prompt) => (await owned(claim.runId,binding)).ensureImportSession(claim,binding,prompt),
        submit:async (claim,binding,prompt) => (await owned(claim.runId,binding)).submitImport(claim,binding,prompt),
        observe:async (claim,binding,prompts) => (await owned(claim.runId,binding)).observeImport(claim,binding,prompts),
        cancel:async (claim,binding,prompt) => (await owned(claim.runId,binding)).cancelImport(claim,binding,prompt),
      };
      return native;
    }});
     this.worker = new RunWorker({...dependencies,workflowTools:dependencies.config.exportTools || pairing ? "available" : "unavailable",
       installationForNewBinding:() => pairing?.installationId,
      bindingFor:run => {
      if (run.kind !== "weave" && run.kind !== "evolve" && run.kind !== "export" && run.kind !== "search") return null;
      const effort = run.kind === "search" ? searchRunEffort(dependencies.db,run.id) : run.kind === "export" ? this.exports.intent(run.id)?.effort : "standard";
      if (effort === undefined || effort === null) return null; // Unknown legacy intent is blocked, never assigned an invented effort/question.
      const service = this.service;
      if (!service) return null;
      const config = dependencies.config;
      const variant = config.effort[effort];
      const exportAgent = run.kind === "export" ? exportAgentForRun(dependencies.db,run.id) : undefined;
      const workflow = run.kind === "export" ? null : readNativeWorkflowPolicy(dependencies.db,run.id);
      const exportRoute = config.exportTools;
      const paired = pairing !== undefined;
      if ((!paired && exportRoute === undefined) || (exportAgent === undefined && workflow === null)) return null;
      return normalizeBinding({sessionId:run.sessionId,serviceUrl:service.url,location:{directory:(paired ? undefined : exportRoute?.directory) ?? config.directory},
        // The stored shape still requires a model reference; paired execution never sends it to OpenCode.
        model:paired ? config.model : {...(exportRoute?.model ?? config.model),...(variant === null ? {} : {variant})},
        permissions:workflow === null ? exportToolPermissions : nativeWorkflowPermissions(workflow.tools,workflow.nativeTools === true),
        protocolVersion:1,
        ...(exportAgent === undefined ? {} : {exportAgent}),...(workflow === null ? {} : {workflowAgent:workflow.agent})});
    },native:bindings => {
      let adapter: OpenCodeAdapter | undefined;
       const owned = async (runId: string, binding: AgentBinding, sealedInstallation?: string): Promise<OpenCodeAdapter> => {
        this.assertOwner();
        assertRunNotRestoreFenced(dependencies.db,runId);
        await this.resolve();
        this.assertOwner();
        assertRunNotRestoreFenced(dependencies.db,runId);
        const service = this.service;
        // Never retarget a persisted session or send a newly selected endpoint's credentials to an old endpoint.
        if (this.paused || !service || service.url !== binding.serviceUrl) throw new AgentUnavailableError("Run-owned service is unavailable");
        const installation = sealedInstallation ?? bindings.installation?.(runId) ?? null;
        const configured = dependencies.config.service;
        if (installation !== null && (installation !== pairing?.installationId ||
            ("url" in configured && configured.url !== service.url))) {
          throw new AgentUnavailableError("Run-owned installation pairing is unavailable");
        }
        return adapter ??= new OpenCodeAdapter(dependencies.client(service),bindings,{ordinary:bindings.assertActive.bind(bindings),
          import:() => { throw new RunFenceError("Import authority is not available on the ordinary transport"); },runtime:() => this.assertOwner(),
          ...(pairing === undefined ? {} : {installationId:pairing.installationId})},this.logger);
      };
      const enabled = (runId: string) => {
        if ((bindings.installation?.(runId) ?? null) === null && dependencies.config.exportTools === undefined) {
          throw new AgentUnavailableError("Native workflow callback configuration is unavailable");
        }
      };
      const native: WorkerNative = {
        ensureSession:async (claim,binding) => { enabled(claim.runId); return (await owned(claim.runId,binding)).ensureSession(claim,binding); },
        submit:async (claim,binding,prompt,onAdmission) => { enabled(claim.runId); return (await owned(claim.runId,binding)).submit(claim,binding,prompt,onAdmission); },
        observe:async (claim,binding,prompts) => { enabled(claim.runId); return (await owned(claim.runId,binding)).observe(claim,binding,prompts); },
        cancel:async (runId,binding,prompt) => (await owned(runId,binding)).cancel(runId,binding,prompt),
        cancelExport:async (runId,binding,prompt) => (await owned(runId,binding)).cancelExport(runId,binding,prompt),
        cancelWorkflow:async (runId,binding,prompt) => (await owned(runId,binding)).cancelWorkflow(runId,binding,prompt),
        cancelSearch:async (identity,authorize) => {
          authorize();
           const adapter = await owned(identity.runId,identity.binding,identity.manifest.version === 3 ? identity.manifest.installationId : undefined);
          authorize();
          return adapter.cancelSearch(identity,authorize);
        },
      };
      return native;
    }});
  }
  private assertOwner(): void { this.dependencies.executionOwner?.assertHeld(); }
  async exportCallbackService(): Promise<string> {
    if (this.paused || !this.dependencies.config.exportTools) throw new RunFenceError("Native Export callback is disabled");
    await this.resolve();
    const service = this.service;
    if (this.paused || !service) throw new RunFenceError("Native Export service is unavailable");
    this.assertOwner();
    return service.url;
  }
  assertExportCallbackLive(runId: string): void { this.worker.assertExportCallbackLive(runId); }
  private sessionOwnership(installation: string, sessionId: string) {
    if (installation !== this.pairing?.installationId) return {state:"unproven"} as const;
    return lookupNativeSessionOwnership(this.dependencies.db,installation,sessionId);
  }
  isStandaloneSession(installation: string, sessionId: string): boolean {
    const config = this.pairing;
    this.assertOwner();
    return !this.paused && config?.installationId === installation && config.standaloneReads === true &&
      isProvenUnmanagedNativeSession(this.dependencies.db,installation,sessionId);
  }
  sessionToolNames(installation:string,sessionId:string) {
    const owner = this.sessionOwnership(installation,sessionId);
    return owner.state === "bound" ? this.worker.sessionToolNames(owner.runId) : null;
  }
  invokeSessionTool(installation:string,sessionId:string,tool:string,args:unknown) {
    const owner = this.sessionOwnership(installation,sessionId);
    return owner.state === "bound" ? this.worker.invokeSessionTool(owner.runId,tool,args) : null;
  }
  get workflowToolBroker() { return this.worker.workflowToolBroker; }
  resolveNativeMedia(runId: string, sourceId: string): Promise<string> { return this.worker.resolveNativeMedia(runId,sourceId); }
  private resolve(): Promise<void> {
    this.assertOwner();
    if (this.service) return Promise.resolve();
    if (!this.resolving) this.resolving = (async () => {
      this.logger.verbose("[agent runtime] resolve service attempt");
      try {
        const selected = await this.dependencies.resolve(this.dependencies.config);
        this.assertOwner();
        if (this.paused) return;
        const url = validateServiceUrl(selected.url);
        const configured = this.dependencies.config.service;
        // The resolver returns the original pin spelling, not a replacement binding identity.
        if ("url" in configured && configured.discover === true && (url !== configured.url || selected.token !== undefined)) {
          throw new AgentUnavailableError("Pinned agent service is unavailable");
        }
        const headers = selected.headers === undefined ? undefined : Object.freeze(Object.fromEntries(new Headers(selected.headers)));
        this.service = Object.freeze({url,...(headers === undefined ? {} : {headers}),...(selected.token === undefined ? {} : {token:selected.token})});
        this.logger.verbose("[agent runtime] resolve service succeeded");
        if (this.unavailable) { this.unavailable = false; this.logger.info("[agent runtime] service available"); }
      } catch (error) {
        if (error instanceof RunFenceError) throw error;
        if (!this.unavailable) { this.unavailable = true; this.logger.warning("[agent runtime] service unavailable"); }
        else this.logger.verbose("[agent runtime] service remains unavailable");
        throw new AgentUnavailableError("Configured agent service is unavailable");
      }
    })().finally(() => { this.resolving = undefined; });
    return this.resolving;
  }
  private async beforePoll(runId: string): Promise<void> {
    if (this.paused) return;
    if (isRunRestoreFenced(this.dependencies.db,runId)) return;
    const run = this.runs.get(runId);
    if (run && run.kind !== "weave" && run.kind !== "evolve" && run.kind !== "export" && run.kind !== "search") return;
    // Canonical local output and terminal cleanup without a binding do not require discovery or a network connection.
    const selectable = run && (this.dependencies.config.exportTools !== undefined || this.pairing !== undefined) &&
      (run.kind !== "export" || exportAgentForRun(this.dependencies.db,runId) !== undefined);
    if (selectable && ["queued","submitting","running","uncertain"].includes(run.status) && !this.bindings.get(runId)) {
      try { await this.resolve(); } catch (error) { if (error instanceof RunFenceError) throw error; } // A later poll retries unavailable discovery.
    }
  }
  tick(runId: string): Promise<void> { return this.worker.tick(runId,() => this.beforePoll(runId)); }
  retireWeave<T>(runId: string, commit: () => T): Promise<T> { return this.worker.retireWeave(runId,commit); }
  stopLocalTracking<T>(runId:string,commit:()=>T):Promise<T> { return this.worker.stopLocalTracking(runId,commit); }
  searchRetention(): SqliteSearchRetention | null { return this.worker.searchRetention(); }
  onSearchCleanupAvailable(notify: () => void): () => void { return this.worker.onSearchCleanupAvailable(notify); }
  pause(): void { this.paused = true; this.worker.pause(); this.importWorker.pause(); }
  /** Final run-lane/shared-resolver join after listener producers finish; the import driver owns its file lanes. */
  async drain(): Promise<readonly PromiseSettledResult<void>[]> {
    this.pause();
    const [runs,resolution,imports] = await Promise.all([this.worker.drain(),Promise.allSettled(this.resolving ? [this.resolving] : []),this.importWorker.drain()]);
    return [...runs,...resolution,...imports];
  }
  /** Trusted retention hook; clears timing metadata only, never native work or run authority. */
  forgetSearchClock(runId: string): void { this.worker.forgetSearchClock(runId); }
}
