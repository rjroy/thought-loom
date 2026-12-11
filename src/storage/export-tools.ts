import type { Database } from "bun:sqlite";
import { displayTitle } from "../domain/thought";
import { exportSources, renderExportReport, type ExportSource } from "../domain/agentic-export";
import { exportDigest, exportModelContext, exportOccurrenceKey, exportRead, exportReportStagedContent, exportToolNames, exportToolPermissionsJson,
  exportToolReport, exportToolResponseBody, exportToolResultMaxBytes, malformedExportCallDigest,
  isExportTool, type ExportDispatch, type ExportModelContext, type ExportNativeOccurrence, type ExportOccurrenceKey, type ExportToolReport,
  type ExportRequestKey, type ExportToolCall, type ExportToolName } from "../domain/export-tools";
import { RunFenceError, type Claim, type RunRecord, type RunSources } from "../domain/run";
import { protocolJson, ProtocolValidationError, type RunStep } from "../domain/run-protocol";
import { ValidationError } from "../domain/validation";
import { SqliteScopedRunReads } from "./capability";
import { isRunLocallyStopped } from "./local-work-stop-fence";
import { hasRetainedNativeSession } from "./native-session-ownership";
import { isRunRestoreFenced } from "./restore-fences";
import type { RunVisibility } from "./run-fences";
import { immediate } from "./transaction";
import { sessionActionId, SqliteNativeSessionActions } from "./native-session-actions";

interface ToolRun {
  readonly run: RunRecord;
  readonly step: RunStep;
  readonly agent: string;
  readonly protected: number;
}
interface Lease { readonly results: string; readonly toolsEnabled: number }
interface Receipt {
  readonly requestId: string;
  readonly tool: ExportToolName;
  readonly argumentsSha256: string;
  readonly disposition: "accepted" | "refused-no-effect";
  readonly content: string | null;
  readonly contentSha256: string | null;
  readonly thoughtId: string | null;
  readonly report: string | null;
}
interface Effect { readonly content: string; readonly thoughtId?: string; readonly report?: ExportToolReport }
const receiptColumns = `request_id AS requestId,tool,arguments_sha256 AS argumentsSha256,disposition,content,
  content_sha256 AS contentSha256,thought_id AS thoughtId,report_json AS report`;
const correction = (code: string): string => protocolJson({ ok: false, code });
class ReadRefused extends Error { constructor(readonly code: string) { super(code); } }

export function exportAgentForRun(db: Database, runId: string): string | undefined {
  return db.query<{agent:string},[string]>("SELECT agent FROM export_tool_runs WHERE run_id=? AND version=1").get(runId)?.agent;
}

/** One native prompt, no relay steps. All callback effects, replay bytes and exposure witnesses commit together. */
export class SqliteExportTools extends SqliteScopedRunReads {
  private readonly sessionActions: SqliteNativeSessionActions;
  constructor(db: Database, logger: RunSources["logger"]) {
    super(db,logger);
    this.sessionActions = new SqliteNativeSessionActions(db);
  }

  sessionToolNames(runId: string): readonly ExportToolName[] {
    return this.sessionActions.staged(runId) === null ? exportToolNames : [];
  }

  invokeSession(claim: Claim, tool: string, args: unknown): string | null {
    if (!isExportTool(tool)) return null;
    return this.guarded("invoke paired Export tool",claim,(run,visible) => {
      this.requireSessionMode(run);
      if (run.status !== "running" && run.status !== "submitting") return null;
      if (this.sessionActions.staged(run.id)) return null;
      try {
        return immediate(this.db,() => {
          let effect: Effect;
          if (tool === "thoughtloom_submit_report") {
            const report = exportToolReport(args);
            if (!this.sessionSources(run.id,report,visible)) return correction("citation_not_eligible");
            effect = {content:exportReportStagedContent,report};
          } else {
            const result = this.readCapability(run.id,exportRead(tool,args));
            const content = protocolJson(result);
            if (Buffer.byteLength(exportToolResponseBody(content)) > exportToolResultMaxBytes) throw new ReadRefused("result_too_large");
            effect = {content,...(result.type === "thought" && result.thought ? {thoughtId:result.thought.id} : {})};
          }
          if (effect.thoughtId !== undefined || effect.report !== undefined) {
            const id = sessionActionId(run.id,tool,args);
            if (!this.sessionActions.has(id)) this.sessionActions.append(run.id,id,this.sessionActions.next(run.id),tool,args,
              effect.thoughtId,effect.report,effect.report === undefined ? undefined : effect.content);
          }
          return effect.content;
        });
      } catch (error) {
        if (error instanceof ReadRefused) return correction(error.code);
        if (error instanceof ValidationError || error instanceof ProtocolValidationError) return correction("invalid_arguments");
        throw error;
      }
    });
  }

  private requireSessionMode(run: RunRecord): RunStep {
    const mode = this.db.query(`SELECT 1 FROM export_tool_runs t JOIN agent_bindings b ON b.run_id=t.run_id
      JOIN native_session_ownership o ON o.installation_id=b.installation_id AND o.session_id=b.session_id
      JOIN runs r ON r.id=b.run_id AND r.session_id=b.session_id
      WHERE t.run_id=? AND t.version=1 AND t.protected=0 AND b.protocol_version=1 AND b.permissions_json=? AND r.cancellation_state='none'`)
      .get(run.id,exportToolPermissionsJson);
    const step = this.currentStep(run.id);
    if (!mode || run.kind !== "export" || step.position !== 0 || step.promptId !== run.promptId ||
        step.input === null || step.envelope !== null || step.result !== null || !["submitting","uncertain"].includes(step.state)) throw new RunFenceError();
    return step;
  }
  private sessionSources(runId: string, report: ExportToolReport, visible: RunVisibility): readonly ExportSource[] | null {
    const readIds = new Set(this.sessionActions.accepted(runId).filter(action => action.tool === "thoughtloom_read_thought").map(action => action.thoughtId));
    return this.eligibleSources(report,readIds,visible);
  }
  settleSession(claim: Claim, promptId: string, outcome: string, publicationReady: boolean): "completed" | "failed" | "uncertain" {
    return this.guarded("settle paired Export",claim,(run,visible) => {
      if (this.requireSessionMode(run).promptId !== promptId) throw new RunFenceError();
      const staged = this.sessionActions.staged(run.id);
      if (outcome === "succeeded" && publicationReady && staged?.tool === "thoughtloom_submit_report" && staged.publication !== null) {
        const report = exportToolReport(JSON.parse(staged.publication)), sources = this.sessionSources(run.id,report,visible);
        if (!sources) return "uncertain";
        this.publish(run.id,promptId,report,sources);
        return "completed";
      }
      this.markStepSettled(run.id,promptId);
      this.db.run("UPDATE runs SET status='failed',generation=generation+1,cancellation_state='settled' WHERE id=?",[run.id]);
      return "failed";
    });
  }

  hasSession(sessionId: string): boolean {
    return this.db.query(`SELECT 1 FROM agent_bindings b JOIN export_tool_runs t ON t.run_id=b.run_id
      WHERE b.session_id=?`).get(sessionId) !== null || hasRetainedNativeSession(this.db,sessionId);
  }

  private bound(sessionId: string, serviceUrl: string): ToolRun | null {
    const row = this.db.query<{id:string;agent:string;protected:number},[string,string,string]>(
      `SELECT r.id,t.agent,t.protected FROM export_tool_runs t
       JOIN runs r ON r.id=t.run_id JOIN agent_bindings b ON b.run_id=r.id
        WHERE r.kind='export' AND r.session_id=b.session_id AND b.session_id=? AND b.service_url=? AND b.installation_id IS NULL
         AND b.permissions_json=? AND t.version=1`).get(sessionId,serviceUrl,exportToolPermissionsJson);
    if (!row) return null;
    const run = this.require(row.id), step = this.currentStep(row.id);
    return {...row,run,step};
  }

  private coherent({run,step}: ToolRun): boolean {
    return step.position === 0 && step.promptId === run.promptId && step.input !== null && step.envelope === null && step.result === null &&
      !isRunRestoreFenced(this.db,run.id) && !isRunLocallyStopped(this.db,run.id);
  }

  private live(owner: ToolRun, guard: (runId: string) => void, interruptInvalidContext = true): boolean {
    const {run} = owner;
    if (!this.coherent(owner) || !["queued","submitting","running","uncertain"].includes(run.status)) return false;
    try {
      guard(run.id);
      this.active({runId:run.id,generation:run.generation});
    } catch (error) { if (error instanceof RunFenceError) return false; throw error; }
    if (this.contextValid(run,this.visibility())) return true;
    if (interruptInvalidContext) this.finalInterrupt(run,"context-invalidated");
    return false;
  }

  private entered({run,step,protected: acknowledged}: ToolRun): boolean {
    return acknowledged === 1 && ["submitting","running","uncertain"].includes(run.status) &&
      ["submitting","uncertain"].includes(step.state);
  }

  dispatch(sessionId: string, serviceUrl: string, guard: (runId: string) => void): ExportDispatch {
    return this.transaction("lookup native Export dispatch","exports",() => {
      const owner = this.bound(sessionId,serviceUrl);
      if (!owner) return {state:this.hasSession(sessionId) ? "inactive" : "unbound"};
      if (!this.live(owner,guard,false)) return {state:"inactive"};
      const {run,step} = owner;
      if (run.status === "queued" && step.state === "prepared" && run.nativeState === "unknown") return {state:"prepared"};
      if (!this.entered(owner) || step.input === null) return {state:"inactive"};
      return {state:"active",promptId:step.promptId,inputSha256:exportDigest(step.input),agent:owner.agent,
        tools:this.staged(run.id) ? [] : exportToolNames};
    });
  }

  private receipt(runId: string, call: ExportOccurrenceKey): Receipt | null {
    return this.db.query<Receipt,[string,string,string]>(`SELECT ${receiptColumns} FROM export_tool_receipts
      WHERE run_id=? AND message_id=? AND tool_call_id=?`).get(runId,call.messageId,call.toolCallId);
  }
  private lease(runId: string, requestId: string): Lease | null {
    return this.db.query<Lease,[string,string]>(`SELECT results_json AS results,tools_enabled AS toolsEnabled FROM export_tool_requests
      WHERE run_id=? AND request_id=?`).get(runId,requestId);
  }
  private staged(runId: string): (ExportOccurrenceKey & Receipt) | null {
    return this.db.query<ExportOccurrenceKey & Receipt,[string]>(`SELECT message_id AS messageId,tool_call_id AS toolCallId,${receiptColumns}
      FROM export_tool_receipts WHERE run_id=? AND report_json IS NOT NULL`).get(runId);
  }
  private ownedRequest(key: ExportRequestKey, serviceUrl: string): ToolRun | null {
    const owner = this.bound(key.sessionId,serviceUrl);
    return owner && owner.step.promptId === key.promptId && owner.protected === 1 && this.coherent(owner) ? owner : null;
  }

  authorize(context: ExportModelContext, serviceUrl: string, guard: (runId: string) => void): boolean {
    return this.transaction("authorize native Export model request","exports",() => {
      const owner = this.ownedRequest(context,serviceUrl);
      if (!owner || !this.entered(owner) || !this.live(owner,guard)) return false;
      const {run} = owner;
      for (const result of context.results) {
        const receipt = this.receipt(run.id,result);
        if (!receipt || receipt.requestId === context.requestId || receipt.contentSha256 !== result.contentSha256) return false;
      }
      const json = protocolJson(context.results), toolsEnabled = this.staged(run.id) ? 0 : 1;
      const previous = this.lease(run.id,context.requestId);
      if (previous) return previous.results === json && previous.toolsEnabled === toolsEnabled;
      this.db.run("INSERT INTO export_tool_requests(run_id,request_id,results_json,tools_enabled) VALUES (?,?,?,?)",
        [run.id,context.requestId,json,toolsEnabled]);
      return true;
    });
  }

  invoke(call: ExportToolCall, serviceUrl: string, guard: (runId: string) => void, rawBody?: Uint8Array): string | null {
    const {tool} = call;
    if (!isExportTool(tool)) return null;
    return this.transaction("execute native Export tool","exports",() => {
      const owner = this.ownedRequest(call,serviceUrl);
      if (!owner) return null;
      const {run,step} = owner;
      const lease = this.lease(run.id,call.requestId);
      if (!lease || !lease.toolsEnabled) return null;
      // An assistant message cannot be reassigned to a different outgoing request.
      if (this.db.query(`SELECT 1 FROM export_tool_receipts WHERE run_id=? AND message_id=? AND request_id!=?`)
          .get(run.id,call.messageId,call.requestId)) return null;
      let argumentsJson: string | null;
      let argumentsSha256: string;
      try {
        argumentsJson = protocolJson(call.arguments);
        argumentsSha256 = exportDigest(argumentsJson);
      } catch (error) {
        if (!(error instanceof ProtocolValidationError || error instanceof RangeError)) throw error;
        if (rawBody === undefined) return null; // Without the original bytes there is no safe replay identity.
        argumentsJson = null;
        argumentsSha256 = malformedExportCallDigest(rawBody);
      }
      const existing = this.receipt(run.id,call);
      if (existing && (existing.requestId !== call.requestId || existing.tool !== tool || existing.argumentsSha256 !== argumentsSha256)) return null;
      if (!this.entered(owner) || !this.live(owner,guard)) {
        // Keep positive no-effect evidence for cleanup, never replace a receipt that committed before the fence.
        const current = this.require(run.id);
        const pending = this.db.query("SELECT 1 FROM runs WHERE id=? AND cancellation_state='pending'").get(run.id);
        if (!existing && pending && ["failed","interrupted"].includes(current.status) && ["submitting","uncertain"].includes(step.state)) {
          this.insertReceipt(run.id,call,tool,argumentsSha256,null,null);
        }
        return null;
      }
      if (existing) return existing.content;
      let effect: Effect | null = null, refused: string | null = null;
      if (argumentsJson === null) refused = correction("invalid_arguments");
      else if (this.staged(run.id)) refused = correction("report_already_staged");
      else {
        try { effect = this.execute(owner,call,tool,lease); }
        catch (error) {
          if (error instanceof ReadRefused) refused = correction(error.code);
          else if (error instanceof ValidationError || error instanceof ProtocolValidationError) refused = correction("invalid_arguments");
          else throw error;
        }
      }
      this.insertReceipt(run.id,call,tool,argumentsSha256,effect,refused,effect && !effect.report ? argumentsJson : null);
      if (effect?.report) this.logger.info("[export tools] report staged in transaction",{runId:run.id,promptId:step.promptId});
      return effect?.content ?? refused;
    });
  }

  private execute(owner: ToolRun, call: ExportToolCall, tool: ExportToolName, lease: Lease): Effect {
    const {run} = owner;
    if (tool === "thoughtloom_submit_report") {
      const report = exportToolReport(call.arguments);
      if (!this.citations(owner,call.requestId,lease,report,this.visibility())) throw new ReadRefused("citation_not_eligible");
      return {content:exportReportStagedContent,report};
    }
    const request = exportRead(tool,call.arguments);
    // An oversized result never commits the read or exposes a truncated thought as full-read evidence.
    return immediate(this.db,() => {
      const result = this.readCapability(run.id,request), content = protocolJson(result);
      if (Buffer.byteLength(exportToolResponseBody(content)) > exportToolResultMaxBytes) throw new ReadRefused("result_too_large");
      return {content,...(result.type === "thought" && result.thought ? {thoughtId:result.thought.id} : {})};
    });
  }

  private insertReceipt(runId: string, call: ExportToolCall, tool: ExportToolName, argumentsSha256: string,
    effect: Effect | null, refusal: string | null, argumentsJson: string | null = null): void {
    const content = effect?.content ?? refusal;
    this.db.run(`INSERT INTO export_tool_receipts(run_id,message_id,tool_call_id,request_id,tool,arguments_sha256,arguments_json,
      disposition,content,content_sha256,thought_id,report_json) VALUES (?,?,?,?,?,?,?,?,?,?,CAST(? AS TEXT),?)`,
      [runId,call.messageId,call.toolCallId,call.requestId,tool,argumentsSha256,argumentsJson,effect ? "accepted" : "refused-no-effect",content,
        content === null ? null : exportDigest(content),effect?.thoughtId === undefined ? null : new TextEncoder().encode(effect.thoughtId),
        effect?.report ? protocolJson(effect.report) : null]);
  }

  private citations(owner: ToolRun, requestId: string, lease: Lease, report: ExportToolReport, visible: RunVisibility): readonly ExportSource[] | null {
    const {run,step} = owner;
    const context = exportModelContext({sessionId:run.sessionId,promptId:step.promptId,requestId,results:JSON.parse(lease.results)});
    const readIds = new Set<string>();
    for (const witness of context.results) {
      const receipt = this.receipt(run.id,witness);
      if (!receipt || receipt.requestId === requestId || receipt.contentSha256 !== witness.contentSha256) return null;
      if (receipt.disposition === "accepted" && receipt.thoughtId !== null) readIds.add(receipt.thoughtId);
    }
    return this.eligibleSources(report,readIds,visible);
  }
  private eligibleSources(report: ExportToolReport, readIds: ReadonlySet<string | null>, visible: RunVisibility): readonly ExportSource[] | null {
    // Native Export starts with the saved request and no library records in its initial context.
    const sources: ExportSource[] = [];
    for (const id of report.sourceThoughtIds) {
      const thought = visible({kind:"thought",id});
      if (!readIds.has(id) || !thought || !("parentId" in thought)) return null;
      sources.push({id:thought.id,title:displayTitle(thought),author:thought.author,kind:thought.kind});
    }
    return exportSources(sources);
  }

  /** Positive native evidence is supplied by the adapter, never by a callback or assistant text. */
  settle(claim: Claim, sessionId: string, serviceUrl: string, promptId: string,
    outcome: "succeeded" | "failed" | "interrupted", occurrences: readonly ExportNativeOccurrence[]): "completed" | "failed" | "uncertain" {
    return this.guarded("settle native Export",claim,(run,visible) => {
      const owner = this.bound(sessionId,serviceUrl);
      if (!owner || owner.run.id !== run.id || owner.step.promptId !== promptId || !this.entered(owner) || !this.coherent(owner)) throw new RunFenceError();
      if (!exportReceiptsMatch(this.db,run.id,occurrences,true)) return "uncertain";
      const staged = this.staged(run.id);
      if (staged?.report && outcome === "succeeded") {
        const nativeSubmit = occurrences.find(item => exportOccurrenceKey(item) === exportOccurrenceKey(staged));
        const lease = this.lease(run.id,staged.requestId);
        if (!nativeSubmit || !lease) return "uncertain";
        if (nativeSubmit.state === "completed") {
          const report = exportToolReport(JSON.parse(staged.report)), sources = this.citations(owner,staged.requestId,lease,report,visible);
          if (!sources) return "uncertain";
          this.publish(run.id,promptId,report,sources);
          return "completed";
        }
      }
      this.markStepSettled(run.id,promptId);
      this.db.run("UPDATE runs SET status='failed',generation=generation+1,cancellation_state='settled' WHERE id=?",[run.id]);
      this.logger.warning("[export tools] native Export failed",{runId:run.id,promptId,reason:outcome === "succeeded"
        ? staged ? "submission-not-completed" : "missing-submission" : "native-failure"});
      return "failed";
    });
  }

  private markStepSettled(runId: string, promptId: string): void {
    this.db.run("UPDATE run_steps SET state='completed',native_state='completed' WHERE run_id=? AND prompt_id=?",[runId,promptId]);
  }
  private publish(runId: string, promptId: string, report: ExportToolReport, sources: readonly ExportSource[]): void {
    this.markStepSettled(runId,promptId);
    // Preserve the validated Markdown's exact UTF-8, including a leading U+FEFF.
    this.db.run("INSERT INTO export_reports(run_id,prompt_id,markdown,sources_json) VALUES (?,?,CAST(? AS TEXT),?)",
      [runId,promptId,new TextEncoder().encode(renderExportReport(report.markdown,sources)),protocolJson(sources)]);
    this.db.run("UPDATE runs SET status='completed',generation=generation+1 WHERE id=?",[runId]);
  }
}

/** Reconcile occurrence identity both ways at terminal idle. Only explicit native non-execution waives a receipt. */
export function exportReceiptsMatch(db: Database, runId: string, occurrences: readonly ExportNativeOccurrence[], terminal: boolean): boolean {
  const receipts = db.query<{messageId:string;toolCallId:string;tool:ExportToolName},[string]>(
    `SELECT message_id AS messageId,tool_call_id AS toolCallId,tool FROM export_tool_receipts WHERE run_id=?`).all(runId);
  const byKey = new Map(receipts.map(receipt => [exportOccurrenceKey(receipt),receipt]));
  for (const occurrence of occurrences) {
    const key = exportOccurrenceKey(occurrence), receipt = byKey.get(key);
    if (occurrence.state === "not-executed") { if (receipt) return false; continue; }
    if (occurrence.state === "running" || occurrence.state === "streaming") {
      if (terminal || occurrence.state === "running" && !receipt || (receipt && receipt.tool !== occurrence.name)) return false;
    } else if (!receipt || receipt.tool !== occurrence.name) return false;
    byKey.delete(key);
  }
  return !terminal || byKey.size === 0;
}
