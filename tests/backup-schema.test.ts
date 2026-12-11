import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { BackupSchemaError, shapesForSchema, validateSourceSchema } from "../src/backup/schema";
import { migrate } from "../src/storage/sqlite";

const included = [
  "thoughts", "thought_titles", "thought_sources", "thought_source_seals", "connections", "connection_sources",
  "responses", "response_thoughts", "response_seals", "rejected_thoughts", "rejected_connections",
  "runs", "run_steps", "agent_bindings", "run_context", "run_operation_receipts", "run_issued_thoughts", "run_replies", "execution_owners",
  "export_intents", "export_reports", "import_namespaces", "import_documents", "import_locations", "import_document_parts", "import_document_seals",
  "markdown_imports", "markdown_import_files", "markdown_import_payloads", "media_store", "media_sources",
  "search_sessions", "search_turns", "search_messages", "search_discoveries", "search_content_dependencies", "search_composer_contexts",
  "search_composer_dependencies", "search_revisions", "search_native_cleanup", "restore_fences", "agent_instructions", "run_screening_passes", "run_screening_pairs", "daily_review_batches", "daily_review_items", "local_work_stops",
  "evolve_sessions", "evolve_turns", "evolve_saves", "evolve_turn_history",
  "export_tool_receipts", "export_tool_requests", "export_tool_runs",
  "native_workflow_tool_receipts", "native_workflow_tool_requests", "native_workflow_tool_runs", "search_discovery_native_origins",
  "native_session_ownership", "native_session_actions", "search_discovery_session_origins",
].sort();
const rowidTables = ["runs", "run_operation_receipts", "response_thoughts", "run_context", "markdown_import_files", "import_namespaces", "search_native_cleanup", "evolve_turns"].sort();

function fixture(action: (db: Database) => void): void {
  const db = new Database(":memory:");
  try { migrate(db); action(db); } finally { db.close(); }
}

test("compiled inventory matches the fresh migrated schema, including closed columns and preserved rowids", () => fixture(db => {
  const inventory = validateSourceSchema(db);
  expect(inventory.map(table => table.name).sort()).toEqual(included);
  expect(inventory.find(table => table.name === "agent_instructions")?.columns).toEqual(["evolve","export","revision","search","singleton","weaver"]);
  expect(inventory.find(table => table.name === "run_steps")?.columns).toContain("guidance");
  expect(inventory.filter(table => table.preserveRowid).map(table => table.name).sort()).toEqual(rowidTables);
  expect(inventory.filter(table => table.name.startsWith("evolve_"))).toEqual([
    { name: "evolve_saves", columns: ["passage_start","position","prompt_id","request_key","selected_by","selection_index","source","source_turn_id","speaker","thought_id","turn_id"], primaryKey: ["thought_id"], preserveRowid: false },
    { name: "evolve_sessions", columns: ["anchor_id","continuation_id","created_at","id"], primaryKey: ["id"], preserveRowid: false },
    { name: "evolve_turn_history", columns: ["prior_turn_id","turn_id"], primaryKey: ["turn_id","prior_turn_id"], preserveRowid: false },
    { name: "evolve_turns", columns: ["admitted_at","id","open_slot","parent_id","reply","request_key","run_id","session_id","status","text"], primaryKey: ["id"], preserveRowid: true },
  ]);
  for (const table of inventory) {
    const quoted = table.name.replaceAll('"', '""');
    const actual = db.query<{ name: string; pk: number }, []>(`PRAGMA table_info("${quoted}")`).all();
    expect([...table.columns].sort()).toEqual(actual.map(column => column.name).sort());
    expect([...table.primaryKey]).toEqual(actual.filter(column => column.pk > 0).sort((a, b) => a.pk - b.pk).map(column => column.name));
  }
  const actualNames = db.query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name);
  for (const excluded of ["thought_search_fts", "thought_search_fts_data", "response_search_fts", "response_search_fts_data", "search_revision", "sqlite_sequence"]) {
    expect(actualNames).toContain(excluded);
    expect(inventory.some(table => table.name === excluded)).toBe(false);
  }
}));

test("logical-10 retains its historical admission-only Evolve inventory", () => {
  const evolve = shapesForSchema("thoughtloom-logical-10").filter(table => table.name.startsWith("evolve_"));
  expect(evolve).toEqual([
    { name: "evolve_sessions", columns: ["anchor_id","continuation_id","created_at","id"], primaryKey: ["id"], preserveRowid: false },
    { name: "evolve_turns", columns: ["admitted_at","id","open_slot","parent_id","request_key","session_id","status","text"], primaryKey: ["id"], preserveRowid: true },
  ]);
});

test("logical-11 remains frozen and logical-12 adds exactly the Export tool inventory", () => {
  const logical11 = shapesForSchema("thoughtloom-logical-11");
  const logical12 = shapesForSchema("thoughtloom-logical-12");
  const exportNames = ["export_tool_receipts", "export_tool_requests", "export_tool_runs"];
  const nativeNames = ["native_workflow_tool_receipts", "native_workflow_tool_requests", "native_workflow_tool_runs", "search_discovery_native_origins"];
  const sessionNames = ["native_session_ownership","native_session_actions","search_discovery_session_origins"];
  expect(logical11.map(table => table.name)).toEqual(included.filter(name => !exportNames.includes(name) && !nativeNames.includes(name) && !sessionNames.includes(name)));
  expect(logical12.filter(table => !exportNames.includes(table.name))).toEqual([...logical11]);
  expect(logical12.filter(table => exportNames.includes(table.name))).toEqual([
    { name: "export_tool_receipts", columns: ["arguments_json","arguments_sha256","content","content_sha256","disposition","message_id","report_json","request_id","run_id","thought_id","tool","tool_call_id"], primaryKey: ["run_id","message_id","tool_call_id"], preserveRowid: false },
    { name: "export_tool_requests", columns: ["request_id","results_json","run_id","tools_enabled"], primaryKey: ["run_id","request_id"], preserveRowid: false },
    { name: "export_tool_runs", columns: ["agent","protected","run_id","version"], primaryKey: ["run_id"], preserveRowid: false },
  ]);
  const logical13 = shapesForSchema("thoughtloom-logical-13");
  expect(logical13.filter(table => !nativeNames.includes(table.name))).toEqual([...logical12]);
  expect(logical13.filter(table => nativeNames.includes(table.name))).toEqual([
    { name: "native_workflow_tool_receipts", columns: ["arguments_json","arguments_sha256","content","content_sha256","disposition","evidence_json","message_id","operation_id","ordinal","publication_json","request_id","run_id","tool","tool_call_id"], primaryKey: ["run_id","message_id","tool_call_id"], preserveRowid: false },
    { name: "native_workflow_tool_requests", columns: ["request_id","results_json","run_id","tools_enabled"], primaryKey: ["run_id","request_id"], preserveRowid: false },
    { name: "native_workflow_tool_runs", columns: ["agent","initial_thought_ids_json","operator_tools","permissions_json","protected","run_id","tools_json","version"], primaryKey: ["run_id"], preserveRowid: false },
    { name: "search_discovery_native_origins", columns: ["discovery_id","operation_id","prompt_id","run_id"], primaryKey: ["discovery_id"], preserveRowid: false },
  ]);
  expect(logical11.filter(table => table.name.startsWith("evolve_"))).toEqual([
    { name: "evolve_saves", columns: ["passage_start","position","prompt_id","request_key","selected_by","selection_index","source","source_turn_id","speaker","thought_id","turn_id"], primaryKey: ["thought_id"], preserveRowid: false },
    { name: "evolve_sessions", columns: ["anchor_id","continuation_id","created_at","id"], primaryKey: ["id"], preserveRowid: false },
    { name: "evolve_turn_history", columns: ["prior_turn_id","turn_id"], primaryKey: ["turn_id","prior_turn_id"], preserveRowid: false },
    { name: "evolve_turns", columns: ["admitted_at","id","open_slot","parent_id","reply","request_key","run_id","session_id","status","text"], primaryKey: ["id"], preserveRowid: true },
  ]);
});

test("logical-14 adds session ownership and actions while logical-13 keeps its inventory", () => {
  const old = shapesForSchema("thoughtloom-logical-13"), current = shapesForSchema("thoughtloom-logical-14");
  const oldBinding = old.find(table => table.name === "agent_bindings");
  const newBinding = current.find(table => table.name === "agent_bindings");
  expect(oldBinding?.columns).not.toContain("installation_id");
  expect(newBinding?.columns).toContain("installation_id");
  const added = ["native_session_ownership","native_session_actions","search_discovery_session_origins"];
  expect(current.filter(table => table.name !== "agent_bindings" && !added.includes(table.name)))
    .toEqual(old.filter(table => table.name !== "agent_bindings"));
  expect(current.find(table => table.name === "native_session_ownership")).toEqual({
    name:"native_session_ownership",columns:["installation_id","session_id"],
    primaryKey:["installation_id","session_id"],preserveRowid:false,
  });
  expect(current.find(table => table.name === "native_session_actions")).toEqual({
    name:"native_session_actions",columns:["arguments_json","operation_id","ordinal","publication_json","result_json","run_id","thought_id","tool"],
    primaryKey:["operation_id"],preserveRowid:false,
  });
  expect(current.find(table => table.name === "search_discovery_session_origins")).toEqual({
    name:"search_discovery_session_origins",columns:["discovery_id","operation_id","prompt_id","run_id"],
    primaryKey:["discovery_id"],preserveRowid:false,
  });
});

test("schema validation refuses unknown tables, including fake derived-table prefixes", () => {
  for (const name of ["future_history", "thought_search_fts_extra"]) fixture(db => {
    db.exec(`CREATE TABLE "${name}" (id TEXT PRIMARY KEY)`);
    expect(() => validateSourceSchema(db)).toThrow(BackupSchemaError);
  });
});

test("schema validation refuses added and renamed columns rather than dropping data", () => {
  fixture(db => {
    db.exec("ALTER TABLE thoughts ADD COLUMN future_fact TEXT");
    expect(() => validateSourceSchema(db)).toThrow(BackupSchemaError);
  });
  fixture(db => {
    db.exec("ALTER TABLE thoughts RENAME COLUMN origin TO predecessor_origin");
    expect(() => validateSourceSchema(db)).toThrow(BackupSchemaError);
  });
});

test("schema validation accepts a read-only safe-integer connection with bigint pragma metadata", () => {
  const dir = mkdtempSync(join("/tmp/opencode", "backup-schema-"));
  const path = join(dir, "fixture.sqlite");
  try {
    const writer = new Database(path);
    try { migrate(writer); } finally { writer.close(); }
    const reader = new Database(path, { readonly: true, create: false, safeIntegers: true });
    try {
      const column = reader.query<{ pk: bigint }, []>("PRAGMA table_info(thought_sources)").get();
      expect(typeof column?.pk).toBe("bigint");
      expect(validateSourceSchema(reader).map(table => table.name).sort()).toEqual(included);
    } finally { reader.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("schema validation rejects changed storage, nullability, key, foreign key and collation metadata", () => {
  const normal = `CREATE TABLE thought_sources (
    thought_id TEXT NOT NULL REFERENCES thoughts(id), position INTEGER NOT NULL,
    source_id TEXT NOT NULL REFERENCES thoughts(id), PRIMARY KEY (thought_id, position))`;
  const alternatives = [
    normal.replace("position INTEGER", "position TEXT"),
    normal.replace("source_id TEXT NOT NULL", "source_id TEXT"),
    normal.replace("PRIMARY KEY (thought_id, position)", "PRIMARY KEY (position, thought_id)"),
    normal.replace("source_id TEXT NOT NULL REFERENCES thoughts(id)", "source_id TEXT NOT NULL"),
    normal.replace("thought_id TEXT NOT NULL", "thought_id TEXT COLLATE NOCASE NOT NULL"),
  ];
  for (const ddl of alternatives) fixture(db => {
    expect(validateSourceSchema(db).map(table => table.name).sort()).toEqual(included);
    db.exec("PRAGMA foreign_keys=OFF; DROP TABLE thought_sources;");
    db.exec(ddl);
    expect(() => validateSourceSchema(db)).toThrow(BackupSchemaError);
  });
});
