// Disposable copied-layout smoke. It never starts the native acceptance fixture.
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { cp, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runContainmentProbe, sandboxArgs } from "./opencode-containment-probe";

const source = resolve(fileURLToPath(new URL("..", import.meta.url)));
async function run(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, label: string) {
  const child = spawn(executable, args, { cwd, env, stdio: "inherit", detached: true });
  const timer = setTimeout(() => { if (child.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch {} } }, 120000);
  try {
    const code = await new Promise<number | null>((resolveClose, reject) => { child.once("error", reject); child.once("close", resolveClose); });
    assert.equal(code, 0, `${label} failed`);
  } finally { clearTimeout(timer); }
}
async function copySource(path: string, destination: string) {
  assert(!isAbsolute(path) && !path.split("/").includes(".."), `Invalid input: ${path}`);
  const from = join(source, path), to = join(destination, path);
  assert.equal(await realpath(from), from, `Symlinked source is not permitted: ${path}`);
  assert((await lstat(from)).isFile(), `Expected regular source file: ${path}`);
  await mkdir(dirname(to), { recursive: true });
  await copyFile(from, to);
}
async function assertOwnedLinks(root: string) {
  const canonical = await realpath(root);
  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isSymbolicLink()) {
        const target = await realpath(path);
        const rel = relative(canonical, target);
        assert(rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel), `Dependency link escapes snapshot: ${path}`);
      }
    }
  }
  await walk(root);
}

assert.equal(process.argv.length, 2);
await runContainmentProbe();
const root = await mkdtemp("/tmp/opencode/acceptance-snapshot-");
const stage = join(root, "stage"), workspace = join(stage, "workspace"), sdk = join(root, "sdk");
try {
  await mkdir(stage); await mkdir(workspace); await mkdir(sdk);
  await mkdir(join(root, "home")); await mkdir(join(root, "tmp"));
  const env = { PATH: "/usr/bin:/bin", HOME: join(root, "home"), TMPDIR: join(root, "tmp") };
  const graph = join(root, "graph.json");
  await run(process.execPath, ["--no-env-file", "build", "--target=bun", "--packages=external", `--metafile=${graph}`, `--outdir=${join(root, "build")}`,
    "scripts/opencode-export-acceptance.ts", "scripts/opencode-acceptance-snapshot-check.ts",
    "src/storage/media-validator-worker.ts", "src/backup/capture-worker.ts"], source, env, "Static source graph");
  const graphData = JSON.parse(await readFile(graph, "utf8")) as { inputs: Record<string, unknown> };
  const paths = new Set(Object.keys(graphData.inputs));
  for (const path of paths) {
    assert(/^(src\/|tests\/opencode\/|scripts\/|integrations\/opencode-export\/)[a-zA-Z0-9_./-]+\.ts$/.test(path), `Unexpected source graph input: ${path}`);
  }
  for (const path of ["package.json", "bun.lock", "tsconfig.json", "apps/web/package.json", "vendor/sqlite/spellfix.c", "scripts/build-spellfix.sh",
    "integrations/opencode-export/package.json", "scripts/opencode-containment-probe.ts"]) paths.add(path);
  for (const path of paths) await copySource(path, workspace);
  for (const path of ["package.json", "bun.lock"]) await copyFile(join(source, "scripts/opencode-acceptance-sdk", path), join(sdk, path));
  await run(process.execPath, ["--no-env-file", "install", "--frozen-lockfile", "--ignore-scripts", "--no-progress", "--cache-dir", join(root, "root-cache")], workspace, env, "Frozen root dependency staging");
  await run(process.execPath, ["--no-env-file", "install", "--frozen-lockfile", "--ignore-scripts", "--no-progress", "--cache-dir", join(root, "sdk-cache")], sdk, env, "Frozen SDK dependency staging");
  await assertOwnedLinks(join(workspace, "node_modules"));
  await assertOwnedLinks(join(sdk, "node_modules"));
  const stagedSdk = join(workspace, "integrations/opencode-export/node_modules");
  await assert.rejects(lstat(stagedSdk), { code: "ENOENT" });
  await cp(join(sdk, "node_modules"), stagedSdk, { recursive: true, verbatimSymlinks: true });
  await assertOwnedLinks(stagedSdk);
  assert((await lstat(join(await realpath(join(stagedSdk, "@opencode/plugin")), "package.json"))).isFile());
  await run("/usr/bin/bash", ["scripts/build-spellfix.sh"], workspace, env, "Owned spellfix build");
  await copyFile(join(source, "scripts/opencode-containment-probe.ts"), join(stage, "probe.ts"));
  await run("/usr/bin/unshare", sandboxArgs(stage, "--snapshot"), root, { PATH: "/usr/bin:/bin" }, "Contained copied-layout smoke");
} finally { await rm(root, { recursive: true, force: true }); }
