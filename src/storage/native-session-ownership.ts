import type { Database } from "bun:sqlite";

const qualifiedIdSql = (field: string): string =>
  `(length(${field}) BETWEEN 1 AND 256 AND length(${field})=length(CAST(${field} AS BLOB)) AND ${field} NOT GLOB '*[^!-~]*')`;

/** Backfill positive facts only. Neither a legacy snapshot nor the absence of surviving rows proves coverage. */
export function seedLegacyNativeSessionOwnership(db: Database): void {
  if (!db.inTransaction) throw new Error("Native session ownership backfill requires a transaction");
  db.exec(`INSERT INTO native_session_ownership(installation_id,session_id)
    SELECT '', session_id FROM agent_bindings
    UNION
    SELECT '', json_extract(binding_json,'$.sessionId') FROM search_native_cleanup
      WHERE json_type(binding_json,'$.sessionId')='text'`);
}

export function migrateNativeSessionOwnership(db: Database): void {
  if (!db.inTransaction) throw new Error("Native session ownership migration requires a transaction");
  const hasLedger = db.query("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='native_session_ownership'").get() !== null;
  const hasInstallation = db.query<{name:string},[]>("PRAGMA main.table_info(agent_bindings)").all()
    .some(column => column.name === "installation_id");
  if (hasLedger !== hasInstallation) throw new Error("Incomplete native session ownership schema");
  if (!hasLedger) {
    db.exec(`CREATE TABLE native_session_ownership (
        installation_id TEXT NOT NULL CHECK(installation_id='' OR ${qualifiedIdSql("installation_id")}),
        session_id TEXT NOT NULL CHECK(installation_id='' OR ${qualifiedIdSql("session_id")}),
        PRIMARY KEY(installation_id,session_id)
      );
      ALTER TABLE agent_bindings ADD COLUMN installation_id TEXT CHECK(installation_id IS NULL OR ${qualifiedIdSql("installation_id")});`);
    seedLegacyNativeSessionOwnership(db);
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS native_session_ownership_session ON native_session_ownership(session_id);
    CREATE TRIGGER IF NOT EXISTS native_session_ownership_immutable_update BEFORE UPDATE ON native_session_ownership
    BEGIN SELECT RAISE(ABORT,'native session ownership immutable'); END;
    CREATE TRIGGER IF NOT EXISTS native_session_ownership_immutable_delete BEFORE DELETE ON native_session_ownership
    BEGIN SELECT RAISE(ABORT,'native session ownership immutable'); END;
    CREATE TRIGGER IF NOT EXISTS native_session_ownership_no_replace BEFORE INSERT ON native_session_ownership
    WHEN EXISTS(SELECT 1 FROM native_session_ownership WHERE rowid=NEW.rowid OR
      (installation_id=NEW.installation_id AND session_id=NEW.session_id))
    BEGIN SELECT RAISE(ABORT,'native session ownership cannot be replaced'); END;
    CREATE TRIGGER IF NOT EXISTS agent_bindings_reserve_native_session BEFORE INSERT ON agent_bindings
    WHEN EXISTS(SELECT 1 FROM native_session_ownership WHERE session_id=NEW.session_id
      AND (installation_id='' OR NEW.installation_id IS NULL OR installation_id=NEW.installation_id))
    BEGIN SELECT RAISE(ABORT,'native session already reserved'); END;
    CREATE TRIGGER IF NOT EXISTS agent_bindings_record_native_session AFTER INSERT ON agent_bindings
    BEGIN
      INSERT INTO native_session_ownership(installation_id,session_id) VALUES(coalesce(NEW.installation_id,''),NEW.session_id);
    END;`);
}

export function isNativeSessionIdentity(value: unknown): value is string {
  return typeof value === "string" && /^[\x21-\x7e]{1,256}$/.test(value);
}

// App-owned native sessions have always used UUIDs (prefixed since native ID admission).
// Ordinary OpenCode-generated IDs are disjoint; do not interpret their embedded bits as time.
export const isLegacyManagedNativeSessionId = (value: string): boolean =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
export const isManagedNativeSessionId = (value: string): boolean =>
  value.startsWith("ses_") && isLegacyManagedNativeSessionId(value.slice(4));
const isOrdinaryNativeSessionId = (value: string): boolean => /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/.test(value);

/** A clean miss proves unmanaged only in the audited disjoint namespace, never from snapshot completeness. */
export function isProvenUnmanagedNativeSession(db: Database, installationId: string, sessionId: string): boolean {
  if (!isNativeSessionIdentity(installationId) || !isOrdinaryNativeSessionId(sessionId)) return false;
  // Conservatively deny positive facts for the same ID even when installation qualification differs.
  return db.query(`SELECT 1 FROM native_session_ownership WHERE session_id=?
    UNION ALL SELECT 1 FROM agent_bindings WHERE session_id=? LIMIT 1`).get(sessionId,sessionId) === null;
}

/** Both legacy brokers can deny a detached owner without shadowing the other's current binding. */
export function hasRetainedNativeSession(db: Database, sessionId: string): boolean {
  return db.query(`SELECT 1 FROM native_session_ownership o WHERE o.session_id=?
    AND NOT EXISTS(SELECT 1 FROM agent_bindings b WHERE b.session_id=o.session_id) LIMIT 1`).get(sessionId) !== null;
}

export type NativeSessionOwnership =
  | { readonly state: "bound"; readonly runId: string }
  | { readonly state: "retained" }
  | { readonly state: "unproven" };

/** A bound result identifies a binding, not a live grant. A miss is never proof of an unmanaged session. */
export function lookupNativeSessionOwnership(db: Database, installationId: string, sessionId: string): NativeSessionOwnership {
  if (!isNativeSessionIdentity(installationId) || !isNativeSessionIdentity(sessionId)) return {state:"unproven"};
  const row = db.query<{runId:string|null},[string,string]>(`
    SELECT b.run_id AS runId FROM native_session_ownership o
    LEFT JOIN agent_bindings b ON b.session_id=o.session_id AND b.installation_id=o.installation_id
    WHERE o.session_id=? AND o.installation_id IN ('',?)
    ORDER BY o.installation_id LIMIT 1`).get(sessionId,installationId);
  if (row === null) return {state:"unproven"};
  return row.runId === null ? {state:"retained"} : {state:"bound",runId:row.runId};
}
