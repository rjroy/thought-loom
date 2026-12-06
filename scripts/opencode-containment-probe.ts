// Synthetic containment proof only. It never starts OpenCode or downloads packages.
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readlink, rm, stat, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Server } from "node:net";
import { join } from "node:path";

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function listen(server: Server, address: string | { host: string; port: number }) {
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(address as never, () => { server.off("error", reject); resolve(); }); });
}
async function exchange(address: string | { host: string; port: number }, message: string) {
  return await new Promise<string>((resolve, reject) => {
    const socket = createConnection(typeof address === "string" ? { path: address } : address);
    socket.setTimeout(3000, () => socket.destroy(new Error("socket timeout")));
    socket.on("connect", () => socket.write(message + "\n"));
    socket.on("data", chunk => { socket.destroy(); resolve(chunk.toString().trim()); });
    socket.on("error", reject);
    socket.on("end", () => reject(new Error("socket closed without response")));
  });
}
async function command(executable: string, args: string[]) {
  const child = spawn(executable, args, { stdio: ["ignore", "pipe", "pipe"] });
  let output = "", error = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { error += chunk; });
  const code = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  assert.equal(code, 0, `${executable} failed: ${error}`);
  return output;
}
async function inner() {
  const data = JSON.parse(await exchange("/tmp/opencode/harness/control.sock", process.env.PROOF_TOKEN ?? "")) as {
    net: string; pid: string; mount: string; hostFile: string; hostSocket: string; port: number; nonce: string;
  };
  for (const name of ["net", "pid", "mnt"] as const) {
    const host = name === "mnt" ? data.mount : data[name];
    assert.notEqual(await readlink(`/proc/self/ns/${name}`), host, `${name} namespace not isolated`);
  }
  const mountinfo = await readFile("/proc/self/mountinfo", "utf8");
  const rootMount = mountinfo.split("\n").find(line => line.split(" ")[4] === "/");
  assert(rootMount && !/\bshared:\d+\b/.test(rootMount.split(" - ")[0]), "Root mount propagates to host");
  for (const hidden of ["/home", "/run"]) await assert.rejects(stat(hidden), { code: "ENOENT" });
  await assert.rejects(stat(data.hostFile), { code: "ENOENT" });
  await assert.rejects(exchange(data.hostSocket, data.nonce), { code: "ENOENT" });
  await assert.rejects(exchange({ host: "127.0.0.1", port: data.port }, data.nonce), { code: "ECONNREFUSED" });
  const links = await command("/usr/bin/ip", ["-o", "link", "show"]);
  assert.equal(links.trim().split("\n").length, 1);
  assert.match(links, /\blo: <[^>]*\bUP\b/);
  for (const family of ["-4", "-6"]) {
    const routes = (await command("/usr/bin/ip", [family, "route", "show", "table", "all"])).trim().split("\n").filter(Boolean);
    assert(routes.every(route => /^(local (127\.0\.0\.0\/8|127\.0\.0\.1|::1) dev lo\b|broadcast 127\.(0\.0\.0|255\.255\.255) dev lo\b)/.test(route)), `Unexpected route: ${routes.join(", ")}`);
  }
  // This separately sessioned helper keeps a host-owned socket open. PID namespace
  // teardown must close it even though it is not in the foreground process group.
  const helper = spawn(process.execPath, ["--no-env-file", "/tmp/opencode/harness/probe.ts", "--detached"], {
    detached: true, stdio: "ignore", env: { PATH: "/usr/bin:/bin", PROOF_TOKEN: data.nonce },
  });
  assert(helper.pid);
  helper.unref();
  const started = await exchange("/tmp/opencode/harness/control.sock", `wait:${data.nonce}`);
  assert.equal(started, "detached-connected");
  console.log("private IP, mount, PID, file and socket checks passed");
}
async function detached() {
  const socket = createConnection({ path: "/tmp/opencode/harness/detached.sock" });
  socket.on("connect", () => socket.write((process.env.PROOF_TOKEN ?? "") + "\n"));
  await new Promise<never>((_, reject) => { socket.on("error", reject); socket.on("close", () => reject(new Error("witness closed"))); });
}
export function sandboxArgs(stage: string, mode: string) {
  const readable = ["/usr/bin/bun", "/usr/bin/ip", "/usr/lib/ld-linux-x86-64.so.2",
    ...["libc.so.6", "libpthread.so.0", "libdl.so.2", "libm.so.6", "libbpf.so.1", "libelf.so.1",
      "libmnl.so.0", "libcap.so.2", "libz.so.1", "libzstd.so.1"].map(name => `/usr/lib/${name}`)];
  return ["--user", "--map-root-user", "--net", "--fork", "--kill-child", "/bin/sh", "-c", 'ip link set lo up && exec "$@"', "proof",
    "/usr/bin/bwrap", "--unshare-pid", "--die-with-parent", "--dir", "/usr", "--dir", "/usr/bin", "--dir", "/usr/lib",
    ...readable.flatMap(path => ["--ro-bind", path, path]), "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib", "/lib64",
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--dir", "/tmp/opencode", "--bind", stage, "/tmp/opencode/harness", "--chdir", "/tmp/opencode/harness", "/usr/bin/bun", "--no-install", "--no-env-file", "/tmp/opencode/harness/probe.ts", mode];
}
async function cancellationWorker(stage: string) {
  let stopping = false;
  const start = () => {
    assert(!stopping, "Spawn rejected after cancellation");
    return spawn("/usr/bin/unshare", sandboxArgs(stage, "--hold"), {
      env: { PATH: "/usr/bin:/bin" }, stdio: "inherit",
    });
  };
  const child = start();
  const onSignal = () => {
    if (stopping) return;
    stopping = true;
    try { process.kill(-process.pid, "SIGTERM"); } catch {}
  };
  process.on("SIGTERM", onSignal);
  try {
    await new Promise<void>((resolve, reject) => { child.once("error", reject); child.once("close", () => resolve()); });
    assert(stopping, "Worker ended without cancellation");
    assert.throws(start, /Spawn rejected after cancellation/);
    await writeFile(join(stage, "cancellation-ok"), "ok");
  } finally { process.off("SIGTERM", onSignal); }
}
export async function runContainmentProbe() {
  const root = await mkdtemp("/tmp/opencode/containment-proof-");
  const stage = join(root, "stage"), hostFile = join(root, "host-file"), hostSocket = join(root, "host.sock");
  await mkdir(stage);
  const nonce = randomBytes(24).toString("hex"), token = randomBytes(24).toString("hex");
  let connectedResolve: (() => void) | undefined, closedResolve: (() => void) | undefined;
  const connected = new Promise<void>(resolve => { connectedResolve = resolve; });
  const closed = new Promise<void>(resolve => { closedResolve = resolve; });
  const echo = () => createServer(socket => socket.once("data", data => socket.end(data.toString().trim() === nonce ? `${nonce}\n` : "denied\n")));
  const host = echo(), tcp = echo();
  const witness = createServer(socket => socket.once("data", data => {
    if (data.toString().trim() !== nonce) { socket.destroy(); return; }
    socket.on("close", () => closedResolve?.());
    connectedResolve?.();
  }));
  const control = createServer(socket => socket.once("data", data => { void (async () => {
    const text = data.toString().trim();
    if (text === `wait:${nonce}`) { await connected; socket.end("detached-connected\n"); return; }
    assert.equal(text, token);
    const address = tcp.address(); assert(address && typeof address !== "string");
    assert.equal(await exchange({ host: "127.0.0.1", port: address.port }, nonce), nonce);
    assert.equal(await readFile(hostFile, "utf8"), nonce);
    assert.equal(await exchange(hostSocket, nonce), nonce);
    socket.end(JSON.stringify({ net: await readlink("/proc/self/ns/net"), pid: await readlink("/proc/self/ns/pid"), mount: await readlink("/proc/self/ns/mnt"), hostFile, hostSocket, port: address.port, nonce }) + "\n");
  })().catch(() => socket.destroy()); }));
  try {
    await writeFile(hostFile, nonce);
    await copyFile(import.meta.path, join(stage, "probe.ts"));
    await listen(host, hostSocket); await listen(tcp, { host: "127.0.0.1", port: 0 });
    await listen(control, join(stage, "control.sock")); await listen(witness, join(stage, "detached.sock"));
    const child = spawn("/usr/bin/unshare", sandboxArgs(stage, "--inner"), { env: { PATH: "/usr/bin:/bin", PROOF_TOKEN: token }, stdio: "inherit", detached: true });
    const timer = setTimeout(() => { if (child.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch {} } }, 15000);
    let code: number | null;
    try { code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); }); }
    finally { clearTimeout(timer); }
    assert.equal(code, 0, "contained synthetic probe failed");
    await Promise.race([closed, delay(3000).then(() => { throw new Error("Detached helper survived PID namespace teardown"); })]);
    console.log("detached helper socket closed on PID namespace teardown");
    const worker = spawn(process.execPath, ["--no-env-file", import.meta.path, "--cancel-worker", stage], {
      env: { PATH: "/usr/bin:/bin" }, stdio: "inherit", detached: true,
    });
    const workerExit = new Promise<number | null>((resolve, reject) => { worker.once("error", reject); worker.once("close", resolve); });
    const readyDeadline = Date.now() + 10000;
    try {
      while (true) {
        try { await stat(join(stage, "hold-ready")); break; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        if (Date.now() >= readyDeadline || worker.exitCode !== null) throw new Error("Cancellation worker did not start");
        await delay(50);
      }
      worker.kill("SIGTERM");
      const status = await Promise.race([workerExit, delay(5000).then(() => { throw new Error("Cancellation worker did not stop"); })]);
      assert.equal(status, 0);
      assert.equal(await readFile(join(stage, "cancellation-ok"), "utf8"), "ok");
      console.log("signal stopped worker; subsequent spawn rejected");
    } finally {
      if (worker.exitCode === null && worker.pid) { try { process.kill(-worker.pid, "SIGKILL"); } catch {} }
    }
  } finally {
    await Promise.all([host, tcp, witness, control].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    await rm(root, { recursive: true, force: true });
  }
}
if (import.meta.main) {
  if (process.argv[2] === "--inner") await inner();
  else if (process.argv[2] === "--detached") await detached();
  else if (process.argv[2] === "--hold") {
    await writeFile("/tmp/opencode/harness/hold-ready", "ready");
    await new Promise(() => { setInterval(() => {}, 1000); });
  }
  else if (process.argv[2] === "--cancel-worker") {
    assert(process.argv[3]);
    await cancellationWorker(process.argv[3]);
  }
  else if (process.argv[2] === "--snapshot") {
    await import("/tmp/opencode/harness/workspace/scripts/opencode-acceptance-snapshot-check.ts");
  }
  else { assert.equal(process.argv.length, 2); await runContainmentProbe(); }
}
