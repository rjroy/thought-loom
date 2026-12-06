import type { Database } from "bun:sqlite";
import { NativeWorkflowRefusal, nativeWorkflowOperationId, type NativeWorkflowAcceptedResult, type NativeWorkflowActionContext, type NativeWorkflowActions,
  type NativeWorkflowEffect, type NativeWorkflowPublication, type NativeWorkflowSettlement, type NativeWorkflowSettlementContext } from "../domain/native-workflow-tools";
import { RunConflictError, RunFenceError, RunForbiddenError, type Claim, type RunRecord, type RunSources } from "../domain/run";
import { ProtocolValidationError, protocolJson } from "../domain/run-protocol";
import { parseSearchCapabilityRequest, searchCapabilityFields, searchCapabilityIds, type SearchCapabilityRequest,
  type SearchCapabilityResult } from "../domain/search-capability";
import { searchString } from "../domain/search-session-guards";
import type { DiscoveryProposal, DiscoveryReceipt } from "../domain/search-publication";
import { ValidationError, oneOf } from "../domain/validation";
import { SqliteSearchCapabilityDispatcher, type SearchReadRequest } from "./search-capability";
import { SqliteSearchPublication, type SearchReplySubmission } from "./search-publication";

const capabilities = {
  thoughtloom_find_thoughts: "findThoughts",
  thoughtloom_read_thought: "readThought",
  thoughtloom_read_connection: "readConnection",
  thoughtloom_read_response: "readResponse",
  thoughtloom_related_thoughts: "relatedThoughts",
  thoughtloom_read_search_conversation: "readSearchConversation",
  thoughtloom_list_discoveries: "listDiscoveries",
  thoughtloom_normalize_time_range: "normalizeTimeRange",
  thoughtloom_add_discovery: "addDiscovery",
} as const satisfies Record<string,SearchCapabilityRequest["capability"]>;
const byTool: ReadonlyMap<string, SearchCapabilityRequest["capability"]> = new Map(Object.entries(capabilities));
export const searchReplyTool = "thoughtloom_submit_search_reply";
export const searchToolNames: readonly string[] = Object.freeze([...byTool.keys(),searchReplyTool]);
const staged = protocolJson({ok:true,status:"staged"});
export type SearchToolReadRequest = SearchReadRequest;
export type SearchToolReadWitness = ReadonlySet<string>;
export type { SearchReplySubmission };

export function searchToolRequest(tool: string, input: unknown): SearchCapabilityRequest {
  const capability = byTool.get(tool);
  if (!capability) throw new RunForbiddenError("Search capability is not available");
  return parseSearchCapabilityRequest({capability,arguments:input});
}

export function searchToolReply(input: unknown): SearchReplySubmission {
  protocolJson(input);
  const args = searchCapabilityFields(input,["reply","disposition","sourceThoughtIds"]);
  return Object.freeze({reply:searchString(args.reply,"reply"),disposition:oneOf(args.disposition,"disposition",["awaiting-user","done"]),
    sourceThoughtIds:searchCapabilityIds(args.sourceThoughtIds)});
}

function deliveredReads(results: readonly NativeWorkflowAcceptedResult[]): SearchToolReadWitness {
  return new Set(results.flatMap(({tool,evidence}) =>
    tool === "thoughtloom_read_thought" && typeof evidence?.thoughtId === "string" ? [evidence.thoughtId] : []));
}

/** Internal native-action port; call only with authority from the request/occurrence broker. */
export class SqliteSearchToolActions implements NativeWorkflowActions {
  private readonly dispatcher: SqliteSearchCapabilityDispatcher;
  private readonly publication: SqliteSearchPublication;
  constructor(private readonly db: Database, sources: RunSources) {
    this.dispatcher = new SqliteSearchCapabilityDispatcher(db,sources);
    this.publication = new SqliteSearchPublication(db,sources);
  }
  read(claim: Claim, promptId: string, request: SearchToolReadRequest): SearchCapabilityResult {
    return this.dispatcher.readNative(claim,promptId,request);
  }
  addDiscovery(claim: Claim, promptId: string, proposal: DiscoveryProposal, fullReads: SearchToolReadWitness, operationId: string): DiscoveryReceipt {
    const request = parseSearchCapabilityRequest({capability:"addDiscovery",arguments:proposal});
    if (request.capability !== "addDiscovery") throw new RunForbiddenError("Search discovery capability required");
    return this.publication.addNativeDiscovery(claim,promptId,request.arguments,fullReads,operationId);
  }
  validateReply(claim: Claim, promptId: string, reply: SearchReplySubmission, fullReads: SearchToolReadWitness): void {
    this.publication.validateNativeReply(claim,promptId,searchToolReply(reply),fullReads);
  }
  finalizeReply(claim: Claim, promptId: string, reply: SearchReplySubmission, fullReads: SearchToolReadWitness, verifyTerminal: () => boolean): void {
    this.publication.finalizeNativeReply(claim,promptId,searchToolReply(reply),fullReads,verifyTerminal);
  }
  tools(run: RunRecord): readonly string[] {
    return run.kind === "search" ? searchToolNames : [];
  }
  invoke(context: NativeWorkflowActionContext, tool: string, args: unknown): NativeWorkflowEffect {
    this.requireEntered(context);
    const {claim,run,promptId,requestId,operationId,messageId,toolCallId,results} = context;
    if (!this.tools(run).includes(tool)) throw new NativeWorkflowRefusal("tool_not_authorized");
    if (operationId !== nativeWorkflowOperationId(run.id,{sessionId:run.sessionId,promptId,requestId,messageId,toolCallId,tool,arguments:args})) {
      throw new RunFenceError("Search native operation does not match the owned occurrence");
    }
    let input: SearchReplySubmission | SearchCapabilityRequest;
    try { input = tool === searchReplyTool ? searchToolReply(args) : searchToolRequest(tool,args); }
    catch (error) {
      if (error instanceof RunConflictError || error instanceof ValidationError || error instanceof ProtocolValidationError) {
        throw new NativeWorkflowRefusal("invalid_arguments");
      }
      throw error;
    }
    try {
      if (!("capability" in input)) {
        this.validateReply(claim,promptId,input,deliveredReads(results));
        return {content:staged,publication:{...input}};
      }
      if (input.capability === "addDiscovery") {
        const receipt = this.addDiscovery(claim,promptId,input.arguments,deliveredReads(results),operationId);
        return {content:protocolJson(receipt)};
      }
      const result = this.read(claim,promptId,input);
      return {content:protocolJson(result),
        ...(result.type === "thought" && result.thought !== null ? {evidence:{thoughtId:result.thought.id}} : {})};
    } catch (error) {
      if (error instanceof RunForbiddenError) throw new NativeWorkflowRefusal("citation_not_eligible");
      if (error instanceof RunFenceError) throw new NativeWorkflowRefusal("context_unavailable");
      if (error instanceof RunConflictError) throw new NativeWorkflowRefusal("operation_conflict");
      throw error;
    }
  }
  settle(context: NativeWorkflowSettlementContext): NativeWorkflowSettlement {
    this.requireEntered(context);
    const {claim,promptId,outcome,publication} = context;
    if (outcome === "succeeded" && publication !== null) {
      if (!context.staged || publication.tool !== searchReplyTool) throw new RunConflictError("Native submission differs from Search role");
      const reply = searchToolReply(publication.payload);
      this.finalizeReply(claim,promptId,reply,deliveredReads(publication.results),() => this.confirmStaged(claim.runId,publication));
      return "completed";
    }
    this.publication.failNativeReply(claim,promptId);
    return "failed";
  }
  private requireEntered({claim,run,promptId}: Pick<NativeWorkflowActionContext,"claim" | "run" | "promptId">): void {
    if (!this.db.inTransaction || run.kind !== "search" || claim.runId !== run.id || claim.generation !== run.generation ||
        run.promptId !== promptId || !["submitting","running","uncertain"].includes(run.status)) {
      throw new RunFenceError("Search native action requires the entered prompt transaction");
    }
  }
  private confirmStaged(runId: string, publication: NativeWorkflowPublication): boolean {
    // The broker establishes terminal history and the lease witnesses. Bind that proof to the unchanged staged row.
    return this.db.query(`SELECT 1 FROM native_workflow_tool_receipts WHERE run_id=? AND message_id=? AND tool_call_id=?
      AND request_id=? AND operation_id=? AND ordinal=? AND tool=? AND disposition='accepted' AND publication_json=?`)
      .get(runId,publication.messageId,publication.toolCallId,publication.requestId,publication.operationId,publication.ordinal,
        publication.tool,protocolJson(publication.payload)) !== null;
  }
}
