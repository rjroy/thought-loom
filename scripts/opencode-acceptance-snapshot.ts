// Disposable copied-layout smoke. It never starts the native acceptance fixture.
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { acceptanceStagePath, runContainmentProbe, sandboxArgs } from "./opencode-containment-probe";

const source = resolve(fileURLToPath(new URL("..", import.meta.url)));
const nativeVersion = "2.4.5";
const nativeSha256 = "2447043d446e3de367d76f2b9b46983d317c53ec058e020178b13ec096c02181";
const nativeRelative = "native/fixture/node_modules/@opencode/cli/bin/opencode.exe";
export const stagedAcceptanceBinary = join(acceptanceStagePath, nativeRelative);
export const stagedAcceptanceSdk = join(acceptanceStagePath, "sdk/node_modules");

function nativeFiles(binary: string) {
  const cli = dirname(dirname(binary));
  const root = resolve(cli, "../../../..");
  const platform = join(root, `@opencode+cli-linux-x64@${nativeVersion}/node_modules/@opencode/cli-linux-x64`);
  return [binary, join(cli, "package.json"), join(platform, "bin/opencode"), join(platform, "package.json")] as const;
}

async function digestFile(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export async function verifyAcceptanceBinary(binary: string) {
  assert(isAbsolute(binary) && binary.endsWith("/node_modules/@opencode/cli/bin/opencode.exe"),
    "Select the verified direct OpenCode 2.4.5 fixture executable");
  const [entry, cliManifest, platform, platformManifest] = nativeFiles(binary);
  for (const path of [entry, cliManifest, platform, platformManifest]) {
    assert.equal(await realpath(path), path, "Native fixture inputs must not be symlinked");
    assert((await lstat(path)).isFile(), "Expected regular native fixture input");
  }
  for (const [path, name] of [[cliManifest, "@opencode/cli"], [platformManifest, "@opencode/cli-linux-x64"]] as const) {
    const manifest = JSON.parse(await readFile(path, "utf8")) as { name: string; version: string };
    assert.equal(manifest.name, name);
    assert.equal(manifest.version, nativeVersion);
  }
  for (const path of [entry, platform]) {
    assert((await lstat(path)).mode & 0o100, "Pinned native fixture is not executable");
    assert.equal(await digestFile(path), nativeSha256, "Native fixture SHA-256 mismatch");
  }
  return nativeSha256;
}

export async function stageAcceptanceBinary(stage: string, binary: string) {
  const sha256 = await verifyAcceptanceBinary(binary);
  const to = nativeFiles(join(stage, nativeRelative));
  for (const [index, from] of nativeFiles(binary).entries()) {
    const destination = to[index];
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(from, destination);
  }
  return sha256;
}

/** Seal every staged name, mode, content digest and symlink spelling, not host inode metadata. */
export async function digestAcceptanceSnapshot(stage: string) {
  const hash = createHash("sha256");
  async function walk(path: string, name: string): Promise<void> {
    const info = await lstat(path);
    const mode = info.mode & 0o7777;
    if (info.isDirectory()) {
      hash.update(JSON.stringify(["dir", name, mode]) + "\n");
      for (const child of (await readdir(path)).sort()) await walk(join(path, child), join(name, child));
    } else if (info.isSymbolicLink()) {
      hash.update(JSON.stringify(["link", name, mode, await readlink(path)]) + "\n");
    } else {
      assert(info.isFile(), `Unexpected snapshot entry: ${name}`);
      hash.update(JSON.stringify(["file", name, mode, await digestFile(path)]) + "\n");
    }
  }
  await walk(stage, ".");
  return hash.digest("hex");
}

async function run(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, label: string) {
  const child = spawn(executable, args, { cwd, env, stdio: "inherit", detached: true });
  const timer = setTimeout(() => { if (child.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch {} } }, 120000);
  try {
    const code = await new Promise<number | null>((resolveClose, reject) => { child.once("error", reject); child.once("close", resolveClose); });
    assert.equal(code, 0, `${label} failed`);
  } finally { clearTimeout(timer); }
}
async function copySource(path: string, destination: string, destinationPath = path) {
  for (const input of [path, destinationPath]) {
    assert(!isAbsolute(input) && !input.split("/").includes(".."), `Invalid path: ${input}`);
  }
  const from = join(source, path), to = join(destination, destinationPath);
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
        assert(!isAbsolute(await readlink(path)), `Dependency link is not relocatable: ${path}`);
        const target = await realpath(path);
        const rel = relative(canonical, target);
        assert(rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel), `Dependency link escapes snapshot: ${path}`);
      }
    }
  }
  await walk(root);
}

export async function withAcceptanceSnapshot<T>(use: (stage: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp("/tmp/opencode/acceptance-snapshot-");
  const stage = join(root, "stage"), workspace = join(stage, "workspace"), sdk = join(stage, "sdk");
  try {
    await mkdir(stage); await mkdir(workspace); await mkdir(sdk);
    await mkdir(join(root, "home")); await mkdir(join(root, "tmp"));
    const env = { PATH: "/usr/bin:/bin", HOME: join(root, "home"), TMPDIR: join(root, "tmp") };
    const graph = join(root, "graph.json");
    await run(process.execPath, ["--no-env-file", "build", "--target=bun", "--packages=external", `--metafile=${graph}`, `--outdir=${join(root, "build")}`,
      "scripts/opencode-export-acceptance.ts", "scripts/opencode-acceptance-snapshot-check.ts",
      "integrations/opencode-export/index.ts", "src/storage/media-validator-worker.ts", "src/backup/capture-worker.ts"], source, env, "Static source graph");
    const graphData = JSON.parse(await readFile(graph, "utf8")) as { inputs: Record<string, unknown> };
    const paths = new Set(Object.keys(graphData.inputs));
    for (const path of paths) {
      assert(/^(src\/|tests\/opencode\/|scripts\/|integrations\/opencode-export\/)[a-zA-Z0-9_./-]+\.ts$/.test(path), `Unexpected source graph input: ${path}`);
    }
    for (const path of ["package.json", "bun.lock", "tsconfig.json", "apps/web/package.json", "vendor/sqlite/spellfix.c", "scripts/build-spellfix.sh",
      "integrations/opencode-export/package.json", "scripts/opencode-containment-probe.ts"]) paths.add(path);
    for (const path of paths) await copySource(path, workspace);
    for (const path of ["package.json", "bun.lock"]) await copySource(`scripts/opencode-acceptance-sdk/${path}`, sdk, path);
    await run(process.execPath, ["--no-env-file", "install", "--frozen-lockfile", "--ignore-scripts", "--no-progress", "--cache-dir", join(root, "root-cache")], workspace, env, "Frozen root dependency staging");
    await run(process.execPath, ["--no-env-file", "install", "--frozen-lockfile", "--ignore-scripts", "--no-progress", "--cache-dir", join(root, "sdk-cache")], sdk, env, "Frozen SDK dependency staging");
    await assertOwnedLinks(workspace);
    await assertOwnedLinks(join(sdk, "node_modules"));
    await run("/usr/bin/bash", ["scripts/build-spellfix.sh"], workspace, env, "Owned spellfix build");
    await copySource("scripts/opencode-containment-probe.ts", stage, "probe.ts");
    return await use(stage);
  } finally { await rm(root, { recursive: true, force: true }); }
}

if (import.meta.main) {
  assert.equal(process.argv.length, 2);
  await runContainmentProbe();
  await withAcceptanceSnapshot(stage => run("/usr/bin/unshare", sandboxArgs(stage, "--snapshot", true),
    source, { PATH: "/usr/bin:/bin" }, "Contained copied-layout smoke"));
}
