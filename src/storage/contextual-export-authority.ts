import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { validateServiceUrl } from "../agent/binding";
import { contextualExportInputEvidence, contextualExportNativeNames, contextualExportPolicy, contextualExportPolicyJson,
  contextualExportTerminal, matchesContextualExportOwner,
  type ContextualExportObservationTarget, type ContextualExportTerminal, type ObserveContextualExport } from "../agent/contextual-export-observation";
import { correlateContextualExportHistory, type ContextualExportObservation, type ContextualExportReceipt,
  type ContextualExportToolReceipt } from "../agent/history";
import type { ContextualExportFinalizationLane } from "../agent/worker";
import { exportIntent, exportSources, renderExportReport, type ExportEffort } from "../domain/agentic-export";
import { parseCapabilityRequest, readCapabilityResult, type ReadCapabilityResult } from "../domain/capability";
import { RejectionService } from "../domain/rejection";
import type { ContextRef } from "../domain/run";
import { protocolJson, uniqueKeys } from "../domain/run-protocol";
import { displayTitle } from "../domain/thought";
import { nonEmpty } from "../domain/validation";
import type { Logger } from "../logging";
import { capabilityReadExposures } from "./capability-read";
import { ContextualReadRefusal, contextualExportGrants, contextualReportRequest, type ContextualExportAuthority,
  type ContextualExportGrant, type ContextualExportCapability, type ContextualOccurrence, type ContextualAssemblyEvidence,
  type ContextualInvocation, type ContextualReadReceipt, type ContextualReportRequest, type ContextualReportOutcome } from "./contextual-export-read";
import { assertContextualSchema, withContextualMutation } from "./contextual-schema";
import { contextualProtocol } from "./run-schema";
import { ExecutionOwnerLostError, type ExecutionOwnerLease } from "./execution-owner";
import { isRunLocallyStopped } from "./local-work-stop-fence";
import { isRunRestoreFenced } from "./restore-fences";
import { SqliteRejectionRepository } from "./rejection";
import { scopedRunVisibility } from "./run-fences";
import { searchEligibilitySql } from "./search-eligibility";
import { immediate } from "./transaction";

export interface ContextualExportPreparation {
  readonly runId: string;
  readonly rootSessionId: string;
  readonly inputId: string;
  readonly input: string;
  readonly createdAt: string;
  readonly intent: { readonly request: string; readonly effort?: ExportEffort };
  /** Omitted only by read/stage-only fixtures. A missing binding can never publish. */
  readonly nativeBinding?: { readonly serviceUrl: string };
}
export type ContextualAdmissionIdentity = Readonly<Pick<ContextualExportPreparation,"runId"|"rootSessionId"|"inputId">> & {
  readonly inputDigest: string;
};
type ObservedAdmission = ContextualAdmissionIdentity & { readonly source: "inbox" | "history" };
type ConfirmedAdmission = ContextualAdmissionIdentity & { readonly source: "native-ack" | ObservedAdmission["source"] };
interface AdmissionRow extends ContextualAdmissionIdentity {
  readonly preparingOwnerId: string;
  readonly currentOwnerId: string | null;
  readonly generation: number;
  readonly status: string;
  readonly cancellation: string;
  readonly disposition: string;
  readonly revoked: number;
  readonly serviceUrl: string | null;
  readonly policyJson: string | null;
}

const admission = `SELECT r.id AS runId,r.session_id AS rootSessionId,r.prompt_id AS inputId,a.input_digest AS inputDigest,
  a.preparing_owner_id AS preparingOwnerId,c.execution_owner_id AS currentOwnerId,r.generation,r.status,
  r.cancellation_state AS cancellation,e.local_disposition AS disposition,b.service_url AS serviceUrl,b.policy_json AS policyJson,
  EXISTS(SELECT 1 FROM main.contextual_revocations v WHERE v.run_id=r.id) AS revoked
  FROM main.runs r JOIN main.contextual_admissions a ON a.run_id=r.id JOIN main.export_intents e ON e.run_id=r.id
  LEFT JOIN main.contextual_claims c ON c.run_id=r.id AND c.generation=r.generation
  LEFT JOIN main.contextual_export_native_bindings b ON b.run_id=r.id
  WHERE r.kind='export' AND r.execution_protocol='${contextualProtocol}'`;

function identity(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 512 || value.trim() !== value ||
      !value.isWellFormed() || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new ContextualReadRefusal("invalid");
  }
  return value;
}

function boundIdentity({runId,rootSessionId,inputId,inputDigest}: ContextualAdmissionIdentity): ContextualAdmissionIdentity {
  return Object.freeze({runId,rootSessionId,inputId,inputDigest});
}

function occurrenceKey(grant: ContextualExportGrant, invocation: ContextualOccurrence): [string,string,string] {
  if (grant.rootSessionId !== invocation.rootSessionId) throw new ContextualReadRefusal("fenced");
  return [grant.runId,identity(invocation.assistantMessageId),identity(invocation.toolCallId)];
}

interface RetainedRead {readonly request: string; readonly result: string}
interface Delivery {
  readonly assistantMessageId: string;
  readonly toolCallId: string;
  readonly thoughtId: string;
  readonly digest: string;
}
interface Stage {
  readonly assistantMessageId: string;
  readonly toolCallId: string;
  readonly markdown: Uint8Array;
  readonly sources: string;
}
interface Published extends ContextualExportTerminal {
  readonly assistantMessageId: string;
  readonly toolCallId: string;
  readonly claimGeneration: number;
}
export type ContextualExportFinalization =
  | Exclude<ContextualExportObservation,{state:"completed"}>
  | {readonly state:"completed"; readonly replayed:boolean; readonly terminal:ContextualExportTerminal};
const maxAssemblyResults = 128;
const maxAssemblyBytes = 1024 * 1024;

function deliveryFrom(read: RetainedRead | null, assistantMessageId: string, toolCallId: string, output: string): Delivery {
  if (!read) throw new ContextualReadRefusal("conflict");
  try {
    const request = parseCapabilityRequest(JSON.parse(read.request));
    if (request.capability !== "readThought") throw new ContextualReadRefusal("conflict");
    const observed: unknown = JSON.parse(output);
    uniqueKeys(output);
    const canonical = protocolJson(observed);
    // Seal the entire scoped DTO, not the useful subset a validator could reconstruct.
    if (canonical !== read.result) throw new ContextualReadRefusal("conflict");
    const result = readCapabilityResult(request,observed);
    if (result.type !== "thought" || !result.thought || result.thought.id !== request.arguments.id) {
      throw new ContextualReadRefusal("conflict");
    }
    return {assistantMessageId,toolCallId,thoughtId:result.thought.id,digest:createHash("sha256").update(canonical).digest("hex")};
  } catch { throw new ContextualReadRefusal("conflict"); }
}

/** Search returns one representative Thought ID per response, not the response's visibility boundary. */
function dependencies(db: Database, result: ReadCapabilityResult): readonly ContextRef[] {
  const refs = capabilityReadExposures(result).map(({ref}) => ref);
  const responseIds = [...new Set(refs.filter(ref => ref.kind === "response").map(ref => ref.id))];
  if (responseIds.length) {
    const owners = db.query<{id: string},[string]>(
      `SELECT DISTINCT thought_id AS id FROM main.response_thoughts
        WHERE response_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(responseIds));
    for (const {id} of owners) refs.push({kind:"thought",id});
  }
  return [...new Map(refs.map(ref => [JSON.stringify([ref.kind,ref.id]),ref])).values()];
}

/** Only the relevant durable identities, never private receipt bodies, are needed to recheck prior exposure. */
function dependenciesEligible(db: Database, runId: string): boolean {
  return !db.query(`SELECT 1 FROM main.contextual_read_dependencies d WHERE d.run_id=? AND (
    NOT (${searchEligibilitySql("d.kind","d.ref_id")})
    OR (d.kind='response' AND NOT EXISTS(SELECT 1 FROM main.response_seals s WHERE s.response_id=d.ref_id))
    ) LIMIT 1`).get(runId);
}

/** Owned test-store authority only. The broker owns the outer callback transaction. */
export class SqliteContextualExportAuthority implements ContextualExportAuthority {
  constructor(private readonly db: Database, private readonly lease: ExecutionOwnerLease, private readonly logger: Logger) {
    this.lease.assertRegistered(db);
    assertContextualSchema(db);
  }

  private write<T>(operation: string, runId: string, action: () => T): T {
    if (this.db.inTransaction) throw new ContextualReadRefusal("fenced");
    this.logger.verbose("[contextual authority] transition attempt",{operation,runId});
    try {
      const result = immediate(this.db, () => {
        this.lease.assertRegistered(this.db);
        const value = action();
        this.lease.assertRegistered(this.db);
        return value;
      });
      this.logger.info("[contextual authority] transition committed",{operation,runId});
      return result;
    } catch (error) {
      this.logger.warning("[contextual authority] transition refused or failed",{operation,runId});
      throw error;
    }
  }

  /** Commit frozen input and submission intent before sending once; this does not arm callbacks. */
  prepareAdmission(input: ContextualExportPreparation): ContextualAdmissionIdentity {
    const runId = identity(input.runId), rootSessionId = identity(input.rootSessionId), inputId = identity(input.inputId);
    const text = nonEmpty(input.input,"contextual input");
    if (!text.isWellFormed()) throw new ContextualReadRefusal("invalid");
    const inputBytes = Buffer.from(text);
    const inputDigest = createHash("sha256").update(inputBytes).digest("hex");
    const intent = exportIntent(input.intent), createdAt = nonEmpty(input.createdAt,"createdAt");
    const serviceUrl = input.nativeBinding === undefined ? null : validateServiceUrl(input.nativeBinding.serviceUrl);
    return this.write("prepare admission",runId,() => {
      if (isRunRestoreFenced(this.db,runId) || isRunLocallyStopped(this.db,runId)) throw new ContextualReadRefusal("fenced");
      return withContextualMutation(this.db,this.lease,runId,"admit",() => {
        this.db.run(`INSERT INTO main.runs (id,kind,status,session_id,prompt_id,created_at,generation,execution_protocol)
          VALUES (?,'export','submitting',?,?,?,0,?)`,[runId,rootSessionId,inputId,createdAt,contextualProtocol]);
        this.db.run("INSERT INTO main.export_intents(run_id,request,effort) VALUES (?,CAST(? AS TEXT),?)",
          [runId,Buffer.from(intent.request),intent.effort]);
        this.db.run(`INSERT INTO main.contextual_admissions (run_id,preparing_owner_id,input_bytes,input_digest)
          VALUES (?,?,?,?)`,[runId,this.lease.id,inputBytes,inputDigest]);
        if (serviceUrl !== null) this.db.run(`INSERT INTO main.contextual_export_native_bindings (run_id,service_url,policy_json)
          VALUES (?,?,?)`,[runId,serviceUrl,contextualExportPolicyJson]);
        return boundIdentity({runId,rootSessionId,inputId,inputDigest});
      });
    });
  }

  /** Observe retained identity on reopen, without returning input bytes or authority to send them again. */
  lookupAdmission(runId: string): ContextualAdmissionIdentity | null {
    this.lease.assertRegistered(this.db);
    const row = this.byRun(identity(runId));
    return row ? boundIdentity(row) : null;
  }

  /** Trusted host must positively match this exact admission. No tool argument can confirm it. */
  confirmAdmission(evidence: ConfirmedAdmission): number { return this.claim(evidence,false); }

  /** Trusted observer must reconcile matching inbox/history on a replacement lease, never resend. */
  reconcileAdmission(evidence: ObservedAdmission): number { return this.claim(evidence,true); }

  private claim(evidence: ConfirmedAdmission, reconcile: boolean): number {
    if (!["native-ack","inbox","history"].includes(evidence.source) || (reconcile && evidence.source === "native-ack")) {
      throw new ContextualReadRefusal("invalid");
    }
    const runId = identity(evidence.runId);
    return this.write(reconcile ? "reconcile admission" : "confirm admission",runId,() => {
      const row = this.byRun(runId);
      if (!row || row.rootSessionId !== evidence.rootSessionId || row.inputId !== evidence.inputId ||
          row.inputDigest !== evidence.inputDigest || (!reconcile && row.preparingOwnerId !== this.lease.id) ||
          !this.eligible(row) || !dependenciesEligible(this.db,runId)) throw new ContextualReadRefusal("fenced");
      if (row.currentOwnerId === this.lease.id) return row.generation;
      const generation = row.generation + 1;
      if (!Number.isSafeInteger(generation)) throw new ContextualReadRefusal("fenced");
      return withContextualMutation(this.db,this.lease,runId,"claim",() => {
        this.db.run(`INSERT INTO main.contextual_claims (run_id,generation,execution_owner_id,admission_evidence)
          VALUES (?,?,?,?)`,[runId,generation,this.lease.id,evidence.source]);
        const changed = this.db.run(`UPDATE main.runs SET status='running',generation=? WHERE id=? AND generation=?`,
          [generation,runId,row.generation]);
        if (changed.changes !== 1 || !this.authorize(row.rootSessionId)) throw new ContextualReadRefusal("fenced");
        return generation;
      });
    });
  }

  /** Revoke local tool authority, not remote cancellation or ordinary/local Stop completion. */
  revoke(runId: string, reason: "ownership-conflict" | "stopped"): void {
    runId = identity(runId);
    if (reason !== "ownership-conflict" && reason !== "stopped") throw new ContextualReadRefusal("invalid");
    this.write("revoke grant",runId,() => {
      const row = this.byRun(runId);
      if (!row) throw new ContextualReadRefusal("fenced");
      if (!row.revoked) this.revokeInTransaction(runId,reason);
    });
  }

  private revokeInTransaction(runId: string, reason: "ownership-conflict" | "stopped"): void {
    withContextualMutation(this.db,this.lease,runId,"revoke",() => {
      this.db.run("INSERT INTO main.contextual_revocations(run_id,reason) VALUES (?,?)",[runId,reason]);
    });
  }

  private byRun(runId: string): AdmissionRow | null {
    return this.db.query<AdmissionRow,[string]>(`${admission} AND r.id=?`).get(runId);
  }

  private eligible(row: AdmissionRow): boolean {
    return (row.status === "submitting" || row.status === "running") && row.cancellation === "none" &&
      row.disposition === "retained" && row.revoked === 0 && !isRunRestoreFenced(this.db,row.runId) && !isRunLocallyStopped(this.db,row.runId);
  }

  authorize(rootSessionId: string): ContextualExportGrant | null {
    if (!this.db.inTransaction) throw new ContextualReadRefusal("fenced");
    try { this.lease.assertRegistered(this.db); }
    catch (error) { if (error instanceof ExecutionOwnerLostError) return null; throw error; }
    const row = this.db.query<AdmissionRow,[string]>(`${admission} AND r.session_id=?`).get(identity(rootSessionId));
    if (!row || row.currentOwnerId !== this.lease.id || row.status !== "running" || !this.eligible(row) ||
        !dependenciesEligible(this.db,row.runId)) return null;
    return {runId:row.runId,rootSessionId:row.rootSessionId,inputId:row.inputId,claimGeneration:row.generation,
      currentGeneration:row.generation,active:true,confirmed:true,capabilities:contextualExportGrants};
  }

  private assertCurrent(grant: ContextualExportGrant, rootSessionId: string, capability: ContextualExportCapability): void {
    const current = this.authorize(rootSessionId);
    if (!current || grant.rootSessionId !== rootSessionId || current.runId !== grant.runId || current.inputId !== grant.inputId ||
        current.claimGeneration !== grant.claimGeneration || !current.capabilities.includes(capability)) throw new ContextualReadRefusal("fenced");
  }

  private currentKey(grant: ContextualExportGrant, invocation: ContextualInvocation<ContextualReportRequest | ContextualInvocation["request"]>): [string,string,string] {
    this.assertCurrent(grant,invocation.rootSessionId,invocation.request.capability);
    return occurrenceKey(grant,invocation);
  }

  private readRow(key: [string,string,string]): RetainedRead | null {
    return this.db.query<RetainedRead,typeof key>(
      `SELECT request_json AS request,result_json AS result FROM main.contextual_read_receipts
        WHERE run_id=? AND assistant_message_id=? AND tool_call_id=?`).get(...key);
  }

  private refusedReportDigest(key: [string,string,string]): string | null {
    return this.db.query<{digest:string},typeof key>(`SELECT arguments_digest AS digest FROM main.contextual_report_refusals
      WHERE run_id=? AND assistant_message_id=? AND tool_call_id=?`).get(...key)?.digest ?? null;
  }

  private assertUnstaged(runId: string): void {
    if (this.db.query("SELECT 1 FROM main.contextual_report_stages WHERE run_id=?").get(runId)) {
      throw new ContextualReadRefusal("conflict");
    }
  }

  private stage(runId: string): Stage | null {
    return this.db.query<Stage,[string]>(`SELECT assistant_message_id AS assistantMessageId,
      tool_call_id AS toolCallId,markdown_bytes AS markdown,source_ids_json AS sources
      FROM main.contextual_report_stages WHERE run_id=?`).get(runId);
  }

  receipt(grant: ContextualExportGrant, invocation: ContextualInvocation): ContextualReadReceipt | null {
    const key = this.currentKey(grant,invocation);
    this.assertUnstaged(grant.runId);
    if (this.refusedReportDigest(key) !== null) throw new ContextualReadRefusal("conflict");
    const row = this.readRow(key);
    return row ? {request:JSON.parse(row.request),result:JSON.parse(row.result)} : null;
  }

  saveReceipt(grant: ContextualExportGrant, invocation: ContextualInvocation, receipt: ContextualReadReceipt): "saved" {
    const key = this.currentKey(grant,invocation);
    this.assertUnstaged(grant.runId);
    if (this.refusedReportDigest(key) !== null) throw new ContextualReadRefusal("conflict");
    const request = protocolJson(invocation.request);
    if (request !== protocolJson(receipt.request)) throw new ContextualReadRefusal("conflict");
    const result = readCapabilityResult(invocation.request,receipt.result);
    const refs = dependencies(this.db,result);
    return withContextualMutation(this.db,this.lease,grant.runId,"receipt",() => {
      const add = this.db.query(`INSERT INTO main.contextual_read_dependencies
        (run_id,assistant_message_id,tool_call_id,kind,ref_id) VALUES (?,?,?,?,CAST(? AS TEXT))`);
      // Insert dependencies first. Their deferred FK forces the exact receipt to exist by commit.
      for (const ref of refs) add.run(...key,ref.kind,Buffer.from(ref.id));
      this.db.run(`INSERT INTO main.contextual_read_receipts
        (run_id,assistant_message_id,tool_call_id,claim_generation,request_json,result_json) VALUES (?,?,?,?,?,?)`,
        [...key,grant.claimGeneration,request,protocolJson(result)]);
      return "saved";
    });
  }

  recordAssembledContext(grant: ContextualExportGrant, evidence: ContextualAssemblyEvidence): "recorded" {
    this.assertCurrent(grant,evidence.rootSessionId,"readThought");
    if (evidence.inputId !== grant.inputId) throw new ContextualReadRefusal("fenced");
    this.assertUnstaged(grant.runId);
    const assemblyId = identity(evidence.assemblyId);
    if (!Array.isArray(evidence.results) || evidence.results.length === 0) throw new ContextualReadRefusal("invalid");
    if (evidence.results.length > maxAssemblyResults) throw new ContextualReadRefusal("too-large");
    let bytes = 0;
    const occurrences = new Set<string>();
    const deliveries: Delivery[] = [];
    for (const part of evidence.results) {
      if (!part || typeof part.output !== "string") throw new ContextualReadRefusal("invalid");
      bytes += Buffer.byteLength(part.output);
      if (bytes > maxAssemblyBytes) throw new ContextualReadRefusal("too-large");
      const assistantMessageId = identity(part.assistantMessageId), toolCallId = identity(part.toolCallId);
      const occurrence = protocolJson([assistantMessageId,toolCallId]);
      if (occurrences.has(occurrence)) throw new ContextualReadRefusal("conflict");
      occurrences.add(occurrence);
      deliveries.push(deliveryFrom(this.readRow([grant.runId,assistantMessageId,toolCallId]),assistantMessageId,toolCallId,part.output));
    }
    const retained = this.db.query<Delivery,[string,string]>(`SELECT assistant_message_id AS assistantMessageId,
      tool_call_id AS toolCallId,thought_id AS thoughtId,result_digest AS digest
      FROM main.contextual_thought_deliveries WHERE run_id=? AND assembly_id=?`).all(grant.runId,assemblyId);
    if (retained.length) {
      const occupied = new Set(retained.map(protocolJson));
      if (retained.length !== deliveries.length || !deliveries.every(delivery => occupied.has(protocolJson(delivery)))) {
        throw new ContextualReadRefusal("conflict");
      }
      return "recorded";
    }
    return withContextualMutation(this.db,this.lease,grant.runId,"deliver",() => {
      const insert = this.db.query(`INSERT INTO main.contextual_thought_deliveries(run_id,assembly_id,assistant_message_id,tool_call_id,
        claim_generation,thought_id,result_digest) VALUES (?,?,?,?,?,CAST(? AS TEXT),?)`);
      for (const item of deliveries) insert.run(grant.runId,assemblyId,item.assistantMessageId,item.toolCallId,
        grant.claimGeneration,Buffer.from(item.thoughtId),item.digest);
      return "recorded";
    });
  }

  submitReport(grant: ContextualExportGrant, invocation: ContextualInvocation<ContextualReportRequest>): ContextualReportOutcome {
    const key = this.currentKey(grant,invocation);
    const args = contextualReportRequest(invocation.request.arguments).arguments;
    const {markdown,source_ids} = args;
    const digest = createHash("sha256").update(protocolJson(args)).digest("hex");
    const refused = this.refusedReportDigest(key);
    if (refused !== null) {
      if (refused !== digest) throw new ContextualReadRefusal("conflict");
      return {type:"report-refused"};
    }
    const markdownBytes = Buffer.from(markdown), sourceIdsJson = protocolJson(source_ids);
    const stage = this.stage(grant.runId);
    if (stage) {
      if (stage.assistantMessageId !== key[1] || stage.toolCallId !== key[2] ||
          !markdownBytes.equals(stage.markdown) || stage.sources !== sourceIdsJson) throw new ContextualReadRefusal("conflict");
      return {type:"report-staged"};
    }
    if (this.readRow(key)) throw new ContextualReadRefusal("conflict");
    const findDelivery = this.db.query<{assemblyId:string;assistantMessageId:string;toolCallId:string},[string,Uint8Array]>(
      `SELECT assembly_id AS assemblyId,assistant_message_id AS assistantMessageId,tool_call_id AS toolCallId
        FROM main.contextual_thought_deliveries WHERE run_id=? AND thought_id=CAST(? AS TEXT)
        ORDER BY assembly_id,assistant_message_id,tool_call_id LIMIT 1`);
    const sources = source_ids.flatMap(thoughtId => {
      const proof = findDelivery.get(grant.runId,Buffer.from(thoughtId));
      return proof ? [{thoughtId,...proof}] : [];
    });
    if (sources.length !== source_ids.length) {
      // A refused effect is explainable only if every requested source was itself eligible.
      // An unknown or rejected source gets the same sanitized response without a recovery receipt.
      if (this.db.query(`SELECT 1 FROM json_each(?) s WHERE NOT (${searchEligibilitySql("'thought'","s.value")}) LIMIT 1`)
          .get(sourceIdsJson)) throw new ContextualReadRefusal("conflict");
      return withContextualMutation(this.db,this.lease,grant.runId,"stage",() => {
        this.db.run(`INSERT INTO main.contextual_report_refusals(run_id,assistant_message_id,tool_call_id,claim_generation,arguments_digest)
          VALUES (?,?,?,?,?)`,[...key,grant.claimGeneration,digest]);
        return {type:"report-refused"};
      });
    }
    return withContextualMutation(this.db,this.lease,grant.runId,"stage",() => {
      const insert = this.db.query(`INSERT INTO main.contextual_report_sources(run_id,position,thought_id,assembly_id,
        assistant_message_id,tool_call_id) VALUES (?,?,CAST(? AS TEXT),?,?,?)`);
      for (const [position,source] of sources.entries()) insert.run(grant.runId,position,Buffer.from(source.thoughtId),
        source.assemblyId,source.assistantMessageId,source.toolCallId);
      this.db.run(`INSERT INTO main.contextual_report_stages(run_id,assistant_message_id,tool_call_id,claim_generation,markdown_bytes,
        source_ids_json) VALUES (?,?,?,?,?,?)`,[...key,grant.claimGeneration,markdownBytes,sourceIdsJson]);
      return {type:"report-staged"};
    });
  }

  /**
   * Trusted internal use only. The observer owns authenticated remote reads and
   * supplies facts, never a decision to publish. The worker joins the entire
   * continuation; the observer does not reenter the run's control lane.
   */
  async finalizeExport(runId: string, observe: ObserveContextualExport, worker: ContextualExportFinalizationLane): Promise<ContextualExportFinalization> {
    runId = identity(runId);
    if (this.db.inTransaction || typeof worker?.runContextualFinalization !== "function" || typeof observe !== "function") {
      throw new ContextualReadRefusal("fenced");
    }
    return worker.runContextualFinalization({db:this.db,lease:this.lease,runId},
      allowsFinalization => this.finalizeInLane(runId,observe,allowsFinalization));
  }

  private async finalizeInLane(runId: string, observe: ObserveContextualExport, allowsFinalization: () => boolean): Promise<ContextualExportFinalization> {
    if (this.db.inTransaction || typeof allowsFinalization !== "function") throw new ContextualReadRefusal("fenced");
    const before = immediate(this.db,() => this.finalizationState(runId,allowsFinalization));
    if (before.published) return this.publicationResult(before.published,true);
    const native = await observe(before.target);
    return this.write("finalize contextual Export",runId,() => {
      const current = this.finalizationState(runId,allowsFinalization);
      if (before.row.generation !== (current.published?.claimGeneration ?? current.row.generation) ||
          protocolJson(current.target) !== protocolJson(before.target)) throw new ContextualReadRefusal("fenced");
      if (!matchesContextualExportOwner(current.target,native)) return {state:"quarantined"};
      const prompt = this.frozenPrompt(current.row);
      const inputEvidence = contextualExportInputEvidence(native.messages,prompt);
      const policy = contextualExportPolicy(native);
      if (inputEvidence === "foreign" || (inputEvidence === "attributed" && policy === "drift")) {
        if (!current.published) this.revokeInTransaction(runId,"ownership-conflict");
        return {state:"quarantined"};
      }
      if (policy !== "matched") return {state:"quarantined"};
      const stage = this.stage(runId);
      const result = correlateContextualExportHistory({
        sessionId:current.row.rootSessionId,prompt,
        messages:native.messages,inbox:native.inbox,active:native.active,names:contextualExportNativeNames,
        receipts:this.nativeReceipts(runId,stage),
      });
      if (result.state !== "completed") {
        if (result.state === "quarantined" && inputEvidence === "attributed" && !current.published) {
          this.revokeInTransaction(runId,"ownership-conflict");
        }
        return result;
      }
      const terminal = contextualExportTerminal(native.messages);
      if (!stage || stage.assistantMessageId !== result.report.assistantMessageId || stage.toolCallId !== result.report.callId ||
          !terminal) throw new ContextualReadRefusal("conflict");
      identity(terminal.finalAssistantId);
      identity(terminal.idleId);
      if (current.published) {
        const retained = this.publicationResult(current.published,true);
        if (protocolJson(retained.terminal) !== protocolJson(terminal)) throw new ContextualReadRefusal("conflict");
        return retained;
      }
      const publication = this.publish(current.row,stage,terminal,allowsFinalization);
      if (!this.finalizationState(runId,allowsFinalization).published) throw new ContextualReadRefusal("fenced");
      return publication;
    });
  }

  private finalizationState(runId: string, allowsFinalization: () => boolean): {
    row: AdmissionRow; target: ContextualExportObservationTarget; published: Published | null;
  } {
    this.lease.assertRegistered(this.db);
    const row = this.byRun(runId);
    if (!row || !row.serviceUrl || row.policyJson !== contextualExportPolicyJson || row.cancellation !== "none" ||
        row.disposition !== "retained" || row.revoked !== 0 || isRunRestoreFenced(this.db,runId) ||
        isRunLocallyStopped(this.db,runId) || allowsFinalization() !== true || !dependenciesEligible(this.db,runId)) {
      throw new ContextualReadRefusal("fenced");
    }
    const published = this.db.query<Published,[string]>(`SELECT p.stage_assistant_message_id AS assistantMessageId,
      p.stage_tool_call_id AS toolCallId,p.claim_generation AS claimGeneration,p.final_assistant_id AS finalAssistantId,
      p.final_created_at AS finalCreatedAt,p.final_completed_at AS finalCompletedAt,p.idle_id AS idleId,p.idle_at AS idleAt
      FROM main.contextual_export_publications p JOIN main.contextual_report_stages s ON s.run_id=p.run_id
        AND s.assistant_message_id=p.stage_assistant_message_id AND s.tool_call_id=p.stage_tool_call_id WHERE p.run_id=?`).get(runId);
    if (published ? row.status !== "completed" || row.generation !== published.claimGeneration+1 :
        row.status !== "running" || row.currentOwnerId !== this.lease.id) throw new ContextualReadRefusal("fenced");
    return {row,target:Object.freeze({...boundIdentity(row),serviceUrl:validateServiceUrl(row.serviceUrl)}),published};
  }

  private frozenPrompt(row: AdmissionRow): {promptId:string;input:string} {
    const stored = this.db.query<{bytes:Uint8Array},[string]>(`SELECT input_bytes AS bytes FROM main.contextual_admissions WHERE run_id=?`).get(row.runId);
    if (!stored || createHash("sha256").update(stored.bytes).digest("hex") !== row.inputDigest) throw new ContextualReadRefusal("conflict");
    const input = new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(stored.bytes);
    return {promptId:row.inputId,input};
  }

  private nativeReceipts(runId: string, stage: Stage | null): ContextualExportToolReceipt[] {
    const reads = this.db.query<{assistantMessageId:string;callId:string;request:string},[string]>(
      `SELECT assistant_message_id AS assistantMessageId,tool_call_id AS callId,request_json AS request
        FROM main.contextual_read_receipts WHERE run_id=?`).all(runId).map(({assistantMessageId,callId,request}): ContextualExportReceipt => {
      const {capability} = parseCapabilityRequest(JSON.parse(request));
      if (capability !== "search" && capability !== "readThought" && capability !== "readConnection" && capability !== "readResponse") {
        throw new ContextualReadRefusal("conflict");
      }
      return {assistantMessageId,callId,capability};
    });
    const refusals = this.db.query<{assistantMessageId:string;callId:string},[string]>(`SELECT assistant_message_id AS assistantMessageId,
      tool_call_id AS callId FROM main.contextual_report_refusals WHERE run_id=?`).all(runId);
    return [...reads,
      ...refusals.map((key): ContextualExportToolReceipt => ({...key,capability:"submit_report",outcome:"no-effect-refusal"})),
      ...(stage ? [{assistantMessageId:stage.assistantMessageId,callId:stage.toolCallId,capability:"submit_report" as const}] : [])];
  }

  private publicationResult(evidence: ContextualExportTerminal, replayed: boolean): Extract<ContextualExportFinalization,{state:"completed"}> {
    const {finalAssistantId,finalCreatedAt,finalCompletedAt,idleId,idleAt} = evidence;
    return {state:"completed",replayed,terminal:{finalAssistantId,finalCreatedAt,finalCompletedAt,idleId,idleAt}};
  }

  private publish(row: AdmissionRow, stage: Stage, terminal: ContextualExportTerminal, allowsFinalization: () => boolean) {
    if (!Number.isSafeInteger(row.generation+1)) throw new ContextualReadRefusal("fenced");
    const markdown = new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(stage.markdown);
    const {source_ids} = contextualReportRequest({markdown,source_ids:JSON.parse(stage.sources)}).arguments;
    const pins = this.db.query<{position:number;thoughtId:string;assistantMessageId:string;toolCallId:string;digest:string;request:string;result:string},[string]>(
      `SELECT s.position,s.thought_id AS thoughtId,s.assistant_message_id AS assistantMessageId,s.tool_call_id AS toolCallId,
        d.result_digest AS digest,r.request_json AS request,r.result_json AS result
      FROM main.contextual_report_sources s JOIN main.contextual_thought_deliveries d ON d.run_id=s.run_id
        AND d.assembly_id=s.assembly_id AND d.assistant_message_id=s.assistant_message_id AND d.tool_call_id=s.tool_call_id
        AND d.thought_id=s.thought_id
      JOIN main.contextual_read_receipts r ON r.run_id=s.run_id AND r.assistant_message_id=s.assistant_message_id AND r.tool_call_id=s.tool_call_id
      WHERE s.run_id=? ORDER BY s.position`).all(row.runId);
    if (pins.length !== source_ids.length) throw new ContextualReadRefusal("conflict");
    const visible = scopedRunVisibility(new RejectionService(new SqliteRejectionRepository(this.db,this.logger)));
    const sources = exportSources(pins.map((pin,index) => {
      if (pin.position !== index || source_ids[index] !== pin.thoughtId) throw new ContextualReadRefusal("conflict");
      const delivery = deliveryFrom(pin,pin.assistantMessageId,pin.toolCallId,pin.result);
      if (delivery.thoughtId !== pin.thoughtId || delivery.digest !== pin.digest) throw new ContextualReadRefusal("conflict");
      const thought = visible({kind:"thought",id:pin.thoughtId});
      if (!thought || !("parentId" in thought)) throw new ContextualReadRefusal("fenced");
      return {id:thought.id,title:displayTitle(thought),author:thought.author,kind:thought.kind};
    }));
    const rendered = renderExportReport(markdown,sources);
    return withContextualMutation(this.db,this.lease,row.runId,"publish",() => {
      this.db.run(`INSERT INTO main.contextual_export_publications(run_id,stage_assistant_message_id,stage_tool_call_id,
        claim_generation,final_assistant_id,final_created_at,final_completed_at,idle_id,idle_at,markdown_bytes,sources_json)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`,[row.runId,stage.assistantMessageId,stage.toolCallId,row.generation,
        terminal.finalAssistantId,terminal.finalCreatedAt,terminal.finalCompletedAt,terminal.idleId,terminal.idleAt,
        Buffer.from(rendered),protocolJson(sources)]);
      if (allowsFinalization() !== true || !dependenciesEligible(this.db,row.runId)) throw new ContextualReadRefusal("fenced");
      const changed = this.db.run("UPDATE main.runs SET status='completed',generation=generation+1 WHERE id=? AND generation=? AND status='running'",
        [row.runId,row.generation]);
      if (changed.changes !== 1 || allowsFinalization() !== true || !dependenciesEligible(this.db,row.runId)) {
        throw new ContextualReadRefusal("fenced");
      }
      return this.publicationResult(terminal,false);
    });
  }
}
