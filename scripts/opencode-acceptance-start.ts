// Launch preparation for the pinned synthetic acceptance fixture only.
import { strict as assert } from "node:assert";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { assertAcceptanceMountInventory } from "./opencode-acceptance-isolation";
import { stagedAcceptanceBinary } from "./opencode-acceptance-snapshot";

export const acceptanceFixtureDirectories = [
  "home", "xdg-config", "config", "restart-home", "restart-xdg-config", "restart-config",
  "data", "cache", "state", "tmp", "db", "workspace", "legacy-workspace", "plugin",
] as const;

export type AcceptancePhase = {
  kind: "initial"; providerOrigin: string; callbackOrigin: string; callbackToken: string;
} | { kind: "plugin-free-restart" };

function assertFixtureOrigin(origin: string) {
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(origin);
  assert(match && Number(match[1]) <= 65535, "Expected a canonical fixture loopback origin");
}

export function acceptanceStartConfig(root: string, phase: AcceptancePhase) {
  const base = { update: "disable", share: "disabled", snapshots: false, providers: {} };
  const deny = { action: "provider.use", resource: "*", effect: "deny" };
  if (phase.kind === "plugin-free-restart") return JSON.stringify({ ...base, policies: [deny] });
  assertFixtureOrigin(phase.providerOrigin);
  assertFixtureOrigin(phase.callbackOrigin);
  assert.notEqual(phase.providerOrigin, phase.callbackOrigin, "Fixture callback must have its own listener");
  assert(/^[a-f0-9]{48}$/.test(phase.callbackToken), "Invalid fixture callback token");
  return JSON.stringify({
    ...base,
    policies: [deny, { action: "provider.use", resource: "thoughtloom-export-provider", effect: "allow" }],
    plugins: [{ package: join(root, "plugin"), options: {
      daemonUrl: phase.callbackOrigin, callbackToken: phase.callbackToken,
      guardedDirectory: join(root, "workspace"), isolatedProviderCatalog: true,
      provider: { baseURL: `${phase.providerOrigin}/v1`, apiKey: "fixture-only", modelId: "fixture-model" },
    } }],
  });
}

export async function prepareAcceptanceStart(input: {
  root: string; phase: AcceptancePhase; config: string; password: string;
}) {
  const { root, phase, config, password } = input;
  const initial = phase.kind === "initial";
  // Canonical equality rejects unknown keys, duplicate JSON fields and any change to the actual launch bytes.
  assert(config === acceptanceStartConfig(root, phase), "Unexpected final native fixture configuration");
  assert(/^[a-f0-9]{48}$/.test(password), "Invalid fixture server password");
  await assertAcceptanceMountInventory();
  assert(dirname(root) === "/tmp/opencode" && await realpath(root) === root, "Expected a canonical owned fixture root");
  await assert.rejects(lstat("/etc/opencode"), { code: "ENOENT" });
  const at = (name: string) => join(root, name);
  const home = at(initial ? "home" : "restart-home");
  const xdgConfig = at(initial ? "xdg-config" : "restart-xdg-config");
  const configDir = at(initial ? "config" : "restart-config");
  const cwd = at("workspace");
  const paths = {
    HOME: home, OPENCODE_TEST_HOME: home, XDG_CONFIG_HOME: xdgConfig,
    XDG_DATA_HOME: at("data"), XDG_CACHE_HOME: at("cache"), XDG_STATE_HOME: at("state"),
    TMPDIR: at("tmp"), OPENCODE_CONFIG_DIR: configDir, OPENCODE_DB: at("db/opencode.db"),
    GIT_CONFIG_GLOBAL: at("empty.gitconfig"),
  };
  for (const directory of [root, home, xdgConfig, configDir, paths.XDG_DATA_HOME, paths.XDG_CACHE_HOME,
    paths.XDG_STATE_HOME, paths.TMPDIR, at("db"), cwd, at("legacy-workspace")]) {
    assert((await lstat(directory)).isDirectory(), `Expected a fixture directory: ${directory}`);
  }
  for (const directory of [home, xdgConfig, configDir]) {
    assert((await readdir(directory)).length === 0, `Expected an empty fixture configuration root: ${directory}`);
  }
  const gitConfig = await lstat(paths.GIT_CONFIG_GLOBAL);
  assert(gitConfig.isFile() && gitConfig.size === 0 && gitConfig.nlink === 1, "Expected the owned empty Git config");
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const path = paths.OPENCODE_DB + suffix;
    const db = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    assert(!db || (db.isFile() && db.nlink === 1), `Unexpected fixture database path: ${path}`);
  }
  assert.equal(await realpath(stagedAcceptanceBinary), stagedAcceptanceBinary);
  assert((await lstat(stagedAcceptanceBinary)).isFile(), "Expected the sealed native executable");
  if (initial) {
    const plugin = at("plugin"), sdk = join(plugin, "node_modules");
    for (const directory of [plugin, sdk]) assert((await lstat(directory)).isDirectory(), `Expected a fixture directory: ${directory}`);
    const entry = join(plugin, "index.ts"), manifest = join(plugin, "package.json");
    assert((await lstat(entry)).isFile() && (await lstat(manifest)).isFile(), "Expected the fixture plugin entry and manifest");
    assert((await readFile(manifest)).equals(await readFile(new URL("../integrations/opencode-export/package.json", import.meta.url))),
      "Fixture plugin manifest differs from the sealed source");
    const resolvedSdk = await realpath(Bun.resolveSync("@opencode/plugin", plugin));
    const local = relative(sdk, resolvedSdk);
    assert(local && local !== ".." && !local.startsWith("../") && !isAbsolute(local), "Plugin SDK escaped the fixture package");
  }
  return {
    executable: stagedAcceptanceBinary,
    args: ["serve", "--hostname", "127.0.0.1", "--port", "0"],
    cwd,
    env: Object.freeze({
      ...paths, OPENCODE_CONFIG_CONTENT: config, OPENCODE_CONFIG_PROJECT_DISABLE: "1",
      OPENCODE_DISABLE_CLAUDE_CODE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_FREE_MODELS: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_FILEWATCHER: "1", OPENCODE_DISABLE_FFF: "1",
      OPENCODE_PASSWORD: password, PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1",
    }),
  };
}

type LaunchSpec = Awaited<ReturnType<typeof prepareAcceptanceStart>>;

/** Preparation may yield to cleanup. Check after it, in the same turn as the synchronous spawn. */
export async function startAfterPreparation<T>(
  prepare: () => Promise<LaunchSpec>, lifecycle: { throwIfStopping(): void }, spawn: (spec: LaunchSpec) => T,
): Promise<T> {
  const spec = await prepare();
  lifecycle.throwIfStopping();
  return spawn(spec);
}

/** The first timeout or signal owns the status, even when work resolves during cleanup. */
export function nativeAcceptanceOutcome() {
  let completed = false;
  let stopped: Readonly<{ exitCode: 1 | 130 | 143; reason: string }> | undefined;
  return {
    complete() { if (!stopped) completed = true; },
    stop(exitCode: 1 | 130 | 143, reason: string) { return stopped ??= Object.freeze({ exitCode, reason }); },
    final(failed: boolean) {
      const exitCode: 0 | 1 | 130 | 143 = stopped?.exitCode ?? (completed && !failed ? 0 : 1);
      return { exitCode, result: exitCode === 0 ? "PASS" : "FAIL", interruption: stopped?.reason };
    },
  };
}
