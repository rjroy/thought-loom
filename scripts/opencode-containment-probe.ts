// Synthetic containment probes and the sealed native fixture bootstrap. No package downloads here.
import { strict as assert } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, link, lstat, mkdir, mkdtemp, open, readFile, readlink, realpath, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Server } from "node:net";
import { join } from "node:path";

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const maxReceiptBytes = 64 * 1024;
const receiptName = "receipt.json";
const privateReceiptDirectory = "/tmp/opencode";
const pinnedDirectoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
export const acceptanceStagePath = "/tmp/opencode/harness";
export const acceptanceControlPath = "/tmp/opencode/acceptance-control.sock";
export const nativeAcceptanceMode = "--sealed-native-acceptance";
export const nativeFixtureChildMode = "--sealed-native-fixture-child";
export const nativeAcceptanceWorkMs = 15 * 60_000;
// Reserve time for the inner lifecycle to stop owned resources and publish its failure receipt.
const nativeAcceptanceHardMs = nativeAcceptanceWorkMs + 90_000;
const nativeCancellationGraceMs = 30_000;
export const maxAcceptanceProofBytes = 1024;
export const maxAcceptanceHostDevices = 64;
export const acceptanceSystemFiles = ["/usr/bin/bun", "/usr/bin/ip", "/usr/lib/ld-linux-x86-64.so.2",
  ...["libc.so.6", "libpthread.so.0", "libdl.so.2", "libm.so.6", "libbpf.so.1", "libelf.so.1",
    "libmnl.so.0", "libcap.so.2", "libz.so.1", "libzstd.so.1"].map(name => `/usr/lib/${name}`)];
export const acceptanceDeviceFiles = ["null", "zero", "full", "random", "urandom", "tty"].map(name => `/dev/${name}`);
const snapshotCheck = join(acceptanceStagePath, "workspace/scripts/opencode-acceptance-snapshot-check.ts");
export const acceptanceProbeEntry = join(acceptanceStagePath, "probe.ts");
export const nativeAcceptanceEntry = join(acceptanceStagePath, "workspace/scripts/opencode-export-acceptance.ts");
type NativeCancellation = "SIGINT" | "SIGTERM";
const cancellationByte = { SIGINT: "I", SIGTERM: "T" } as const;

export class SandboxReceiptError extends Error {
  readonly exitCode: 1 | 130 | 143;
  constructor(reason: string, childExit: number | null, bytes: number, interrupted?: 1 | 130 | 143) {
    super(`Sandbox receipt rejected: reason=${reason}; childExit=${childExit ?? "unknown"}; stdoutBytes=${bytes}`);
    this.exitCode = interrupted ?? (childExit === 130 || childExit === 143 ? childExit : 1);
  }
}

export function isMountDevice(value: unknown): value is string {
  return typeof value === "string" && value === value.trim() && /^(0|[1-9]\d{0,3}):(0|[1-9]\d{0,6})$/.test(value);
}

async function hostMountDevices() {
  // A bind shares its backing device with the source mount. Only send device IDs,
  // not host mount paths, and never send a truncated list as a negative witness.
  const devices = new Set<string>();
  for (const row of (await readFile("/proc/self/mountinfo", "utf8")).trimEnd().split("\n")) {
    const device = row.split(" ", 3)[2];
    assert(isMountDevice(device), "Invalid host mount device");
    devices.add(device);
    assert(devices.size <= maxAcceptanceHostDevices, "Host mount inventory exceeds the acceptance proof bound");
  }
  return [...devices].sort();
}

/** Bind mounts must expose the same fixed host peer inodes, not just the right target names. */
export async function acceptancePeerDigest() {
  const hash = createHash("sha256");
  for (const path of [...acceptanceSystemFiles, ...acceptanceDeviceFiles]) {
    const info = await stat(path, { bigint: true });
    assert(path.startsWith("/dev/") ? info.isCharacterDevice() : info.isFile(), `Unexpected peer kind: ${path}`);
    hash.update(JSON.stringify([path, String(info.dev), String(info.ino), String(info.rdev)]) + "\n");
  }
  return hash.digest("hex");
}

type MountRule = { parent?: string; access: "ro" | "rw"; fs?: string };
const mountRules = new Map<string, MountRule>([
  ["/", { access: "rw", fs: "tmpfs" }],
  ["/proc", { parent: "/", access: "rw", fs: "proc" }],
  ["/dev", { parent: "/", access: "rw", fs: "tmpfs" }],
  ["/dev/pts", { parent: "/dev", access: "rw", fs: "devpts" }],
  ["/tmp", { parent: "/", access: "rw", fs: "tmpfs" }],
  [acceptanceStagePath, { parent: "/tmp", access: "ro" }],
  [acceptanceControlPath, { parent: "/tmp", access: "ro" }],
  ...acceptanceSystemFiles.map(path => [path, { parent: "/", access: "ro" }] as const),
  ...acceptanceDeviceFiles.map(path => [path, { parent: "/dev", access: "rw" }] as const),
]);

export async function assertAcceptanceMountInventory() {
  const seen = new Map<string, { id: string; parent: string }>();
  const ids = new Set<string>();
  let tmpDevice: string | undefined;
  for (const row of (await readFile("/proc/self/mountinfo", "utf8")).trimEnd().split("\n")) {
    const [mount, source] = row.split(" - ");
    const [id, parent, device, root, target, access, ...optional] = mount.split(" ");
    const rule = mountRules.get(target);
    assert(rule, `Unexpected acceptance mount: ${target}`);
    assert(!seen.has(target) && !ids.has(id), `Duplicate acceptance mount: ${target}`);
    assert(/^\d+$/.test(id) && /^\d+$/.test(parent) && isMountDevice(device) && source && access, `Invalid mount record: ${target}`);
    assert(!optional.some(field => field.startsWith("shared:")), `Shared acceptance mount: ${target}`);
    const flags = access.split(",");
    assert(flags.includes(rule.access) && !flags.includes(rule.access === "ro" ? "rw" : "ro"),
      `Unexpected access for acceptance mount: ${target}`);
    if (rule.fs) assert.equal(source.split(" ")[0], rule.fs, `Unexpected filesystem for acceptance mount: ${target}`);
    if (target === "/tmp") {
      assert.equal(root, "/", "Acceptance /tmp must expose the root of its own tmpfs");
      tmpDevice = device;
    }
    if (target === acceptanceStagePath) assert(!flags.includes("noexec"), "Staged native artifact is on a noexec mount");
    ids.add(id);
    seen.set(target, { id, parent });
  }
  for (const [target, rule] of mountRules) {
    const entry = seen.get(target);
    assert(entry, `Missing acceptance mount: ${target}`);
    if (rule.parent) assert.equal(entry.parent, seen.get(rule.parent)?.id, `Unexpected mount parent: ${target}`);
  }
  assert(tmpDevice, "Missing acceptance /tmp device");
  return tmpDevice;
}

async function exchangeAcceptanceProof(options: { path: string } | { host: string; port: number }, request: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const socket = createConnection(options);
    let data = "", bytes = 0;
    const deadline = setTimeout(() => socket.destroy(new Error("Sentinel timed out")), 3000);
    socket.on("close", () => clearTimeout(deadline));
    socket.on("connect", () => socket.write(request + "\n"));
    socket.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxAcceptanceProofBytes) { socket.destroy(new Error("Oversized sentinel reply")); return; }
      if (chunk.some(byte => byte > 0x7f)) { socket.destroy(new Error("Non-ASCII sentinel reply")); return; }
      data += chunk.toString("ascii");
    });
    socket.on("error", reject);
    socket.on("end", () => {
      if (data.length > 1 && data.indexOf("\n") === data.length - 1) resolve(data.slice(0, -1));
      else reject(new Error("Expected one complete sentinel reply"));
    });
  });
}

function parseAcceptanceProof(text: string) {
  const value: unknown = JSON.parse(text);
  assert(value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 8,
    "Invalid acceptance proof shape");
  const { pid, port, nonce, namespace, pidNamespace, mountNamespace, peerDigest, hostMountDevices } = value as Record<string, unknown>;
  assert(typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0);
  assert(typeof port === "number" && Number.isSafeInteger(port) && port > 0 && port < 65536);
  assert(typeof nonce === "string" && nonce.length === 48 && /^[a-f0-9]{48}$/.test(nonce));
  assert(typeof namespace === "string" && /^net:\[\d+\]$/.test(namespace) && namespace === namespace.trim());
  assert(typeof pidNamespace === "string" && /^pid:\[\d+\]$/.test(pidNamespace) && pidNamespace === pidNamespace.trim());
  assert(typeof mountNamespace === "string" && /^mnt:\[\d+\]$/.test(mountNamespace) && mountNamespace === mountNamespace.trim());
  assert(typeof peerDigest === "string" && peerDigest.length === 64 && /^[a-f0-9]{64}$/.test(peerDigest));
  assert(Array.isArray(hostMountDevices) && hostMountDevices.length > 0 && hostMountDevices.length <= maxAcceptanceHostDevices
    && hostMountDevices.every(isMountDevice) && new Set(hostMountDevices).size === hostMountDevices.length,
    "Invalid host mount inventory in acceptance proof");
  return { port, nonce, namespace, pidNamespace, mountNamespace, peerDigest, hostMountDevices };
}

/** Local attestation uses only the installed probe and built-ins, before staged imports. */
export async function assertAcceptanceIsolation() {
  const tmpDevice = await assertAcceptanceMountInventory();
  const path = process.env.THOUGHTLOOM_ACCEPTANCE_CONTROL;
  const token = process.env.THOUGHTLOOM_ACCEPTANCE_TOKEN;
  assert(path === acceptanceControlPath && token && /^[a-f0-9]{48}$/.test(token),
    "Use scripts/opencode-acceptance-isolation.ts; bare native acceptance is unsafe");
  const proof = parseAcceptanceProof(await exchangeAcceptanceProof({ path }, token));
  assert(!proof.hostMountDevices.includes(tmpDevice), "Acceptance /tmp shares a host backing device");
  const self = await readlink("/proc/self/ns/net");
  assert.notEqual(self, proof.namespace, "Acceptance is in the host network namespace");
  const pidNamespace = await readlink("/proc/self/ns/pid");
  assert.notEqual(pidNamespace, proof.pidNamespace, "Acceptance is in the host PID namespace");
  const mountNamespace = await readlink("/proc/self/ns/mnt");
  assert.notEqual(mountNamespace, proof.mountNamespace, "Acceptance is in the host mount namespace");
  assert(await acceptancePeerDigest() === proof.peerDigest, "Acceptance system file or device peer identity changed");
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
    await exchangeAcceptanceProof({ host: "127.0.0.1", port: proof.port }, proof.nonce);
    throw new Error("Host loopback sentinel is reachable");
  } catch (error) {
    assert.equal((error as NodeJS.ErrnoException).code, "ECONNREFUSED", `Host sentinel was not conclusively unreachable: ${String(error)}`);
  }
  return {
    namespace: self, hostNamespace: proof.namespace, pidNamespace, hostPidNamespace: proof.pidNamespace,
    mountNamespace, hostMountNamespace: proof.mountNamespace,
  };
}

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
export function sandboxArgs(stage: string, mode: string, readOnlyStage = false, controlSocket?: string) {
  assert(!controlSocket || readOnlyStage, "Acceptance control requires a read-only stage");
  assert(mode !== nativeAcceptanceMode || (readOnlyStage && controlSocket), "Native acceptance requires the sealed stage and control proof");
  return ["--user", "--map-root-user", "--net", "--fork", "--kill-child", "/bin/sh", "-c", 'ip link set lo up && exec "$@"', "proof",
    "/usr/bin/bwrap", "--unshare-pid", "--die-with-parent", "--dir", "/usr", "--dir", "/usr/bin", "--dir", "/usr/lib",
    ...acceptanceSystemFiles.flatMap(path => ["--ro-bind", path, path]), "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib", "/lib64",
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--dir", "/tmp/opencode",
    readOnlyStage ? "--ro-bind" : "--bind", stage, acceptanceStagePath,
    ...(controlSocket ? ["--ro-bind", controlSocket, acceptanceControlPath] : []),
    "--chdir", acceptanceStagePath, "/usr/bin/bun", "--no-install", "--no-env-file", acceptanceProbeEntry, mode];
}

/** Only exact, fixed-size challenges can trigger a reply; neither listener accepts commands or paths. */
function proofServer(challenge: string, reply: () => string) {
  const expected = Buffer.from(`${challenge}\n`);
  const server = createServer(socket => {
    let received = 0;
    const deadline = setTimeout(() => socket.destroy(), 3000);
    socket.on("close", () => clearTimeout(deadline));
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk: Buffer) => {
      if (!chunk.equals(expected.subarray(received, received + chunk.length))) {
        socket.destroy();
        return;
      }
      received += chunk.length;
      if (received === expected.length) socket.end(`${reply()}\n`);
    });
  });
  server.maxConnections = 4;
  return server;
}

export async function withAcceptanceProof<T>(run: (proof: {
  socket: string; token: string; hiddenFile: string;
}) => Promise<T>): Promise<T> {
  const root = await mkdtemp("/tmp/opencode/acceptance-proof-");
  const socket = join(root, "control.sock"), hiddenFile = join(root, "host-only");
  const token = randomBytes(24).toString("hex"), nonce = randomBytes(24).toString("hex");
  let response = "";
  const control = proofServer(token, () => response);
  const tcp = proofServer(nonce, () => nonce);
  try {
    await writeFile(hiddenFile, "owned host-only sentinel", { flag: "wx", mode: 0o600 });
    await listen(tcp, { host: "127.0.0.1", port: 0 });
    const address = tcp.address();
    assert(address && typeof address !== "string");
    assert.equal(await exchange({ host: "127.0.0.1", port: address.port }, nonce), nonce);
    response = JSON.stringify({
      pid: process.pid, port: address.port, nonce,
      namespace: await readlink("/proc/self/ns/net"),
      pidNamespace: await readlink("/proc/self/ns/pid"),
      mountNamespace: await readlink("/proc/self/ns/mnt"),
      peerDigest: await acceptancePeerDigest(),
      hostMountDevices: await hostMountDevices(),
    });
    assert(Buffer.byteLength(response) + 1 <= maxAcceptanceProofBytes, "Oversized acceptance proof");
    await listen(control, socket);
    return await run({ socket, token, hiddenFile });
  } finally {
    await Promise.all([control, tcp].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    await rm(root, { recursive: true, force: true });
  }
}

async function runOwnedSandbox(args: string[], env: NodeJS.ProcessEnv, receiptChannel: boolean, timeoutMs = 15_000) {
  const native = args.at(-1) === nativeAcceptanceMode;
  const child = Bun.spawn(["/usr/bin/unshare", ...args], {
    env, stdin: native ? "pipe" : "ignore", stdout: receiptChannel ? "pipe" : "inherit", stderr: "inherit", detached: true,
  });
  const reader = child.stdout instanceof ReadableStream ? child.stdout.getReader() : undefined;
  const chunks: Buffer[] = [];
  let bytes = 0;
  let childExit: number | null = null;
  let stopped: { reason: string; code: 1 | 130 | 143 } | undefined;
  let requested: 130 | 143 | undefined;
  let signalTimer: ReturnType<typeof setTimeout> | undefined;
  const abort = Promise.withResolvers<void>();
  function stop(reason: string, code: 1 | 130 | 143 = 1) {
    if (stopped) return;
    stopped = { reason, code };
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
    void reader?.cancel().catch(() => {});
    abort.resolve();
  }
  async function drain() {
    if (!reader) return;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done || stopped) return;
        bytes += value.byteLength;
        if (bytes > maxReceiptBytes) { stop("stdout exceeds 64 KiB", requested ?? 1); return; }
        chunks.push(Buffer.from(value));
      }
    } catch {
      stop("stdout read failed", requested ?? 1);
    } finally {
      reader.releaseLock();
    }
  }
  function interrupt(code: 130 | 143, signal: NativeCancellation) {
    if (!native) { stop(`launcher interrupted by ${signal}`, code); return; }
    if (requested || stopped) return;
    requested = code;
    // One fixed cancellation byte, not a command channel. Killing unshare with
    // INT/TERM would tear down its PID namespace instead of reaching the fixture.
    const input = child.stdin;
    if (!input || typeof input !== "object") { stop("native cancellation pipe unavailable", code); return; }
    signalTimer = setTimeout(() => stop("native cancellation grace exceeded", code), nativeCancellationGraceMs);
    try {
      input.write(cancellationByte[signal]);
      void Promise.resolve(input.end()).catch(() => stop("native cancellation pipe closed", code));
    } catch { stop("native cancellation pipe closed", code); }
  }
  const onInt = () => interrupt(130, "SIGINT");
  const onTerm = () => interrupt(143, "SIGTERM");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  const timer = setTimeout(() => stop("sandbox deadline exceeded", requested ?? 1), timeoutMs);
  // Exit and pipe EOF are independent, even on runtimes that report a close early.
  const joined = Promise.allSettled([child.exited.then(code => { childExit = code; }), drain()]);
  try {
    await Promise.race([joined, abort.promise]);
    if (stopped) {
      // Never let a stalled pipe or an unjoined namespace extend the deadline
      // indefinitely after the kill request. This path cannot publish a receipt.
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([joined, new Promise<void>(resolve => { graceTimer = setTimeout(resolve, 2000); })]);
      } finally {
        if (graceTimer !== undefined) clearTimeout(graceTimer);
        child.unref();
      }
      throw new SandboxReceiptError(stopped.reason, childExit, bytes, stopped.code);
    }
    if (childExit === null) throw new SandboxReceiptError("sandbox exit status unavailable", null, bytes);
    // A failure (including the fixture's earlier work deadline) may have won
    // before the cancellation arrived. Never retain success after interruption.
    if (requested && childExit !== requested && (childExit !== 1 || bytes === 0)) {
      throw new SandboxReceiptError("native exit does not match launcher cancellation", childExit, bytes, requested);
    }
    return { code: childExit, receipt: Buffer.concat(chunks, bytes) };
  } finally {
    clearTimeout(timer);
    if (signalTimer !== undefined) clearTimeout(signalTimer);
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
  }
}

function parseReceipt(receipt: Buffer, code: number): Record<string, unknown> {
  const size = receipt.byteLength;
  if (size === 0) throw new SandboxReceiptError("empty stdout", code, size);
  let text: string;
  // Keep any leading BOM visible to JSON.parse, which rejects it.
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(receipt); }
  catch { throw new SandboxReceiptError("invalid UTF-8 JSON receipt encoding", code, size); }
  let data: unknown;
  try { data = JSON.parse(text); }
  catch { throw new SandboxReceiptError("expected one valid UTF-8 JSON receipt (invalid JSON or extra stdout)", code, size); }
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new SandboxReceiptError("expected one JSON receipt object", code, size);
  }
  return data as Record<string, unknown>;
}

function assertNativeReceipt(frame: Record<string, unknown>, code: number, size: number) {
  if (![0, 1, 130, 143].includes(code) || frame.kind !== "native-acceptance"
    || frame.exitCode !== code || frame.result !== (code === 0 ? "PASS" : "FAIL")) {
    throw new SandboxReceiptError("native exit status and receipt disagree", code, size);
  }
}

async function publishReceipt(outputFd: number, receipt: Buffer) {
  const output = `/proc/self/fd/${outputFd}`;
  const staging = await mkdtemp(join(output, ".receipt-"));
  try {
    const stage = await open(staging, pinnedDirectoryFlags);
    try {
      const temporary = `/proc/self/fd/${stage.fd}/${receiptName}`;
      const file = await open(temporary, "wx", 0o600);
      try {
        try {
          await file.writeFile(receipt);
          await file.sync();
        } finally { await file.close(); }
        // Expose the complete inode atomically; link refuses any existing destination.
        await link(temporary, join(output, receiptName));
      } finally { await unlink(temporary); }
    } finally { await stage.close(); }
  } finally { await rmdir(staging); }
}

/** Capture a single bounded JSON object on dedicated stdout. Diagnostics use stderr.
 * The caller must keep the host output directory out of the sandbox's mounts and environment.
 */
export async function runWithReceipt(args: string[], env: NodeJS.ProcessEnv, directory: string,
  verify?: (data: Record<string, unknown>, code: number) => void | Promise<void>) {
  const output = await open(directory, pinnedDirectoryFlags);
  try {
    const { code, receipt } = await runOwnedSandbox(args, env, true,
      args.at(-1) === nativeAcceptanceMode ? nativeAcceptanceHardMs : undefined);
    const size = receipt.byteLength;
    const frame = parseReceipt(receipt, code);
    if (args.at(-1) === nativeAcceptanceMode) assertNativeReceipt(frame, code, size);
    try { await verify?.(frame, code); }
    catch { throw new SandboxReceiptError("receipt does not match the sealed run or start evidence", code, size); }
    await publishReceipt(output.fd, receipt);
    return code;
  } finally { await output.close(); }
}

export async function runReceiptProbe(args: string[]) {
  const [exitFlag, exit, markerFlag, marker, sentinelFlag, sentinel, directoryFlag, directory] = args;
  assert(args.length === 8 && exitFlag === "--child-exit" && markerFlag === "--marker"
    && sentinelFlag === "--host-sentinel" && directoryFlag === "--receipt-dir", "Invalid receipt probe arguments");
  assert(exit === "0" || exit === "23", "Receipt probe exit must be 0 or 23");
  assert(marker && /^[a-zA-Z0-9_-]{1,80}$/.test(marker), "Invalid synthetic receipt marker");
  for (const path of [sentinel, directory]) {
    assert(path && path.startsWith("/tmp/opencode/") && await realpath(path) === path, "Expected a canonical test-owned path below /tmp/opencode");
  }
  assert((await lstat(sentinel)).isFile(), "Expected a host-only sentinel file");
  const stage = await mkdtemp("/tmp/opencode/receipt-probe-");
  try {
    await copyFile(import.meta.path, join(stage, "probe.ts"));
    return await runWithReceipt(sandboxArgs(stage, "--receipt-inner", true), {
      PATH: "/usr/bin:/bin", RECEIPT_EXIT: exit, RECEIPT_MARKER: marker, RECEIPT_SENTINEL: sentinel,
    }, directory);
  } finally { await rm(stage, { recursive: true, force: true }); }
}

async function receiptInner() {
  const { RECEIPT_EXIT: exit, RECEIPT_MARKER: marker, RECEIPT_SENTINEL: sentinel } = process.env;
  assert((exit === "0" || exit === "23") && marker && sentinel);
  await assert.rejects(stat(sentinel), { code: "ENOENT" });
  await assert.rejects(writeFile("/tmp/opencode/harness/receipt-write-probe", "", { flag: "wx" }), { code: "EROFS" });
  await emitPrivateReceipt({ marker, childExit: Number(exit), privateTmpReceipt: true, hostSentinelHidden: true });
  process.exitCode = Number(exit);
}

export async function writePrivateReceipt(data: object) {
  const receipt = Buffer.from(JSON.stringify(data));
  assert(receipt.byteLength <= maxReceiptBytes, "Sandbox receipt exceeds 64 KiB");
  await writeFile(join(privateReceiptDirectory, receiptName), receipt, { flag: "wx", mode: 0o600 });
  return receipt;
}

async function relayReceipt(receipt: Buffer) {
  const bytes = await Bun.write(Bun.stdout, receipt);
  assert.equal(bytes, receipt.byteLength, "Short sandbox receipt write");
  return bytes;
}

export async function emitPrivateReceipt(data: object) {
  return await relayReceipt(await writePrivateReceipt(data));
}

/** Consume only the fixed cancellation frame, after the child can run cleanup. */
export function listenForNativeCancellation(terminate: (signal: NativeCancellation) => void) {
  const input = process.stdin;
  let frame: string | undefined;
  let invalid = false;
  function onData(chunk: Buffer) {
    if (frame !== undefined || chunk.byteLength !== 1) invalid = true;
    else frame = chunk.toString("latin1");
  }
  function onEnd() {
    if (invalid) return;
    if (frame === cancellationByte.SIGINT) terminate("SIGINT");
    else if (frame === cancellationByte.SIGTERM) terminate("SIGTERM");
  }
  function onError() { invalid = true; } // Launcher still owns the hard teardown bound.
  input.on("data", onData);
  input.once("end", onEnd);
  input.on("error", onError);
  return () => {
    input.pause();
    input.off("data", onData);
    input.off("end", onEnd);
    input.off("error", onError);
  };
}

async function readPrivateReceipt(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    assert(info.isFile() && info.nlink === 1 && info.size > 0 && info.size <= maxReceiptBytes,
      "Expected one bounded regular receipt file");
    // Bound actual reads too; do not let an inode that changes after fstat
    // allocate an unbounded buffer or supply more than its attested length.
    const receipt = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < receipt.length) {
      const { bytesRead } = await file.read(receipt, offset, receipt.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    assert.equal(offset, info.size, "Private receipt changed length");
    return receipt.subarray(0, offset);
  } finally { await file.close(); }
}

async function runSealedNativeChild(seal: { snapshotSha256: string; binarySha256: string }) {
  const directory = await open(privateReceiptDirectory, pinnedDirectoryFlags);
  try {
    const path = `/proc/self/fd/${directory.fd}/${receiptName}`;
    await assert.rejects(lstat(path), { code: "ENOENT" });
    // Keep the fixture in this namespace. It inherits the cancellation pipe
    // directly, so early interrupts wait for its handler rather than killing
    // an unattested child or unshare. The fixture never inherits receipt stdout.
    const child = Bun.spawn(["/usr/bin/bun", "--no-install", "--no-env-file", nativeAcceptanceEntry, nativeFixtureChildMode], {
      cwd: acceptanceStagePath, env: process.env, stdin: "inherit", stdout: 2, stderr: "inherit",
    });
    // The outer launcher owns the deadline, cancellation grace and namespace
    // teardown. Do not read or relay the file until the direct child has exited.
    const code = await child.exited;
    process.exitCode = code;
    let receipt: Buffer;
    try {
      receipt = await readPrivateReceipt(path);
      const frame = parseReceipt(receipt, code);
      assertNativeReceipt(frame, code, receipt.length);
      assert(frame.snapshotSha256 === seal.snapshotSha256 && frame.binarySha256 === seal.binarySha256);
    } catch {
      console.error(`Native receipt not relayed: missing or invalid private file, child status, or seal; fixtureExit=${code}`);
      if (code === 0) process.exitCode = 1;
      return;
    }
    const bytes = await relayReceipt(receipt);
    console.error(`Native receipt relayed: stdoutBytes=${bytes}; fixtureExit=${code}`);
  } finally { await directory.close(); }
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
    const { code } = await runOwnedSandbox(sandboxArgs(stage, "--inner"), { PATH: "/usr/bin:/bin", PROOF_TOKEN: token }, false);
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
  else if (process.argv[2] === "--receipt-inner") await receiptInner();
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
    await import(snapshotCheck);
  }
  else if (process.argv[2] === "--sealed-preflight") {
    try { await import(snapshotCheck); }
    catch (error) {
      console.error(error);
      await emitPrivateReceipt({ result: "PREFLIGHT_FAIL", nativeExecutableStarted: false });
      process.exitCode = 1;
    }
  }
  else if (process.argv[2] === nativeAcceptanceMode) {
    assert(import.meta.path === acceptanceProbeEntry && process.argv[1] === acceptanceProbeEntry
      && process.argv.length === 3 && process.cwd() === acceptanceStagePath,
      "Internal native mode requires the installed sealed probe");
    assert(process.env.THOUGHTLOOM_ACCEPTANCE_SDK === join(acceptanceStagePath, "sdk/node_modules")
      && /^[a-f0-9]{64}$/.test(process.env.THOUGHTLOOM_ACCEPTANCE_SNAPSHOT_SHA256 ?? ""),
      "Internal native mode requires the sealed launch environment");
    // First attest using only the installed probe. Host or incorrectly mounted
    // invocations cannot import from the staged path or write even a fail receipt.
    await assertAcceptanceIsolation();
    const verifier = join(acceptanceStagePath, "workspace/scripts/opencode-acceptance-isolation.ts");
    const { assertSealedAcceptanceLayout } = await import(verifier);
    await runSealedNativeChild(await assertSealedAcceptanceLayout());
  }
  else { assert.equal(process.argv.length, 2); await runContainmentProbe(); }
}
