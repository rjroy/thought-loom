import type { Database } from "bun:sqlite";
import type { ExecutionOwnerLease } from "./execution-owner";
import { contextualProtocol, hasContextualRunProtocol, requireContextualForeignKeys, withContextualWriteScope,
  type ContextualOwnerMutation, type ContextualStopMutation } from "./run-schema";
import { contextualReportMarkdownLimit, contextualReportSourceLimit } from "./contextual-export-read";
import { immediate } from "./transaction";

type Mutation = ContextualOwnerMutation | ContextualStopMutation;
const evidenceTables = ["contextual_admissions","contextual_export_native_bindings","contextual_claims","contextual_read_receipts","contextual_read_dependencies",
  "contextual_thought_deliveries","contextual_report_refusals","contextual_report_stages","contextual_report_sources",
  "contextual_export_publications","contextual_revocations"] as const;
const legacyRunTables = ["run_steps","run_context","run_replies","agent_bindings","run_operation_receipts","run_issued_thoughts",
  "export_reports","export_intents"] as const;
const rejectionKinds = ["thought","connection"] as const;

const guard = (runId: string, operation: Mutation) =>
  `EXISTS (SELECT 1 FROM contextual_mutation_scope g WHERE g.run_id=${runId} AND g.operation='${operation}')`;
const contextualRun = (runId: string) =>
  `EXISTS (SELECT 1 FROM runs r WHERE r.id=${runId} AND r.execution_protocol='${contextualProtocol}')`;
const restored = (runId: string) =>
  `EXISTS (SELECT 1 FROM restore_fences WHERE entity_kind='run' AND entity_id=${runId})`;
const locallyFenced = (runId: string) => `(EXISTS (SELECT 1 FROM contextual_revocations WHERE run_id=${runId})
  OR EXISTS (SELECT 1 FROM local_work_stops WHERE run_id=${runId})
  OR ${restored(runId)})`;
const staged = (runId: string) => `EXISTS (SELECT 1 FROM contextual_report_stages WHERE run_id=${runId})`;
const occurrenceExists = (table: "contextual_read_receipts" | "contextual_report_refusals") =>
  `EXISTS (SELECT 1 FROM ${table} WHERE run_id=NEW.run_id AND assistant_message_id=NEW.assistant_message_id AND tool_call_id=NEW.tool_call_id)`;
const activeClaim = (runId: string, generation: string, operation: "receipt" | "deliver" | "stage" | "publish") =>
  `EXISTS (SELECT 1 FROM contextual_mutation_scope g JOIN runs r ON r.id=g.run_id
    JOIN contextual_claims c ON c.run_id=r.id AND c.generation=r.generation AND c.execution_owner_id=g.execution_owner_id
    WHERE g.run_id=${runId} AND g.operation='${operation}' AND r.status='running' AND r.cancellation_state='none'
      AND ${generation}=c.generation)`;

const legacyFences = legacyRunTables.flatMap(table => (["insert","update","delete"] as const)
  .filter(verb => table !== "export_intents" || verb !== "insert").map(verb => ({
    name:`contextual_${table}_guard_${verb}`, table, verb,
    when:verb === "insert" ? contextualRun("NEW.run_id") : verb === "delete" ? contextualRun("OLD.run_id") :
      `${contextualRun("OLD.run_id")} OR ${contextualRun("NEW.run_id")}`,
  })));
const requiredTriggers = ["contextual_run_protocol_immutable","contextual_run_insert","contextual_run_update","contextual_run_delete",
  "contextual_export_intent_insert","contextual_local_stop_receipt_guard","contextual_stop_scope_close","contextual_publication_scope_close",
  ...legacyFences.map(fence => fence.name),
  ...evidenceTables.flatMap(table => [`${table}_insert`,`${table}_no_update`,`${table}_no_delete`]),
  ...rejectionKinds.flatMap(kind => [`contextual_latch_${kind}_rejection`,`contextual_latch_${kind}_rejection_update`])];

/** Internal, explicit opt-in after core migration and registration on a test-owned database file. */
export function initializeContextualSchema(db: Database, lease: ExecutionOwnerLease): void {
  if (db.inTransaction) throw new Error("Contextual initialization requires its own transaction");
  requireContextualForeignKeys(db);
  lease.assertRegistered(db);
  immediate(db, () => {
    if (hasContextualRunProtocol(db)) {
      assertContextualSchema(db);
      return;
    }
    db.exec(`ALTER TABLE runs ADD COLUMN execution_protocol TEXT NOT NULL DEFAULT 'legacy'
      CHECK (execution_protocol IN ('legacy','${contextualProtocol}'));
      DROP TRIGGER runs_prepare_initial_step;
      CREATE TRIGGER runs_prepare_initial_step AFTER INSERT ON runs WHEN NEW.execution_protocol='legacy'
      BEGIN
        INSERT INTO run_steps (run_id,position,prompt_id,state,native_state) VALUES (NEW.id,0,NEW.prompt_id,'prepared','unknown');
      END;`);
    createContextualTables(db);
    installMutationFences(db);
    installRejectionLatches(db);
    assertContextualSchema(db);
    lease.assertRegistered(db);
  });
}

export function assertContextualSchema(db: Database): void {
  requireContextualForeignKeys(db);
  // No fallback to a legacy grant, a stale committed window or an implicitly initialized schema.
  const schema = db.query<{name:string},[string,string]>(`SELECT name FROM main.sqlite_schema
    WHERE (type='table' AND name IN (SELECT value FROM json_each(?)))
       OR (type='trigger' AND name IN (SELECT value FROM json_each(?)))`);
  const tables = ["contextual_commit_barrier","contextual_mutation_scope",...evidenceTables];
  if (schema.all(JSON.stringify(tables),JSON.stringify(requiredTriggers)).length !== tables.length + requiredTriggers.length ||
      db.query("SELECT 1 FROM main.contextual_mutation_scope LIMIT 1").get()) {
    throw new Error("Contextual schema authority is unavailable");
  }
}

/** A run-specific window inside the outer transaction. The deferred FK prohibits committing an open window. */
export function withContextualMutation<T>(
  db: Database, lease: ExecutionOwnerLease, runId: string, operation: ContextualOwnerMutation, action: () => T,
): T {
  lease.assertRegistered(db);
  return withContextualWriteScope(db,runId,{operation,executionOwnerId:lease.id},() => {
    const result = action();
    lease.assertRegistered(db);
    return result;
  });
}

function createContextualTables(db: Database): void {
  db.exec(`
    CREATE TABLE contextual_commit_barrier (
      id INTEGER PRIMARY KEY CHECK (0)
    );
    CREATE TABLE contextual_mutation_scope (
      run_id TEXT PRIMARY KEY NOT NULL,
      operation TEXT NOT NULL CHECK (operation IN ('admit','claim','receipt','revoke','stop','local-stop','deliver','stage','publish')),
      execution_owner_id TEXT REFERENCES execution_owners(id),
      barrier INTEGER NOT NULL DEFAULT 1 REFERENCES contextual_commit_barrier(id) DEFERRABLE INITIALLY DEFERRED,
      CHECK ((execution_owner_id IS NULL) = (operation IN ('stop','local-stop')))
    ) WITHOUT ROWID;
    CREATE TABLE contextual_admissions (
      run_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id),
      preparing_owner_id TEXT NOT NULL REFERENCES execution_owners(id),
      input_bytes BLOB NOT NULL CHECK (typeof(input_bytes)='blob' AND length(input_bytes)>0),
      input_digest TEXT NOT NULL CHECK (length(input_digest)=64 AND input_digest NOT GLOB '*[^0-9a-f]*')
    ) WITHOUT ROWID;
    CREATE TABLE contextual_export_native_bindings (
      run_id TEXT PRIMARY KEY NOT NULL REFERENCES contextual_admissions(run_id),
      service_url TEXT NOT NULL CHECK (length(service_url)>0),
      policy_json TEXT NOT NULL CHECK (json_valid(policy_json) AND json_type(policy_json)='object')
    ) WITHOUT ROWID;
    CREATE TABLE contextual_claims (
      run_id TEXT NOT NULL REFERENCES contextual_admissions(run_id),
      generation INTEGER NOT NULL CHECK (generation>0),
      execution_owner_id TEXT NOT NULL REFERENCES execution_owners(id),
      admission_evidence TEXT NOT NULL CHECK (admission_evidence IN ('native-ack','inbox','history')),
      PRIMARY KEY (run_id,generation),
      UNIQUE (run_id,execution_owner_id)
    ) WITHOUT ROWID;
    CREATE TABLE contextual_read_receipts (
      run_id TEXT NOT NULL,
      assistant_message_id TEXT NOT NULL CHECK (length(assistant_message_id)>0),
      tool_call_id TEXT NOT NULL CHECK (length(tool_call_id)>0),
      claim_generation INTEGER NOT NULL,
      request_json TEXT NOT NULL CHECK (json_valid(request_json) AND json_type(request_json)='object'),
      result_json TEXT NOT NULL CHECK (json_valid(result_json) AND json_type(result_json)='object'),
      PRIMARY KEY (run_id,assistant_message_id,tool_call_id),
      FOREIGN KEY (run_id,claim_generation) REFERENCES contextual_claims(run_id,generation)
    ) WITHOUT ROWID;
    CREATE TABLE contextual_read_dependencies (
      run_id TEXT NOT NULL,
      assistant_message_id TEXT NOT NULL,
      tool_call_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('thought','connection','response')),
      ref_id TEXT NOT NULL CHECK (length(ref_id)>0),
      PRIMARY KEY (run_id,assistant_message_id,tool_call_id,kind,ref_id),
      FOREIGN KEY (run_id,assistant_message_id,tool_call_id)
        REFERENCES contextual_read_receipts(run_id,assistant_message_id,tool_call_id) DEFERRABLE INITIALLY DEFERRED
    ) WITHOUT ROWID;
    CREATE INDEX contextual_dependency_reverse ON contextual_read_dependencies(kind,ref_id,run_id);
    CREATE TABLE contextual_thought_deliveries (
      run_id TEXT NOT NULL,
      assembly_id TEXT NOT NULL CHECK (length(assembly_id)>0),
      assistant_message_id TEXT NOT NULL,
      tool_call_id TEXT NOT NULL,
      claim_generation INTEGER NOT NULL,
      thought_id TEXT NOT NULL REFERENCES thoughts(id),
      result_digest TEXT NOT NULL CHECK (length(result_digest)=64 AND result_digest NOT GLOB '*[^0-9a-f]*'),
      PRIMARY KEY (run_id,assembly_id,assistant_message_id,tool_call_id),
      FOREIGN KEY (run_id,assistant_message_id,tool_call_id) REFERENCES contextual_read_receipts(run_id,assistant_message_id,tool_call_id),
      FOREIGN KEY (run_id,claim_generation) REFERENCES contextual_claims(run_id,generation)
    ) WITHOUT ROWID;
    CREATE INDEX contextual_delivered_thought ON contextual_thought_deliveries(run_id,thought_id);
    CREATE TABLE contextual_report_refusals (
      run_id TEXT NOT NULL,
      assistant_message_id TEXT NOT NULL CHECK (length(assistant_message_id)>0),
      tool_call_id TEXT NOT NULL CHECK (length(tool_call_id)>0),
      claim_generation INTEGER NOT NULL,
      arguments_digest TEXT NOT NULL CHECK (length(arguments_digest)=64 AND arguments_digest NOT GLOB '*[^0-9a-f]*'),
      PRIMARY KEY (run_id,assistant_message_id,tool_call_id),
      FOREIGN KEY (run_id,claim_generation) REFERENCES contextual_claims(run_id,generation)
    ) WITHOUT ROWID;
    CREATE TABLE contextual_report_stages (
      run_id TEXT PRIMARY KEY NOT NULL,
      assistant_message_id TEXT NOT NULL CHECK (length(assistant_message_id)>0),
      tool_call_id TEXT NOT NULL CHECK (length(tool_call_id)>0),
      claim_generation INTEGER NOT NULL,
      markdown_bytes BLOB NOT NULL CHECK (typeof(markdown_bytes)='blob' AND length(markdown_bytes) BETWEEN 1 AND ${contextualReportMarkdownLimit}),
      source_ids_json TEXT NOT NULL CHECK (json_valid(source_ids_json) AND json_type(source_ids_json)='array'
        AND json_array_length(source_ids_json)<=${contextualReportSourceLimit}),
      FOREIGN KEY (run_id,claim_generation) REFERENCES contextual_claims(run_id,generation)
    ) WITHOUT ROWID;
    CREATE TABLE contextual_report_sources (
      run_id TEXT NOT NULL REFERENCES contextual_report_stages(run_id) DEFERRABLE INITIALLY DEFERRED,
      position INTEGER NOT NULL CHECK (position>=0),
      thought_id TEXT NOT NULL REFERENCES thoughts(id),
      assembly_id TEXT NOT NULL,
      assistant_message_id TEXT NOT NULL,
      tool_call_id TEXT NOT NULL,
      PRIMARY KEY (run_id,position),
      UNIQUE (run_id,thought_id),
      FOREIGN KEY (run_id,assembly_id,assistant_message_id,tool_call_id)
        REFERENCES contextual_thought_deliveries(run_id,assembly_id,assistant_message_id,tool_call_id)
    ) WITHOUT ROWID;
    CREATE TABLE contextual_export_publications (
      run_id TEXT PRIMARY KEY NOT NULL REFERENCES contextual_report_stages(run_id),
      stage_assistant_message_id TEXT NOT NULL,
      stage_tool_call_id TEXT NOT NULL,
      claim_generation INTEGER NOT NULL,
      final_assistant_id TEXT NOT NULL CHECK (length(final_assistant_id)>0),
      final_created_at REAL NOT NULL,
      final_completed_at REAL NOT NULL,
      idle_id TEXT NOT NULL CHECK (length(idle_id)>0 AND idle_id!=final_assistant_id),
      idle_at REAL NOT NULL CHECK (final_created_at<=final_completed_at AND final_completed_at<=idle_at),
      markdown_bytes BLOB NOT NULL CHECK (typeof(markdown_bytes)='blob' AND length(markdown_bytes)>0),
      sources_json TEXT NOT NULL CHECK (json_valid(sources_json) AND json_type(sources_json)='array'),
      FOREIGN KEY (run_id,claim_generation) REFERENCES contextual_claims(run_id,generation)
    ) WITHOUT ROWID;
    CREATE TABLE contextual_revocations (
      run_id TEXT PRIMARY KEY NOT NULL REFERENCES contextual_admissions(run_id),
      reason TEXT NOT NULL CHECK (reason IN ('rejected-thought','rejected-connection','ownership-conflict','stopped'))
    ) WITHOUT ROWID;
  `);
}

function installMutationFences(db: Database): void {
  db.exec(`
    CREATE TRIGGER contextual_run_protocol_immutable BEFORE UPDATE OF execution_protocol ON runs
    BEGIN SELECT RAISE(ABORT,'run protocol immutable'); END;
    CREATE TRIGGER contextual_run_insert BEFORE INSERT ON runs
    WHEN (NEW.execution_protocol='${contextualProtocol}' AND
      (NEW.kind!='export' OR NEW.status!='submitting' OR NEW.generation!=0 OR NEW.cancellation_state!='none' OR NOT ${guard("NEW.id","admit")}))
      OR EXISTS (SELECT 1 FROM runs r WHERE r.execution_protocol='${contextualProtocol}'
        AND (r.id=NEW.id OR r.session_id=NEW.session_id OR r.prompt_id=NEW.prompt_id OR r.rowid=NEW.rowid))
    BEGIN SELECT RAISE(ABORT,'contextual run admission fenced'); END;
    CREATE TRIGGER contextual_run_update BEFORE UPDATE ON runs
    WHEN OLD.execution_protocol='${contextualProtocol}' AND
      (NEW.rowid!=OLD.rowid OR NEW.weave_retired_at IS NOT OLD.weave_retired_at OR NOT (
        (${guard("OLD.id","claim")} AND NEW.generation=OLD.generation+1 AND NEW.status='running'
          AND OLD.status IN ('submitting','running') AND NEW.cancellation_state='none' AND OLD.cancellation_state='none'
          AND EXISTS (SELECT 1 FROM contextual_claims c JOIN contextual_mutation_scope g
            ON g.run_id=c.run_id AND g.execution_owner_id=c.execution_owner_id
            WHERE c.run_id=OLD.id AND c.generation=NEW.generation))
        OR (${activeClaim("OLD.id","OLD.generation","publish")} AND NOT ${locallyFenced("OLD.id")}
          AND NEW.status='completed' AND NEW.cancellation_state='none' AND NEW.generation=OLD.generation+1
          AND EXISTS (SELECT 1 FROM contextual_export_publications p WHERE p.run_id=OLD.id AND p.claim_generation=OLD.generation))
        OR (NEW.status='interrupted' AND OLD.status IN ('queued','submitting','running','uncertain') AND NOT ${restored("OLD.id")}
          AND (
            (${guard("OLD.id","stop")} AND NEW.generation=OLD.generation+1 AND NEW.cancellation_state='pending' AND OLD.cancellation_state='none')
            OR (${guard("OLD.id","local-stop")} AND NEW.generation=OLD.generation AND NEW.cancellation_state=OLD.cancellation_state)
          ))
      ))
    BEGIN SELECT RAISE(ABORT,'contextual run mutation fenced'); END;
    CREATE TRIGGER contextual_run_delete BEFORE DELETE ON runs WHEN OLD.execution_protocol='${contextualProtocol}'
    BEGIN SELECT RAISE(ABORT,'contextual run deletion fenced'); END;
    CREATE TRIGGER contextual_export_intent_insert BEFORE INSERT ON export_intents
    WHEN ${contextualRun("NEW.run_id")} AND NOT ${guard("NEW.run_id","admit")}
    BEGIN SELECT RAISE(ABORT,'contextual intent admission fenced'); END;
    CREATE TRIGGER contextual_admissions_insert BEFORE INSERT ON contextual_admissions
    WHEN NOT ${contextualRun("NEW.run_id")} OR NOT EXISTS (SELECT 1 FROM contextual_mutation_scope
      WHERE run_id=NEW.run_id AND operation='admit' AND execution_owner_id=NEW.preparing_owner_id)
      OR EXISTS (SELECT 1 FROM contextual_admissions WHERE run_id=NEW.run_id)
    BEGIN SELECT RAISE(ABORT,'contextual admission fenced'); END;
    CREATE TRIGGER contextual_export_native_bindings_insert BEFORE INSERT ON contextual_export_native_bindings
    WHEN NOT EXISTS (SELECT 1 FROM contextual_mutation_scope g JOIN contextual_admissions a ON a.run_id=g.run_id
      WHERE g.run_id=NEW.run_id AND g.operation='admit' AND a.preparing_owner_id=g.execution_owner_id)
      OR EXISTS (SELECT 1 FROM contextual_export_native_bindings WHERE run_id=NEW.run_id)
    BEGIN SELECT RAISE(ABORT,'contextual native binding fenced'); END;
    CREATE TRIGGER contextual_claims_insert BEFORE INSERT ON contextual_claims
    WHEN NOT EXISTS (SELECT 1 FROM contextual_mutation_scope g JOIN runs r ON r.id=g.run_id
      JOIN contextual_admissions a ON a.run_id=g.run_id
      WHERE g.run_id=NEW.run_id AND g.operation='claim' AND g.execution_owner_id=NEW.execution_owner_id
        AND NEW.generation=r.generation+1 AND r.status IN ('submitting','running') AND r.cancellation_state='none'
        AND (NEW.admission_evidence!='native-ack' OR
          (r.generation=0 AND NEW.execution_owner_id=a.preparing_owner_id)))
      OR ${locallyFenced("NEW.run_id")}
      OR EXISTS (SELECT 1 FROM contextual_claims WHERE run_id=NEW.run_id AND
        (generation=NEW.generation OR execution_owner_id=NEW.execution_owner_id))
    BEGIN SELECT RAISE(ABORT,'contextual claim fenced'); END;
    CREATE TRIGGER contextual_read_receipts_insert BEFORE INSERT ON contextual_read_receipts
    WHEN NOT ${activeClaim("NEW.run_id","NEW.claim_generation","receipt")}
      OR ${locallyFenced("NEW.run_id")} OR ${staged("NEW.run_id")}
      OR ${occurrenceExists("contextual_read_receipts")} OR ${occurrenceExists("contextual_report_refusals")}
    BEGIN SELECT RAISE(ABORT,'contextual receipt fenced'); END;
    CREATE TRIGGER contextual_read_dependencies_insert BEFORE INSERT ON contextual_read_dependencies
    WHEN NOT ${guard("NEW.run_id","receipt")} OR ${staged("NEW.run_id")} OR EXISTS (SELECT 1 FROM contextual_read_receipts
        WHERE run_id=NEW.run_id AND assistant_message_id=NEW.assistant_message_id AND tool_call_id=NEW.tool_call_id)
      OR EXISTS (SELECT 1 FROM contextual_read_dependencies WHERE run_id=NEW.run_id AND assistant_message_id=NEW.assistant_message_id
        AND tool_call_id=NEW.tool_call_id AND kind=NEW.kind AND ref_id=NEW.ref_id)
    BEGIN SELECT RAISE(ABORT,'contextual dependency fenced'); END;
    CREATE TRIGGER contextual_thought_deliveries_insert BEFORE INSERT ON contextual_thought_deliveries
    WHEN NOT ${activeClaim("NEW.run_id","NEW.claim_generation","deliver")}
      OR ${locallyFenced("NEW.run_id")} OR ${staged("NEW.run_id")}
      OR NOT EXISTS (SELECT 1 FROM contextual_read_receipts r WHERE r.run_id=NEW.run_id
        AND r.assistant_message_id=NEW.assistant_message_id AND r.tool_call_id=NEW.tool_call_id
        AND json_extract(r.request_json,'$.capability')='readThought' AND json_extract(r.request_json,'$.arguments.id')=NEW.thought_id
        AND json_extract(r.result_json,'$.type')='thought' AND json_extract(r.result_json,'$.thought.id')=NEW.thought_id)
      OR EXISTS (SELECT 1 FROM contextual_thought_deliveries d WHERE d.run_id=NEW.run_id AND d.assembly_id=NEW.assembly_id
        AND d.assistant_message_id=NEW.assistant_message_id AND d.tool_call_id=NEW.tool_call_id)
    BEGIN SELECT RAISE(ABORT,'contextual delivery fenced'); END;
    CREATE TRIGGER contextual_report_refusals_insert BEFORE INSERT ON contextual_report_refusals
    WHEN NOT ${activeClaim("NEW.run_id","NEW.claim_generation","stage")}
      OR ${locallyFenced("NEW.run_id")} OR ${staged("NEW.run_id")}
      OR ${occurrenceExists("contextual_read_receipts")} OR ${occurrenceExists("contextual_report_refusals")}
    BEGIN SELECT RAISE(ABORT,'contextual report refusal fenced'); END;
    CREATE TRIGGER contextual_report_sources_insert BEFORE INSERT ON contextual_report_sources
    WHEN NOT ${guard("NEW.run_id","stage")} OR ${staged("NEW.run_id")}
      OR NOT EXISTS (SELECT 1 FROM contextual_thought_deliveries d WHERE d.run_id=NEW.run_id AND d.assembly_id=NEW.assembly_id
        AND d.assistant_message_id=NEW.assistant_message_id AND d.tool_call_id=NEW.tool_call_id AND d.thought_id=NEW.thought_id)
      OR EXISTS (SELECT 1 FROM contextual_report_sources s WHERE s.run_id=NEW.run_id AND (s.position=NEW.position OR s.thought_id=NEW.thought_id))
    BEGIN SELECT RAISE(ABORT,'contextual report source fenced'); END;
    CREATE TRIGGER contextual_report_stages_insert BEFORE INSERT ON contextual_report_stages
    WHEN NOT ${activeClaim("NEW.run_id","NEW.claim_generation","stage")}
      OR ${locallyFenced("NEW.run_id")} OR ${staged("NEW.run_id")}
      OR ${occurrenceExists("contextual_read_receipts")} OR ${occurrenceExists("contextual_report_refusals")}
      OR json_array_length(NEW.source_ids_json)!=(SELECT COUNT(*) FROM contextual_report_sources s WHERE s.run_id=NEW.run_id)
      OR EXISTS (SELECT 1 FROM json_each(NEW.source_ids_json) source WHERE source.type!='text' OR NOT EXISTS (
        SELECT 1 FROM contextual_report_sources s WHERE s.run_id=NEW.run_id AND s.position=source.key AND s.thought_id=source.value))
    BEGIN SELECT RAISE(ABORT,'contextual report stage fenced'); END;
    CREATE TRIGGER contextual_export_publications_insert BEFORE INSERT ON contextual_export_publications
    WHEN NOT ${activeClaim("NEW.run_id","NEW.claim_generation","publish")} OR ${locallyFenced("NEW.run_id")}
      OR EXISTS (SELECT 1 FROM contextual_export_publications WHERE run_id=NEW.run_id)
      OR NOT EXISTS (SELECT 1 FROM contextual_report_stages s JOIN contextual_export_native_bindings b USING(run_id)
        WHERE s.run_id=NEW.run_id AND s.assistant_message_id=NEW.stage_assistant_message_id
          AND s.tool_call_id=NEW.stage_tool_call_id AND s.claim_generation<=NEW.claim_generation
          AND NEW.final_assistant_id!=s.assistant_message_id AND NEW.idle_id!=s.assistant_message_id
          AND substr(NEW.markdown_bytes,1,length(s.markdown_bytes))=s.markdown_bytes
          AND json_array_length(NEW.sources_json)=json_array_length(s.source_ids_json))
      OR EXISTS (SELECT 1 FROM json_each(NEW.sources_json) source WHERE NOT EXISTS (
        SELECT 1 FROM contextual_report_sources s WHERE s.run_id=NEW.run_id AND s.position=source.key
          AND s.thought_id=json_extract(source.value,'$.id')))
    BEGIN SELECT RAISE(ABORT,'contextual export publication fenced'); END;
  `);
  for (const table of evidenceTables) {
    db.exec(`CREATE TRIGGER ${table}_no_update BEFORE UPDATE ON ${table}
      BEGIN SELECT RAISE(ABORT,'contextual evidence immutable'); END;
      CREATE TRIGGER ${table}_no_delete BEFORE DELETE ON ${table}
      BEGIN SELECT RAISE(ABORT,'contextual evidence immutable'); END;`);
  }
  // Distinct names survive legacy migration helpers which recreate their own step/deletion guards.
  for (const {name,table,verb,when} of legacyFences) {
    db.exec(`CREATE TRIGGER ${name} BEFORE ${verb} ON ${table}
      WHEN ${when} BEGIN SELECT RAISE(ABORT,'legacy mutation of contextual run fenced'); END;`);
  }
  db.exec(`
    CREATE TRIGGER contextual_local_stop_receipt_guard BEFORE INSERT ON local_work_stops
    WHEN ${contextualRun("NEW.run_id")} AND (
      NOT ${guard("NEW.run_id","local-stop")} OR ${restored("NEW.run_id")}
      OR NEW.target_kind!='run' OR NEW.target_id!=NEW.run_id OR NEW.import_file_id IS NOT NULL
      OR NOT EXISTS (SELECT 1 FROM runs r WHERE r.id=NEW.run_id AND r.status IN ('completed','interrupted','failed')
        AND json_extract(NEW.identity_json,'$.type')='run' AND json_extract(NEW.identity_json,'$.id')=r.id
        AND json_extract(NEW.identity_json,'$.kind')=r.kind AND json_extract(NEW.identity_json,'$.generation')=CAST(r.generation AS TEXT)))
    BEGIN SELECT RAISE(ABORT,'contextual local stop receipt fenced'); END;
    CREATE TRIGGER contextual_stop_scope_close BEFORE DELETE ON contextual_mutation_scope
    WHEN OLD.operation IN ('stop','local-stop') AND (
      ${restored("OLD.run_id")} OR NOT EXISTS(SELECT 1 FROM contextual_revocations WHERE run_id=OLD.run_id)
      OR (OLD.operation='stop' AND NOT EXISTS(SELECT 1 FROM runs WHERE id=OLD.run_id AND status='interrupted' AND cancellation_state='pending'))
      OR (OLD.operation='local-stop' AND NOT EXISTS(SELECT 1 FROM local_work_stops WHERE run_id=OLD.run_id)))
    BEGIN SELECT RAISE(ABORT,'contextual stop has not committed its local fence'); END;
    CREATE TRIGGER contextual_publication_scope_close BEFORE DELETE ON contextual_mutation_scope
    WHEN OLD.operation='publish' AND (${locallyFenced("OLD.run_id")} OR NOT EXISTS (
      SELECT 1 FROM contextual_export_publications p JOIN runs r ON r.id=p.run_id
      WHERE p.run_id=OLD.run_id AND r.status='completed' AND r.cancellation_state='none' AND r.generation=p.claim_generation+1))
    BEGIN SELECT RAISE(ABORT,'contextual publication has not completed its run'); END;`);
}

function installRejectionLatches(db: Database): void {
  db.exec(`CREATE TRIGGER contextual_revocations_insert BEFORE INSERT ON contextual_revocations
    WHEN EXISTS (SELECT 1 FROM contextual_revocations WHERE run_id=NEW.run_id)
    OR (NEW.reason='ownership-conflict' AND NOT ${guard("NEW.run_id","revoke")})
    OR (NEW.reason='stopped' AND NOT (${guard("NEW.run_id","revoke")}
      OR ${guard("NEW.run_id","stop")} OR ${guard("NEW.run_id","local-stop")}))
    BEGIN SELECT RAISE(ABORT,'contextual revocation fenced'); END;`);
  for (const kind of rejectionKinds) {
    const recordRejection = `INSERT INTO contextual_revocations(run_id,reason)
      SELECT DISTINCT d.run_id,'rejected-${kind}' FROM contextual_read_dependencies d
      WHERE d.kind='${kind}' AND d.ref_id=NEW.${kind}_id
        AND NOT EXISTS (SELECT 1 FROM contextual_revocations v WHERE v.run_id=d.run_id);`;
    db.exec(`CREATE TRIGGER contextual_latch_${kind}_rejection AFTER INSERT ON rejected_${kind}s
      BEGIN ${recordRejection} END;
      CREATE TRIGGER contextual_latch_${kind}_rejection_update AFTER UPDATE OF ${kind}_id ON rejected_${kind}s
      BEGIN ${recordRejection} END;`);
  }
}
