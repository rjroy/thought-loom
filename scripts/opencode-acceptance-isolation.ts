// Linux-only test harness. The host listener and control socket exist only for this invocation.
import { strict as assert } from "node:assert";
import { lstat, mkdtemp, open, readFile, readlink, realpath, rmdir, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  acceptanceControlPath, acceptanceStagePath, assertAcceptanceIsolation, nativeAcceptanceEntry, nativeAcceptanceMode, SandboxReceiptError,
} from "./opencode-containment-probe";
export { assertAcceptanceMountInventory } from "./opencode-containment-probe";

const verifiedNativeBinary = "/tmp/opencode/cli-2.4.5.AkUK9S/fixture/node_modules/@opencode/cli/bin/opencode.exe";

export async function assertNativeNamespaces(pid: number, isolation: Awaited<ReturnType<typeof assertAcceptanceIsolation>>): Promise<void> {
  for (const [name, expected, host] of [
    ["net", isolation.namespace, isolation.hostNamespace],
    ["pid", isolation.pidNamespace, isolation.hostPidNamespace],
    ["mnt", isolation.mountNamespace, isolation.hostMountNamespace],
  ] as const) {
    const actual = await readlink(`/proc/${pid}/ns/${name}`);
    assert.equal(actual, expected, `Native escaped the acceptance ${name} namespace`);
    assert.notEqual(actual, host, `Native shares the host ${name} namespace`);
  }
}

export async function assertSealedAcceptanceLayout() {
  const isolation = await assertAcceptanceIsolation();
  const { digestAcceptanceSnapshot, stagedAcceptanceBinary, stagedAcceptanceSdk, verifyAcceptanceBinary } =
    await import("./opencode-acceptance-snapshot");
  const hostOnly = process.env.THOUGHTLOOM_ACCEPTANCE_HOST_ONLY_FILE;
  assert(hostOnly && hostOnly.startsWith("/tmp/opencode/acceptance-proof-"));
  for (const hidden of [hostOnly, "/home", "/run", "/etc/opencode"]) {
    await assert.rejects(stat(hidden), { code: "ENOENT" });
  }
  assert.equal(process.env.OPENCODE_TEST_BINARY, stagedAcceptanceBinary);
  assert.equal(process.env.THOUGHTLOOM_ACCEPTANCE_SDK, stagedAcceptanceSdk);
  assert((await lstat(nativeAcceptanceEntry)).isFile() && await realpath(nativeAcceptanceEntry) === nativeAcceptanceEntry,
    "Expected the regular staged native fixture entry");
  for (const path of [nativeAcceptanceEntry, join(stagedAcceptanceSdk, "@opencode/plugin/package.json"), stagedAcceptanceBinary]) {
    await assert.rejects(async () => { await (await open(path, "r+")).close(); }, { code: "EROFS" });
  }
  const expected = process.env.THOUGHTLOOM_ACCEPTANCE_SNAPSHOT_SHA256;
  assert(expected && /^[a-f0-9]{64}$/.test(expected));
  const snapshotSha256 = await digestAcceptanceSnapshot(acceptanceStagePath);
  assert.equal(snapshotSha256, expected, "Contained snapshot seal mismatch");
  const binarySha256 = await verifyAcceptanceBinary(stagedAcceptanceBinary);
  return { isolation, snapshotSha256, binarySha256 };
}

async function runSealedFixture(mode: "preflight" | "native") {
  const binary = process.env.OPENCODE_TEST_BINARY;
  assert(binary && binary.startsWith("/tmp/opencode/"), "Select an owned, verified fixture binary below /tmp/opencode");
  if (mode === "native") assert(binary === verifiedNativeBinary, "Native acceptance requires the existing verified disposable 2.4.5 pair");
  const { digestAcceptanceSnapshot, stageAcceptanceBinary, stagedAcceptanceBinary, stagedAcceptanceSdk, withAcceptanceSnapshot } =
    await import("./opencode-acceptance-snapshot");
  const { runContainmentProbe, runWithReceipt, sandboxArgs, withAcceptanceProof } = await import("./opencode-containment-probe");
  await runContainmentProbe();
  return await withAcceptanceSnapshot(async stage => {
    const binarySha256 = await stageAcceptanceBinary(stage, binary);
    const snapshotSha256 = await digestAcceptanceSnapshot(stage);
    const output = await mkdtemp(`/tmp/opencode/acceptance-${mode}-receipt-`);
    try {
      const code = await withAcceptanceProof(({ socket, token, hiddenFile }) =>
        runWithReceipt(sandboxArgs(stage, mode === "native" ? nativeAcceptanceMode : "--sealed-preflight", true, socket), {
          PATH: "/usr/bin:/bin",
          THOUGHTLOOM_ACCEPTANCE_CONTROL: acceptanceControlPath,
          THOUGHTLOOM_ACCEPTANCE_TOKEN: token,
          THOUGHTLOOM_ACCEPTANCE_SDK: stagedAcceptanceSdk,
          OPENCODE_TEST_BINARY: stagedAcceptanceBinary,
          THOUGHTLOOM_ACCEPTANCE_SNAPSHOT_SHA256: snapshotSha256,
          THOUGHTLOOM_ACCEPTANCE_HOST_ONLY_FILE: hiddenFile,
        }, output, mode === "native" ? async (contents, exit) => {
          assert(await digestAcceptanceSnapshot(stage) === snapshotSha256, "Host stage changed during acceptance");
          assert(contents.snapshotSha256 === snapshotSha256 && contents.binarySha256 === binarySha256,
            "Native receipt does not match the sealed inputs");
          if (exit === 0) {
            const starts = contents.starts as { initial?: { status?: string }; "plugin-free-restart"?: { status?: string } } | undefined;
            assert(starts?.initial?.status === "responsive" && starts["plugin-free-restart"]?.status === "responsive",
              "Passing receipt lacks evidence for both native starts");
          }
        } : undefined));
      const receipt = join(output, "receipt.json");
      if (mode === "native") {
        console.error(`Sealed native acceptance exited ${code}; retained receipt: ${receipt}`);
        return code;
      }
      const contents = JSON.parse(await readFile(receipt, "utf8")) as Record<string, unknown>;
      assert.equal(await digestAcceptanceSnapshot(stage), snapshotSha256, "Host stage changed during acceptance");
      assert.equal(code, 0, "Contained preflight failed");
      assert.deepEqual(contents, {
        result: "PREFLIGHT_PASS", snapshotSha256, binarySha256, readOnly: true,
        syntheticStarts: ["initial", "plugin-free-restart"], nativeExecutableStarted: false,
      });
      console.log(`Sealed synthetic preflight passed; retained receipt: ${receipt}`);
      return code;
    } catch (error) {
      try { await rmdir(output); }
      catch { console.error(`Inspect owned preflight output: ${output}`); }
      throw error;
    }
  });
}

async function main() {
  if (process.argv[2] === "--receipt-probe") {
    process.exitCode = await (await import("./opencode-containment-probe")).runReceiptProbe(process.argv.slice(3));
    return;
  }
  if (process.argv[2] === "--preflight") {
    assert.equal(process.argv.length, 3, "--preflight takes no additional arguments");
    await runSealedFixture("preflight");
    return;
  }
  if (process.argv[2] === "--native-acceptance") {
    assert.equal(process.argv.length, 3, "--native-acceptance takes no additional arguments");
    try { process.exitCode = await runSealedFixture("native"); }
    catch (error) {
      if (!(error instanceof SandboxReceiptError)) throw error;
      console.error(error.message);
      process.exitCode = error.exitCode;
    }
    return;
  }
  assert(process.argv.length === 2 || (process.argv.length === 3 && process.argv[2] === "--probe-only"), "Unknown acceptance mode");
  assert.equal(process.argv[2], "--probe-only", "Native acceptance requires explicit --native-acceptance");
  await (await import("./opencode-containment-probe")).runContainmentProbe();
}
if (import.meta.main) await main();
