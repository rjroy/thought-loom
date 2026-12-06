// Linux-only test harness. The host listener and control socket exist only for this invocation.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { readlink } from "node:fs/promises";
import { createConnection } from "node:net";
async function exchange(options: { path: string } | { host: string; port: number }, request: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const socket = createConnection(options);
    let data = "";
    socket.setTimeout(3000, () => socket.destroy(new Error("Sentinel timed out")));
    socket.on("connect", () => socket.write(request + "\n"));
    socket.on("data", chunk => { data += chunk; if (data.includes("\n")) { socket.destroy(); resolve(data.split("\n")[0]); } });
    socket.on("error", reject);
    socket.on("end", () => reject(new Error("Sentinel closed without response")));
  });
}

export async function assertNativeNamespaces(pid: number, isolation: {
  namespace: string; hostNamespace: string; pidNamespace: string; hostPidNamespace: string;
}): Promise<void> {
  for (const [name, expected, host] of [
    ["net", isolation.namespace, isolation.hostNamespace],
    ["pid", isolation.pidNamespace, isolation.hostPidNamespace],
  ] as const) {
    const actual = await readlink(`/proc/${pid}/ns/${name}`);
    assert.equal(actual, expected, `Native escaped the acceptance ${name} namespace`);
    assert.notEqual(actual, host, `Native shares the host ${name} namespace`);
  }
}

/** Called before any acceptance resources or native services are created. */
export async function assertAcceptanceIsolation() {
  const path = process.env.THOUGHTLOOM_ACCEPTANCE_CONTROL;
  const token = process.env.THOUGHTLOOM_ACCEPTANCE_TOKEN;
  assert(path && token, "Use scripts/opencode-acceptance-isolation.ts; bare native acceptance is unsafe");
  const proof = JSON.parse(await exchange({ path }, token)) as { pid: number; port: number; nonce: string; namespace: string; pidNamespace: string };
  assert(Number.isSafeInteger(proof.pid) && Number.isSafeInteger(proof.port) && proof.port > 0 && proof.port < 65536);
  assert.match(proof.nonce, /^[a-f0-9]{48}$/);
  const self = await readlink("/proc/self/ns/net");
  assert.notEqual(self, proof.namespace, "Acceptance is in the host network namespace");
  assert.match(proof.pidNamespace, /^pid:\[\d+\]$/);
  const pidNamespace = await readlink("/proc/self/ns/pid");
  assert.notEqual(pidNamespace, proof.pidNamespace, "Acceptance is in the host PID namespace");
  for (const args of [["-4", "route", "show", "table", "all"], ["-6", "route", "show", "table", "all"]]) {
    const result = spawnSync("/usr/bin/ip", args, { encoding: "utf8" });
    assert.equal(result.status, 0, "Could not inspect network routes");
    const routes = result.stdout.trim().split("\n").filter(Boolean);
    assert(routes.every(route => /^(local (127\.0\.0\.0\/8|127\.0\.0\.1|::1) dev lo\b|broadcast 127\.(0\.0\.0|255\.255\.255) dev lo\b)/.test(route)), `Unexpected network route: ${routes.join(", ")}`);
  }
  const loopback = spawnSync("/usr/bin/ip", ["-o", "link", "show", "dev", "lo"], { encoding: "utf8" });
  assert.equal(loopback.status, 0);
  assert.match(loopback.stdout, /<[^>]*\bUP\b/);
  const links = spawnSync("/usr/bin/ip", ["-o", "link", "show"], { encoding: "utf8" });
  assert.equal(links.status, 0);
  assert.equal(links.stdout.trim().split("\n").length, 1, "Unexpected network interface");
  try {
    await exchange({ host: "127.0.0.1", port: proof.port }, proof.nonce);
    throw new Error("Host loopback sentinel is reachable");
  } catch (error) {
    assert.equal((error as NodeJS.ErrnoException).code, "ECONNREFUSED", `Host sentinel was not conclusively unreachable: ${String(error)}`);
  }
  return { namespace: self, hostNamespace: proof.namespace, pidNamespace, hostPidNamespace: proof.pidNamespace };
}

async function main() {
  assert(process.argv.length === 2 || (process.argv.length === 3 && process.argv[2] === "--probe-only"), "Only --probe-only is accepted");
  assert.equal(process.argv[2], "--probe-only", "Native acceptance disabled pending filesystem, dependency and process containment verification");
  await (await import("./opencode-containment-probe")).runContainmentProbe();
}
if (import.meta.main) await main();
