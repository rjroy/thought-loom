import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { exportIntent, type ExportEffort } from "../domain/agentic-export";
import { readCapabilityResult, type ReadCapabilityResult } from "../domain/capability";
import type { ContextRef } from "../domain/run";
import { protocolJson } from "../domain/run-protocol";
import { nonEmpty } from "../domain/validation";
import type { Logger } from "../logging";
import { capabilityReadExposures } from "./capability-read";
import { ContextualReadRefusal, exportReadGrants, type ContextualExportAuthority, type ContextualExportGrant,
  type ContextualInvocation, type ContextualReadReceipt } from "./contextual-export-read";
import { assertContextualSchema, withContextualMutation } from "./contextual-schema";
import { contextualProtocol } from "./run-schema";
import { ExecutionOwnerLostError, type ExecutionOwnerLease } from "./execution-owner";
import { isRunLocallyStopped } from "./local-work-stop-fence";
import { isRunRestoreFenced } from "./restore-fences";
import { searchEligibilitySql } from "./search-eligibility";
import { immediate } from "./transaction";

export interface ContextualExportPreparation {
  readonly runId: string;
  readonly rootSessionId: string;
  readonly inputId: string;
  readonly input: string;
  readonly createdAt: string;
  readonly intent: { readonly request: string; readonly effort?: ExportEffort };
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
}

const admission = `SELECT r.id AS runId,r.session_id AS rootSessionId,r.prompt_id AS inputId,a.input_digest AS inputDigest,
  a.preparing_owner_id AS preparingOwnerId,c.execution_owner_id AS currentOwnerId,r.generation,r.status,
  r.cancellation_state AS cancellation,e.local_disposition AS disposition,
  EXISTS(SELECT 1 FROM main.contextual_revocations v WHERE v.run_id=r.id) AS revoked
  FROM main.runs r JOIN main.contextual_admissions a ON a.run_id=r.id JOIN main.export_intents e ON e.run_id=r.id
  LEFT JOIN main.contextual_claims c ON c.run_id=r.id AND c.generation=r.generation
  WHERE r.kind='export' AND r.execution_protocol='${contextualProtocol}'`;

function identity(value: string): string {
  if (!value || value.length > 512 || value.trim() !== value || !value.isWellFormed() || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new ContextualReadRefusal("invalid");
  }
  return value;
}

function boundIdentity({runId,rootSessionId,inputId,inputDigest}: ContextualAdmissionIdentity): ContextualAdmissionIdentity {
  return Object.freeze({runId,rootSessionId,inputId,inputDigest});
}

function occurrenceKey(grant: ContextualExportGrant, invocation: ContextualInvocation): [string,string,string] {
  if (grant.rootSessionId !== invocation.rootSessionId) throw new ContextualReadRefusal("fenced");
  return [grant.runId,identity(invocation.assistantMessageId),identity(invocation.toolCallId)];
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
    return this.write("prepare admission",runId,() => {
      if (isRunRestoreFenced(this.db,runId) || isRunLocallyStopped(this.db,runId)) throw new ContextualReadRefusal("fenced");
      return withContextualMutation(this.db,this.lease,runId,"admit",() => {
        this.db.run(`INSERT INTO main.runs (id,kind,status,session_id,prompt_id,created_at,generation,execution_protocol)
          VALUES (?,'export','submitting',?,?,?,0,?)`,[runId,rootSessionId,inputId,createdAt,contextualProtocol]);
        this.db.run("INSERT INTO main.export_intents(run_id,request,effort) VALUES (?,CAST(? AS TEXT),?)",
          [runId,Buffer.from(intent.request),intent.effort]);
        this.db.run(`INSERT INTO main.contextual_admissions (run_id,preparing_owner_id,input_bytes,input_digest)
          VALUES (?,?,?,?)`,[runId,this.lease.id,inputBytes,inputDigest]);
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
      if (!row.revoked) withContextualMutation(this.db,this.lease,runId,"revoke",() => {
        this.db.run("INSERT INTO main.contextual_revocations(run_id,reason) VALUES (?,?)",[runId,reason]);
      });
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
      currentGeneration:row.generation,active:true,confirmed:true,capabilities:exportReadGrants};
  }

  private currentKey(grant: ContextualExportGrant, invocation: ContextualInvocation): [string,string,string] {
    const current = this.authorize(invocation.rootSessionId);
    if (!current || current.runId !== grant.runId || current.inputId !== grant.inputId || current.claimGeneration !== grant.claimGeneration ||
        !current.capabilities.includes(invocation.request.capability)) throw new ContextualReadRefusal("fenced");
    return occurrenceKey(grant,invocation);
  }

  receipt(grant: ContextualExportGrant, invocation: ContextualInvocation): ContextualReadReceipt | null {
    const key = this.currentKey(grant,invocation);
    const row = this.db.query<{request: string; result: string},typeof key>(
      `SELECT request_json AS request,result_json AS result FROM main.contextual_read_receipts
        WHERE run_id=? AND assistant_message_id=? AND tool_call_id=?`).get(...key);
    return row ? {request:JSON.parse(row.request),result:JSON.parse(row.result)} : null;
  }

  saveReceipt(grant: ContextualExportGrant, invocation: ContextualInvocation, receipt: ContextualReadReceipt): "saved" {
    const key = this.currentKey(grant,invocation);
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
}
