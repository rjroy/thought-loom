import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { decodeTable } from "../../src/backup/decode";
import { encodeTable, type BackupManifest } from "../../src/backup/format";
import { shapesForSchema, type BackupAppSchema } from "../../src/backup/schema";

/** Rewrite the current binding payload to the actual frozen column inventory. */
export async function projectLegacyBinding(directory: string, entry: BackupManifest["tables"][number], schema: BackupAppSchema) {
  const shape = shapesForSchema(schema).find(table => table.name === "agent_bindings");
  if (!shape) throw new Error("Missing legacy binding shape");
  const path = join(directory,entry.path);
  const current = decodeTable("agent_bindings",await readFile(path));
  const rows = current.map(row => ({rowid:row.rowid,values:Object.fromEntries(shape.columns.map(name => [name,row.values[name]]))}));
  const bytes = encodeTable(shape,rows);
  await writeFile(path,bytes,{mode:0o600});
  return {...entry,byteLength:String(bytes.length),sha256:createHash("sha256").update(bytes).digest("hex")};
}
