// Runs only in an owned, contained synthetic snapshot. No daemon or native service.
import { strict as assert } from "node:assert";
import { cp, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Database } from "bun:sqlite";
import { installTerminationCleanup } from "../tests/opencode/lifecycle";
import { assertNativeNamespaces, assertSealedAcceptanceLayout } from "./opencode-acceptance-isolation";
import { stagedAcceptanceSdk } from "./opencode-acceptance-snapshot";
import { emitPrivateReceipt } from "./opencode-containment-probe";
import { acceptanceFixtureDirectories, acceptanceStartConfig, prepareAcceptanceStart, startAfterPreparation, type AcceptancePhase } from "./opencode-acceptance-start";

const sealed = process.argv[2] === "--sealed-preflight" ? await assertSealedAcceptanceLayout() : undefined;
const [{ startDaemon }, { migrate }, { OpenCode }] = await Promise.all([
  import("../src/daemon/runtime"), import("../src/storage/sqlite"), import("@opencode/client"),
]);

assert.equal(typeof startDaemon, "function");
assert.equal(typeof migrate, "function");
assert.equal(typeof OpenCode.make, "function");

const isolation = sealed?.isolation ?? {
  namespace: await readlink("/proc/self/ns/net"), hostNamespace: "net:[0]",
  pidNamespace: await readlink("/proc/self/ns/pid"), hostPidNamespace: "pid:[0]",
  mountNamespace: await readlink("/proc/self/ns/mnt"), hostMountNamespace: "mnt:[0]",
};
const phases = [
  { kind: "initial", providerOrigin: "http://127.0.0.1:32101", callbackOrigin: "http://127.0.0.1:32102", callbackToken: "a".repeat(48) },
  { kind: "plugin-free-restart" },
] as const satisfies readonly AcceptancePhase[];
const syntheticStarts = phases.map(phase => phase.kind);

function spawnSynthetic(options?: { cwd: string; env: Readonly<Record<string, string>> }) {
  return Bun.spawn(["/usr/bin/bun", "--no-install", "--no-env-file", "-e", "setInterval(() => {}, 1000)"], {
    cwd: options?.cwd, env: options?.env ?? { PATH: "/usr/bin:/bin" }, stdout: "ignore", stderr: "ignore",
  });
}

async function checkSyntheticStart(label: string, child: ReturnType<typeof spawnSynthetic>) {
  try {
    await assertNativeNamespaces(child.pid, isolation);
    for (const [name, current, host] of [
      ["net", "namespace", "hostNamespace"],
      ["pid", "pidNamespace", "hostPidNamespace"],
      ["mnt", "mountNamespace", "hostMountNamespace"],
    ] as const) {
      await assert.rejects(assertNativeNamespaces(child.pid, { ...isolation, [current]: `${name}:[0]` }),
        (error: unknown) => error instanceof Error && error.message.startsWith(`Native escaped the acceptance ${name} namespace`));
      await assert.rejects(assertNativeNamespaces(child.pid, { ...isolation, [host]: isolation[current] }),
        (error: unknown) => error instanceof Error && error.message.startsWith(`Native shares the host ${name} namespace`));
    }
    console.error(`Synthetic ${label} start: net, PID and mount checks passed`);
  } finally { child.kill("SIGKILL"); await child.exited; }
}

async function checkSealedStarts(root: string) {
  for (const directory of acceptanceFixtureDirectories) {
    if (directory !== "plugin") await mkdir(join(root, directory));
  }
  await writeFile(join(root, "empty.gitconfig"), "", { flag: "wx" });
  const lifecycle = installTerminationCleanup({ actionTimeoutMs: 1000 });
  const inputs = phases.map(phase => ({ root, phase, config: acceptanceStartConfig(root, phase), password: "b".repeat(48) }));
  const [initial, restart] = inputs;
  try {
    await assert.rejects(prepareAcceptanceStart({ ...initial, config: initial.config.replace("/v1", "/unsanctioned") }),
      /Unexpected final native fixture configuration/);
    await assert.rejects(prepareAcceptanceStart({ ...restart, config: initial.config }), /Unexpected final native fixture configuration/);
    for (const input of inputs) {
      const child = await startAfterPreparation(() => prepareAcceptanceStart(input), lifecycle, spec => {
        assert.equal(spec.env.OPENCODE_CONFIG_CONTENT, input.config);
        return spawnSynthetic(spec);
      });
      await checkSyntheticStart(input.phase.kind, child);
    }
    const unexpected = join(root, "restart-config", "opencode.json");
    await writeFile(unexpected, "{}", { flag: "wx" });
    try { await assert.rejects(prepareAcceptanceStart(restart), /Expected an empty fixture configuration root/); }
    finally { await unlink(unexpected); }

    const ready = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    let spawned = false;
    const start = startAfterPreparation(async () => {
      const spec = await prepareAcceptanceStart(restart);
      ready.resolve();
      await resume.promise;
      return spec;
    }, lifecycle, () => { spawned = true; });
    const rejected = assert.rejects(start, /Fixture cleanup has started/);
    try {
      await Promise.race([ready.promise, rejected]);
      await lifecycle.cleanup();
    } finally { resume.resolve(); }
    await rejected;
    assert(!spawned, "Cancellation during preparation still invoked spawn");
    console.error("Final initial/restart config, current paths and cancellation-after-preparation checks passed");
  } finally { lifecycle.dispose(); }
}

// Match the acceptance fixture: copy the plugin and frozen SDK separately to
// an owned package outside the workspace's node_modules lookup hierarchy.
const fixture = await mkdtemp("/tmp/opencode/snapshot-plugin-");
try {
  const pluginDir = join(fixture, "plugin");
  const pluginSource = fileURLToPath(new URL("../integrations/opencode-export", import.meta.url));
  await cp(pluginSource, pluginDir, { recursive: true });

  // Keep the deliberate miss in another Bun process; a lookup before copying
  // node_modules can leave this process with stale directory resolution.
  const unstaged = Bun.spawn([process.execPath, "--no-install", "--no-env-file", "-e", 'await import("./index.ts")'], {
    cwd: pluginDir, stdin: "ignore", stdout: "ignore", stderr: "pipe",
  });
  const [exit, stderr] = await Promise.all([unstaged.exited, new Response(unstaged.stderr).text()]);
  assert.equal(exit, 1, "Relocated plugin did not fail without its SDK");
  assert.match(stderr, /Cannot find (?:module|package) '@opencode\/plugin'/, "Unexpected failure without the staged SDK");

  const installed = join(pluginDir, "node_modules");
  await cp(stagedAcceptanceSdk, installed, { recursive: true, verbatimSymlinks: true });
  assert((await stat(join(installed, "@opencode/plugin/package.json"))).isFile(), "Copied plugin SDK manifest missing");
  const sdkEntry = await realpath(Bun.resolveSync("@opencode/plugin", pluginDir));
  const sdkRelative = relative(await realpath(installed), sdkEntry);
  assert(sdkRelative && sdkRelative !== ".." && !sdkRelative.startsWith("../") && !isAbsolute(sdkRelative),
    "Relocated plugin resolved the SDK outside its copied dependency tree");
  const plugin = await import(join(pluginDir, "index.ts"));
  assert(plugin.default, "Relocated plugin did not export its definition");
  if (sealed) await checkSealedStarts(fixture);
} finally { await rm(fixture, { recursive: true, force: true }); }

for (const relative of ["../src/storage/media-validator-worker.ts", "../src/backup/capture-worker.ts",
  "../integrations/opencode-export/package.json"]) {
  assert((await stat(fileURLToPath(new URL(relative, import.meta.url)))).isFile(), `Missing staged ${relative}`);
}
assert((await readdir("/proc/self/fd")).length > 0, "Private proc file descriptors unavailable");
assert((await readFile("/proc/self/mountinfo", "utf8")).includes(" - "), "Private proc mountinfo unavailable");
if (!sealed) for (const label of syntheticStarts) await checkSyntheticStart(label, spawnSynthetic());
const extension = fileURLToPath(new URL("../build/sqlite/spellfix.so", import.meta.url));
const db = new Database(":memory:");
try {
  db.loadExtension(extension, "sqlite3_spellfix_init");
  db.exec("CREATE VIRTUAL TABLE temp.words USING spellfix1");
} finally { db.close(); }
console.error("contained copied-layout daemon and relocated plugin imports, workers, proc and spellfix passed");
if (sealed) {
  await emitPrivateReceipt({
    result: "PREFLIGHT_PASS", snapshotSha256: sealed.snapshotSha256, binarySha256: sealed.binarySha256,
    readOnly: true, syntheticStarts, nativeExecutableStarted: false,
  });
}
