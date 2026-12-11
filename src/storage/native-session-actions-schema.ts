import type { Database } from "bun:sqlite";
import { exportToolAgent, exportToolPermissionsJson } from "../domain/export-tools";
import { nativeIdeasSaveIndexBase } from "./evolve-execution";
import { exportPurgeSql } from "./export-lifecycle-sql";
import { localRunStoppedSql } from "./local-work-stop-fence";

export function migrateNativeSessionActions(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS native_session_actions (
      operation_id TEXT PRIMARY KEY NOT NULL CHECK(length(operation_id)=75 AND substr(operation_id,1,11)='session-v1:'
        AND substr(operation_id,12) NOT GLOB '*[^0-9a-f]*'),
      run_id TEXT NOT NULL REFERENCES agent_bindings(run_id),
      ordinal INTEGER NOT NULL CHECK(ordinal>=0),
      tool TEXT NOT NULL,
      arguments_json TEXT NOT NULL CHECK(json_valid(arguments_json) AND json_type(arguments_json)='object'),
      result_json TEXT CHECK(json_valid(result_json) AND json_type(result_json)='object'),
      thought_id TEXT REFERENCES thoughts(id),
      publication_json TEXT CHECK(json_valid(publication_json) AND json_type(publication_json)='object'),
      UNIQUE(run_id,ordinal),
      CHECK((result_json IS NULL)=(tool='thoughtloom_read_thought')),
      CHECK(tool!='thoughtloom_read_thought' OR (thought_id IS NOT NULL AND publication_json IS NULL)),
      CHECK((publication_json IS NOT NULL)=(tool IN ('thoughtloom_complete_weave','thoughtloom_complete_evolve',
        'thoughtloom_submit_ideas_reply','thoughtloom_submit_search_reply','thoughtloom_submit_report')))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS native_session_one_publication ON native_session_actions(run_id) WHERE publication_json IS NOT NULL;
    CREATE TRIGGER IF NOT EXISTS native_session_action_insert BEFORE INSERT ON native_session_actions
    WHEN EXISTS (SELECT 1 FROM native_session_actions a WHERE a.rowid=NEW.rowid OR a.operation_id=NEW.operation_id
      OR (a.run_id=NEW.run_id AND a.publication_json IS NOT NULL))
      OR NEW.ordinal!=COALESCE((SELECT MAX(ordinal)+1 FROM native_session_actions WHERE run_id=NEW.run_id),0)
      OR NOT EXISTS (SELECT 1 FROM runs r JOIN agent_bindings b ON b.run_id=r.id AND b.session_id=r.session_id
        JOIN native_session_ownership o ON o.session_id=b.session_id AND o.installation_id=b.installation_id
        JOIN run_steps p ON p.run_id=r.id AND p.prompt_id=r.prompt_id AND p.position=0
        JOIN json_each(b.permissions_json) perm
        WHERE r.id=NEW.run_id AND r.status IN ('submitting','running') AND r.cancellation_state='none'
           AND b.protocol_version=1 AND b.installation_id IS NOT NULL AND r.weave_retired_at IS NULL
           AND p.state='submitting' AND p.input IS NOT NULL AND p.envelope_json IS NULL AND p.result_json IS NULL
           AND ((r.kind='export' AND b.permissions_json='${exportToolPermissionsJson}' AND EXISTS(
             SELECT 1 FROM export_tool_runs t WHERE t.run_id=r.id AND t.version=1 AND t.protected=0 AND t.agent='${exportToolAgent}'))
           OR (r.kind IN ('weave','evolve','search') AND (r.kind!='search' OR p.submit_owner IS NOT NULL) AND EXISTS(
             SELECT 1 FROM native_workflow_tool_runs n JOIN json_each(n.tools_json) j
             WHERE n.run_id=r.id AND n.version=1 AND n.protected=0 AND n.initial_thought_ids_json IS NOT NULL
               AND n.permissions_json=b.permissions_json AND j.value=NEW.tool)))
          AND json_extract(perm.value,'$.action')=NEW.tool AND json_extract(perm.value,'$.effect')='allow'
          AND json_extract(perm.value,'$.resource')='*'
          AND NOT (${localRunStoppedSql("r.id")} OR EXISTS(SELECT 1 FROM restore_fences f WHERE f.entity_kind='run' AND f.entity_id=r.id)))
      OR (NEW.tool='thoughtloom_read_thought' AND (json_extract(NEW.arguments_json,'$.id') IS NOT NEW.thought_id
        OR NOT EXISTS(SELECT 1 FROM run_context c WHERE c.run_id=NEW.run_id AND c.kind='thought'
          AND c.ref_id=NEW.thought_id AND c.full_read=1)))
      OR (NEW.publication_json IS NOT NULL AND NEW.thought_id IS NOT NULL)
      OR (NEW.tool IN ('thoughtloom_title_fill','thoughtloom_interpretation','thoughtloom_development','thoughtloom_connection')
        AND NOT EXISTS(SELECT 1 FROM run_operation_receipts c WHERE c.run_id=NEW.run_id AND c.operation_id=NEW.operation_id
          AND c.format='native' AND c.thought_id IS NEW.thought_id AND c.result_json=NEW.result_json))
      OR (NEW.tool='thoughtloom_save_idea' AND NOT EXISTS(SELECT 1 FROM evolve_saves s JOIN evolve_turns t ON t.id=s.turn_id
        JOIN runs r ON r.id=t.run_id WHERE r.id=NEW.run_id AND s.thought_id=NEW.thought_id AND s.selected_by='ai'
          AND s.prompt_id=r.prompt_id AND s.selection_index BETWEEN ${nativeIdeasSaveIndexBase} AND ${nativeIdeasSaveIndexBase}+NEW.ordinal
          AND json_extract(NEW.result_json,'$.receipt.thoughtId')=s.thought_id))
    BEGIN SELECT RAISE(ABORT,'native session action requires its active bound grant'); END;
    CREATE TRIGGER IF NOT EXISTS native_session_action_immutable BEFORE UPDATE ON native_session_actions
    BEGIN SELECT RAISE(ABORT,'native session actions are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS native_session_action_purge BEFORE DELETE ON native_session_actions
    WHEN NOT (${exportPurgeSql("OLD.run_id")} OR EXISTS(SELECT 1 FROM search_turns t
      JOIN search_sessions s ON s.id=t.session_id WHERE t.run_id=OLD.run_id AND s.deleted_at IS NOT NULL))
    BEGIN SELECT RAISE(ABORT,'native session actions require owning run purge'); END;
    CREATE TRIGGER IF NOT EXISTS paired_run_receipt_authority BEFORE INSERT ON run_operation_receipts
    WHEN (substr(NEW.operation_id,1,11)='session-v1:' OR EXISTS (
        SELECT 1 FROM agent_bindings WHERE run_id=NEW.run_id AND installation_id IS NOT NULL))
      AND (NEW.format!='native' OR substr(NEW.operation_id,1,11)!='session-v1:' OR NOT EXISTS(
        SELECT 1 FROM agent_bindings b JOIN runs r ON r.id=b.run_id AND r.session_id=b.session_id
        JOIN run_steps p ON p.run_id=r.id AND p.prompt_id=r.prompt_id AND p.position=0
        WHERE r.id=NEW.run_id AND b.installation_id IS NOT NULL AND r.status IN ('submitting','running')
          AND r.cancellation_state='none' AND p.state='submitting' AND NOT (${localRunStoppedSql("r.id")}
            OR EXISTS (SELECT 1 FROM restore_fences f WHERE f.entity_kind='run' AND f.entity_id=r.id))))
    BEGIN SELECT RAISE(ABORT,'paired run operation receipt requires its live session action'); END;
    CREATE TRIGGER IF NOT EXISTS paired_run_completion_authority BEFORE UPDATE OF status ON runs
    WHEN OLD.status!='completed' AND NEW.status='completed'
      AND EXISTS(SELECT 1 FROM agent_bindings b WHERE b.run_id=OLD.id AND b.installation_id IS NOT NULL)
      AND NOT EXISTS(
        SELECT 1 FROM agent_bindings b JOIN native_session_ownership o ON o.installation_id=b.installation_id AND o.session_id=b.session_id
        JOIN run_steps p ON p.run_id=b.run_id AND p.position=0 AND p.prompt_id=OLD.prompt_id
        JOIN native_session_actions a ON a.run_id=b.run_id AND a.publication_json IS NOT NULL
        WHERE b.run_id=OLD.id AND b.session_id=OLD.session_id AND OLD.status IN ('submitting','running','uncertain')
          AND OLD.cancellation_state='none' AND NEW.generation=OLD.generation+1
          AND p.state='completed' AND p.native_state='completed' AND p.envelope_json IS NULL AND p.result_json IS NULL
          AND NOT (${localRunStoppedSql("OLD.id")} OR EXISTS(SELECT 1 FROM restore_fences f WHERE f.entity_kind='run' AND f.entity_id=OLD.id)))
    BEGIN SELECT RAISE(ABORT,'paired run completion requires its stage and terminal prompt'); END;
  `);
}
