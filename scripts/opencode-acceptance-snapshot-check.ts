// Runs only in an owned, contained synthetic snapshot. No daemon or native service.
import { strict as assert } from "node:assert";
import { readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Database } from "bun:sqlite";
import { startDaemon } from "../src/daemon/runtime";
import { migrate } from "../src/storage/sqlite";
import { OpenCode } from "@opencode/client";
import { assertNativeNamespaces } from "./opencode-acceptance-isolation";

assert.equal(typeof startDaemon, "function");
assert.equal(typeof migrate, "function");
assert.equal(typeof OpenCode.make, "function");
const sdkRoot = await realpath(new URL("../integrations/opencode-export/node_modules", import.meta.url));
assert((await stat(`${sdkRoot}/@opencode/plugin/package.json`)).isFile(), "Staged plugin SDK missing");
const plugin = await import("../integrations/opencode-export/index");
assert(plugin.default);
for (const relative of ["../src/storage/media-validator-worker.ts", "../src/backup/capture-worker.ts",
  "../integrations/opencode-export/package.json"]) {
  assert((await stat(fileURLToPath(new URL(relative, import.meta.url)))).isFile(), `Missing staged ${relative}`);
}
assert((await readdir("/proc/self/fd")).length > 0, "Private proc file descriptors unavailable");
assert((await readFile("/proc/self/mountinfo", "utf8")).includes(" - "), "Private proc mountinfo unavailable");
const net = await readlink("/proc/self/ns/net"), pid = await readlink("/proc/self/ns/pid");
for (let attempt = 0; attempt < 2; attempt++) {
  const child = Bun.spawn(["/usr/bin/bun", "--no-env-file", "-e", "setInterval(() => {}, 1000)"], { stdout: "ignore", stderr: "ignore" });
  try {
    await assertNativeNamespaces(child.pid, { namespace: net, hostNamespace: "net:[0]", pidNamespace: pid, hostPidNamespace: "pid:[0]" });
    await assert.rejects(assertNativeNamespaces(child.pid, { namespace: net, hostNamespace: net, pidNamespace: pid, hostPidNamespace: "pid:[0]" }));
    await assert.rejects(assertNativeNamespaces(child.pid, { namespace: net, hostNamespace: "net:[0]", pidNamespace: pid, hostPidNamespace: pid }));
  } finally { child.kill("SIGKILL"); await child.exited; }
}
const extension = fileURLToPath(new URL("../build/sqlite/spellfix.so", import.meta.url));
const db = new Database(":memory:");
try {
  db.loadExtension(extension, "sqlite3_spellfix_init");
  db.exec("CREATE VIRTUAL TABLE temp.words USING spellfix1");
} finally { db.close(); }
console.log("contained copied-layout imports, workers, proc and spellfix passed");
