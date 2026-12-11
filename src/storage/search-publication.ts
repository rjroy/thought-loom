import type { Database } from "bun:sqlite";
import { createLogger, type Logger } from "../logging";
import { SearchStorageError, searchRecordTime, searchRevision, searchString, type SearchSessionSources } from "../domain/agentic-search";
import { parseDiscoveryReceipt, parseSearchPublication, type DiscoveryProposal, type DiscoveryReceipt, type SearchPublication, type SearchReply } from "../domain/search-publication";
import { RunConflictError, RunFenceError, RunForbiddenError, type Claim } from "../domain/run";
import { protocolJson } from "../domain/run-protocol";
import { ValidationError } from "../domain/validation";
import { immediate } from "./transaction";
import { searchReferencesEligible } from "./search-eligibility";
import { fenceSearchPublication, requireCurrentSearchPublication, requireSearchDeliveredFullReads, requireSearchFullReads, searchNativePublicationOwner,
  searchPublicationOwner, type SearchOwner, type SearchPublicationOwner } from "./search-publication-guard";
import { touchSearchSession } from "./search-session-activity";

const text = (value: string): Uint8Array => new TextEncoder().encode(value);
type OwnerLoader<T extends SearchOwner> = (db: Database, claim: Claim, promptId: string) => T;
export type SearchReplySubmission = Pick<SearchReply,"reply" | "disposition" | "sourceThoughtIds">;

/** Trusted dispatcher-only control persistence. It has no transport or knowledge writer. */
export class SqliteSearchPublication implements SearchPublication {
  private readonly logger: Logger;
  constructor(private readonly db: Database, private readonly sources: SearchSessionSources) { this.logger = sources.logger ?? createLogger(); }
  private guarded<T, Owner extends SearchOwner>(operation: string, claim: Claim, promptId: string,
    loadOwner: OwnerLoader<Owner>, action: (owner: Owner) => T): T {
    this.logger.verbose(`[search publication] ${operation} attempt`, { runId: claim.runId, promptId });
    try {
      const outcome = immediate(this.db, () => {
        const owner = loadOwner(this.db, claim, promptId);
        if (!searchReferencesEligible(this.db, owner.exposures)) {
          fenceSearchPublication(this.db, owner);
          return { valid: false } as const;
        }
        return { valid: true, value: action(owner) } as const;
      });
      if (!outcome.valid) {
        this.logger.info("[search publication] rejected context fenced", { runId: claim.runId, promptId });
        throw new RunFenceError("Search publication context is unavailable");
      }
      this.logger.verbose(`[search publication] ${operation} succeeded`, { runId: claim.runId, promptId });
      return outcome.value;
    } catch (error) {
      this.logger.verbose(`[search publication] ${operation} failed`, { runId: claim.runId, promptId });
      if (error instanceof SearchStorageError || error instanceof ValidationError || error instanceof RunFenceError ||
          error instanceof RunForbiddenError || error instanceof RunConflictError) throw error;
      throw new SearchStorageError("search-persistence-failed", { cause: error });
    }
  }
  private recheck<Owner extends SearchOwner>(claim: Claim, promptId: string, loadOwner: OwnerLoader<Owner>, snapshot: SearchOwner): Owner {
    const current = loadOwner(this.db, claim, promptId);
    if (!searchReferencesEligible(this.db, current.exposures)) throw new RunFenceError("Search publication context changed before commit");
    if (protocolJson(current.exposures) !== protocolJson(snapshot.exposures)) throw new RunFenceError("Search publication exposure set changed before commit");
    return current;
  }
  private currentLegacyOwner(db: Database, claim: Claim, promptId: string): SearchPublicationOwner {
    const owner = searchPublicationOwner(db,claim,promptId);
    requireCurrentSearchPublication(owner);
    return owner;
  }
  private receipt(owner: SearchPublicationOwner, proposal: DiscoveryProposal): DiscoveryReceipt | null {
    if (owner.resultJson === null) return null;
    const receipt = parseDiscoveryReceipt(owner.resultJson);
    if (owner.promptId !== owner.currentPromptId && owner.state !== "processed") throw new RunFenceError("Historical discovery receipt is not processed");
    const entry = this.db.query(`SELECT added_run_id AS runId,added_prompt_id AS promptId,why,evidence_json AS evidenceJson FROM search_discoveries
      WHERE id=CAST(? AS TEXT) AND session_id=CAST(? AS TEXT) AND thought_id=CAST(? AS TEXT)`)
      .get(text(receipt.entryId), text(owner.sessionId), text(proposal.thoughtId)) as { runId: string; promptId: string; why: string; evidenceJson: string } | null;
    if (!entry || (receipt.outcome === "added" && (entry.runId !== owner.runId || entry.promptId !== owner.promptId || entry.why !== proposal.why ||
        protocolJson(JSON.parse(entry.evidenceJson)) !== protocolJson(proposal.evidenceThoughtIds)))) throw new RunConflictError("Discovery receipt ownership differs");
    return receipt;
  }
  addDiscovery(claim: Claim, promptId: string): DiscoveryReceipt {
    const outcome = this.guarded("add discovery", claim, promptId, searchPublicationOwner, owner => {
      const envelope = parseSearchPublication(owner.envelopeJson);
      if (envelope.kind !== "discovery") throw new RunForbiddenError("A completed addDiscovery request is required");
      const proposal = envelope.proposal;
      requireSearchFullReads(this.db, owner, [proposal.thoughtId, ...proposal.evidenceThoughtIds]);
      const prior = this.receipt(owner, proposal);
      if (prior) return { receipt: prior, changed: false };
      requireCurrentSearchPublication(owner);
      return this.publishDiscovery(owner,proposal,() => this.recheck(claim,promptId,this.currentLegacyOwner,owner),receipt => {
        // The legacy occurrence guard requires the completed step's matching result first.
        this.db.run("UPDATE run_steps SET result_json=CAST(? AS TEXT) WHERE run_id=CAST(? AS TEXT) AND prompt_id=CAST(? AS TEXT)",
          [text(protocolJson(receipt)),text(owner.runId),text(promptId)]);
      });
    });
    if (outcome.changed) this.logger.info("[search publication] discovery added", { runId: claim.runId, promptId, entryId: outcome.receipt.entryId });
    return outcome.receipt;
  }
  addNativeDiscovery(claim: Claim, promptId: string, proposal: DiscoveryProposal, delivered: ReadonlySet<string>, operationId: string,
    mode: "guarded" | "session" = "guarded"): DiscoveryReceipt {
    if (!this.db.inTransaction) throw new RunForbiddenError("Native Search discovery requires its occurrence transaction");
    return this.guarded("add native discovery",claim,promptId,searchNativePublicationOwner,owner => {
      requireSearchDeliveredFullReads(this.db,owner,[proposal.thoughtId,...proposal.evidenceThoughtIds],delivered);
      return this.publishDiscovery(owner,proposal,() => this.recheck(claim,promptId,searchNativePublicationOwner,owner),receipt => {
        if (receipt.outcome !== "added") return;
        // The deferred FK makes this provisional until the broker commits the matching accepted receipt.
        const originTable = mode === "session" ? "search_discovery_session_origins" : "search_discovery_native_origins";
        this.db.run(`INSERT INTO ${originTable}(discovery_id,run_id,prompt_id,operation_id)
          VALUES (CAST(? AS TEXT),CAST(? AS TEXT),CAST(? AS TEXT),?)`,[text(receipt.entryId),text(owner.runId),text(promptId),operationId]);
      }).receipt;
    });
  }
  private publishDiscovery(owner: SearchOwner, proposal: DiscoveryProposal, recheck: () => SearchOwner,
    recordOccurrence: (receipt: DiscoveryReceipt) => void): { receipt: DiscoveryReceipt; changed: boolean } {
    const active = this.db.query("SELECT id FROM search_discoveries WHERE session_id=CAST(? AS TEXT) AND thought_id=CAST(? AS TEXT) AND removed_at IS NULL")
      .get(text(owner.sessionId), text(proposal.thoughtId)) as { id: string } | null;
    const entryId = active?.id ?? searchString(this.sources.id(), "discoveryId");
    const receipt: DiscoveryReceipt = Object.freeze({type:"discovery-add",entryId,outcome:active ? "already-active" : "added"});
    const at = active ? null : searchRecordTime(this.sources.now());
    const publishing = recheck();
    recordOccurrence(receipt);
    if (at !== null) {
      const position = searchRevision((this.db.query("SELECT COALESCE(MAX(position)+1,0) AS n FROM search_discoveries WHERE session_id=CAST(? AS TEXT)")
        .get(text(owner.sessionId)) as { n: number }).n);
      this.db.run(`INSERT INTO search_discoveries(id,session_id,thought_id,position,why,evidence_json,added_run_id,added_prompt_id,added_at)
        VALUES (CAST(? AS TEXT),CAST(? AS TEXT),CAST(? AS TEXT),?,CAST(? AS TEXT),CAST(? AS TEXT),CAST(? AS TEXT),CAST(? AS TEXT),?)`,
        [text(entryId),text(owner.sessionId),text(proposal.thoughtId),position,text(proposal.why),text(protocolJson(proposal.evidenceThoughtIds)),text(owner.runId),text(owner.promptId),at]);
      this.dependencies(publishing,"discovery_id",entryId);
    }
    recheck();
    if (at !== null) touchSearchSession(this.db,owner.sessionId,at);
    return {receipt,changed:at !== null};
  }
  private dependencies(owner: SearchOwner, column: "message_id" | "discovery_id", id: string): void {
    const insert = this.db.query(`INSERT INTO search_content_dependencies(session_id,${column},ref_kind,ref_id)
      VALUES (CAST(? AS TEXT),CAST(? AS TEXT),?,CAST(? AS TEXT))`);
    for (const ref of owner.exposures) insert.run(text(owner.sessionId), text(id), ref.kind, text(ref.id));
  }
  finalizeReply(claim: Claim, promptId: string): void {
    this.guarded("finalize reply", claim, promptId, searchPublicationOwner, owner => {
      requireCurrentSearchPublication(owner);
      const envelope = parseSearchPublication(owner.envelopeJson);
      if (envelope.kind !== "reply" || owner.resultJson !== null) throw new RunForbiddenError("A completed search-reply is required");
      this.publishReply(owner,envelope.reply,() => this.recheck(claim,promptId,this.currentLegacyOwner,owner));
    });
    this.logger.info("[search publication] reply finalized", { runId: claim.runId, promptId });
  }
  validateNativeReply(claim: Claim, promptId: string, reply: SearchReplySubmission, delivered: ReadonlySet<string>): void {
    this.guarded("validate native Search reply",claim,promptId,searchNativePublicationOwner,owner => {
      requireSearchDeliveredFullReads(this.db,owner,reply.sourceThoughtIds,delivered);
    });
  }
  /** The synchronous settlement authority verifies the staged occurrence in this transaction. */
  finalizeNativeReply(claim: Claim, promptId: string, reply: SearchReplySubmission, delivered: ReadonlySet<string>, verifyTerminal: () => boolean): void {
    this.guarded("finalize native Search reply",claim,promptId,searchNativePublicationOwner,owner => {
      if (!verifyTerminal()) throw new RunConflictError("A verified native Search reply submission is required");
      requireSearchDeliveredFullReads(this.db,owner,reply.sourceThoughtIds,delivered);
      this.publishReply(owner,reply,() => this.recheck(claim,promptId,searchNativePublicationOwner,owner),() => this.settleNativeStep(owner));
    });
    this.logger.info("[search publication] native reply finalized", {runId:claim.runId,promptId});
  }
  /** A reconciled, terminal native turn failed to produce a publishable submission. */
  failNativeReply(claim: Claim, promptId: string): void {
    this.guarded("fail native Search reply",claim,promptId,searchNativePublicationOwner,owner => {
      searchRevision(owner.generation + 1);
      this.settleNativeStep(owner);
      this.db.run("UPDATE search_turns SET outcome_reason='failed' WHERE run_id=CAST(? AS TEXT) AND outcome_reason IS NULL",[text(owner.runId)]);
      this.db.run("UPDATE runs SET status='failed',generation=generation+1,cancellation_state='settled' WHERE id=CAST(? AS TEXT)",[text(owner.runId)]);
    });
    this.logger.warning("[search publication] native reply not published",{runId:claim.runId,promptId});
  }
  private settleNativeStep(owner: SearchOwner): void {
    this.db.run("UPDATE run_steps SET state='completed',native_state='completed' WHERE run_id=CAST(? AS TEXT) AND prompt_id=CAST(? AS TEXT)",
      [text(owner.runId),text(owner.promptId)]);
  }
  private publishReply(owner: SearchOwner, reply: SearchReplySubmission, recheck: () => SearchOwner, settleStep?: () => void): void {
    requireSearchFullReads(this.db, owner, reply.sourceThoughtIds);
    const messageId = searchString(this.sources.id(), "assistantMessageId"), at = searchRecordTime(this.sources.now());
    const publishing = recheck();
    const position = searchRevision((this.db.query("SELECT COALESCE(MAX(position)+1,0) AS n FROM search_messages WHERE session_id=CAST(? AS TEXT)")
      .get(text(owner.sessionId)) as { n: number }).n);
    this.db.run(`INSERT INTO search_messages(id,session_id,run_id,position,role,text,created_at,disposition,evidence_json)
      VALUES (CAST(? AS TEXT),CAST(? AS TEXT),CAST(? AS TEXT),?,'assistant',CAST(? AS TEXT),?,?,CAST(? AS TEXT))`,
    [text(messageId), text(owner.sessionId), text(owner.runId), position, text(reply.reply), at, reply.disposition, text(protocolJson(reply.sourceThoughtIds))]);
    this.dependencies(publishing, "message_id", messageId);
    recheck();
    touchSearchSession(this.db, owner.sessionId, at);
    settleStep?.();
    searchRevision(owner.generation + 1);
    this.db.run("UPDATE runs SET status='completed',generation=generation+1 WHERE id=CAST(? AS TEXT)", [text(owner.runId)]);
  }
}
