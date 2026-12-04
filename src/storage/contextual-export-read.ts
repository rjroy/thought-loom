import type { Database } from "bun:sqlite";
import { parseCapabilityRequest, readCapabilityResult, type ReadCapabilityRequest, type ReadCapabilityResult } from "../domain/capability";
import { RejectionService } from "../domain/rejection";
import { protocolJson } from "../domain/run-protocol";
import { nonEmpty, record, references } from "../domain/validation";
import type { Logger } from "../logging";
import { capabilityReadExposures, SqliteCapabilityReads } from "./capability-read";
import { SqliteRejectionRepository } from "./rejection";
import { scopedRunVisibility } from "./run-fences";
import { immediate } from "./transaction";

export type ExportReadCapability = "search" | "readThought" | "readConnection" | "readResponse";
export const exportReadGrants: readonly ExportReadCapability[] = Object.freeze(["search","readThought","readConnection","readResponse"]);
export type ContextualExportCapability = ExportReadCapability | "submit_report";
export const contextualExportGrants: readonly ContextualExportCapability[] = Object.freeze([...exportReadGrants,"submit_report"]);
export const contextualReportMarkdownLimit = 128 * 1024;
export const contextualReportSourceLimit = 128;

export interface ContextualOccurrence {
  readonly rootSessionId: string;
  readonly assistantMessageId: string;
  readonly toolCallId: string;
}
export interface ContextualInvocation<Request = ReadCapabilityRequest> extends ContextualOccurrence {
  readonly request: Request;
}
export interface ContextualReportRequest {
  readonly capability: "submit_report";
  readonly arguments: {readonly markdown: string; readonly source_ids: readonly string[]};
}
export type ContextualReportReceipt = {readonly type: "report-staged"};
export type ContextualReportOutcome = ContextualReportReceipt | {readonly type: "report-refused"};

/** Trusted host adapter input, never an argument accepted from a model or inferred from terminal history. */
export interface ContextualAssemblyEvidence {
  readonly rootSessionId: string;
  readonly inputId: string;
  /** Identity of this assembled-context observation, not a provider acknowledgement. */
  readonly assemblyId: string;
  readonly results: readonly (Omit<ContextualOccurrence,"rootSessionId"> & {readonly output: string})[];
}
export interface ContextualExportGrant {
  readonly runId: string;
  readonly rootSessionId: string;
  readonly inputId: string;
  readonly claimGeneration: number;
  readonly currentGeneration: number;
  readonly active: boolean;
  readonly confirmed: boolean;
  readonly capabilities: readonly ContextualExportCapability[];
}
export interface ContextualReadReceipt {
  readonly request: unknown;
  readonly result: unknown;
}

/**
 * All methods are synchronous and use the broker's SQLite connection and transaction.
 * authorize must check the durable Export owner, its bound root and input, local/restore/
 * rejection fences, and prior exposures. Receipts are scoped to that owner and the
 * complete native occurrence, not just a tool name or call ID.
 */
export interface ContextualExportAuthority {
  authorize(rootSessionId: string): ContextualExportGrant | null;
  receipt(grant: ContextualExportGrant, invocation: ContextualInvocation): ContextualReadReceipt | null;
  saveReceipt(grant: ContextualExportGrant, invocation: ContextualInvocation, receipt: ContextualReadReceipt): "saved";
  /** A read-only authority may omit these ports; the broker then refuses the operation. */
  submitReport?(grant: ContextualExportGrant, invocation: ContextualInvocation<ContextualReportRequest>): ContextualReportOutcome;
  recordAssembledContext?(grant: ContextualExportGrant, evidence: ContextualAssemblyEvidence): "recorded";
}

export class ContextualReadRefusal extends Error {
  constructor(readonly reason: "invalid" | "forbidden" | "conflict" | "fenced" | "too-large") { super(reason); }
}

/** Validates model data separately from bridge-supplied occurrence identity. */
export function contextualReadRequest(capability: unknown, args: unknown): ReadCapabilityRequest {
  let request;
  try { request = parseCapabilityRequest({capability,arguments:args}); }
  catch { throw new ContextualReadRefusal("invalid"); }
  if (request.capability !== "search" && request.capability !== "readThought" &&
      request.capability !== "readConnection" && request.capability !== "readResponse") throw new ContextualReadRefusal("forbidden");
  return request;
}

export function contextualReportRequest(input: unknown): ContextualReportRequest {
  try {
    const args = record(input);
    if (Object.keys(args).length !== 2 || !Object.hasOwn(args,"markdown") || !Object.hasOwn(args,"source_ids")) {
      throw new ContextualReadRefusal("invalid");
    }
    const markdown = nonEmpty(args.markdown,"markdown");
    if (!Array.isArray(args.source_ids)) throw new ContextualReadRefusal("invalid");
    if (Buffer.byteLength(markdown) > contextualReportMarkdownLimit || args.source_ids.length > contextualReportSourceLimit) {
      throw new ContextualReadRefusal("too-large");
    }
    protocolJson(input);
    const sourceIds = references(args.source_ids,"source_ids");
    if (!markdown.isWellFormed() || sourceIds.some(id => !id.isWellFormed()) || new Set(sourceIds).size !== sourceIds.length) {
      throw new ContextualReadRefusal("invalid");
    }
    if (sourceIds.some(id => Buffer.byteLength(id) > 512)) throw new ContextualReadRefusal("too-large");
    return {capability:"submit_report",arguments:{markdown,source_ids:sourceIds}};
  } catch (error) {
    if (error instanceof ContextualReadRefusal) throw error;
    throw new ContextualReadRefusal("invalid");
  }
}

export class ContextualExportReads {
  private readonly reads: SqliteCapabilityReads;
  private readonly rejection: RejectionService;
  constructor(private readonly db: Database, private readonly authority: ContextualExportAuthority, logger: Logger,
    private readonly allowsCallback: (runId: string) => boolean) {
    if (typeof allowsCallback !== "function") throw new TypeError("Contextual callback gate is required");
    this.reads = new SqliteCapabilityReads(db,logger);
    this.rejection = new RejectionService(new SqliteRejectionRepository(db,logger));
  }

  private grant(rootSessionId: string, capability: ContextualExportCapability): ContextualExportGrant {
    const grant = this.authority.authorize(rootSessionId);
    if (!grant || grant.rootSessionId !== rootSessionId || !grant.runId || !grant.inputId ||
        !grant.active || !grant.confirmed || grant.claimGeneration !== grant.currentGeneration) throw new ContextualReadRefusal("fenced");
    if (!contextualExportGrants.includes(capability) || !grant.capabilities.includes(capability)) throw new ContextualReadRefusal("forbidden");
    // Use the same worker's lane as Stop local tracking. No callback work can yield inside invoke().
    if (this.allowsCallback(grant.runId) !== true) throw new ContextualReadRefusal("fenced");
    return grant;
  }

  private transaction<T>(rootSessionId: string, capability: ContextualExportCapability, action: (grant: ContextualExportGrant) => T): T {
    // A savepoint cannot make a result durable before its caller's outer commit.
    if (this.db.inTransaction) throw new ContextualReadRefusal("fenced");
    return immediate(this.db,() => {
      const grant = this.grant(rootSessionId,capability);
      const result = action(grant);
      const current = this.grant(rootSessionId,capability);
      if (current.runId !== grant.runId || current.inputId !== grant.inputId || current.claimGeneration !== grant.claimGeneration) {
        throw new ContextualReadRefusal("fenced");
      }
      return result;
    });
  }

  invoke(invocation: ContextualInvocation<ReadCapabilityRequest | ContextualReportRequest>): ReadCapabilityResult | ContextualReportOutcome {
    const {request} = invocation;
    return this.transaction(invocation.rootSessionId,request.capability,grant => {
      if (request.capability !== "submit_report") return this.read(grant,{...invocation,request});
      const receipt = this.authority.submitReport?.(grant,{...invocation,request});
      // A known no-effect refusal must survive this transaction, just like a successful receipt.
      if (receipt?.type === "report-refused") return {type:"report-refused"};
      if (receipt?.type !== "report-staged") throw new ContextualReadRefusal("forbidden");
      return {type:"report-staged"};
    });
  }

  /** Called only by trusted bridge/owned-fixture composition after public model-context assembly. */
  recordAssembledContext(evidence: ContextualAssemblyEvidence): void {
    this.transaction(evidence.rootSessionId,"readThought",grant => {
      if (grant.inputId !== evidence.inputId) throw new ContextualReadRefusal("fenced");
      if (this.authority.recordAssembledContext?.(grant,evidence) !== "recorded") throw new ContextualReadRefusal("forbidden");
    });
  }

  private read(grant: ContextualExportGrant, invocation: ContextualInvocation): ReadCapabilityResult {
    const {request} = invocation;
    const receipt = this.authority.receipt(grant,invocation);
    if (!receipt) {
      const result = readCapabilityResult(request,this.reads.read(request).result);
      if (this.authority.saveReceipt(grant,invocation,{request,result}) !== "saved") throw new ContextualReadRefusal("fenced");
      return result;
    }
    if (protocolJson(receipt.request) !== protocolJson(request)) throw new ContextualReadRefusal("conflict");
    let result: ReadCapabilityResult;
    try { result = readCapabilityResult(request,receipt.result); }
    catch { throw new ContextualReadRefusal("conflict"); }
    if (request.capability !== "search") {
      const item = result.type === "thought" ? result.thought : result.type === "connection-read" ? result.connection : result.type === "response" ? result.response : null;
      if (item && item.id !== request.arguments.id) throw new ContextualReadRefusal("conflict");
    }
    const visible = scopedRunVisibility(this.rejection);
    if (capabilityReadExposures(result).some(({ref}) => visible(ref) === null)) throw new ContextualReadRefusal("fenced");
    return result;
  }
}
