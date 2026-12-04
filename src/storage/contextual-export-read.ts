import type { Database } from "bun:sqlite";
import { parseCapabilityRequest, readCapabilityResult, type ReadCapabilityRequest, type ReadCapabilityResult } from "../domain/capability";
import { RejectionService } from "../domain/rejection";
import { protocolJson } from "../domain/run-protocol";
import type { Logger } from "../logging";
import { capabilityReadExposures, SqliteCapabilityReads } from "./capability-read";
import { SqliteRejectionRepository } from "./rejection";
import { scopedRunVisibility } from "./run-fences";
import { immediate } from "./transaction";

export type ExportReadCapability = "search" | "readThought" | "readConnection" | "readResponse";
export const exportReadGrants: readonly ExportReadCapability[] = Object.freeze(["search","readThought","readConnection","readResponse"]);

export interface ContextualInvocation {
  readonly rootSessionId: string;
  readonly assistantMessageId: string;
  readonly toolCallId: string;
  readonly request: ReadCapabilityRequest;
}
export interface ContextualExportGrant {
  readonly runId: string;
  readonly rootSessionId: string;
  readonly inputId: string;
  readonly claimGeneration: number;
  readonly currentGeneration: number;
  readonly active: boolean;
  readonly confirmed: boolean;
  readonly capabilities: readonly ExportReadCapability[];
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
}

export class ContextualReadRefusal extends Error {
  constructor(readonly reason: "invalid" | "forbidden" | "conflict" | "fenced") { super(reason); }
}

function grantFor(port: ContextualExportAuthority, invocation: ContextualInvocation): ContextualExportGrant {
  const grant = port.authorize(invocation.rootSessionId);
  if (!grant || grant.rootSessionId !== invocation.rootSessionId || !grant.runId || !grant.inputId ||
      !grant.active || !grant.confirmed || grant.claimGeneration !== grant.currentGeneration) throw new ContextualReadRefusal("fenced");
  if (!exportReadGrants.includes(invocation.request.capability) || !grant.capabilities.includes(invocation.request.capability)) {
    throw new ContextualReadRefusal("forbidden");
  }
  return grant;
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

export class ContextualExportReads {
  private readonly reads: SqliteCapabilityReads;
  private readonly rejection: RejectionService;
  constructor(private readonly db: Database, private readonly authority: ContextualExportAuthority, logger: Logger,
    private readonly allowsCallback: (runId: string) => boolean) {
    if (typeof allowsCallback !== "function") throw new TypeError("Contextual callback gate is required");
    this.reads = new SqliteCapabilityReads(db,logger);
    this.rejection = new RejectionService(new SqliteRejectionRepository(db,logger));
  }

  private grant(invocation: ContextualInvocation): ContextualExportGrant {
    const grant = grantFor(this.authority,invocation);
    // Use the same worker's lane as Stop local tracking. No callback work can yield inside invoke().
    if (this.allowsCallback(grant.runId) !== true) throw new ContextualReadRefusal("fenced");
    return grant;
  }

  invoke(invocation: ContextualInvocation): ReadCapabilityResult {
    // A savepoint cannot make a result durable before its caller's outer commit.
    if (this.db.inTransaction) throw new ContextualReadRefusal("fenced");
    return immediate(this.db,() => {
      const grant = this.grant(invocation);
      const receipt = this.authority.receipt(grant,invocation);
      let result: ReadCapabilityResult;
      if (receipt) {
        if (protocolJson(receipt.request) !== protocolJson(invocation.request)) throw new ContextualReadRefusal("conflict");
        try { result = readCapabilityResult(invocation.request,receipt.result); }
        catch { throw new ContextualReadRefusal("conflict"); }
        if (invocation.request.capability !== "search") {
          const item = result.type === "thought" ? result.thought : result.type === "connection-read" ? result.connection : result.type === "response" ? result.response : null;
          if (item && item.id !== invocation.request.arguments.id) throw new ContextualReadRefusal("conflict");
        }
        const visible = scopedRunVisibility(this.rejection);
        if (capabilityReadExposures(result).some(({ref}) => visible(ref) === null)) throw new ContextualReadRefusal("fenced");
      } else {
        result = readCapabilityResult(invocation.request,this.reads.read(invocation.request).result);
        const saved = this.authority.saveReceipt(grant,invocation,{request:invocation.request,result});
        if (saved !== "saved") throw new ContextualReadRefusal("fenced");
      }
      const current = this.grant(invocation);
      if (current.runId !== grant.runId || current.inputId !== grant.inputId || current.claimGeneration !== grant.claimGeneration) {
        throw new ContextualReadRefusal("fenced");
      }
      return result;
    });
  }
}
