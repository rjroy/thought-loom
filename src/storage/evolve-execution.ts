import type { Database } from "bun:sqlite";
import { ideasSaveRequest, type EvolveSave } from "../domain/evolve-sessions";
import { RunConflictError, RunFenceError, RunForbiddenError, type Claim, type RunRecord, type RunSources } from "../domain/run";
import { protocolJson, type IdeasReplyEnvelope } from "../domain/run-protocol";
import { SqliteAgentInstructions } from "./agent-instructions";
import { evolveInitialContext, evolveThoughtEligible } from "./evolve-context";
import { evolveOwner, evolveTurnForRun, evolveUtf8, selectiveRunOwner, type EvolveTurnRow } from "./evolve-records";
import { evolveIdeaText, saveEvolveIdea } from "./evolve-save";
import { readNativeWorkflowPolicy, sealNativeWorkflowInitialThoughts } from "./native-workflow-tools-schema";
import { SqliteRunAggregate } from "./run-aggregate";

// Final reply selections keep their existing 0..15 identity within the actual prompt.
export const nativeIdeasSaveIndexBase = 16;

export class SqliteEvolveExecution extends SqliteRunAggregate {
  constructor(db: Database, private readonly sources: RunSources) { super(db,sources.logger); }
  private turn(run: RunRecord): EvolveTurnRow {
    const turn = run.kind === "evolve" && run.inputThoughtId === null ? evolveTurnForRun(this.db,run.id) : null;
    if (!turn) throw new RunForbiddenError("Ideas-only turn authority required");
    return turn;
  }
  prepare(claim: Claim, render: (context: ReturnType<typeof evolveInitialContext>) => string): void {
    this.guardedExecution("prepare ideas context",claim,run => {
      const turn = this.turn(run), step = this.currentStep(run.id);
      if (step.input !== null) return;
      if (step.position !== 0 || step.state !== "prepared" || run.status !== "queued") throw new RunFenceError();
      const owner = evolveOwner(this.db,turn.session_id);
      if (!owner) throw new RunConflictError("Ideas-only conversation owner unavailable");
      const context = evolveInitialContext(this.db,owner,turn,ref => this.track(run.id,ref));
      const guidance = new SqliteAgentInstructions(this.db,this.logger).get().evolve;
      this.db.run("UPDATE run_steps SET input=CAST(? AS TEXT),guidance=CAST(? AS TEXT) WHERE run_id=? AND prompt_id=?",
        [evolveUtf8(render(context)),evolveUtf8(guidance),run.id,step.promptId]);
      if (readNativeWorkflowPolicy(this.db,run.id)) {
        // Focus previews are tracked exposures, never full thought reads.
        sealNativeWorkflowInitialThoughts(this.db,claim,step.promptId,[]);
      }
    });
  }
  process(claim: Claim, promptId: string, successor: (result: EvolveSave) => string): { completed: boolean; saves: number } {
    return this.guardedExecution("apply ideas result",claim,run => {
      const turn = this.turn(run), step = this.currentStep(run.id);
      if (step.promptId !== promptId || step.state !== "completed" || step.input === null || turn.reply !== null) throw new RunFenceError();
      if (step.envelope?.kind === "ideas-reply") return this.publish(run,turn,step.promptId,step.envelope);
      if (step.envelope?.kind !== "request" || step.envelope.request.capability !== "saveIdea") throw new RunForbiddenError("Ideas-only save or final reply required");
      const input = ideasSaveRequest(step.envelope.request.arguments);
      this.requireParent(turn,input.speaker,input.parentId);
      const result = saveEvolveIdea(this.db,this.sources,turn,input,input.source,{selectedBy:"ai",runId:run.id,promptId,index:0});
      const nextId = this.sources.promptId?.() ?? `msg_${this.sources.id()}`;
      this.db.run("UPDATE run_steps SET state='processed',result_json=? WHERE run_id=? AND prompt_id=?",
        [protocolJson({receipt:result}),run.id,promptId]);
      this.db.run(`INSERT INTO run_steps(run_id,position,prompt_id,input,state,native_state) VALUES (?,?,?,?,'prepared','unknown')`,
        [run.id,step.position+1,nextId,successor(result)]);
      this.db.run("UPDATE runs SET status='queued' WHERE id=?",[run.id]);
      return {completed:false,saves:1};
    });
  }
  /** Under the broker's current-prompt and occurrence transaction; no relay or successor prompt. */
  nativeSave(run: RunRecord, promptId: string, ordinal: number, input: ReturnType<typeof ideasSaveRequest>,
    witnessedSaves: ReadonlySet<string>): EvolveSave {
    const turn = this.nativeTurn(run,promptId);
    const index = nativeIdeasSaveIndexBase + ordinal;
    if (!Number.isSafeInteger(index) || !Number.isSafeInteger(ordinal) || ordinal < 0) throw new RunConflictError("Invalid native save identity");
    this.requireParent(turn,input.speaker,input.parentId);
    if (input.parentId !== turn.parent_id && !witnessedSaves.has(input.parentId)) throw new RunForbiddenError("Save parent was not returned to this model request");
    return saveEvolveIdea(this.db,this.sources,turn,input,input.source,{selectedBy:"ai",runId:run.id,promptId,index});
  }
  stageNativeReply(run: RunRecord, promptId: string, envelope: IdeasReplyEnvelope): void {
    const turn = this.nativeTurn(run,promptId);
    for (const [index,selection] of envelope.selections.entries()) {
      const parent = selection.parentSelection;
      if (parent !== undefined && (parent >= index || envelope.selections[parent]?.speaker !== "user")) {
        throw new RunConflictError("AI development must target an earlier user selection");
      }
      this.requireParent(turn,selection.speaker,turn.parent_id);
      evolveIdeaText(this.db,turn,selection,true,envelope.reply);
    }
  }
  finishNativeReply(claim: Claim, promptId: string, envelope: IdeasReplyEnvelope): void {
    if (!this.db.inTransaction) throw new RunConflictError("Native ideas reply requires the broker transaction");
    this.guardedExecution("publish native ideas reply",claim,run => {
      const turn = this.turn(run), step = this.currentStep(run.id);
      if (run.promptId !== promptId || step.state !== "completed" || step.input === null ||
          step.envelope !== null || step.result !== null || turn.reply !== null) throw new RunFenceError();
      this.publish(run,turn,promptId,envelope);
    });
  }
  private nativeTurn(run: RunRecord, promptId: string): EvolveTurnRow {
    if (!this.db.inTransaction || run.promptId !== promptId) throw new RunFenceError();
    const turn = this.turn(run);
    if (turn.reply !== null || selectiveRunOwner(this.db,run.id)?.open !== 1) throw new RunFenceError();
    return turn;
  }
  private requireParent(turn: EvolveTurnRow, speaker: EvolveSave["speaker"], id: string): void {
    if (id !== turn.parent_id && !(speaker === "ai" && this.db.query(`SELECT 1 FROM evolve_saves
      WHERE turn_id=? AND thought_id=CAST(? AS TEXT) AND speaker='user' AND selected_by='ai'`).get(turn.id,evolveUtf8(id)))) {
      throw new RunConflictError("Ideas-only save parent is outside the turn");
    }
    if (!evolveThoughtEligible(this.db,id)) throw new RunFenceError("Ideas-only save parent unavailable");
  }
  private publish(run: RunRecord, turn: EvolveTurnRow, promptId: string, envelope: IdeasReplyEnvelope) {
    const confirmed: EvolveSave[] = [];
    for (const [index,selection] of envelope.selections.entries()) {
      const earlier = selection.parentSelection === undefined ? undefined : confirmed[selection.parentSelection];
      if (selection.parentSelection !== undefined && earlier?.speaker !== "user") throw new RunConflictError("AI development must target an earlier user selection");
      const parentId = earlier?.thoughtId ?? turn.parent_id;
      this.requireParent(turn,selection.speaker,parentId);
      const {speaker,text,source,sourceTurnId} = selection;
      confirmed.push(saveEvolveIdea(this.db,this.sources,turn,{speaker,text,parentId,
        ...(sourceTurnId === undefined ? {} : {sourceTurnId})},source,
        {selectedBy:"ai",runId:run.id,promptId,index},envelope.reply));
    }
    this.db.run("UPDATE evolve_turns SET reply=CAST(? AS TEXT) WHERE id=?",[evolveUtf8(envelope.reply),turn.id]);
    this.db.run("UPDATE runs SET status='completed',generation=generation+1,cancellation_state='none' WHERE id=?",[run.id]);
    return {completed:true,saves:confirmed.length};
  }
}
