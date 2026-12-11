import type { Database } from "bun:sqlite";
import { nativeWorkflowDigest } from "../domain/native-workflow-tools";
import { RunFenceError } from "../domain/run";
import { protocolJson } from "../domain/run-protocol";

interface SessionAction {
  readonly operationId: string;
  readonly ordinal: number;
  readonly tool: string;
  readonly thoughtId: string | null;
  readonly publication: string | null;
}
const columns = "operation_id AS operationId,ordinal,tool,thought_id AS thoughtId,publication_json AS publication";

/** Application command identity, not native request, message, or occurrence identity. */
export function sessionActionId(runId: string, tool: string, args: unknown): string {
  return `session-v1:${nativeWorkflowDigest(protocolJson([runId,tool,args]))}`;
}
export class SqliteNativeSessionActions {
  constructor(private readonly db: Database) {}
  accepted(runId: string): readonly SessionAction[] {
    return this.db.query<SessionAction,[string]>(`SELECT ${columns} FROM native_session_actions WHERE run_id=? ORDER BY ordinal`).all(runId);
  }
  staged(runId: string): SessionAction | null {
    return this.db.query<SessionAction,[string]>(`SELECT ${columns} FROM native_session_actions WHERE run_id=? AND publication_json IS NOT NULL`).get(runId);
  }
  has(operationId: string): boolean {
    return this.db.query("SELECT 1 FROM native_session_actions WHERE operation_id=?").get(operationId) !== null;
  }
  next(runId: string): number {
    return this.db.query<{ordinal:number},[string]>("SELECT COALESCE(MAX(ordinal)+1,0) AS ordinal FROM native_session_actions WHERE run_id=?").get(runId)?.ordinal ?? 0;
  }
  append(runId: string, operationId: string, ordinal: number, tool: string, args: unknown,
    thoughtId?: string, publication?: object, result?: string): void {
    if (!this.db.inTransaction) throw new RunFenceError("Native session action requires its owning transaction");
    this.db.run(`INSERT INTO native_session_actions(operation_id,run_id,ordinal,tool,arguments_json,thought_id,publication_json,result_json)
      VALUES (?,?,?,?,?,CAST(? AS TEXT),?,?)`,[operationId,runId,ordinal,tool,protocolJson(args),
      thoughtId === undefined ? null : new TextEncoder().encode(thoughtId),publication === undefined ? null : protocolJson(publication),result ?? null]);
  }
}
