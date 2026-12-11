import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { migrate, SqliteStore } from "../src/storage/sqlite";
import { immediate } from "../src/storage/transaction";
import { SqliteRunOperations } from "../src/storage/run-operations";
import { initializeSqlMediaStore, insertMediaSource, mediaDigest, mediaStoreId, mediaThought, mediaTime,
  requireMediaSchema, requireMediaWriter } from "./fixtures/media-source";
import { foreignKeyGroups } from "./fixtures/sqlite-foreign-keys";

const frozenTables = ["thoughts", "thought_titles", "thought_sources", "thought_source_seals", "import_namespaces",
  "import_documents", "import_document_seals", "import_document_parts", "import_locations", "responses", "response_thoughts",
  "response_seals", "rejected_thoughts", "runs", "run_steps", "run_context", "run_operation_receipts", "run_issued_thoughts",
  "run_replies", "agent_bindings", "execution_owners", "search_sessions", "search_turns", "search_messages", "fixture_incoming"];
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const frozenBytes = new Uint8Array(Buffer.from("efbbbf436166c3a90d0ae6bca2e5ad970d0a", "hex"));
const frozenStepColumns = "rowid,run_id,position,prompt_id,input,state,native_state,envelope_json,result_json,submit_owner";
const frozenRunColumns = "rowid,id,kind,status,session_id,prompt_id,created_at,generation,input_thought_id,weave_subject_id,weave_trigger_id,cancellation_state";
const frozenBindingColumns = "rowid,run_id,session_id,service_url,directory,model_json,permissions_json,protocol_version,execution_owner_id";

function seedFrozen(db: Database): void {
  db.exec(readFileSync(new URL("./fixtures/pre-media-schema.sql", import.meta.url), "utf8"));
  immediate(db, () => {
    db.exec(`INSERT INTO import_namespaces VALUES ('loose-fixture','loose-markdown','Fixture','2030');
      INSERT INTO thoughts(rowid,id,text,author,kind,created_at,origin,parent_id,import_document_id) VALUES
        (7,'legacy-root','original zircon','user','captured-original','2030','capture',NULL,NULL),
        (19,'legacy-import',CAST(x'436166c3a90d0ae6bca2e5ad970d0a' AS TEXT),'source','imported-original','2030','markdown-import',NULL,'legacy-document'),
        (29,'legacy-child','interpretation wording','ai','ai-interpretation','2031','weave','legacy-root',NULL);
      INSERT INTO thought_titles VALUES ('legacy-root','Original title','user'),('legacy-import',NULL,NULL),('legacy-child',NULL,NULL);
      INSERT INTO thought_sources VALUES ('legacy-child',0,'legacy-import');
      INSERT INTO thought_source_seals VALUES ('legacy-root'),('legacy-import'),('legacy-child');`);
    db.run(`INSERT INTO import_documents(sequence,id,original_bytes,sha256,byte_length,encoding,original_namespace_id,original_path,
      created_at,parser_version,segmentation_method,segmentation_reason) VALUES (13,'legacy-document',?,?,?,'utf-8','loose-fixture',
      'markdownfilenamevault.md','2030','frozen-parser','structural','ai-unconfigured')`,
    [frozenBytes, new Uint8Array(createHash("sha256").update(frozenBytes).digest()), frozenBytes.length]);
    db.exec(`INSERT INTO import_document_parts(rowid,document_id,position,kind,start_byte,end_byte,thought_id,thought_ordinal) VALUES
      (41,'legacy-document',0,'bom',0,3,NULL,NULL),(47,'legacy-document',1,'thought',3,18,'legacy-import',0);
      INSERT INTO import_document_seals VALUES ('legacy-document');
      INSERT INTO import_locations VALUES ('loose-fixture','legacy/path.md','legacy-document');
      INSERT INTO responses(rowid,id,text,role,state) VALUES (53,'legacy-reply','reply café','addendum','complete');
      INSERT INTO response_thoughts VALUES ('legacy-reply','legacy-child',0);
      INSERT INTO response_seals VALUES ('legacy-reply');
      INSERT INTO rejected_thoughts VALUES ('legacy-root');
      INSERT INTO runs(rowid,id,kind,status,session_id,prompt_id,created_at,generation,weave_subject_id,weave_trigger_id) VALUES
        (61,'legacy-weave','weave','completed','native-weave','prompt-weave','2030',3,'legacy-root','capture:legacy-root');
      INSERT INTO runs(rowid,id,kind,status,session_id,prompt_id,created_at,generation) VALUES
        (67,'legacy-search','search','completed','native-search','prompt-search','2030',2);
      INSERT INTO run_steps(rowid,run_id,position,prompt_id,input,state,native_state,envelope_json,result_json) VALUES
        (71,'legacy-weave',0,'prompt-weave','exact input café','processed','completed','{"version":1,"kind":"complete","reply":"reply"}','{"receipt":"café"}'),
        (73,'legacy-search',0,'prompt-search','retained search input','completed','completed','{"version":1,"kind":"search-reply","reply":"found","disposition":"done","sourceThoughtIds":[]}',NULL);
      INSERT INTO run_context VALUES ('legacy-weave','thought','legacy-root',1);
      INSERT INTO run_operation_receipts VALUES ('legacy-weave','prompt-weave','{"type":"interpretation"}','legacy-child','{"retained":"café"}','step');
      INSERT INTO run_issued_thoughts VALUES ('legacy-weave','prompt-weave','legacy-child',0);
      INSERT INTO run_replies VALUES ('legacy-weave',NULL,'legacy-reply');
      INSERT INTO execution_owners VALUES ('old-owner','{"path":"/owned/frozen.sqlite","dev":"1","ino":"2"}','sqlite-sidecar-v1');
      INSERT INTO agent_bindings VALUES ('legacy-weave','native-weave','https://fixture.invalid','/owned',
        '{"providerID":"fixture","id":"fixture"}','[{"action":"*","resource":"*","effect":"allow"}]',1,NULL);
      INSERT INTO search_sessions(sequence,id,create_request_key,title,created_at,last_activity_at) VALUES (79,'saved-search','create-key','Saved label','2030','2031');
      INSERT INTO search_turns VALUES ('legacy-search','saved-search',0,'turn-key','2030','standard','continue','{"text":"frozen intent"}',0,NULL);
      INSERT INTO search_messages(rowid,id,session_id,run_id,position,role,text,created_at,disposition,evidence_json) VALUES
        (83,'saved-user','saved-search','legacy-search',0,'user','exact saved conversation','2030',NULL,'[]');
      INSERT INTO fixture_incoming VALUES ('private-reference','legacy-import',x'00ffefbbbf0d0a');`);
  });
}

function preserved(db: Database, excludeNewMedia = false) {
  const bindingColumns = db.query<{name:string},[]>("PRAGMA table_info(agent_bindings)").all();
  if (bindingColumns.some(column => column.name === "installation_id")) {
    expect(db.query("SELECT run_id,installation_id FROM agent_bindings ORDER BY rowid").all())
      .toEqual([{run_id:"legacy-weave",installation_id:null}]);
  }
  return frozenTables.map(table => {
    const where = !excludeNewMedia ? "" : table === "thoughts" ? " WHERE id!='media-root'" :
      ["thought_titles", "thought_source_seals"].includes(table) ? " WHERE thought_id!='media-root'" : "";
    // Explicitly retain every predecessor run, step and binding column.
    const columns = table === "run_steps" ? frozenStepColumns : table === "runs" ? frozenRunColumns :
      table === "agent_bindings" ? frozenBindingColumns : "rowid,*";
    return { table, rows: db.query(`SELECT ${columns} FROM ${quote(table)}${where} ORDER BY rowid`).all(),
      fks: foreignKeyGroups(db,table) };
  });
}

function preservedArtifacts(db: Database) {
  return db.query("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE type IN ('index','trigger') AND sql IS NOT NULL ORDER BY type,name").all();
}

function fileFixture(action: (db: Database, path: string) => void): void {
  const dir = mkdtempSync(join("/tmp/opencode", "media-migration-")), path = join(dir, "owned.sqlite"), db = new Database(path);
  try { action(db, path); } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
}

describe("media source migration and immutable metadata", () => {
  test("local-stop migration adds no historical disposition and preserves the populated frozen predecessor across reopen", () => fileFixture((db,path) => {
    seedFrozen(db);
    const before=preserved(db);
    migrate(db);
    expect(preserved(db)).toEqual(before);
    expect(db.query("SELECT name FROM sqlite_schema WHERE type='table' AND name='local_work_stops'").get())
      .toEqual({name:"local_work_stops"});
    expect(db.query("SELECT * FROM local_work_stops").all()).toEqual([]);
    const reopened=new Database(path);
    try {
      migrate(reopened);
      expect(preserved(reopened)).toEqual(before);
      expect(reopened.query("SELECT * FROM local_work_stops").all()).toEqual([]);
      expect(reopened.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally { reopened.close(); }
  }));

  test("failure after actual local-stop DDL rolls back the complete populated predecessor before clean retry", () => fileFixture(db => {
    seedFrozen(db);
    const schema=() => db.query("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name").all();
    const beforeRows=preserved(db), beforeSchema=schema();
    let injected=false;
    const failing=new Proxy(db,{get(target,key) {
      if (key === "exec") return (sql:string) => {
        const result=target.exec(sql);
        if (/CREATE TABLE\s+(?:IF NOT EXISTS\s+)?local_work_stops\b/i.test(sql)) {
          injected=true; throw new Error("owned local-stop DDL fault");
        }
        return result;
      };
      const member=Reflect.get(target,key,target);
      return typeof member === "function" ? member.bind(target) : member;
    }});
    expect(() => migrate(failing)).toThrow("owned local-stop DDL fault");
    expect(injected).toBe(true);
    expect(db.inTransaction).toBe(false);
    expect(schema()).toEqual(beforeSchema);
    expect(preserved(db)).toEqual(beforeRows);
    migrate(db);
    expect(preserved(db)).toEqual(beforeRows);
    expect(db.query("SELECT * FROM local_work_stops").all()).toEqual([]);
  }));

  test("daily metadata DDL failure rolls back the populated frozen predecessor and additive retry preserves it", () => fileFixture((db,path) => {
    seedFrozen(db);
    const schema = () => db.query("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name").all();
    const beforeSchema = schema(), beforeRows = preserved(db);
    let injected = false;
    const failing = new Proxy(db,{get(target,key) {
      if (key === "exec") return (sql: string) => {
        const result = target.exec(sql);
        if (sql.startsWith("CREATE TABLE IF NOT EXISTS daily_review_batches")) { injected = true; throw new Error("owned daily DDL fault"); }
        return result;
      };
      const member = Reflect.get(target,key,target);
      return typeof member === "function" ? member.bind(target) : member;
    }});
    expect(() => migrate(failing)).toThrow("owned daily DDL fault");
    expect(injected).toBe(true); expect(db.inTransaction).toBe(false);
    expect(schema()).toEqual(beforeSchema); expect(preserved(db)).toEqual(beforeRows);
    migrate(db); expect(preserved(db)).toEqual(beforeRows);
    const reopened = new Database(path);
    try {
      migrate(reopened); expect(preserved(reopened)).toEqual(beforeRows);
      expect(reopened.query("SELECT * FROM daily_review_batches").all()).toEqual([]);
      expect(reopened.query("SELECT * FROM daily_review_items").all()).toEqual([]);
      expect(reopened.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally { reopened.close(); }
  }));
  test("screening migration failure rolls back the populated frozen predecessor before additive retry", () => fileFixture((db,path) => {
    seedFrozen(db);
    const schema = () => db.query("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name").all();
    const beforeSchema = schema(), beforeRows = preserved(db);
    let injected = false;
    const failing = new Proxy(db,{get(target,key) {
      if (key === "exec") return (sql: string) => {
        const result = target.exec(sql);
        if (sql.startsWith("CREATE TABLE IF NOT EXISTS run_screening_passes")) { injected = true; throw new Error("owned screening DDL fault"); }
        return result;
      };
      const member = Reflect.get(target,key,target);
      return typeof member === "function" ? member.bind(target) : member;
    }});
    expect(() => migrate(failing)).toThrow("owned screening DDL fault");
    expect(injected).toBe(true); expect(db.inTransaction).toBe(false);
    expect(schema()).toEqual(beforeSchema); expect(preserved(db)).toEqual(beforeRows);
    migrate(db); expect(preserved(db)).toEqual(beforeRows);
    const reopened = new Database(path);
    try {
      migrate(reopened); expect(preserved(reopened)).toEqual(beforeRows);
      expect(reopened.query("SELECT * FROM run_screening_passes").all()).toEqual([]);
      expect(reopened.query("SELECT * FROM run_screening_pairs").all()).toEqual([]);
      expect(reopened.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally { reopened.close(); }
  }));
  test("legacy runs acquire a null retirement marker without changing historical facts", () => fileFixture((db, path) => {
    seedFrozen(db);
    const before = db.query("SELECT id,status,generation FROM runs ORDER BY id").all();
    migrate(db);
    expect(db.query("SELECT * FROM run_screening_passes").all()).toEqual([]);
    expect(db.query("SELECT * FROM run_screening_pairs").all()).toEqual([]);
    expect(db.query("SELECT id,status,generation FROM runs ORDER BY id").all()).toEqual(before);
    expect(db.query("SELECT id,weave_retired_at FROM runs ORDER BY id").all()).toEqual([
      { id: "legacy-search", weave_retired_at: null }, { id: "legacy-weave", weave_retired_at: null },
    ]);
    const reopened = new Database(path);
    try { migrate(reopened); expect(reopened.query("SELECT id,weave_retired_at FROM runs ORDER BY id").all()).toEqual([
      { id: "legacy-search", weave_retired_at: null }, { id: "legacy-weave", weave_retired_at: null },
    ]);
      reopened.exec("INSERT INTO runs(id,kind,status,session_id,prompt_id,created_at,generation) VALUES ('new-weave','weave','queued','new-session','new-prompt','2032',0)");
      expect(reopened.query("SELECT weave_retired_at FROM runs WHERE id='new-weave'").get()).toEqual({weave_retired_at:null});
      migrate(reopened);
      expect(reopened.query("SELECT id,weave_retired_at FROM runs ORDER BY id").all()).toEqual([
        { id: "legacy-search", weave_retired_at: null }, { id: "legacy-weave", weave_retired_at: null }, { id: "new-weave", weave_retired_at: null },
      ]);
    } finally { reopened.close(); }
  }));
  test("media file-run schema upgrade preserves core records, fences active work and rolls back an interrupted cleanup", () => fileFixture((db,path) => {
    seedFrozen(db); migrate(db); initializeSqlMediaStore(db); insertMediaSource(db);
    let sequence = 0;
    const run = new SqliteRunOperations(db,{id:() => `schema-${++sequence}`,now:() => mediaTime})
      .admitWeave("user",{subjectId:mediaThought.id,triggerId:`media-import:${mediaThought.mediaSource.id}`});
    db.run("UPDATE run_steps SET input=CAST(? AS TEXT),state='submitting' WHERE run_id=?",[new TextEncoder().encode("\uFEFFexact retained input café\r\n"),run.id]);
    db.run("UPDATE runs SET status='submitting' WHERE id=?",[run.id]);
    const core = (connection: Database) => [...frozenTables,"media_store","media_sources"].map(table => ({table,
      rows:connection.query(`SELECT ${table === "run_steps" ? frozenStepColumns : "rowid,*"} FROM ${quote(table)}${table === "runs" ? " WHERE id!=?" : ""} ORDER BY rowid`)
        .all(...(table === "runs" ? [run.id] : [])),fks:foreignKeyGroups(connection,table)}));
    const before = core(db);
    db.exec(`ALTER TABLE run_steps ADD COLUMN media_submit_owner_id TEXT REFERENCES execution_owners(id);
      ALTER TABLE run_steps ADD COLUMN media_submit_generation INTEGER;
      CREATE TABLE media_weave_attempts(source_id TEXT REFERENCES media_sources(id),run_id TEXT REFERENCES runs(id));
      CREATE TABLE run_media_parts(prompt_id TEXT REFERENCES run_steps(prompt_id),observed INTEGER NOT NULL DEFAULT 0);`);
    db.run("INSERT INTO media_weave_attempts VALUES (?,?)",[mediaThought.mediaSource.id,run.id]);
    db.run("INSERT INTO run_media_parts(prompt_id) VALUES (?)",[run.promptId]);
    db.run("UPDATE run_steps SET media_submit_owner_id='old-owner',media_submit_generation=0 WHERE run_id=?",[run.id]);
    db.exec(`CREATE TRIGGER media_attempt_sealed_run BEFORE UPDATE ON runs BEGIN SELECT RAISE(ABORT,'sealed source run'); END;
      CREATE TRIGGER media_submission_once BEFORE UPDATE ON run_steps BEGIN SELECT RAISE(ABORT,'sealed source step'); END;`);
    const schema = () => db.query("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type,name").all();
    const data = () => [...frozenTables,"media_store","media_sources","media_weave_attempts","run_media_parts"]
      .map(table => ({table,rows:db.query(`SELECT rowid,* FROM ${quote(table)} ORDER BY rowid`).all()}));
    const oldSchema = schema(), oldData = data();
    let injected = false;
    const failing = new Proxy(db,{get(target,key) {
      if (key === "exec") return (sql: string) => {
        const result = target.exec(sql);
        if (sql === "DROP TABLE run_media_parts") { injected = true; throw new Error("schema cleanup fault after real DDL"); }
        return result;
      };
      const member = Reflect.get(target,key,target);
      return typeof member === "function" ? member.bind(target) : member;
    }});
    expect(() => migrate(failing)).toThrow("schema cleanup fault after real DDL");
    expect(injected).toBe(true); expect(db.inTransaction).toBe(false);
    expect(schema()).toEqual(oldSchema); expect(data()).toEqual(oldData);
    migrate(db);
    expect(core(db)).toEqual(before);
    const fenced = db.query("SELECT status,generation,cancellation_state FROM runs WHERE id=?").get(run.id);
    expect(fenced).toEqual({status:"interrupted",generation:1,cancellation_state:"pending"});
    expect(db.query("SELECT name FROM sqlite_schema WHERE name IN ('media_weave_attempts','run_media_parts','media_attempt_sealed_run','media_submission_once')").all()).toEqual([]);
    const columns = db.query<{name:string},[]>("PRAGMA table_info(run_steps)").all().map(column => column.name);
    expect(columns).not.toContain("media_submit_owner_id"); expect(columns).not.toContain("media_submit_generation");
    const reopened = new Database(path);
    try {
      migrate(reopened); migrate(reopened);
      expect(core(reopened)).toEqual(before);
      expect(reopened.query("SELECT status,generation,cancellation_state FROM runs WHERE id=?").get(run.id)).toEqual(fenced);
      expect(reopened.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally { reopened.close(); }
  }));

  test("core migration creates empty media identity/source tables and accepts null text only for an associated media root", () => {
    const db = new Database(":memory:");
    try {
      migrate(db); requireMediaSchema(db);
      expect(db.query("SELECT * FROM media_store").all()).toEqual([]);
      const columns = db.query<{ name: string }, []>("PRAGMA table_info(media_sources)").all().map(column => column.name);
      for (const name of ["original_bytes", "bytes", "extracted_text"]) expect(columns).not.toContain(name);
      initializeSqlMediaStore(db); insertMediaSource(db);
      expect(new SqliteStore(db).getThought(mediaThought.id)).toEqual(mediaThought);
      expect(db.query("SELECT text,author,kind,import_document_id FROM thoughts WHERE id=?").get(mediaThought.id))
        .toEqual({ text: null, author: "source", kind: "media-original", import_document_id: null });
      expect(() => db.exec(`INSERT INTO thoughts(id,text,author,kind,created_at,origin) VALUES ('bad-text',NULL,'user','captured-original','2030','capture')`)).toThrow();
      expect(() => db.exec(`INSERT INTO thoughts(id,text,author,kind,created_at,origin) VALUES ('unassociated',NULL,'source','media-original','2030','media-import')`)).toThrow();
      expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally { db.close(); }
  });

  test("a populated frozen cyclic predecessor preserves bytes, rowids, incoming FKs and sealed associations through repeated reopen", () => fileFixture((db, path) => {
    seedFrozen(db); const before = preserved(db), artifacts = preservedArtifacts(db);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    migrate(db); requireMediaSchema(db);
    expect(preserved(db)).toEqual(before);
    expect(preservedArtifacts(db)).toEqual(expect.arrayContaining(artifacts));
    expect(db.query("SELECT original_bytes FROM import_documents WHERE id='legacy-document'").get()).toEqual({ original_bytes: frozenBytes });
    expect(db.query("SELECT * FROM media_store").all()).toEqual([]);
    initializeSqlMediaStore(db); insertMediaSource(db);
    const reopened = new Database(path);
    try {
      migrate(reopened); migrate(reopened);
      expect(preserved(reopened, true)).toEqual(before);
      expect(preservedArtifacts(reopened)).toEqual(expect.arrayContaining(artifacts));
      expect(new SqliteStore(reopened).getThought(mediaThought.id)).toEqual(mediaThought);
      expect(reopened.query("SELECT * FROM media_store").all()).toEqual([{ singleton: 1, store_id: mediaStoreId }]);
      expect(reopened.query("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(() => reopened.exec("UPDATE thoughts SET text='changed' WHERE id='legacy-root'")).toThrow(/immutable/);
      expect(() => reopened.exec("INSERT INTO thought_sources VALUES ('legacy-child',1,'legacy-root')")).toThrow();
      expect(() => reopened.exec("INSERT INTO import_document_parts VALUES ('legacy-document',2,'separator',18,19,NULL,NULL)")).toThrow();
    } finally { reopened.close(); }
  }));

  test("additive restore fences preserve the populated predecessor and remain immutable across migration", () => fileFixture((db, path) => {
    seedFrozen(db);
    const before = preserved(db);
    migrate(db);
    expect(preserved(db)).toEqual(before);
    expect(db.query("SELECT * FROM restore_fences").all()).toEqual([]);
    const columns = db.query<{ name: string; type: string; notnull: number; pk: number }, []>("PRAGMA table_info(restore_fences)").all();
    expect(columns.map(({ name, type, notnull }) => ({ name, type, notnull })).sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: "entity_id", type: "TEXT", notnull: 1 },
      { name: "entity_kind", type: "TEXT", notnull: 1 },
      { name: "original_state_json", type: "TEXT", notnull: 1 },
      { name: "restored_at", type: "TEXT", notnull: 1 },
      { name: "snapshot_sha256", type: "TEXT", notnull: 1 },
    ]);
    expect(columns.filter(column => column.pk > 0).sort((a, b) => a.pk - b.pk).map(column => column.name)).toEqual(["entity_kind", "entity_id"]);
    expect(db.query("PRAGMA foreign_key_list(restore_fences)").all()).toEqual([]);
    const digest = "a".repeat(64);
    const insert = "INSERT INTO restore_fences(entity_kind,entity_id,snapshot_sha256,restored_at,original_state_json) VALUES (?,?,?,?,?)";
    for (const kind of ["run", "import-batch", "import-file", "composer"]) db.run(insert, [kind, "fixture", digest, "2030", "{}"]);
    expect(() => db.run(insert, ["unknown", "other", digest, "2030", "{}"])).toThrow();
    expect(() => db.run(insert, ["run", "other", null, "2030", "{}"])).toThrow();
    expect(() => db.run("UPDATE restore_fences SET original_state_json='changed' WHERE entity_kind='run'")).toThrow();
    expect(() => db.run("DELETE FROM restore_fences WHERE entity_kind='run'")).toThrow();
    expect(() => db.run("INSERT OR REPLACE INTO restore_fences VALUES ('run','fixture',?,'2031','{}')", [digest])).toThrow();
    const fences = db.query("SELECT * FROM restore_fences ORDER BY entity_kind,entity_id").all();
    const reopened = new Database(path);
    try {
      migrate(reopened); migrate(reopened);
      expect(reopened.query("SELECT * FROM restore_fences ORDER BY entity_kind,entity_id").all()).toEqual(fences);
      expect(preserved(reopened)).toEqual(before);
      expect(reopened.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally { reopened.close(); }
  }));

  test("a failure after real restore-fence DDL rolls back migration and preserves the frozen predecessor", () => fileFixture(db => {
    seedFrozen(db);
    const before = preserved(db);
    const schema = () => db.query("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type,name").all();
    const beforeSchema = schema();
    let injected = false;
    const failing = new Proxy(db, { get(target, key) {
      if (key === "exec") return (sql: string) => {
        const result = target.exec(sql);
        if (sql.includes("CREATE TABLE IF NOT EXISTS restore_fences")) {
          expect(target.query("SELECT name FROM sqlite_schema WHERE type='table' AND name='restore_fences'").get()).toEqual({ name: "restore_fences" });
          injected = true;
          throw new Error("injected after restore fence DDL");
        }
        return result;
      };
      const member = Reflect.get(target, key, target);
      return typeof member === "function" ? member.bind(target) : member;
    } });
    expect(() => migrate(failing)).toThrow("injected after restore fence DDL");
    expect(injected).toBe(true);
    expect(db.inTransaction).toBe(false);
    expect(schema()).toEqual(beforeSchema);
    expect(preserved(db)).toEqual(before);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    migrate(db);
    expect(preserved(db)).toEqual(before);
    expect(db.query("SELECT * FROM restore_fences").all()).toEqual([]);
  }));

  test("mixed-case cascading incoming FK preserves its populated row across media migration and reopen", () => fileFixture((db, path) => {
    seedFrozen(db);
    db.exec(`CREATE TABLE fixture_cascading_incoming (
      id TEXT PRIMARY KEY NOT NULL,thought_id TEXT NOT NULL REFERENCES Thoughts(id) ON DELETE CASCADE,payload BLOB NOT NULL
    );
    CREATE INDEX fixture_cascading_incoming_thought ON fixture_cascading_incoming(thought_id);
    INSERT INTO fixture_cascading_incoming(rowid,id,thought_id,payload)
      VALUES (101,'mixed-case-reference','legacy-import',x'00ffefbbbf0d0a');`);
    const rows = (connection: Database) => connection.query("SELECT rowid,* FROM fixture_cascading_incoming ORDER BY rowid").all();
    const schema = (connection: Database) => connection.query(`SELECT type,name,tbl_name,sql FROM sqlite_schema
      WHERE tbl_name='fixture_cascading_incoming' ORDER BY type,name`).all();
    const expectedRows = [{ rowid: 101, id: "mixed-case-reference", thought_id: "legacy-import",
      payload: new Uint8Array([0,255,239,187,191,13,10]) }];
    const beforeSchema = schema(db), beforeFks = db.query("PRAGMA foreign_key_list(fixture_cascading_incoming)").all();
    expect(db.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    expect(beforeFks).toEqual([expect.objectContaining({ table: "Thoughts", from: "thought_id", to: "id", on_delete: "CASCADE" })]);
    expect(rows(db)).toEqual(expectedRows);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(() => db.exec(`INSERT INTO fixture_cascading_incoming(id,thought_id,payload)
      VALUES ('invalid-reference','missing-thought',x'00')`)).toThrow();

    migrate(db); requireMediaSchema(db);
    expect(db.inTransaction).toBe(false);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("SELECT id FROM thoughts WHERE id='legacy-import'").get()).toEqual({ id: "legacy-import" });
    // A clean FK check cannot detect rows silently removed by DROP TABLE's cascading delete.
    expect(rows(db)).toEqual(expectedRows);
    expect(schema(db)).toEqual(beforeSchema);
    expect(db.query("PRAGMA foreign_key_list(fixture_cascading_incoming)").all()).toEqual(beforeFks);
    const reopened = new Database(path);
    try {
      migrate(reopened);
      expect(rows(reopened)).toEqual(expectedRows);
      expect(schema(reopened)).toEqual(beforeSchema);
      expect(reopened.query("PRAGMA foreign_key_list(fixture_cascading_incoming)").all()).toEqual(beforeFks);
      expect(reopened.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally { reopened.close(); }
  }));

  test("failure after real destructive closure DDL rolls back the complete frozen schema/data and permits a clean retry", () => fileFixture(db => {
    seedFrozen(db); const before = preserved(db), artifacts = preservedArtifacts(db);
    // Rollback still compares every column and raw FK ordinal, not the successful-upgrade projection.
    const completeData = () => frozenTables.map(table => ({table,
      rows:db.query(`SELECT rowid,* FROM ${quote(table)} ORDER BY rowid`).all(),
      fks:db.query(`PRAGMA foreign_key_list(${quote(table)})`).all()}));
    const beforeRollback = completeData();
    const schema = () => db.query("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type,name").all();
    const oldSchema = schema(); let injected = false;
    const failingDb = new Proxy(db, { get(target, key) {
      if (key === "exec") return (sql: string) => {
        const result = target.exec(sql);
        // Execute real DDL first. Do not depend on the migrator's temporary-table names.
        const unquoted = sql.replace(/["`\[\]]/g, "");
        if (frozenTables.some(table => new RegExp(`\\b(?:DROP\\s+TABLE(?:\\s+IF\\s+EXISTS)?|ALTER\\s+TABLE)\\s+${table}\\b`, "i").test(unquoted))) {
          injected = true; throw new Error("injected after destructive media closure DDL");
        }
        return result;
      };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    expect(() => migrate(failingDb)).toThrow("injected after destructive media closure DDL");
    expect(injected).toBe(true);
    expect(db.inTransaction).toBe(false);
    expect(schema()).toEqual(oldSchema); expect(completeData()).toEqual(beforeRollback);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    migrate(db); requireMediaSchema(db); expect(preserved(db)).toEqual(before);
    expect(preservedArtifacts(db)).toEqual(expect.arrayContaining(artifacts));
  }));

  test("the dedicated writer requires explicit store initialization and commits source/root/title/seal atomically", () => {
    const db = new Database(":memory:");
    try {
      migrate(db); requireMediaSchema(db); const store = new SqliteStore(db); requireMediaWriter(store);
      const input = { thought: mediaThought, requestKey: "writer-key", sha256: new Uint8Array(mediaDigest) };
      expect(store.mediaStoreId()).toBeNull();
      expect(() => store.saveMediaSource(input)).toThrow();
      expect(db.query("SELECT * FROM media_sources").all()).toEqual([]);
      expect(() => store.initializeMediaStore("")).toThrow();
      expect(store.initializeMediaStore(mediaStoreId)).toBe(mediaStoreId);
      expect(store.initializeMediaStore(mediaStoreId)).toBe(mediaStoreId);
      expect(() => store.initializeMediaStore("00000000-0000-4000-8000-000000000099")).toThrow();
      expect(store.mediaStoreId()).toBe(mediaStoreId);
      expect(() => store.saveMediaSource({ ...input, sha256: new Uint8Array(31) })).toThrow();
      expect(db.query("SELECT * FROM media_sources").all()).toEqual([]);
      db.exec(`CREATE TRIGGER media_test_title_failure BEFORE INSERT ON thought_titles
        WHEN NEW.thought_id='media-root' BEGIN SELECT RAISE(ABORT,'injected title failure'); END;`);
      expect(() => store.saveMediaSource(input)).toThrow("injected title failure");
      for (const table of ["media_sources", "thoughts", "thought_titles", "thought_source_seals"]) expect(db.query(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
      expect(db.inTransaction).toBe(false); db.exec("DROP TRIGGER media_test_title_failure");
      store.saveMediaSource(input); input.sha256.fill(0);
      expect(store.getThought(mediaThought.id)).toEqual(mediaThought);
      expect(db.query("SELECT sha256,request_key FROM media_sources").get()).toEqual({ sha256: mediaDigest, request_key: "writer-key" });
      expect(db.query("SELECT * FROM thought_source_seals").all()).toEqual([{ thought_id: mediaThought.id }]);
      expect(db.query("SELECT * FROM thought_sources").all()).toEqual([]);
      expect(db.query("SELECT * FROM runs").all()).toEqual([]); // Attempt admission belongs to dkx.4.
      const second = { ...mediaThought, id: "media-root-two", mediaSource: { ...mediaThought.mediaSource,
        id: "00000000-0000-4000-8000-000000000003" } };
      store.saveMediaSource({ thought: second, requestKey: "another-import", sha256: mediaDigest });
      expect(store.getThought(second.id)).toEqual(second);
      expect(db.query("SELECT count(*) AS n FROM media_sources WHERE sha256=?").get(mediaDigest)).toEqual({ n: 2 });
    } finally { db.close(); }
  });

  test("source association, clarification, original identity and store identity cannot mutate or be replaced", () => {
    const db = new Database(":memory:");
    try {
      migrate(db); initializeSqlMediaStore(db); insertMediaSource(db);
      const before = db.query("SELECT * FROM media_sources").all();
      for (const sql of [
        "UPDATE media_sources SET clarification='rewritten'", "UPDATE media_sources SET source_thought_id='elsewhere'",
        "UPDATE media_sources SET display_name='renamed.png'", "UPDATE media_sources SET sha256=zeroblob(32)",
        "DELETE FROM media_sources", "INSERT OR REPLACE INTO media_sources SELECT * FROM media_sources",
        "UPDATE media_store SET store_id='replacement'", "DELETE FROM media_store",
        "INSERT OR REPLACE INTO media_store VALUES (1,'replacement')", "INSERT INTO media_store VALUES (2,'another')",
        "UPDATE thoughts SET text='invented user text' WHERE kind='media-original'", "DELETE FROM thoughts WHERE kind='media-original'",
      ]) expect(() => db.exec(sql)).toThrow();
      expect(db.query("SELECT * FROM media_sources").all()).toEqual(before);
      expect(() => immediate(db, () => db.run(`INSERT INTO media_sources(id,source_thought_id,request_key,display_name,mime_type,byte_length,sha256,clarification,created_at)
        VALUES ('00000000-0000-4000-8000-000000000003','missing','orphan','x.png','image/png',1,?,NULL,?)`, [mediaDigest, mediaTime]))).toThrow();
      expect(db.inTransaction).toBe(false);
      expect(db.query("SELECT * FROM media_sources").all()).toEqual(before);
      expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally { db.close(); }
  });

  test("ordinary thought saves cannot create media roots or infer source authorship as a title author", () => {
    const db = new Database(":memory:");
    try {
      migrate(db); const store = new SqliteStore(db);
      expect(() => store.saveThought(mediaThought)).toThrow();
      expect(db.query("SELECT count(*) AS n FROM thoughts").get()).toEqual({ n: 0 });
      expect(db.query("SELECT count(*) AS n FROM thought_titles").get()).toEqual({ n: 0 });
    } finally { db.close(); }
  });

  test("source metadata cannot attach to an existing thought and rejects invalid MIME/length before canonical admission", () => {
    const db = new Database(":memory:");
    try {
      migrate(db); initializeSqlMediaStore(db);
      new SqliteStore(db).saveThought({ id: "already-there", text: "Actual user wording", title: null, author: "user",
        kind: "captured-original", createdAt: mediaTime, origin: "fixture", parentId: null, sourceIds: [] });
      expect(() => db.run(`INSERT INTO media_sources(id,source_thought_id,request_key,display_name,mime_type,byte_length,sha256,clarification,created_at)
        VALUES (?,'already-there','late','late.png','image/png',1,?,NULL,?)`, [mediaThought.mediaSource.id, mediaDigest, mediaTime])).toThrow();
      for (const change of [{ mimeType: "audio/wav" }, { byteLength: 0 }, { byteLength: 1.5 }]) {
        expect(() => insertMediaSource(db, { ...mediaThought, mediaSource: { ...mediaThought.mediaSource, ...change } })).toThrow();
        expect(db.inTransaction).toBe(false);
        expect(db.query("SELECT * FROM media_sources").all()).toEqual([]);
        expect(db.query("SELECT id FROM thoughts ORDER BY id").all()).toEqual([{ id: "already-there" }]);
      }
    } finally { db.close(); }
  });

  test("source-first SQL cannot commit invented media text, mismatched attribution/time or supporting sources before sealing", () => {
    const db = new Database(":memory:");
    try {
      migrate(db); initializeSqlMediaStore(db);
      new SqliteStore(db).saveThought({ id: "support", text: "Independent source", title: null, author: "user", kind: "captured-original",
        createdAt: mediaTime, origin: "fixture", parentId: null, sourceIds: [] });
      for (const violation of ["text", "author", "time", "supporting-source"] as const) {
        expect(() => immediate(db, () => {
          db.run(`INSERT INTO media_sources(id,source_thought_id,request_key,display_name,mime_type,byte_length,sha256,clarification,created_at)
            VALUES (?,'media-root','guard-key','guard.png','image/png',1,?,NULL,?)`, [mediaThought.mediaSource.id, mediaDigest, mediaTime]);
          db.run(`INSERT INTO thoughts(id,text,author,kind,created_at,origin,parent_id)
            VALUES ('media-root',?,?,'media-original',?,'media-import',NULL)`,
          [violation === "text" ? "invented" : null, violation === "author" ? "user" : "source", violation === "time" ? "2031" : mediaTime]);
          db.run("INSERT INTO thought_titles(thought_id,title,title_author) VALUES ('media-root',NULL,NULL)");
          if (violation === "supporting-source") db.exec("INSERT INTO thought_sources VALUES ('media-root',0,'support')");
          db.exec("INSERT INTO thought_source_seals VALUES ('media-root')");
        })).toThrow();
        expect(db.inTransaction).toBe(false);
        expect(db.query("SELECT * FROM media_sources").all()).toEqual([]);
        expect(db.query("SELECT id FROM thoughts ORDER BY id").all()).toEqual([{ id: "support" }]);
      }
    } finally { db.close(); }
  });
});
