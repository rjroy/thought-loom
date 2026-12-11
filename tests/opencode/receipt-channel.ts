// Standalone Linux containment regression. Uses a staged Bun stand-in, never OpenCode.
import { strict as assert } from "node:assert";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  acceptanceControlPath, acceptanceProbeEntry, acceptanceStagePath, nativeAcceptanceEntry, nativeAcceptanceMode,
  nativeFixtureChildMode, runWithReceipt, sandboxArgs, SandboxReceiptError, withAcceptanceProof,
} from "../../scripts/opencode-containment-probe";

const snapshotSha256 = "a".repeat(64);
const binarySha256 = "b".repeat(64);
const receiptPath = "/tmp/opencode/receipt.json";
const ready = "synthetic child ready";
const diagnostics = ['{"childStdout":"not a receipt"}', "synthetic child stderr"];
type Scenario = {
  exit: number;
  cancel?: "SIGINT" | "SIGTERM";
  invalid?: "status" | "seal" | "symlink" | "oversize" | "missing" | "cancelled-pass";
};
const cases: Readonly<Record<string, Scenario>> = {
  "noisy-failure": { exit: 1 },
  "noisy-success": { exit: 0 },
  sigint: { exit: 130, cancel: "SIGINT" },
  sigterm: { exit: 143, cancel: "SIGTERM" },
  "failure-before-cancellation": { exit: 1, cancel: "SIGTERM" },
  "cancelled-pass": { exit: 143, cancel: "SIGTERM", invalid: "cancelled-pass" },
  "wrong-status": { exit: 1, invalid: "status" },
  "wrong-seal": { exit: 1, invalid: "seal" },
  symlink: { exit: 1, invalid: "symlink" },
  oversize: { exit: 1, invalid: "oversize" },
  missing: { exit: 1, invalid: "missing" },
};

async function exercise(scenario: Scenario) {
  const root = await mkdtemp("/tmp/opencode/receipt-channel-");
  try {
    const stage = join(root, "stage"), scripts = join(stage, "workspace/scripts"), output = join(root, "output");
    await mkdir(scripts, { recursive: true });
    await mkdir(output);
    await copyFile(new URL("../../scripts/opencode-containment-probe.ts", import.meta.url), join(stage, "probe.ts"));
    const fixtureExit = scenario.invalid === "cancelled-pass" ? 0 : scenario.exit;
    const frame = {
      kind: "native-acceptance",
      result: fixtureExit === 0 ? "PASS" : "FAIL",
      exitCode: scenario.invalid === "status" ? 143 : fixtureExit,
      snapshotSha256: scenario.invalid === "seal" ? binarySha256 : snapshotSha256,
      binarySha256,
      failure: fixtureExit === 0 ? undefined : `synthetic failure\n${"café 🚀\0".repeat(3_500)}`,
    };
    // Stand in for the production artifact seal only. The real bootstrap still
    // checks its installed entry and real namespace proof before this import.
    await writeFile(join(scripts, "opencode-acceptance-isolation.ts"), `
      import { strict as assert } from "node:assert";
      import { open } from "node:fs/promises";
      import { assertAcceptanceIsolation } from ${JSON.stringify(acceptanceProbeEntry)};
      export async function assertSealedAcceptanceLayout() {
        await assertAcceptanceIsolation();
        await assert.rejects(open(${JSON.stringify(nativeAcceptanceEntry)}, "r+"), { code: "EROFS" });
        return { snapshotSha256: "${snapshotSha256}", binarySha256: "${binarySha256}" };
      }
    `);
    let write = "await writePrivateReceipt(frame);";
    switch (scenario.invalid) {
      case "symlink":
        write = `await writeFile("/tmp/opencode/target", JSON.stringify(frame)); await symlink("target", "${receiptPath}");`;
        break;
      case "oversize": write = `await writeFile("${receiptPath}", Buffer.alloc(64 * 1024 + 1));`; break;
      case "missing": write = ""; break;
    }
    await writeFile(join(scripts, "opencode-export-acceptance.ts"), `
      import { strict as assert } from "node:assert";
      import { symlink, writeFile } from "node:fs/promises";
      import { listenForNativeCancellation, writePrivateReceipt } from ${JSON.stringify(acceptanceProbeEntry)};
      import { assertSealedAcceptanceLayout } from "./opencode-acceptance-isolation";
      assert(import.meta.main && import.meta.path === ${JSON.stringify(nativeAcceptanceEntry)});
      assert.deepEqual(process.argv.slice(2), [${JSON.stringify(nativeFixtureChildMode)}]);
      await assertSealedAcceptanceLayout();
      console.log(${JSON.stringify(diagnostics[0])});
      console.error(${JSON.stringify(diagnostics[1])});
      const frame = ${JSON.stringify(frame)};
      if (${Boolean(scenario.cancel)}) {
        const interrupted = Promise.withResolvers();
        const dispose = listenForNativeCancellation(interrupted.resolve);
        console.error(${JSON.stringify(ready)});
        assert.equal(await interrupted.promise, ${JSON.stringify(scenario.cancel)});
        dispose();
      }
      ${write}
      process.exitCode = ${fixtureExit};
    `);
    // A hung synthetic child is interrupted, then the real launcher applies its
    // existing cancellation-grace teardown; don't wait for the native deadline.
    const watchdog = setTimeout(() => process.kill(process.pid, "SIGTERM"), 8_000);
    try {
      const run = withAcceptanceProof(({ socket, token }) => runWithReceipt(sandboxArgs(stage, nativeAcceptanceMode, true, socket), {
        PATH: "/usr/bin:/bin",
        THOUGHTLOOM_ACCEPTANCE_CONTROL: acceptanceControlPath,
        THOUGHTLOOM_ACCEPTANCE_TOKEN: token,
        THOUGHTLOOM_ACCEPTANCE_SNAPSHOT_SHA256: snapshotSha256,
        THOUGHTLOOM_ACCEPTANCE_SDK: join(acceptanceStagePath, "sdk/node_modules"),
      }, output));
      if (scenario.invalid) {
        await assert.rejects(run, error => {
          assert(error instanceof SandboxReceiptError);
          assert.equal(error.exitCode, scenario.exit);
          assert.match(error.message, scenario.invalid === "cancelled-pass"
            ? /native exit does not match launcher cancellation; childExit=0/
            : /empty stdout; childExit=1; stdoutBytes=0/);
          return true;
        });
        assert.deepEqual(await readdir(output), []);
        return scenario.exit;
      }
      const code = await run;
      assert.equal(code, scenario.exit);
      assert.deepEqual(await readdir(output), ["receipt.json"]);
      assert.deepEqual(await readFile(join(output, "receipt.json")), Buffer.from(JSON.stringify(frame)));
      return code;
    } finally { clearTimeout(watchdog); }
  } finally { await rm(root, { recursive: true, force: true }); }
}

if (process.argv[2] === "--case") {
  const name = process.argv[3];
  assert(process.argv.length === 4 && name && Object.hasOwn(cases, name));
  const scenario = cases[name];
  assert(scenario);
  // Exit codes 1 and 143 alone cannot distinguish test assertions from the
  // expected fixture failure. This marker is emitted only after the checks.
  process.exitCode = await exercise(scenario);
  console.error("synthetic assertions passed");
} else {
  assert.equal(process.argv.length, 2);
  for (const [name, scenario] of Object.entries(cases)) {
    const child = Bun.spawn(["/usr/bin/bun", "--no-install", "--no-env-file", import.meta.path, "--case", name], {
      env: { PATH: "/usr/bin:/bin" }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    let stderr = "";
    let cancelled = false;
    const drain = (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of child.stderr) {
        stderr += decoder.decode(chunk, { stream: true });
        if (!cancelled && scenario.cancel && stderr.includes(ready)) {
          cancelled = true;
          child.kill(scenario.cancel);
        }
      }
      stderr += decoder.decode();
    })();
    const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text(), drain]);
    assert.equal(code, scenario.exit, `${name}: ${stderr}`);
    assert.equal(stdout, "", `${name}: fixture or relay leaked to host stdout`);
    for (const marker of [...diagnostics, "synthetic assertions passed"]) assert(stderr.includes(marker), `${name}: ${stderr}`);
    if (scenario.cancel) assert(cancelled, `${name}: did not send the intended signal`);
    console.log(`${name}: exit=${code}; ${scenario.invalid ? "rejected without a retained receipt" : "retained exact receipt bytes"}`);
  }
}
