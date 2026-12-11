import type { Database } from "bun:sqlite";
import { exportToolAgent, exportToolNames, exportToolPermissionsJson } from "../domain/export-tools";
import { exportPurgeSql, exportRestoreFenceSql } from "./export-lifecycle-sql";
import { localRunStoppedSql } from "./local-work-stop-fence";

export function migrateExportTools(db: Database): void {
  db.exec(`
    DROP TRIGGER IF EXISTS export_tool_step_submit;
    CREATE TABLE IF NOT EXISTS export_tool_runs (
      run_id TEXT PRIMARY KEY NOT NULL REFERENCES export_intents(run_id),
      version INTEGER NOT NULL CHECK(version=1),
      agent TEXT NOT NULL CHECK(agent='${exportToolAgent}'),
      protected INTEGER NOT NULL DEFAULT 0 CHECK(protected IN (0,1))
    );
    CREATE TABLE IF NOT EXISTS export_tool_requests (
      run_id TEXT NOT NULL REFERENCES export_tool_runs(run_id),
      request_id TEXT NOT NULL CHECK(length(request_id)>0),
      results_json TEXT NOT NULL CHECK(json_valid(results_json) AND json_type(results_json)='array'),
      tools_enabled INTEGER NOT NULL CHECK(tools_enabled IN (0,1)),
      PRIMARY KEY(run_id,request_id)
    );
    CREATE TABLE IF NOT EXISTS export_tool_receipts (
      run_id TEXT NOT NULL,
      message_id TEXT NOT NULL CHECK(length(message_id)>0),
      tool_call_id TEXT NOT NULL CHECK(length(tool_call_id)>0),
      request_id TEXT NOT NULL,
      tool TEXT NOT NULL CHECK(tool IN (${exportToolNames.map(name => `'${name}'`).join(",")})),
      arguments_sha256 TEXT NOT NULL CHECK(length(arguments_sha256)=64),
      arguments_json TEXT CHECK(json_valid(arguments_json) AND json_type(arguments_json)='object'),
      disposition TEXT NOT NULL CHECK(disposition IN ('accepted','refused-no-effect')),
      content TEXT,
      content_sha256 TEXT CHECK(length(content_sha256)=64),
      thought_id TEXT REFERENCES thoughts(id),
      report_json TEXT CHECK(json_valid(report_json) AND json_type(report_json)='object'),
      PRIMARY KEY(run_id,message_id,tool_call_id),
      FOREIGN KEY(run_id,request_id) REFERENCES export_tool_requests(run_id,request_id),
      CHECK((content IS NULL)=(content_sha256 IS NULL)),
      CHECK(disposition!='accepted' OR content IS NOT NULL),
      CHECK(thought_id IS NULL OR (disposition='accepted' AND tool='thoughtloom_read_thought')),
      CHECK((arguments_json IS NOT NULL)=(disposition='accepted' AND tool!='thoughtloom_submit_report')),
      CHECK((report_json IS NOT NULL)=(disposition='accepted' AND tool='thoughtloom_submit_report'))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS export_tool_one_report ON export_tool_receipts(run_id) WHERE report_json IS NOT NULL;
    CREATE TRIGGER IF NOT EXISTS export_tool_run_admission BEFORE INSERT ON export_tool_runs
    WHEN NEW.protected!=0 OR EXISTS(SELECT 1 FROM agent_bindings WHERE run_id=NEW.run_id)
      OR NOT EXISTS (SELECT 1 FROM runs r JOIN run_steps s ON s.run_id=r.id
        WHERE r.id=NEW.run_id AND r.kind='export' AND r.status='queued' AND r.generation=0
          AND s.position=0 AND s.state='prepared' AND s.input IS NULL)
    BEGIN SELECT RAISE(ABORT,'native Export mode requires a new admission'); END;
    CREATE TRIGGER IF NOT EXISTS export_tool_binding_policy BEFORE INSERT ON agent_bindings
    WHEN EXISTS(SELECT 1 FROM export_tool_runs WHERE run_id=NEW.run_id) AND
      (NEW.permissions_json!='${exportToolPermissionsJson}' OR NEW.session_id!=(SELECT session_id FROM runs WHERE id=NEW.run_id))
    BEGIN SELECT RAISE(ABORT,'native Export binding requires its exact tool policy and root session'); END;
    DROP TRIGGER IF EXISTS export_tool_run_identity;
    CREATE TRIGGER export_tool_run_identity BEFORE UPDATE ON export_tool_runs
    WHEN OLD.rowid IS NOT NEW.rowid OR OLD.run_id IS NOT NEW.run_id OR OLD.version IS NOT NEW.version
      OR OLD.agent IS NOT NEW.agent OR OLD.protected!=0 OR NEW.protected!=1
      OR NOT EXISTS (SELECT 1 FROM runs r JOIN run_steps s ON s.run_id=r.id JOIN agent_bindings b ON b.run_id=r.id
        WHERE r.id=NEW.run_id AND r.status='queued' AND r.session_id=b.session_id AND b.installation_id IS NULL
          AND s.position=0 AND s.state='prepared' AND s.input IS NOT NULL)
    BEGIN SELECT RAISE(ABORT,'native Export protection requires a prepared binding'); END;
    CREATE TRIGGER IF NOT EXISTS export_tool_step_identity BEFORE INSERT ON run_steps
    WHEN NEW.position!=0 AND EXISTS(SELECT 1 FROM export_tool_runs WHERE run_id=NEW.run_id)
    BEGIN SELECT RAISE(ABORT,'native Export cannot advance its prompt'); END;
    CREATE TRIGGER IF NOT EXISTS export_tool_step_envelope BEFORE UPDATE OF envelope_json,result_json ON run_steps
    WHEN (NEW.envelope_json IS NOT NULL OR NEW.result_json IS NOT NULL)
      AND EXISTS(SELECT 1 FROM export_tool_runs WHERE run_id=NEW.run_id)
    BEGIN SELECT RAISE(ABORT,'native Export does not use assistant envelopes'); END;
    CREATE TRIGGER IF NOT EXISTS export_tool_step_submit BEFORE UPDATE OF state ON run_steps
    WHEN OLD.state='prepared' AND NEW.state='submitting'
      AND EXISTS(SELECT 1 FROM export_tool_runs WHERE run_id=NEW.run_id AND protected!=1)
      AND NOT EXISTS(SELECT 1 FROM agent_bindings WHERE run_id=NEW.run_id AND installation_id IS NOT NULL)
    BEGIN SELECT RAISE(ABORT,'native Export requires protection before submitted intent'); END;
    CREATE TRIGGER IF NOT EXISTS export_tool_request_authority BEFORE INSERT ON export_tool_requests
    WHEN NOT EXISTS (SELECT 1 FROM export_tool_runs t JOIN runs r ON r.id=t.run_id
      JOIN run_steps s ON s.run_id=r.id AND s.position=0 JOIN agent_bindings b ON b.run_id=r.id AND b.session_id=r.session_id
      WHERE r.id=NEW.run_id AND t.protected=1 AND r.status IN ('submitting','running','uncertain')
        AND s.state IN ('submitting','uncertain') AND s.input IS NOT NULL
        AND NOT (${exportRestoreFenceSql("r.id")} OR ${localRunStoppedSql("r.id")}))
    BEGIN SELECT RAISE(ABORT,'native Export request requires a live dispatch'); END;
    CREATE TRIGGER IF NOT EXISTS export_tool_receipt_authority BEFORE INSERT ON export_tool_receipts
    WHEN NOT EXISTS (SELECT 1 FROM export_tool_requests q JOIN runs r ON r.id=q.run_id
      JOIN run_steps s ON s.run_id=r.id AND s.position=0
      WHERE r.id=NEW.run_id AND q.request_id=NEW.request_id AND q.tools_enabled=1
        AND s.state IN ('submitting','uncertain') AND NOT (${exportRestoreFenceSql("r.id")} OR ${localRunStoppedSql("r.id")})
        AND ((r.status IN ('submitting','running','uncertain') AND NEW.content IS NOT NULL)
          OR (r.status IN ('failed','interrupted') AND r.cancellation_state='pending' AND NEW.disposition='refused-no-effect' AND NEW.content IS NULL)))
    BEGIN SELECT RAISE(ABORT,'native Export receipt requires an authorized request'); END;
    DROP TRIGGER IF EXISTS export_reports_step_identity;
    CREATE TRIGGER export_reports_step_identity BEFORE INSERT ON export_reports
    WHEN NOT EXISTS (
      SELECT 1 FROM run_steps s WHERE s.run_id=NEW.run_id AND s.prompt_id=NEW.prompt_id AND s.state='completed'
      AND ((NOT EXISTS(SELECT 1 FROM export_tool_runs t WHERE t.run_id=s.run_id) AND json_extract(s.envelope_json,'$.kind')='report')
        OR EXISTS(SELECT 1 FROM export_tool_runs t JOIN export_tool_receipts c ON c.run_id=t.run_id
           WHERE t.run_id=s.run_id AND t.protected=1 AND s.position=0 AND c.report_json IS NOT NULL)
          OR EXISTS(SELECT 1 FROM native_session_actions a JOIN export_tool_runs t ON t.run_id=a.run_id
            JOIN agent_bindings b ON b.run_id=t.run_id
            JOIN native_session_ownership o ON o.installation_id=b.installation_id AND o.session_id=b.session_id
            WHERE a.run_id=s.run_id AND s.position=0 AND s.native_state='completed' AND t.protected=0
              AND a.tool='thoughtloom_submit_report' AND a.publication_json IS NOT NULL)))
    BEGIN SELECT RAISE(ABORT,'export report requires its completed report step'); END;
  `);
  for (const table of ["export_tool_requests", "export_tool_receipts"] as const) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_immutable_update BEFORE UPDATE ON ${table}
      BEGIN SELECT RAISE(ABORT,'native Export journal immutable'); END;`);
  }
  for (const table of ["export_tool_receipts", "export_tool_requests", "export_tool_runs"] as const) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_immutable_delete BEFORE DELETE ON ${table}
      WHEN NOT ${exportPurgeSql("OLD.run_id")}
      BEGIN SELECT RAISE(ABORT,'native Export journal immutable'); END;`);
  }
}
