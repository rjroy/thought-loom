import type { Database } from "bun:sqlite";
import { capabilityOperation, parseCapabilityRequest, type CapabilityRequest, type ReadCapabilityRequest } from "../domain/capability";
import { EvolveConflictError, ideasSaveRequest } from "../domain/evolve-sessions";
import { NativeWorkflowRefusal, nativeWorkflowFields, type NativeWorkflowAcceptedResult, type NativeWorkflowActionContext,
  type NativeWorkflowActions, type NativeWorkflowEffect, type NativeWorkflowSettlement, type NativeWorkflowSettlementContext } from "../domain/native-workflow-tools";
import { RunConflictError, RunFenceError, RunForbiddenError, RunNotFoundError, type RunRecord, type RunSources } from "../domain/run";
import { parseEnvelope, protocolJson, ProtocolValidationError, type IdeasReplyEnvelope, type ReplyEnvelope,
  type ReviewCompleteEnvelope } from "../domain/run-protocol";
import { createSharedResponse } from "../domain/shared-response";
import { ValidationError } from "../domain/validation";
import { SqliteScopedRunReads } from "./capability";
import { SqliteEvolveExecution } from "./evolve-execution";
import { SqliteRunOperations } from "./run-operations";
import { SqliteRunRepository } from "./run";

const capabilities = {
  thoughtloom_search: "search",
  thoughtloom_read_thought: "readThought",
  thoughtloom_read_connection: "readConnection",
  thoughtloom_read_response: "readResponse",
  thoughtloom_title_fill: "title-fill",
  thoughtloom_interpretation: "interpretation",
  thoughtloom_development: "development",
  thoughtloom_connection: "connection",
} as const satisfies Readonly<Record<string,CapabilityRequest["capability"]>>;
type CapabilityTool = keyof typeof capabilities;
type CompletionTool = "thoughtloom_complete_weave" | "thoughtloom_complete_evolve" | "thoughtloom_submit_ideas_reply";
type Completion = ReplyEnvelope | ReviewCompleteEnvelope | IdeasReplyEnvelope;
const scopedReads = ["thoughtloom_search","thoughtloom_read_thought","thoughtloom_read_connection","thoughtloom_read_response"] as const;
const title = "thoughtloom_title_fill" as const;
const connection = "thoughtloom_connection" as const;
const saveIdea = "thoughtloom_save_idea" as const;
const completionContent = protocolJson({ok:true,status:"staged"});

function isCapabilityTool(tool: string): tool is CapabilityTool { return Object.hasOwn(capabilities,tool); }
function isRead(request: CapabilityRequest): request is ReadCapabilityRequest {
  return request.capability === "search" || request.capability === "readThought" ||
    request.capability === "readConnection" || request.capability === "readResponse";
}
function thoughtWitnesses(results: readonly NativeWorkflowAcceptedResult[], tools: readonly string[]): string[] {
  return results.flatMap(({tool,evidence}) => tools.includes(tool) && typeof evidence?.thoughtId === "string" ? [evidence.thoughtId] : []);
}
function completionTool(run: RunRecord): CompletionTool | null {
  if (run.kind === "weave") return "thoughtloom_complete_weave";
  if (run.kind !== "evolve") return null;
  return run.inputThoughtId === null ? "thoughtloom_submit_ideas_reply" : "thoughtloom_complete_evolve";
}

/** Role authorization and product effects only. The broker owns binding, current native occurrence, receipts and replay. */
export class SqliteWeaveEvolveToolActions extends SqliteScopedRunReads implements NativeWorkflowActions {
  private readonly operations: SqliteRunOperations;
  private readonly ideas: SqliteEvolveExecution;
  private readonly runs: SqliteRunRepository;
  constructor(db: Database, private readonly sources: RunSources) {
    super(db,sources.logger);
    this.operations = new SqliteRunOperations(db,sources);
    this.ideas = new SqliteEvolveExecution(db,sources);
    this.runs = new SqliteRunRepository(db,{...sources,scheduleWeave:true});
  }

  tools(run: RunRecord): readonly string[] {
    const finish = completionTool(run);
    if (finish === null) return [];
    if (finish === "thoughtloom_submit_ideas_reply") return [saveIdea,finish];
    if (finish === "thoughtloom_complete_evolve") return [...scopedReads,title,"thoughtloom_development",connection,finish];
    if (this.readWeaveIntent(run.id) === null) return [];
    switch (this.weavePurpose(run)) {
      case "title-only": case "media-title-only": return [title,finish];
      case "connection-only": case "connection-review": return [...scopedReads,connection,finish];
      case "daily-review": return [...scopedReads,title,connection,finish];
      case "ordinary": case "reinterpretation": return [...scopedReads,title,"thoughtloom_interpretation",connection,finish];
    }
  }

  invoke(context: NativeWorkflowActionContext, tool: string, args: unknown): NativeWorkflowEffect {
    const {run,promptId} = context;
    this.requireEntered(context);
    if (!this.tools(run).includes(tool)) throw new NativeWorkflowRefusal("tool_not_authorized");
    try {
      protocolJson(args);
      if (tool === completionTool(run)) return this.stage(context,tool,args);
      if (tool === saveIdea) {
        const input = ideasSaveRequest(args);
        const witnessed = new Set(thoughtWitnesses(context.results,[saveIdea]));
        const receipt = this.ideas.nativeSave(run,promptId,context.ordinal,input,witnessed);
        return {content:protocolJson({receipt}),evidence:{thoughtId:receipt.thoughtId}};
      }
      if (!isCapabilityTool(tool)) throw new NativeWorkflowRefusal("tool_not_authorized");
      const request = parseCapabilityRequest({capability:capabilities[tool],arguments:args});
      this.requireWeaveCapability(run,request.capability);
      if (isRead(request)) return this.readNative(run,request);

      const operation = capabilityOperation(request);
      if (operation === null) throw new RunConflictError("Missing native operation");
      const witnessed = new Set([...context.initialThoughtIds,...thoughtWitnesses(context.results,
        ["thoughtloom_read_thought","thoughtloom_development","thoughtloom_interpretation"])]);
      const result = this.operations.executeNative(run,context.operationId,operation,context.visible,ids => {
        if (ids.some(id => !witnessed.has(id))) throw new NativeWorkflowRefusal("thought_not_witnessed");
      });
      return {content:protocolJson(result),...(result.type === "development" || result.type === "interpretation"
        ? {evidence:{thoughtId:result.thought.id}} : {})};
    } catch (error) {
      if (error instanceof ValidationError || error instanceof ProtocolValidationError) throw new NativeWorkflowRefusal("invalid_arguments");
      if (error instanceof RunNotFoundError || error instanceof RunFenceError) throw new NativeWorkflowRefusal("context_unavailable");
      if (error instanceof RunForbiddenError) throw new NativeWorkflowRefusal("operation_not_authorized");
      if (error instanceof EvolveConflictError) throw new NativeWorkflowRefusal("invalid_selection");
      if (error instanceof RunConflictError) throw new NativeWorkflowRefusal("operation_conflict");
      throw error;
    }
  }

  private readNative(run: RunRecord, request: ReadCapabilityRequest): NativeWorkflowEffect {
    const result = this.readCapability(run.id,request), content = protocolJson(result);
    if (result.type !== "thought" || result.thought === null) return {content};
    const thought = result.thought;
    return {content,evidence:{thoughtId:thought.id},...(thought.kind === "media-original" ?
      {mediaOriginal:{thoughtId:thought.id,sourceId:thought.mediaSource.id}} : {})};
  }

  private stage({run,promptId}: NativeWorkflowActionContext, tool: CompletionTool, args: unknown): NativeWorkflowEffect {
    const kind = this.completionKind(run);
    const fields = kind === "ideas-reply" ? ["reply","selections"] : kind === "review-complete" ? ["titleCheck","connectionCheck"] : ["reply"];
    const payload = parseEnvelope(protocolJson({version:1,kind,...nativeWorkflowFields(args,fields)}));
    if (payload.kind === "ideas-reply" && tool === "thoughtloom_submit_ideas_reply") this.ideas.stageNativeReply(run,promptId,payload);
    return {content:completionContent,publication:{...payload}};
  }

  private completionKind(run: RunRecord): Completion["kind"] {
    if (run.kind === "evolve" && run.inputThoughtId === null) return "ideas-reply";
    return run.kind === "weave" && this.weavePurpose(run) === "daily-review" ? "review-complete" : "complete";
  }

  settle(context: NativeWorkflowSettlementContext): NativeWorkflowSettlement {
    const {claim,run,promptId,publication} = context;
    this.requireEntered(context);
    const tool = completionTool(run);
    if (tool === null || !this.tools(run).includes(tool)) throw new RunForbiddenError("Weaver or Evolve completion authority required");
    this.db.run("UPDATE run_steps SET state='completed',native_state='completed' WHERE run_id=? AND prompt_id=?",[run.id,promptId]);
    if (context.outcome === "succeeded" && publication !== null) {
      const envelope = parseEnvelope(protocolJson(publication.payload));
      if (publication.tool !== tool || envelope.kind !== this.completionKind(run)) throw new RunConflictError("Native completion differs from role");
      if (envelope.kind === "ideas-reply") this.ideas.finishNativeReply(claim,promptId,envelope);
      else if (run.kind === "weave" && (envelope.kind === "review-complete" || envelope.kind === "complete")) {
        this.operations.completeNativeWeave(claim,promptId,envelope);
      } else if (run.kind === "evolve" && envelope.kind === "complete") {
        const associations = this.associations(run);
        if (!associations) throw new RunConflictError("Reply associations are unavailable");
        const reply = createSharedResponse({id:this.sources.id(),text:envelope.reply,state:"complete",...associations});
        this.runs.finish(claim,reply);
      } else throw new RunConflictError("Native completion differs from role");
      if (this.require(run.id).status === "completed") return "completed";
    } else this.operations.fail(claim);
    // Unlike ordinary transport loss, this failure follows positive, reconciled native terminal evidence.
    this.db.run("UPDATE runs SET cancellation_state='settled' WHERE id=? AND status='failed' AND cancellation_state='pending'",[run.id]);
    return "failed";
  }

  private requireEntered({claim,run,promptId}: Pick<NativeWorkflowActionContext,"claim" | "run" | "promptId">): void {
    if (!this.db.inTransaction || claim.runId !== run.id || claim.generation !== run.generation || run.promptId !== promptId ||
        !["submitting","running","uncertain"].includes(run.status)) throw new RunFenceError("Native role requires the entered prompt transaction");
    const step = this.currentStep(run.id);
    if (step.promptId !== promptId || step.input === null || !["submitting","uncertain"].includes(step.state) ||
        step.envelope !== null || step.result !== null) throw new RunFenceError("Native role prompt is not active");
  }
}
