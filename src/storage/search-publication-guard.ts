import type { Database } from "bun:sqlite";
import { nativeWorkflowAgents } from "../domain/native-workflow-tools";
import { RunConflictError, RunFenceError, RunForbiddenError, type Claim, type ContextRef } from "../domain/run";
import { searchRevision, searchString } from "../domain/agentic-search";
import { record, ValidationError } from "../domain/validation";
import { searchReferencesEligible } from "./search-eligibility";
import { assertRunNotRestoreFenced } from "./restore-fences";
import { assertRunLocallyTracked } from "./local-work-stop-fence";

const text = (value: string): Uint8Array => new TextEncoder().encode(value);
export interface SearchOwner {
  readonly runId: string; readonly sessionId: string; readonly generation: number; readonly currentPromptId: string;
  readonly promptId: string; readonly state: string; readonly input: string;
  readonly exposures: readonly ContextRef[];
}
export interface SearchPublicationOwner extends SearchOwner {
  readonly envelopeJson: string; readonly resultJson: string | null;
}
interface OwnerRow {
  readonly runId: string; readonly kind: string; readonly sessionId: string; readonly generation: number; readonly status: string;
  readonly openSlot: number; readonly deletedAt: string | null; readonly cancellation: string; readonly inputThoughtId: string | null;
  readonly weaveSubjectId: string | null; readonly weaveTriggerId: string | null;
  readonly nativeSessionId: string; readonly bindingSessionId: string | null; readonly protocolVersion: number | null;
  readonly currentPromptId: string | null;
}
interface StepRow { readonly promptId: string; readonly position: number; readonly state: string; readonly input: string | null;
  readonly nativeState: string; readonly submitOwner: string | null;
  readonly envelopeJson: string | null; readonly resultJson: string | null }

function searchOwner(db: Database, claim: Claim, promptId: string): { owner: SearchOwner; step: StepRow; status: string } {
  assertRunLocallyTracked(db,claim.runId);
  const data = record(claim);
  if (Object.keys(data).length !== 2 || !Object.hasOwn(data, "runId") || !Object.hasOwn(data, "generation")) throw new ValidationError("Invalid publication claim");
  searchString(claim.runId, "runId"); searchRevision(claim.generation); searchString(promptId, "promptId");
  assertRunNotRestoreFenced(db,claim.runId);
  const row = db.query(`SELECT r.id AS runId,r.kind,t.session_id AS sessionId,r.generation,r.status,t.open_slot AS openSlot,s.deleted_at AS deletedAt,
    r.cancellation_state AS cancellation,r.input_thought_id AS inputThoughtId,r.weave_subject_id AS weaveSubjectId,r.weave_trigger_id AS weaveTriggerId,
    r.session_id AS nativeSessionId,b.session_id AS bindingSessionId,b.protocol_version AS protocolVersion,
    (SELECT prompt_id FROM run_steps WHERE run_id=r.id ORDER BY position DESC LIMIT 1) AS currentPromptId
    FROM runs r JOIN search_turns t ON t.run_id=r.id JOIN search_sessions s ON s.id=t.session_id
    JOIN search_messages u ON u.run_id=r.id AND u.session_id=t.session_id AND u.role='user'
    LEFT JOIN agent_bindings b ON b.run_id=r.id WHERE r.id=CAST(? AS TEXT)`).get(text(claim.runId)) as OwnerRow | null;
  if (!row || row.deletedAt !== null || row.generation !== claim.generation || row.openSlot !== 1 || row.cancellation !== "none" ||
      !["queued", "submitting", "running", "uncertain"].includes(row.status)) throw new RunFenceError("Search publication authority is no longer active");
  if (row.kind !== "search" || row.inputThoughtId !== null || row.weaveSubjectId !== null || row.weaveTriggerId !== null ||
      !row.bindingSessionId?.trim() || row.bindingSessionId !== row.nativeSessionId || row.protocolVersion !== 1) {
    throw new RunForbiddenError("Bound search publication authority required");
  }
  const contaminated = db.query(`SELECT 1 FROM run_operation_receipts WHERE run_id=CAST(? AS TEXT)
    UNION ALL SELECT 1 FROM run_issued_thoughts WHERE run_id=CAST(? AS TEXT)
    UNION ALL SELECT 1 FROM run_replies WHERE run_id=CAST(? AS TEXT) LIMIT 1`).get(text(row.runId), text(row.runId), text(row.runId));
  if (contaminated) throw new RunForbiddenError("Search cannot publish library knowledge");
  const invalidJournal = db.query(`SELECT 1 FROM run_steps earlier JOIN run_steps current ON current.run_id=earlier.run_id
    WHERE current.run_id=CAST(? AS TEXT) AND current.prompt_id=CAST(? AS TEXT) AND earlier.position<current.position
      AND (earlier.state!='processed' OR earlier.input IS NULL) LIMIT 1`).get(text(row.runId), text(row.currentPromptId ?? ""));
  if (invalidJournal) throw new RunConflictError("Search prompt predecessors are not durably processed");
  const step = db.query(`SELECT prompt_id AS promptId,position,state,input,native_state AS nativeState,submit_owner AS submitOwner,
    envelope_json AS envelopeJson,result_json AS resultJson
    FROM run_steps WHERE run_id=CAST(? AS TEXT) AND prompt_id=CAST(? AS TEXT)`).get(text(row.runId), text(promptId)) as StepRow | null;
  if (!step || step.input === null || !step.input.trim() || row.currentPromptId === null) throw new RunConflictError("Owned Search prompt required");
  const exposures = db.query("SELECT kind,ref_id AS id FROM run_context WHERE run_id=CAST(? AS TEXT) ORDER BY rowid").all(text(row.runId)) as ContextRef[];
  return {status:row.status,step,owner:{ runId: row.runId, sessionId: row.sessionId, generation: row.generation, currentPromptId: row.currentPromptId,
    promptId: step.promptId, state: step.state, input: step.input, exposures }};
}

/** Read proof from the legacy aggregate; never infer a binding, native completion or full read. */
export function searchPublicationOwner(db: Database, claim: Claim, promptId: string): SearchPublicationOwner {
  const {owner,step} = searchOwner(db,claim,promptId);
  if (step.envelopeJson === null || step.nativeState !== "completed" || !["completed", "processed"].includes(step.state)) {
    throw new RunConflictError("Completed owned native prompt required");
  }
  return {...owner,envelopeJson:step.envelopeJson,resultJson:step.resultJson};
}

/** Native callbacks act only on the one authorized prompt, never a queued or relay step. */
export function searchNativePublicationOwner(db: Database, claim: Claim, promptId: string): SearchOwner {
  const {owner,step,status} = searchOwner(db,claim,promptId);
  if (owner.promptId !== owner.currentPromptId || step.position !== 0 || !step.submitOwner?.trim() ||
      step.envelopeJson !== null || step.resultJson !== null || !["submitting","uncertain"].includes(step.state) ||
      !["submitting","running","uncertain"].includes(status)) throw new RunFenceError("Authorized current native Search prompt required");
  const protectedBinding = db.query(`SELECT 1 FROM native_workflow_tool_runs t JOIN agent_bindings b
    ON b.run_id=t.run_id AND b.permissions_json=t.permissions_json WHERE t.run_id=CAST(? AS TEXT)
    AND t.agent=? AND t.version=1 AND t.operator_tools=0 AND t.initial_thought_ids_json='[]'
    AND ((t.protected=1 AND b.installation_id IS NULL) OR (t.protected=0 AND EXISTS
      (SELECT 1 FROM native_session_ownership o WHERE o.installation_id=b.installation_id AND o.session_id=b.session_id)))`)
    .get(text(owner.runId),nativeWorkflowAgents.search);
  if (!protectedBinding) throw new RunFenceError("Protected native Search binding required");
  return owner;
}
export function requireCurrentSearchPublication(owner: SearchPublicationOwner): void {
  if (owner.promptId !== owner.currentPromptId || owner.state !== "completed") throw new RunFenceError("Search publication prompt is no longer current");
}
export function requireSearchFullReads(db: Database, owner: SearchOwner, ids: readonly string[]): void {
  for (const id of new Set(ids)) {
    if (!db.query("SELECT 1 FROM run_context WHERE run_id=CAST(? AS TEXT) AND kind='thought' AND ref_id=CAST(? AS TEXT) AND full_read=1")
      .get(text(owner.runId), text(id))) throw new RunForbiddenError("A full thought read in this search run is required");
  }
  if (!searchReferencesEligible(db, ids.map(id => ({ kind: "thought", id })))) throw new RunFenceError("Search publication source is unavailable");
}
export function requireSearchDeliveredFullReads(db: Database, owner: SearchOwner, ids: readonly string[], delivered: ReadonlySet<string>): void {
  if (ids.some(id => !delivered.has(id))) throw new RunForbiddenError("A full thought read delivered to this native Search request is required");
  requireSearchFullReads(db,owner,ids);
}
/** Commit this observed contamination fence outside any publication effects, then report failure. */
export function fenceSearchPublication(db: Database, owner: SearchOwner): void {
  assertRunLocallyTracked(db,owner.runId);
  assertRunNotRestoreFenced(db,owner.runId);
  searchRevision(owner.generation + 1);
  db.run("UPDATE search_turns SET outcome_reason='context-invalidated' WHERE run_id=CAST(? AS TEXT) AND outcome_reason IS NULL", [text(owner.runId)]);
  db.run("UPDATE runs SET status='interrupted',generation=generation+1,cancellation_state='pending' WHERE id=CAST(? AS TEXT)", [text(owner.runId)]);
}
