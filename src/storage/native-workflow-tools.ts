import type { Database } from "bun:sqlite";
import { malformedNativeWorkflowCallDigest, nativeWorkflowArgumentsMaxBytes, nativeWorkflowDigest, nativeWorkflowModelContext,
  nativeWorkflowNames, nativeWorkflowOccurrenceKey, nativeWorkflowOperationId, nativeWorkflowResultMaxBytes, nativeWorkflowToolResponseBody,
  NativeWorkflowRefusal, safeSharedOriginalPath, type NativeWorkflowAcceptedResult, type NativeWorkflowActions, type NativeWorkflowDispatch, type NativeWorkflowEffect,
  type NativeWorkflowMediaOriginal, type NativeWorkflowModelContext, type NativeWorkflowOccurrence, type NativeWorkflowOccurrenceKey,
  type NativeWorkflowPublication, type NativeWorkflowReceiptIdentity, type NativeWorkflowRequestKey, type NativeWorkflowResultWitness,
  type NativeWorkflowSettlement, type NativeWorkflowSettlementContext, type NativeWorkflowTerminalEvidence, type NativeWorkflowToolCall } from "../domain/native-workflow-tools";
import { RunConflictError, RunFenceError, RunForbiddenError, type Claim, type RunRecord, type RunSources } from "../domain/run";
import { protocolJson, ProtocolValidationError, type RunStep } from "../domain/run-protocol";
import type { SearchClockContext } from "../domain/search-time";
import { record, ValidationError } from "../domain/validation";
import { isRunLocallyStopped } from "./local-work-stop-fence";
import { hasRetainedNativeSession } from "./native-session-ownership";
import { nativeSearchClockIssueTable, readNativeWorkflowPolicy, type SavedNativeWorkflowPolicy } from "./native-workflow-tools-schema";
import { isRunRestoreFenced } from "./restore-fences";
import { SqliteRunAggregate } from "./run-aggregate";
import { retainedNativeSearchClock, type SqliteSearchPromptClock } from "./search-prompt-clock";
import { immediate } from "./transaction";
import { sessionActionId, SqliteNativeSessionActions } from "./native-session-actions";

interface ToolRun {
  readonly run: RunRecord;
  readonly step: RunStep;
  readonly policy: SavedNativeWorkflowPolicy;
}
interface Lease { readonly results: string; readonly toolsEnabled: number }
interface Receipt extends NativeWorkflowReceiptIdentity {
  readonly requestId: string;
  readonly ordinal: number;
  readonly operationId: string;
  readonly argumentsSha256: string;
  readonly disposition: "accepted" | "refused-no-effect";
  readonly content: string | null;
  readonly contentSha256: string | null;
  readonly evidence: string | null;
  readonly publication: string | null;
}
const receiptColumns = `message_id AS messageId,tool_call_id AS toolCallId,request_id AS requestId,ordinal,operation_id AS operationId,
  tool,arguments_sha256 AS argumentsSha256,disposition,content,content_sha256 AS contentSha256,evidence_json AS evidence,publication_json AS publication`;
const executionStatuses = ["submitting","running","uncertain"];
const enteredStates = ["submitting","uncertain"];
const correction = (code: string): string => protocolJson({ok:false,code});
class UncertainSettlement extends Error {}
const sessionReadNames = new Set(["thoughtloom_search","thoughtloom_read_thought","thoughtloom_read_connection","thoughtloom_read_response",
  "thoughtloom_find_thoughts","thoughtloom_related_thoughts","thoughtloom_read_search_conversation","thoughtloom_list_discoveries","thoughtloom_normalize_time_range"]);
class SessionMediaPreflight extends Error { constructor(readonly original: NativeWorkflowMediaOriginal) { super("Resolve paired original"); } }
interface MediaIntent extends NativeWorkflowMediaOriginal {
  readonly runId: string;
  readonly generation: number;
  readonly promptId: string;
  readonly requestId: string;
  readonly operationId: string;
  readonly argumentsDigest: string;
}
class NativeMediaPreflight extends Error { constructor(readonly intent: MediaIntent) { super("Resolve retained original"); } }
type MediaLookup = "preflight" | {readonly intent: MediaIntent; readonly path: string | null};

function acceptedResult(row: Receipt): NativeWorkflowAcceptedResult {
  const {tool,evidence} = row;
  return {tool,evidence:evidence === null ? null : record(JSON.parse(evidence))};
}

/** One native prompt. Leases, scoped effects, exact replay and terminal publication share the owning run transaction. */
export class SqliteNativeWorkflowTools extends SqliteRunAggregate {
  private readonly sessionActions: SqliteNativeSessionActions;
  constructor(db: Database, private readonly actions: NativeWorkflowActions, logger?: RunSources["logger"],
    private readonly searchClock?: SqliteSearchPromptClock) {
    super(db,logger);
    this.sessionActions = new SqliteNativeSessionActions(db);
  }

  private sessionOwner(run: RunRecord): ToolRun | null {
    const binding = this.db.query(`SELECT 1 FROM agent_bindings b JOIN native_workflow_tool_runs t
      ON b.run_id=t.run_id AND b.permissions_json=t.permissions_json
      JOIN native_session_ownership o ON o.installation_id=b.installation_id AND o.session_id=b.session_id
      JOIN runs r ON r.id=b.run_id AND r.session_id=b.session_id
      WHERE b.run_id=? AND b.protocol_version=1 AND t.protected=0 AND r.cancellation_state='none'`).get(run.id);
    const policy = binding === null ? null : readNativeWorkflowPolicy(this.db,run.id);
    if (!policy || protocolJson(nativeWorkflowNames(this.actions.tools(run))) !== protocolJson(policy.tools)) return null;
    const owner = {run,policy,step:this.currentStep(run.id)};
    return this.coherent(owner) && enteredStates.includes(owner.step.state) && executionStatuses.includes(run.status) ? owner : null;
  }
  sessionToolNames(runId: string): readonly string[] | null {
    const run = this.loadRun(runId), owner = run && this.sessionOwner(run);
    return owner ? this.sessionActions.staged(runId) ? [] : owner.policy.tools : null;
  }
  private sessionResults(runId: string): readonly NativeWorkflowAcceptedResult[] {
    return this.sessionActions.accepted(runId).flatMap(({tool,thoughtId}) =>
      thoughtId === null ? [] : [{tool,evidence:{thoughtId}}]);
  }
  async invokeSession(claim: Claim, tool: string, args: unknown, guard: () => void,
    resolveMedia: (sourceId:string) => Promise<string>): Promise<string | null> {
    const invoke = (media?: {readonly original:NativeWorkflowMediaOriginal;readonly path:string}): string | NativeWorkflowMediaOriginal | null => {
      guard();
      return this.guardedExecution("invoke paired workflow tool",claim,(run,visible) => {
        const owner = this.sessionOwner(run), initialThoughtIds = owner?.policy.initialThoughtIds;
        if (!owner || !initialThoughtIds || run.status === "uncertain" || !owner.policy.tools.includes(tool) || this.sessionActions.staged(run.id)) return null;
        try {
          if (Buffer.byteLength(protocolJson(args)) > nativeWorkflowArgumentsMaxBytes) return correction("invalid_arguments");
          const operationId = sessionActionId(run.id,tool,args);
          const read = sessionReadNames.has(tool);
          if (!read && this.sessionActions.has(operationId)) return correction("action_already_committed");
          return immediate(this.db,() => {
            const ordinal = this.sessionActions.next(run.id);
            const effect = this.actions.invoke({run,claim,promptId:owner.step.promptId,initialThoughtIds,
              authority:{mode:"session"},operationId,ordinal,visible,results:this.sessionResults(run.id)},tool,args);
            let content = effect.content;
            if (effect.mediaOriginal) {
              const original = effect.mediaOriginal;
              if (!this.mediaEligible(owner,tool,original)) throw new NativeWorkflowRefusal("original_unavailable");
              if (media === undefined) throw new SessionMediaPreflight(original);
              if (protocolJson(original) !== protocolJson(media.original)) throw new NativeWorkflowRefusal("original_unavailable");
              content = protocolJson({...record(JSON.parse(content)),originals:[{thoughtId:original.thoughtId,path:media.path}]});
            } else if (media !== undefined) throw new NativeWorkflowRefusal("original_unavailable");
            validateEffect({...effect,content});
            const thoughtId = typeof effect.evidence?.thoughtId === "string" ? effect.evidence.thoughtId : undefined;
            if ((!read || thoughtId !== undefined) && !this.sessionActions.has(operationId)) {
              this.sessionActions.append(run.id,operationId,ordinal,tool,args,thoughtId,effect.publication,read ? undefined : content);
            }
            return content;
          });
        } catch (error) {
          if (error instanceof SessionMediaPreflight) {
            this.track(run.id,{kind:"thought",id:error.original.thoughtId});
            return error.original;
          }
          if (error instanceof NativeWorkflowRefusal) return correction(error.code);
          if (error instanceof ValidationError || error instanceof ProtocolValidationError) return correction("invalid_arguments");
          throw error;
        }
      });
    };
    const first = invoke();
    if (first === null || typeof first === "string") return first;
    let path: string;
    try { path = await resolveMedia(first.sourceId); }
    catch { return null; }
    if (!safeSharedOriginalPath(path)) return null;
    const second = invoke({original:first,path});
    return typeof second === "string" ? second : null;
  }

  settleSession(claim: Claim, promptId: string, outcome: NativeWorkflowTerminalEvidence["outcome"], publicationReady: boolean): NativeWorkflowSettlement {
    return this.guardedExecution("settle paired native workflow",claim,(run,visible) => {
      const owner = this.sessionOwner(run), initialThoughtIds = owner?.policy.initialThoughtIds;
      if (!owner || !initialThoughtIds || owner.step.promptId !== promptId) throw new RunFenceError();
      const staged = this.sessionActions.staged(run.id);
      const publication = staged && staged.publication !== null && outcome === "succeeded" && publicationReady
        ? { tool:staged.tool,evidence:null,payload:record(JSON.parse(staged.publication)),results:this.sessionResults(run.id),
            verify:() => this.sessionActions.staged(run.id)?.operationId === staged.operationId } : null;
      return this.settleAction({run,claim,promptId,outcome,staged:staged !== null,publication,initialThoughtIds,visible},publicationReady);
    });
  }

  hasSession(sessionId: string): boolean {
    return this.db.query(`SELECT 1 FROM agent_bindings b JOIN native_workflow_tool_runs t ON t.run_id=b.run_id
      WHERE b.session_id=?`).get(sessionId) !== null || hasRetainedNativeSession(this.db,sessionId);
  }

  private bound(sessionId: string, serviceUrl: string): ToolRun | null {
    const row = this.db.query<{id: string},[string,string]>(
      `SELECT r.id FROM native_workflow_tool_runs t
       JOIN runs r ON r.id=t.run_id JOIN agent_bindings b ON b.run_id=r.id
        WHERE r.session_id=b.session_id AND b.session_id=? AND b.service_url=? AND b.installation_id IS NULL
         AND b.permissions_json=t.permissions_json AND b.protocol_version=1 AND t.version=1`).get(sessionId,serviceUrl);
    if (!row) return null;
    try {
      const policy = readNativeWorkflowPolicy(this.db,row.id);
      return policy && {policy,run:this.require(row.id),step:this.currentStep(row.id)};
    } catch (error) {
      if (error instanceof RunFenceError) return null;
      throw error;
    }
  }

  private coherent({run,step,policy}: ToolRun): boolean {
    return step.position === 0 && step.promptId === run.promptId && step.input !== null && policy.initialThoughtIds !== null &&
      step.envelope === null && step.result === null && !isRunRestoreFenced(this.db,run.id) && !isRunLocallyStopped(this.db,run.id);
  }
  private entered({run,step,policy}: ToolRun): boolean {
    return policy.protected && executionStatuses.includes(run.status) && enteredStates.includes(step.state);
  }
  private live(owner: ToolRun, guard: (runId: string) => void, interruptInvalidContext = true): boolean {
    const {run,policy} = owner;
    if (!this.coherent(owner) || !(run.status === "queued" || executionStatuses.includes(run.status))) return false;
    try {
      guard(run.id);
      this.active({runId:run.id,generation:run.generation});
      if (protocolJson(nativeWorkflowNames(this.actions.tools(run))) !== protocolJson(policy.tools)) return false;
    } catch (error) {
      if (error instanceof RunFenceError || error instanceof RunForbiddenError) return false;
      throw error;
    }
    if (this.contextValid(run,this.visibility())) return true;
    if (interruptInvalidContext) this.finalInterrupt(run,"context-invalidated");
    return false;
  }

  /** Called after OpenCode durably acknowledges protection for this exact prepared binding. */
  acknowledgeProtection(claim: Claim): void {
    this.guardedExecution("record native workflow protection",claim,run => {
      const owner = this.boundForRun(run);
      if (!owner || !this.coherent(owner) || run.status !== "queued" || owner.step.state !== "prepared" ||
          run.nativeState !== "unknown" || protocolJson(nativeWorkflowNames(this.actions.tools(run))) !== protocolJson(owner.policy.tools)) {
        throw new RunFenceError("Native workflow protection requires its exact prepared binding");
      }
      if (!owner.policy.protected) this.db.run("UPDATE native_workflow_tool_runs SET protected=1 WHERE run_id=?",[run.id]);
    });
  }
  private boundForRun(run: RunRecord): ToolRun | null {
    const binding = this.db.query<{serviceUrl:string},[string]>("SELECT service_url AS serviceUrl FROM agent_bindings WHERE run_id=?").get(run.id);
    return binding && this.bound(run.sessionId,binding.serviceUrl);
  }

  dispatch(sessionId: string, serviceUrl: string, guard: (runId: string) => void): NativeWorkflowDispatch {
    return this.transaction("lookup native workflow dispatch","native-workflow",() => {
      const owner = this.bound(sessionId,serviceUrl);
      if (!owner) return {state:this.hasSession(sessionId) ? "inactive" : "unbound"};
      if (!this.live(owner,guard,false)) return {state:"inactive"};
      const {run,step,policy} = owner;
      if (run.status === "queued" && step.state === "prepared" && run.nativeState === "unknown") return {state:"prepared"};
      if (!this.entered(owner) || step.input === null) return {state:"inactive"};
      const staged = this.staged(run.id) !== null;
      return {state:"active",promptId:step.promptId,inputSha256:nativeWorkflowDigest(step.input),agent:policy.agent,
        ...(policy.nativeTools ? {nativeTools:true} : {}),tools:staged ? [] : policy.tools};
    });
  }

  private receipt(runId: string, occurrence: NativeWorkflowOccurrenceKey): Receipt | null {
    return this.db.query<Receipt,[string,string,string]>(`SELECT ${receiptColumns} FROM native_workflow_tool_receipts
      WHERE run_id=? AND message_id=? AND tool_call_id=?`).get(runId,occurrence.messageId,occurrence.toolCallId);
  }
  private lease(runId: string, requestId: string): Lease | null {
    return this.db.query<Lease,[string,string]>(`SELECT results_json AS results,tools_enabled AS toolsEnabled FROM native_workflow_tool_requests
      WHERE run_id=? AND request_id=?`).get(runId,requestId);
  }
  private staged(runId: string): Receipt | null {
    return this.db.query<Receipt,[string]>(`SELECT ${receiptColumns} FROM native_workflow_tool_receipts
      WHERE run_id=? AND publication_json IS NOT NULL`).get(runId);
  }
  private ownedRequest(key: NativeWorkflowRequestKey, serviceUrl: string): ToolRun | null {
    const owner = this.bound(key.sessionId,serviceUrl);
    return owner && owner.step.promptId === key.promptId && owner.policy.protected && this.coherent(owner) ? owner : null;
  }

  private witnesses(runId: string, requestId: string, results: readonly NativeWorkflowResultWitness[]): readonly NativeWorkflowAcceptedResult[] | null {
    const accepted: NativeWorkflowAcceptedResult[] = [];
    for (const result of results) {
      const receipt = this.receipt(runId,result);
      if (!receipt || receipt.requestId === requestId || receipt.contentSha256 !== result.contentSha256) return null;
      if (receipt.disposition === "accepted") accepted.push(acceptedResult(receipt));
    }
    return accepted;
  }
  private leaseResults(owner: ToolRun, requestId: string, lease: Lease): readonly NativeWorkflowAcceptedResult[] | null {
    const {run,step} = owner;
    const context = nativeWorkflowModelContext({sessionId:run.sessionId,promptId:step.promptId,requestId,results:JSON.parse(lease.results)});
    return this.witnesses(run.id,requestId,context.results);
  }

  authorize(input: NativeWorkflowModelContext, serviceUrl: string, guard: (runId: string) => void): boolean {
    return this.authorizeModelContext(input,serviceUrl,guard) !== null;
  }

  authorizeModelContext(input: NativeWorkflowModelContext, serviceUrl: string, guard: (runId: string) => void):
    {readonly clockContext: SearchClockContext | null} | null {
    const context = nativeWorkflowModelContext(input);
    const authorization = this.transaction("authorize native workflow model request","native-workflow",() => {
      const owner = this.ownedRequest(context,serviceUrl);
      if (!owner || !this.entered(owner) || !this.live(owner,guard)) return null;
      const {run,step} = owner;
      if (!this.witnesses(run.id,context.requestId,context.results)) return null;
      const json = protocolJson(context.results), toolsEnabled = this.staged(run.id) ? 0 : 1;
      const previous = this.lease(run.id,context.requestId);
      if (previous) {
        if (previous.results !== json || previous.toolsEnabled !== toolsEnabled) return null;
        return {clockContext:run.kind === "search" ? retainedNativeSearchClock(this.db,run,context.requestId) : null,prepared:null};
      }
      const prepared = run.kind === "search" ? this.searchClock?.prepareNativeBoundary(run,step,context.requestId) : undefined;
      const clockContext = prepared?.context ?? null;
      this.db.run("INSERT INTO native_workflow_tool_requests(run_id,request_id,results_json,tools_enabled) VALUES (?,?,?,?)",
        [run.id,context.requestId,json,toolsEnabled]);
      if (clockContext !== null) this.db.run(`INSERT INTO ${nativeSearchClockIssueTable}(run_id,request_id,clock_context_json) VALUES (?,?,?)`,
        [run.id,context.requestId,protocolJson(clockContext)]);
      return {clockContext,prepared};
    });
    if (authorization === null) return null;
    if (!this.db.inTransaction) authorization.prepared?.committed();
    return {clockContext:authorization.clockContext};
  }

  invoke(call: NativeWorkflowToolCall, serviceUrl: string, guard: (runId: string) => void, rawBody?: Uint8Array): string | null {
    const result = this.invokeOwned(call,serviceUrl,guard,rawBody);
    if (result !== null && typeof result !== "string") throw new RunConflictError("Unexpected native media preflight");
    return result;
  }

  async invokeWithMedia(call: NativeWorkflowToolCall, serviceUrl: string, guard: (runId: string) => void,
    resolve: (runId: string, sourceId: string) => Promise<string>, rawBody?: Uint8Array): Promise<string | null> {
    const first = this.invokeOwned(call,serviceUrl,guard,rawBody,"preflight");
    if (first === null || typeof first === "string") return first;
    const facts = {runId:first.runId,promptId:first.promptId};
    this.logger.verbose("[native workflow tools] original path attempt",facts);
    let path: string | null = null;
    try {
      const resolved = await resolve(first.runId,first.sourceId);
      if (safeSharedOriginalPath(resolved)) path = resolved;
    } catch { /* Do not expose file service or path details in the correction. */ }
    if (path === null) this.logger.warning("[native workflow tools] original path unavailable",facts);
    else this.logger.verbose("[native workflow tools] original path resolved",facts);
    const result = this.invokeOwned(call,serviceUrl,guard,rawBody,{intent:first,path});
    if (result !== null && typeof result !== "string") throw new RunConflictError("Unexpected native media preflight");
    return result;
  }

  private invokeOwned(call: NativeWorkflowToolCall, serviceUrl: string, guard: (runId: string) => void, rawBody?: Uint8Array,
    media?: MediaLookup): string | null | MediaIntent {
    return this.transaction("execute native workflow tool","native-workflow",() => {
      const owner = this.ownedRequest(call,serviceUrl);
      if (!owner || !owner.policy.tools.includes(call.tool)) return null;
      const {run,step} = owner, lease = this.lease(run.id,call.requestId);
      if (!lease || !lease.toolsEnabled) return null;
      // An assistant message cannot migrate to a different outgoing request.
      if (this.db.query(`SELECT 1 FROM native_workflow_tool_receipts WHERE run_id=? AND message_id=? AND request_id!=?`)
          .get(run.id,call.messageId,call.requestId)) return null;
      const args = callArguments(call.arguments,rawBody);
      if (!args) return null;
      const existing = this.receipt(run.id,call);
      if (existing && (existing.requestId !== call.requestId || existing.tool !== call.tool || existing.argumentsSha256 !== args.digest)) return null;
      if (!this.entered(owner) || !this.live(owner,guard)) {
        // Never replace a committed receipt after a fence. Late positive no-effect evidence is cleanup-only.
        const current = this.require(run.id);
        const pending = this.db.query("SELECT 1 FROM runs WHERE id=? AND cancellation_state='pending'").get(run.id);
        if (!existing && pending && ["failed","interrupted"].includes(current.status) && enteredStates.includes(step.state)) {
          this.insertReceipt(run.id,call,this.identity(run.id,call),args,null,null);
        }
        return null;
      }
      if (existing) {
        const evidence = existing.evidence === null ? null : record(JSON.parse(existing.evidence));
        const original = evidence && mediaIdentity(evidence.mediaOriginal);
        return original && !this.mediaEligible(owner,call.tool,original) ? null : existing.content;
      }
      const results = this.leaseResults(owner,call.requestId,lease), initialThoughtIds = owner.policy.initialThoughtIds;
      if (results === null || initialThoughtIds === null) return null;
      const identity = this.identity(run.id,call);
      let effect: NativeWorkflowEffect | null = null, refusal: string | null = null;
      if (args.json === null) refusal = correction("invalid_arguments");
      else if (this.staged(run.id)) refusal = correction("publication_already_staged");
      else {
        try {
          // Refusals and oversize must discard all provisional reads, exposures and effects, keeping only the refusal.
          effect = immediate(this.db,() => {
            const effect = this.actions.invoke({run,claim:{runId:run.id,generation:run.generation},promptId:step.promptId,initialThoughtIds,
               authority:{mode:"guarded",messageId:call.messageId,toolCallId:call.toolCallId,requestId:call.requestId},
               ...identity,results,visible:this.visibility()},call.tool,call.arguments);
            const result = this.resolveEffect(owner,call,identity.operationId,args.digest,effect,media);
            validateEffect(result);
            return result;
          });
        } catch (error) {
          if (error instanceof NativeMediaPreflight) {
            // The savepoint removed the provisional full read. Seal only the exposure here so
            // rejecting and restoring the source during the external lookup still fences this run.
            this.track(run.id,{kind:"thought",id:error.intent.thoughtId});
            return error.intent;
          }
          if (error instanceof NativeWorkflowRefusal) refusal = correction(error.code);
          else if (error instanceof ValidationError || error instanceof ProtocolValidationError) refusal = correction("invalid_arguments");
          else throw error;
        }
      }
      this.insertReceipt(run.id,call,identity,args,effect,refusal);
      if (effect?.publication) this.logger.info("[native workflow tools] publication staged",{runId:run.id,promptId:step.promptId,tool:call.tool});
      return effect?.content ?? refusal;
    });
  }
  private mediaEligible(owner: ToolRun, tool: string, original: NativeWorkflowMediaOriginal): boolean {
    if (tool !== "thoughtloom_read_thought" || !owner.policy.nativeTools ||
      (owner.policy.agent !== "thoughtloom-weaver" && owner.policy.agent !== "thoughtloom-evolve")) return false;
    const thought = this.visibility()({kind:"thought",id:original.thoughtId});
    return thought !== null && "kind" in thought && thought.kind === "media-original" && thought.mediaSource.id === original.sourceId;
  }
  private resolveEffect(owner: ToolRun, call: NativeWorkflowToolCall, operationId: string, digest: string, effect: NativeWorkflowEffect,
    media?: MediaLookup): NativeWorkflowEffect {
    const {mediaOriginal:original} = effect;
    if (original === undefined) {
      if (media !== undefined && media !== "preflight") throw new NativeWorkflowRefusal("original_unavailable");
      return effect;
    }
    if (effect.evidence?.thoughtId !== original.thoughtId || !this.mediaEligible(owner,call.tool,original)) {
      throw new NativeWorkflowRefusal("original_unavailable");
    }
    const intent: MediaIntent = {runId:owner.run.id,generation:owner.run.generation,promptId:owner.step.promptId,requestId:call.requestId,
      operationId,argumentsDigest:digest,...original};
    if (media === "preflight") {
      validateEffect(effect);
      throw new NativeMediaPreflight(intent);
    }
    if (!media || media.path === null || protocolJson(media.intent) !== protocolJson(intent)) throw new NativeWorkflowRefusal("original_unavailable");
    return {content:protocolJson({...record(JSON.parse(effect.content)),originals:[{thoughtId:original.thoughtId,path:media.path}]}),
      evidence:{...effect.evidence,mediaOriginal:original}};
  }

  private identity(runId: string, call: NativeWorkflowToolCall): {readonly operationId: string; readonly ordinal: number} {
    const row = this.db.query<{ordinal:number},[string]>(
      "SELECT COALESCE(MAX(ordinal)+1,0) AS ordinal FROM native_workflow_tool_receipts WHERE run_id=?").get(runId);
    if (!row || !Number.isSafeInteger(row.ordinal)) throw new RunConflictError("Native workflow tool journal exhausted");
    return {ordinal:row.ordinal,operationId:nativeWorkflowOperationId(runId,call)};
  }
  private insertReceipt(runId: string, call: NativeWorkflowToolCall, identity: {ordinal: number; operationId: string},
    args: {digest: string; json: string | null}, effect: NativeWorkflowEffect | null, refusal: string | null): void {
    const content = effect?.content ?? refusal;
    this.db.run(`INSERT INTO native_workflow_tool_receipts(run_id,message_id,tool_call_id,request_id,ordinal,operation_id,tool,
      arguments_sha256,arguments_json,disposition,content,content_sha256,evidence_json,publication_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,CAST(? AS TEXT),?,?,?)`,
      [runId,call.messageId,call.toolCallId,call.requestId,identity.ordinal,identity.operationId,call.tool,args.digest,
        effect ? args.json : null,effect ? "accepted" : "refused-no-effect",
        content === null ? null : new TextEncoder().encode(content),content === null ? null : nativeWorkflowDigest(content),
        effect?.evidence === undefined ? null : protocolJson(effect.evidence),effect?.publication === undefined ? null : protocolJson(effect.publication)]);
  }

  /** Only the trusted adapter supplies terminal native evidence; neither callbacks nor assistant text can settle. */
  settle(claim: Claim, sessionId: string, serviceUrl: string, promptId: string, terminal: NativeWorkflowTerminalEvidence): NativeWorkflowSettlement {
    const {outcome,publicationReady,occurrences} = terminal;
    return this.guardedExecution("settle native workflow",claim,(run,visible) => {
      const owner = this.bound(sessionId,serviceUrl), initialThoughtIds = owner?.policy.initialThoughtIds;
      if (!owner || owner.run.id !== run.id || owner.step.promptId !== promptId || !this.entered(owner) ||
          !this.coherent(owner) || initialThoughtIds === null || initialThoughtIds === undefined ||
          protocolJson(nativeWorkflowNames(this.actions.tools(run))) !== protocolJson(owner.policy.tools)) throw new RunFenceError();
      if (!nativeWorkflowReceiptsMatch(this.db,run.id,occurrences,true)) return "uncertain";
      const staged = this.staged(run.id);
      let publication: NativeWorkflowPublication | null = null;
      if (staged !== null && staged.publication !== null && outcome === "succeeded" && publicationReady) {
        const native = occurrences.find(item => nativeWorkflowOccurrenceKey(item) === nativeWorkflowOccurrenceKey(staged));
        const lease = this.lease(run.id,staged.requestId), results = lease && this.leaseResults(owner,staged.requestId,lease);
        if (!native || results === null) return "uncertain";
         if (native.state === "completed") publication = {...acceptedResult(staged),payload:record(JSON.parse(staged.publication)),results,
           verify:() => this.staged(run.id)?.operationId === staged.operationId};
      }
      return this.settleAction({run,claim,promptId,outcome,staged:staged !== null,publication,initialThoughtIds,visible},publicationReady);
    });
  }
  private settleAction(context: NativeWorkflowSettlementContext, publicationReady: boolean): NativeWorkflowSettlement {
    const {run,claim,promptId,outcome,staged,publication} = context;
    try {
      return immediate(this.db,() => {
        if (publication !== null && !publication.verify()) throw new UncertainSettlement();
        const result = this.actions.settle(context);
        if (result === "uncertain") throw new UncertainSettlement();
        const status = this.db.query<{status: string; generation: number; cancellation: string; settled: number},[string,string]>(
          `SELECT r.status,r.generation,r.cancellation_state AS cancellation,
             s.state='completed' AND s.native_state='completed' AND s.result_json IS NULL AND s.envelope_json IS NULL AS settled
           FROM runs r JOIN run_steps s ON s.run_id=r.id WHERE r.id=? AND s.prompt_id=?`).get(run.id,promptId);
        if (status?.status !== result || status.generation !== claim.generation+1 || status.settled !== 1 ||
            (result === "completed" && (outcome !== "succeeded" || !publicationReady || !staged || publication === null)) ||
            (result === "failed" && status.cancellation !== "settled")) {
          throw new RunConflictError("Native workflow did not commit its matching terminal disposition");
        }
        return result;
      });
    } catch (error) {
      if (error instanceof UncertainSettlement) return "uncertain";
      throw error;
    }
  }
}

function validateEffect(effect: NativeWorkflowEffect): void {
  if (typeof effect.content !== "string" || !effect.content.isWellFormed()) throw new RunConflictError("Invalid native workflow tool result");
  if (Buffer.byteLength(nativeWorkflowToolResponseBody(effect.content)) > nativeWorkflowResultMaxBytes) throw new NativeWorkflowRefusal("result_too_large");
  const metadata: readonly (object | undefined)[] = [effect.evidence,effect.publication];
  for (const value of metadata) {
    if (value === undefined) continue;
    if (Buffer.byteLength(protocolJson(record(value))) > nativeWorkflowArgumentsMaxBytes) throw new NativeWorkflowRefusal("result_too_large");
  }
}

function mediaIdentity(input: unknown): NativeWorkflowMediaOriginal | null {
  if (input === undefined) return null;
  const value = record(input);
  if (typeof value.thoughtId !== "string" || typeof value.sourceId !== "string") throw new RunConflictError("Invalid retained media receipt");
  return {thoughtId:value.thoughtId,sourceId:value.sourceId};
}

function callArguments(value: unknown, rawBody?: Uint8Array): {digest: string; json: string | null} | null {
  try {
    const json = protocolJson(value), digest = nativeWorkflowDigest(json);
    return {digest,json:value !== null && typeof value === "object" && !Array.isArray(value) &&
      Buffer.byteLength(json) <= nativeWorkflowArgumentsMaxBytes ? json : null};
  } catch (error) {
    if (!(error instanceof ProtocolValidationError || error instanceof RangeError)) throw error;
    // Without the exact original bytes there is no safe identity for noncanonical input.
    return rawBody === undefined ? null : {digest:malformedNativeWorkflowCallDigest(rawBody),json:null};
  }
}

/** Safe to retain after Search purge: no arguments, content, digests, or evidence. */
export function nativeWorkflowReceiptIdentities(db: Database, runId: string): readonly NativeWorkflowReceiptIdentity[] {
  return db.query<NativeWorkflowReceiptIdentity,[string]>(`SELECT message_id AS messageId,tool_call_id AS toolCallId,tool
    FROM native_workflow_tool_receipts WHERE run_id=? ORDER BY ordinal`).all(runId);
}
export function nativeWorkflowReceiptsMatch(db: Database, runId: string, occurrences: readonly NativeWorkflowOccurrence[], terminal: boolean): boolean {
  return nativeWorkflowOccurrencesMatch(nativeWorkflowReceiptIdentities(db,runId),occurrences,terminal);
}
/** Reconcile both directions at terminal idle. Only explicit native non-execution waives a receipt. */
export function nativeWorkflowOccurrencesMatch(receipts: readonly NativeWorkflowReceiptIdentity[],
  occurrences: readonly NativeWorkflowOccurrence[], terminal: boolean): boolean {
  const byKey = new Map(receipts.map(receipt => [nativeWorkflowOccurrenceKey(receipt),receipt]));
  if (byKey.size !== receipts.length) return false;
  const seen = new Set<string>();
  for (const occurrence of occurrences) {
    const key = nativeWorkflowOccurrenceKey(occurrence), receipt = byKey.get(key);
    if (seen.has(key)) return false;
    seen.add(key);
    if (occurrence.state === "not-executed") { if (receipt) return false; continue; }
    if (occurrence.state === "running" || occurrence.state === "streaming") {
      if (terminal || (occurrence.state === "running" && !receipt) || (receipt && receipt.tool !== occurrence.name)) return false;
    } else if (!receipt || receipt.tool !== occurrence.name) return false;
    byKey.delete(key);
  }
  return !terminal || byKey.size === 0;
}
