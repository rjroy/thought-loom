import type { Database } from "bun:sqlite";
import { nativeWorkflowAgent, nativeWorkflowAgents, nativeWorkflowNames, nativeWorkflowPermissions, type NativeWorkflowPolicy } from "../domain/native-workflow-tools";
import { RunFenceError, type Claim, type RunRecord } from "../domain/run";
import { protocolJson } from "../domain/run-protocol";
import { localRunStoppedSql } from "./local-work-stop-fence";
import { assertRunNotRestoreFenced } from "./restore-fences";
import { purgeRun } from "./search-schema";

export const nativeSearchClockIssueTable = "native_search_clock_issues";
export const nativeWorkflowOwnedTables = [
  nativeSearchClockIssueTable,"native_workflow_tool_receipts","native_workflow_tool_requests","native_workflow_tool_runs",
] as const;

function nativeOwner(db: Database, runId: string): Pick<RunRecord,"kind" | "inputThoughtId"> | null {
  return db.query<Pick<RunRecord,"kind" | "inputThoughtId">,[string]>(
    "SELECT kind,input_thought_id AS inputThoughtId FROM runs WHERE id=?").get(runId);
}

export function admitNativeWorkflowTools(db: Database, runId: string, toolNames: readonly string[], operatorTools: boolean): void {
  if (!db.inTransaction) throw new RunFenceError("Native tool mode must be sealed at admission");
  assertRunNotRestoreFenced(db,runId);
  const run = nativeOwner(db,runId), agent = run && nativeWorkflowAgent(run);
  if (!run || !agent || (run.kind === "search" && operatorTools)) throw new RunFenceError("Native tool profile is not available for this run");
  const tools = nativeWorkflowNames(toolNames);
  db.run(`INSERT INTO native_workflow_tool_runs(run_id,version,agent,tools_json,operator_tools,permissions_json)
    VALUES (?,1,?,?,?,?)`,[runId,agent,protocolJson(tools),Number(operatorTools),protocolJson(nativeWorkflowPermissions(tools,operatorTools))]);
}

/** Seal what the renderer actually supplied, in the same transaction as the exact initial input. */
export function sealNativeWorkflowInitialThoughts(db: Database, claim: Claim, promptId: string, ids: readonly string[]): void {
  if (!db.inTransaction || new Set(ids).size !== ids.length || ids.some(id => !id || !id.isWellFormed() || id.includes("\0"))) {
    throw new RunFenceError("Invalid initial native thought witness");
  }
  const result = db.run(`UPDATE native_workflow_tool_runs SET initial_thought_ids_json=?
    WHERE run_id=? AND initial_thought_ids_json IS NULL
      AND EXISTS(SELECT 1 FROM runs r JOIN run_steps s ON s.run_id=r.id AND s.position=0
        WHERE r.id=? AND r.generation=? AND s.prompt_id=? AND s.input IS NOT NULL)`,
  [protocolJson(ids),claim.runId,claim.runId,claim.generation,promptId]);
  if (result.changes !== 1) throw new RunFenceError("Initial native thought witness already sealed or unavailable");
}

export interface SavedNativeWorkflowPolicy extends NativeWorkflowPolicy {
  readonly permissionsJson: string;
  readonly protected: boolean;
  readonly initialThoughtIds: readonly string[] | null;
}
export function readNativeWorkflowPolicy(db: Database, runId: string): SavedNativeWorkflowPolicy | null {
  const row = db.query<{agent: string; tools: string; operatorTools: number; permissionsJson: string; protected: number; initialThoughtIds: string | null},[string]>(
    `SELECT agent,tools_json AS tools,operator_tools AS operatorTools,permissions_json AS permissionsJson,protected,
       initial_thought_ids_json AS initialThoughtIds FROM native_workflow_tool_runs WHERE run_id=? AND version=1`).get(runId);
  if (!row) return null;
  const run = nativeOwner(db,runId), agent = run && nativeWorkflowAgent(run);
  const tools: string[] = JSON.parse(row.tools), nativeTools = row.operatorTools === 1;
  if (!run || !agent || agent !== row.agent || (run.kind === "search" && nativeTools) ||
      protocolJson(nativeWorkflowNames(tools)) !== row.tools ||
      protocolJson(nativeWorkflowPermissions(tools,nativeTools)) !== row.permissionsJson) {
    throw new RunFenceError("Saved native workflow tool policy differs");
  }
  return {agent,tools,...(nativeTools ? {nativeTools:true} : {}),permissionsJson:row.permissionsJson,protected:row.protected === 1,
    initialThoughtIds:row.initialThoughtIds === null ? null : JSON.parse(row.initialThoughtIds)};
}

function historicalFence(run: string): string {
  return `(EXISTS(SELECT 1 FROM restore_fences f WHERE f.entity_kind='run' AND f.entity_id=${run}.id)
    OR ${localRunStoppedSql(`${run}.id`)})`;
}

export function migrateNativeWorkflowTools(db: Database): void {
  db.exec("DROP TRIGGER IF EXISTS native_workflow_tool_step_submit;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS native_workflow_tool_runs (
      run_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id),
      version INTEGER NOT NULL CHECK(version=1),
      agent TEXT NOT NULL CHECK(agent IN ('${nativeWorkflowAgents.search}','${nativeWorkflowAgents.weave}','${nativeWorkflowAgents.evolve}','thoughtloom-ideas')),
      tools_json TEXT NOT NULL CHECK(json_valid(tools_json) AND json_type(tools_json)='array'),
      operator_tools INTEGER NOT NULL CHECK(operator_tools IN (0,1)),
      permissions_json TEXT NOT NULL CHECK(json_valid(permissions_json) AND json_type(permissions_json)='array'),
      initial_thought_ids_json TEXT CHECK(json_valid(initial_thought_ids_json) AND json_type(initial_thought_ids_json)='array'),
      protected INTEGER NOT NULL DEFAULT 0 CHECK(protected IN (0,1)),
      CHECK(protected=0 OR initial_thought_ids_json IS NOT NULL)
    );
    CREATE TABLE IF NOT EXISTS native_workflow_tool_requests (
      run_id TEXT NOT NULL REFERENCES native_workflow_tool_runs(run_id),
      request_id TEXT NOT NULL CHECK(length(request_id) BETWEEN 1 AND 256),
      results_json TEXT NOT NULL CHECK(json_valid(results_json) AND json_type(results_json)='array'),
      tools_enabled INTEGER NOT NULL CHECK(tools_enabled IN (0,1)),
      PRIMARY KEY(run_id,request_id)
    );
    -- Operational authorization state only: logical restores fence the run instead of resuming it.
    CREATE TABLE IF NOT EXISTS ${nativeSearchClockIssueTable} (
      issue_order INTEGER PRIMARY KEY CHECK(issue_order>0),
      run_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      clock_context_json TEXT NOT NULL CHECK(json_valid(clock_context_json) AND json_type(clock_context_json)='object'),
      UNIQUE(run_id,request_id),
      FOREIGN KEY(run_id,request_id) REFERENCES native_workflow_tool_requests(run_id,request_id)
    );
    CREATE INDEX IF NOT EXISTS native_search_clock_issue_order ON ${nativeSearchClockIssueTable}(run_id,issue_order);
    CREATE TABLE IF NOT EXISTS native_workflow_tool_receipts (
      run_id TEXT NOT NULL,
      message_id TEXT NOT NULL CHECK(length(message_id) BETWEEN 1 AND 256),
      tool_call_id TEXT NOT NULL CHECK(length(tool_call_id) BETWEEN 1 AND 256),
      request_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL CHECK(ordinal>=0),
      operation_id TEXT NOT NULL UNIQUE CHECK(length(operation_id)=71 AND substr(operation_id,1,7)='native:'),
      tool TEXT NOT NULL,
      arguments_sha256 TEXT NOT NULL CHECK(length(arguments_sha256)=64),
      arguments_json TEXT CHECK(json_valid(arguments_json) AND json_type(arguments_json)='object'),
      disposition TEXT NOT NULL CHECK(disposition IN ('accepted','refused-no-effect')),
      content TEXT,
      content_sha256 TEXT CHECK(length(content_sha256)=64),
      evidence_json TEXT CHECK(json_valid(evidence_json) AND json_type(evidence_json)='object'),
      publication_json TEXT CHECK(json_valid(publication_json) AND json_type(publication_json)='object'),
      PRIMARY KEY(run_id,message_id,tool_call_id),
      UNIQUE(run_id,ordinal),
      FOREIGN KEY(run_id,request_id) REFERENCES native_workflow_tool_requests(run_id,request_id),
      CHECK((content IS NULL)=(content_sha256 IS NULL)),
      CHECK(disposition!='accepted' OR content IS NOT NULL),
      CHECK(disposition='accepted' OR (evidence_json IS NULL AND publication_json IS NULL AND arguments_json IS NULL)),
      CHECK((arguments_json IS NOT NULL)=(disposition='accepted'))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS native_workflow_tool_one_publication
      ON native_workflow_tool_receipts(run_id) WHERE publication_json IS NOT NULL;
    CREATE TRIGGER IF NOT EXISTS native_workflow_tool_run_admission BEFORE INSERT ON native_workflow_tool_runs
    WHEN NEW.protected!=0 OR NEW.initial_thought_ids_json IS NOT NULL OR EXISTS(SELECT 1 FROM agent_bindings WHERE run_id=NEW.run_id)
      OR EXISTS(SELECT 1 FROM native_workflow_tool_runs WHERE rowid=NEW.rowid OR run_id=NEW.run_id)
      OR NOT EXISTS (SELECT 1 FROM runs r JOIN run_steps s ON s.run_id=r.id
        WHERE r.id=NEW.run_id AND r.status='queued' AND r.generation=0 AND s.position=0 AND s.state='prepared' AND s.input IS NULL
          AND NEW.agent=CASE r.kind WHEN 'weave' THEN '${nativeWorkflowAgents.weave}' WHEN 'search' THEN '${nativeWorkflowAgents.search}'
            WHEN 'evolve' THEN CASE WHEN r.input_thought_id IS NULL THEN 'thoughtloom-ideas' ELSE '${nativeWorkflowAgents.evolve}' END END
          AND r.kind IN ('search','weave','evolve') AND (r.kind!='search' OR NEW.operator_tools=0) AND NOT ${historicalFence("r")})
    BEGIN SELECT RAISE(ABORT,'native workflow mode requires a new admission'); END;
    CREATE TRIGGER IF NOT EXISTS native_workflow_tool_binding_policy BEFORE INSERT ON agent_bindings
    WHEN EXISTS(SELECT 1 FROM native_workflow_tool_runs t JOIN agent_bindings b ON b.run_id=t.run_id
      WHERE b.rowid=NEW.rowid OR b.run_id=NEW.run_id OR b.session_id=NEW.session_id)
      OR EXISTS(SELECT 1 FROM native_workflow_tool_runs t JOIN runs r ON r.id=t.run_id
      WHERE t.run_id=NEW.run_id AND (NEW.permissions_json!=t.permissions_json OR NEW.session_id!=r.session_id))
    BEGIN SELECT RAISE(ABORT,'native workflow binding requires its exact tool policy and root session'); END;
    DROP TRIGGER IF EXISTS native_workflow_tool_run_identity;
    CREATE TRIGGER native_workflow_tool_run_identity BEFORE UPDATE ON native_workflow_tool_runs
    WHEN OLD.rowid IS NOT NEW.rowid OR OLD.run_id IS NOT NEW.run_id OR OLD.version IS NOT NEW.version
      OR OLD.agent IS NOT NEW.agent OR OLD.tools_json IS NOT NEW.tools_json OR OLD.operator_tools IS NOT NEW.operator_tools
      OR OLD.permissions_json IS NOT NEW.permissions_json OR OLD.protected!=0
      OR NOT EXISTS (SELECT 1 FROM runs r JOIN run_steps s ON s.run_id=r.id
        WHERE r.id=NEW.run_id AND r.status='queued' AND s.position=0 AND s.state='prepared' AND s.input IS NOT NULL
          AND NOT ${historicalFence("r")})
      OR NOT (
        (NEW.protected=0 AND OLD.initial_thought_ids_json IS NULL AND NEW.initial_thought_ids_json IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM json_each(NEW.initial_thought_ids_json) j
            WHERE j.type!='text' OR NOT EXISTS (SELECT 1 FROM run_context c
              WHERE c.run_id=NEW.run_id AND c.kind='thought' AND c.ref_id=j.value AND c.full_read=1)))
        OR (NEW.protected=1 AND NEW.initial_thought_ids_json IS OLD.initial_thought_ids_json
          AND EXISTS (SELECT 1 FROM agent_bindings b JOIN runs r ON r.id=b.run_id
             WHERE b.run_id=NEW.run_id AND b.session_id=r.session_id AND b.installation_id IS NULL AND b.permissions_json=NEW.permissions_json)))
    BEGIN SELECT RAISE(ABORT,'native workflow requires its sealed initial context and protected binding'); END;
    CREATE TRIGGER IF NOT EXISTS native_workflow_tool_step_identity BEFORE INSERT ON run_steps
    WHEN EXISTS(SELECT 1 FROM native_workflow_tool_runs WHERE run_id=NEW.run_id)
      OR EXISTS(SELECT 1 FROM native_workflow_tool_runs t JOIN run_steps s ON s.run_id=t.run_id
        WHERE s.rowid=NEW.rowid OR s.prompt_id=NEW.prompt_id)
    BEGIN SELECT RAISE(ABORT,'native workflow cannot advance its prompt'); END;
    CREATE TRIGGER IF NOT EXISTS native_workflow_tool_step_envelope BEFORE UPDATE OF envelope_json,result_json ON run_steps
    WHEN (NEW.envelope_json IS NOT NULL OR NEW.result_json IS NOT NULL)
      AND EXISTS(SELECT 1 FROM native_workflow_tool_runs WHERE run_id=NEW.run_id)
    BEGIN SELECT RAISE(ABORT,'native workflow does not use assistant envelopes'); END;
    CREATE TRIGGER IF NOT EXISTS native_workflow_tool_step_submit BEFORE UPDATE OF state ON run_steps
    WHEN OLD.state='prepared' AND NEW.state='submitting'
      AND EXISTS(SELECT 1 FROM native_workflow_tool_runs WHERE run_id=NEW.run_id AND protected!=1)
      AND NOT EXISTS(SELECT 1 FROM agent_bindings WHERE run_id=NEW.run_id AND installation_id IS NOT NULL)
    BEGIN SELECT RAISE(ABORT,'native workflow requires protection before submitted intent'); END;
    CREATE TRIGGER IF NOT EXISTS native_workflow_tool_request_authority BEFORE INSERT ON native_workflow_tool_requests
    WHEN EXISTS (SELECT 1 FROM native_workflow_tool_requests WHERE rowid=NEW.rowid OR (run_id=NEW.run_id AND request_id=NEW.request_id))
      OR NOT EXISTS (SELECT 1 FROM native_workflow_tool_runs t JOIN runs r ON r.id=t.run_id
        JOIN run_steps s ON s.run_id=r.id AND s.position=0
        JOIN agent_bindings b ON b.run_id=r.id AND b.session_id=r.session_id AND b.permissions_json=t.permissions_json
        WHERE r.id=NEW.run_id AND t.protected=1 AND r.status IN ('submitting','running','uncertain')
          AND s.state IN ('submitting','uncertain') AND s.input IS NOT NULL AND NOT ${historicalFence("r")}
          AND NEW.tools_enabled=NOT EXISTS (SELECT 1 FROM native_workflow_tool_receipts c
            WHERE c.run_id=r.id AND c.publication_json IS NOT NULL))
    BEGIN SELECT RAISE(ABORT,'native workflow request requires a live dispatch'); END;
    CREATE TRIGGER IF NOT EXISTS native_search_clock_issue_authority BEFORE INSERT ON ${nativeSearchClockIssueTable}
    WHEN EXISTS (SELECT 1 FROM ${nativeSearchClockIssueTable} i WHERE i.issue_order=NEW.issue_order
      OR (i.run_id=NEW.run_id AND i.request_id=NEW.request_id))
      OR NOT EXISTS (SELECT 1 FROM native_workflow_tool_requests q JOIN runs r ON r.id=q.run_id
        JOIN native_workflow_tool_runs t ON t.run_id=r.id
        JOIN run_steps s ON s.run_id=r.id AND s.position=0 AND s.prompt_id=r.prompt_id
        JOIN search_turns turn ON turn.run_id=r.id JOIN search_sessions sess ON sess.id=turn.session_id
        WHERE q.run_id=NEW.run_id AND q.request_id=NEW.request_id AND r.kind='search' AND t.protected=1
          AND r.cancellation_state='none' AND r.status IN ('submitting','running','uncertain')
          AND s.state IN ('submitting','uncertain') AND s.input IS NOT NULL
          AND turn.open_slot=1 AND sess.deleted_at IS NULL AND NOT ${historicalFence("r")})
    BEGIN SELECT RAISE(ABORT,'native Search clock requires a live request lease'); END;
    CREATE TRIGGER IF NOT EXISTS native_workflow_tool_receipt_authority BEFORE INSERT ON native_workflow_tool_receipts
    WHEN EXISTS (SELECT 1 FROM native_workflow_tool_receipts c WHERE c.rowid=NEW.rowid OR c.operation_id=NEW.operation_id OR
        (c.run_id=NEW.run_id AND (c.ordinal=NEW.ordinal OR (c.message_id=NEW.message_id AND
          (c.tool_call_id=NEW.tool_call_id OR c.request_id!=NEW.request_id)) OR
          (c.publication_json IS NOT NULL AND NEW.disposition='accepted'))))
      OR NOT EXISTS (SELECT 1 FROM native_workflow_tool_requests q JOIN runs r ON r.id=q.run_id
        JOIN native_workflow_tool_runs t ON t.run_id=r.id JOIN run_steps s ON s.run_id=r.id AND s.position=0
        JOIN json_each(t.tools_json) j ON j.value=NEW.tool
        WHERE r.id=NEW.run_id AND q.request_id=NEW.request_id AND q.tools_enabled=1 AND t.protected=1
          AND s.state IN ('submitting','uncertain') AND NOT ${historicalFence("r")}
          AND ((r.status IN ('submitting','running','uncertain') AND NEW.content IS NOT NULL)
            OR (r.status IN ('failed','interrupted') AND r.cancellation_state='pending' AND NEW.disposition='refused-no-effect' AND NEW.content IS NULL)))
    BEGIN SELECT RAISE(ABORT,'native workflow receipt requires an authorized occurrence'); END;
  `);
  for (const table of nativeWorkflowOwnedTables) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_immutable_delete BEFORE DELETE ON ${table}
      WHEN NOT ${purgeRun("OLD.run_id")} BEGIN SELECT RAISE(ABORT,'native workflow journal immutable'); END;`);
    if (table === "native_workflow_tool_runs") continue;
    db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_immutable_update BEFORE UPDATE ON ${table}
      BEGIN SELECT RAISE(ABORT,'native workflow journal immutable'); END;`);
  }
}
