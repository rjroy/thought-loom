// Opt-in, synthetic native acceptance. Never point this at an operator service.
// Launch only through scripts/opencode-acceptance-isolation.ts.
import { OpenCode } from "@opencode/client";
import { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { startDaemon, type RunningDaemon } from "../src/daemon/runtime";
import { SqliteDailyReviews } from "../src/storage/daily-review";
import { SqliteRunRepository } from "../src/storage/run";
import { SqliteRunWorkerState } from "../src/storage/run-worker";
import { migrate, SqliteStore } from "../src/storage/sqlite";
import { installTerminationCleanup } from "../tests/opencode/lifecycle";
import { checkDeniedContinuation, type ContinuationEvidence, type ContinuationLabel } from "./opencode-acceptance-continuation";
import { assertNativeNamespaces, assertSealedAcceptanceLayout } from "./opencode-acceptance-isolation";
import {
  acceptanceFixtureDirectories, acceptanceStartConfig, nativeAcceptanceOutcome,
  prepareAcceptanceStart, startAfterPreparation, type AcceptancePhase,
} from "./opencode-acceptance-start";
import {
  acceptanceStagePath, listenForNativeCancellation, nativeAcceptanceEntry, nativeAcceptanceWorkMs,
  nativeFixtureChildMode, writePrivateReceipt,
} from "./opencode-containment-probe";

assert(import.meta.main && import.meta.path === nativeAcceptanceEntry && process.argv[1] === nativeAcceptanceEntry
  && process.argv.length === 3 && process.argv[2] === nativeFixtureChildMode && process.cwd() === acceptanceStagePath,
  "Native acceptance must be launched by the sealed --native-acceptance mode; direct invocation is forbidden");
const { isolation, snapshotSha256, binarySha256 } = await assertSealedAcceptanceLayout();
assert.equal(await realpath("/tmp/opencode"), "/tmp/opencode");
const inspect = async (path: string) => {
  try {
    const stat = await lstat(path);
    return stat.isSymbolicLink() ? "symlink" as const : stat.isDirectory() ? "directory" as const : stat.isFile() ? "file" as const : "error" as const;
  } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" as const : "error" as const; }
};
assert.equal(await inspect("/etc/opencode"), "missing");
const root = await mkdtemp("/tmp/opencode/export-acceptance-");
const dirs = acceptanceFixtureDirectories;
const source = { id: "fixture-export-terrace", title: "Owned terrace notes", text: "A café terrace can retain rainwater." };
const markdown = "# Terrace findings\n\nThe recorded terrace design retains rainwater.";
const user = "test-user-01234567890123456789012345";
const ai = "test-agent-0123456789012345678901234";
const callbackToken = randomBytes(24).toString("hex");
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const now = () => "2031-01-01T12:00:00.000Z";
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
type Wire = { path: string; body: unknown; status: number; response: string };
const wire: Wire[] = [];
const requests: { sessionId: string; messages: unknown[]; tools: unknown }[] = [];
const stages = new Map<string, number>();
let providerArrivals = 0;
const diagnostics: Record<string, unknown> = {};
const continuations: Partial<Record<ContinuationLabel, ContinuationEvidence>> = {};
const secrets = [callbackToken, "fixture-only", user, ai];
const redact = (text: string) => secrets.reduce((value, secret) => value.replaceAll(secret, "[redacted]"), text);
type FileLog = { path: string; tail: string };
async function collectNativeLogs(): Promise<FileLog[]> {
  const logs: FileLog[] = [];
  let visited = 0;
  async function walk(path: string, depth: number): Promise<void> {
    if (depth > 6 || visited >= 500 || logs.length >= 12) return;
    let entries;
    try { entries = await readdir(path, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    for (const entry of entries) {
      if (++visited > 500 || logs.length >= 12) break;
      const item = join(path, entry.name);
      if (entry.isDirectory()) await walk(item, depth + 1);
      else if (entry.isFile() && (entry.name.endsWith(".log") || entry.name === "log")) {
        const file = await open(item, "r");
        try {
          const stat = await file.stat();
          const length = Math.min(stat.size, 64 * 1024);
          const buffer = Buffer.alloc(length);
          const { bytesRead } = await file.read(buffer, 0, length, stat.size - length);
          const text = buffer.subarray(0, bytesRead).toString("utf8");
          const tail = stat.size > length ? text.slice(text.indexOf("\n") === -1 ? text.length : text.indexOf("\n") + 1) : text;
          logs.push({ path: item.slice(root.length + 1), tail: redact(tail) });
        } finally { await file.close(); }
      }
    }
  }
  for (const dir of ["data", "state", "cache"]) await walk(join(root, dir), 0);
  return logs;
}
let provider: ReturnType<typeof Bun.serve> | undefined;
let proxy: ReturnType<typeof Bun.serve> | undefined;
let daemon: RunningDaemon | undefined;
let native: ReturnType<typeof spawn> | undefined;
type StartEvidence = {
  status: "not-attempted" | "preparing" | "spawned" | "attested" | "listening" | "responsive";
  stdout: string;
  stderr: string;
  fileLogs: FileLog[];
  pid?: number;
  url?: string;
  exit?: { code: number | null; signal: string | null };
  spawnError?: string;
};
const startEvidence: Record<AcceptancePhase["kind"], StartEvidence> = {
  initial: { status: "not-attempted", stdout: "", stderr: "", fileLogs: [] },
  "plugin-free-restart": { status: "not-attempted", stdout: "", stderr: "", fileLogs: [] },
};
let currentPhase: AcceptancePhase["kind"] | undefined;
const outcome = nativeAcceptanceOutcome();
let failure: string | undefined;
const cleanupErrors: string[] = [];
let receiptExit: 0 | 1 | 130 | 143 | undefined;

/** Budget the JSON-encoded size, including escape expansion, and redact before clipping. */
function receiptText(value: string, limit: number) {
  const text = redact(value);
  if (Buffer.byteLength(JSON.stringify(text)) <= limit) return text;
  let tail = text.slice(-limit);
  while (Buffer.byteLength(JSON.stringify(`[truncated]\n${tail}`)) > limit) tail = tail.slice(Math.ceil(tail.length / 2));
  return `[truncated]\n${tail}`;
}

function receiptValue(value: object, limit: number): unknown {
  const text = redact(JSON.stringify(value));
  if (Buffer.byteLength(text) <= limit) return JSON.parse(text);
  return { truncated: true, tail: receiptText(text, limit - 128) };
}

function boundedStart(evidence: StartEvidence) {
  return {
    ...evidence,
    stdout: receiptText(evidence.stdout, 4_096),
    stderr: receiptText(evidence.stderr, 4_096),
    fileLogs: receiptValue(evidence.fileLogs, 6_144),
    spawnError: evidence.spawnError === undefined ? undefined : receiptText(evidence.spawnError, 1_024),
  };
}

const lifecycle = installTerminationCleanup({
  actionTimeoutMs: 15000,
  onError(error) {
    cleanupErrors.push(receiptText(String(error), 512));
    console.error("cleanup failed:", cleanupErrors.at(-1));
    process.exitCode = outcome.final(true).exitCode;
  },
  onSignal(signal) {
    // Do not overwrite a finalized failure while its receipt file is writing.
    if (receiptExit !== undefined && receiptExit !== 0) return receiptExit;
    const stopped = outcome.stop(signal === "SIGINT" ? 130 : 143, `Interrupted by ${signal}`);
    process.exitCode = stopped.exitCode;
    console.error(`Native acceptance stopping: exit=${stopped.exitCode}; reason=${stopped.reason}`);
    return stopped.exitCode;
  },
});
const deadlineReason = "Native acceptance exceeded its 15-minute work deadline";
const workEndsAt = performance.now() + nativeAcceptanceWorkMs;
const workDeadline = setTimeout(() => {
  const stopped = outcome.stop(1, deadlineReason);
  process.exitCode = stopped.exitCode;
  console.error(`Native acceptance stopping: exit=${stopped.exitCode}; reason=${stopped.reason}`);
  // Enter cleanup in this turn, not via a self-signal that can lose a completion race.
  void lifecycle.cleanup().catch(() => {}).finally(() => process.exit(stopped.exitCode));
}, nativeAcceptanceWorkMs);
workDeadline.unref();
async function stopGroup(child: ReturnType<typeof spawn> | undefined) {
  if (!child?.pid) return;
  const pid = child.pid;
  try { process.kill(-pid, "SIGTERM"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  await delay(1000);
  try { process.kill(-pid, 0); process.kill(-pid, "SIGKILL"); await delay(200); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  try { process.kill(-pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return; throw error; }
  throw new Error(`Owned process group ${pid} still exists`);
}
lifecycle.add(async () => { await daemon?.stop(); });
lifecycle.add(async () => { await stopGroup(native); });
lifecycle.add(async () => { await Promise.resolve(proxy?.stop(true)); await Promise.resolve(provider?.stop(true)); });
lifecycle.add(async () => {
  if (!currentPhase || startEvidence[currentPhase].pid === undefined) return;
  const logs = await collectNativeLogs();
  startEvidence[currentPhase].fileLogs = currentPhase === "initial" ? logs
    : logs.filter(log => !startEvidence.initial.fileLogs.some(first => first.path === log.path && first.tail === log.tail));
});
lifecycle.add(async () => {
  // Only remove the fixture's own contents. The parent owns the retained receipt pathname.
  for (const dir of dirs) await rm(join(root, dir), { recursive: true, force: true });
  await rm(join(root, "empty.gitconfig"), { force: true });
});
lifecycle.add(async () => {
  // Reserve independent space for each start. Even saturated logs cannot crowd
  // out the failure, suite evidence or the other start within the 64 KiB frame.
  const { exitCode, result, interruption } = outcome.final(failure !== undefined || cleanupErrors.length > 0);
  receiptExit = exitCode;
  process.exitCode = exitCode;
  const reason = interruption ?? failure;
  console.error(`Native acceptance finalizing: result=${result}; exit=${exitCode}; initial=${startEvidence.initial.status}; restart=${startEvidence["plugin-free-restart"].status}`);
  const receipt = await writePrivateReceipt({
    kind: "native-acceptance", result, exitCode, snapshotSha256, binarySha256,
    failure: reason === undefined ? undefined : receiptText(reason, 4_096),
    cleanupErrors: receiptValue(cleanupErrors, 3_072),
    starts: { initial: boundedStart(startEvidence.initial), "plugin-free-restart": boundedStart(startEvidence["plugin-free-restart"]) },
    diagnostics: receiptValue(diagnostics, 16_384),
    continuations: receiptValue(continuations, 5_120),
    trace: receiptValue({
      providerArrivals, requests: requests.length, callbacks: wire.length,
      recentCallbacks: wire.slice(-32).map(({ path, status }) => ({ path, status })),
    }, 4_096),
  });
  console.error(`Native acceptance private receipt written: fileBytes=${receipt.byteLength}`);
});

const stopListening = listenForNativeCancellation(lifecycle.terminate);
try {
  for (const dir of dirs) { lifecycle.throwIfStopping(); await mkdir(join(root, dir), { mode: 0o700 }); }
  await writeFile(join(root, "empty.gitconfig"), "");
  // Copy only the integration package into the owned fixture; never install into the source tree.
  const pluginSource = join(import.meta.dir, "../integrations/opencode-export");
  assert.equal(await inspect(pluginSource), "directory", "Export plugin is not available");
  await cp(pluginSource, join(root, "plugin"), {
    recursive: true, filter: path => !path.split("/").some(part => part === "node_modules" || part === ".git"),
  });
  const pluginPackagePath = join(root, "plugin/package.json");
  const pluginPackage = JSON.parse(await readFile(pluginPackagePath, "utf8")) as Record<string, unknown>;
  const dependencies = pluginPackage.dependencies;
  assert(dependencies === undefined || (typeof dependencies === "object" && dependencies !== null && !Array.isArray(dependencies)));
  assert(Object.keys(dependencies ?? {}).every(key => key === "@opencode/plugin"), "Unexpected plugin dependency; fixture permits only the pinned public SDK");
  assert.deepEqual(dependencies, { "@opencode/plugin": "2.4.5" }, "Unexpected SDK version");
  const sdk = process.env.THOUGHTLOOM_ACCEPTANCE_SDK;
  assert(sdk && isAbsolute(sdk), "Missing staged SDK");
  await cp(sdk, join(root, "plugin/node_modules"), { recursive: true, verbatimSymlinks: true });

  provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    providerArrivals++;
    if (new URL(req.url).pathname !== "/v1/chat/completions" || req.method !== "POST") return new Response("not found", { status: 404 });
    const body = await req.json() as { model?: string; messages?: unknown[]; tools?: unknown };
    if (body.model !== "fixture-model" || !Array.isArray(body.messages)) return new Response("invalid request", { status: 400 });
    const userInputs = body.messages.filter((message): message is { role: string; content: string } =>
      typeof message === "object" && message !== null && "role" in message && message.role === "user"
      && "content" in message && typeof message.content === "string");
    if (userInputs.length !== 1) return new Response("invalid owned input", { status: 400 });
    const inputHash = digest(Buffer.from(userInputs[0].content, "utf8"));
    const dispatches = wire.filter(item => item.path.endsWith("/dispatch") && item.status === 200)
      .map(item => ({ body: item.body as { sessionId: string }, value: JSON.parse(item.response) as { state: string; inputSha256?: string; agent?: string } }))
      .filter(item => item.value.state === "active" && item.value.inputSha256 === inputHash);
    const identities = new Map(dispatches.map(item => [item.body.sessionId, item.value.agent]));
    if (identities.size !== 1) return new Response("ambiguous native session", { status: 400 });
    const [sessionId, agent] = [...identities][0];
    const sessionHeader = req.headers.get("x-opencode-session");
    if (sessionHeader && sessionHeader !== sessionId) return new Response("native session header mismatch", { status: 400 });
    let job: { kind?: string; purpose?: string; contributionId?: string; subjectId?: string; request?: { text?: string } } = {};
    let subjectNeedsTitle = false;
    try {
      const input = JSON.parse(userInputs[0].content) as { context?: { job?: typeof job; thoughts?: { id?: string; title?: string | null }[] } };
      job = input.context?.job ?? {};
      subjectNeedsTitle = input.context?.thoughts?.some(thought => thought.id === job.subjectId && !thought.title) ?? false;
    } catch { /* Export's prompt is plain text. */ }
    const scenario = agent === "thoughtloom-export" ? "export"
      : agent === "thoughtloom-search" ? job.request?.text === "Attempt a fabricated reply." ? "search-forged" : "search"
      : agent === "thoughtloom-weaver" ? job.purpose === "connection-only" || job.purpose === "connection-review" ? "background" : "weaver"
      : agent === "thoughtloom-evolve" ? "evolve" : agent === "thoughtloom-ideas" ? "ideas" : "unknown";
    const stage = (stages.get(sessionId) ?? 0) + 1;
    stages.set(sessionId, stage);
    requests.push({ sessionId, messages: body.messages, tools: body.tools });
    if (stage === 1) {
      const completion: Record<string, string> = {
        "thoughtloom-export": "thoughtloom_submit_report",
        "thoughtloom-search": "thoughtloom_submit_search_reply",
        "thoughtloom-weaver": "thoughtloom_complete_weave",
        "thoughtloom-evolve": "thoughtloom_complete_evolve",
        "thoughtloom-ideas": "thoughtloom_submit_ideas_reply",
      };
      assert(agent && completion[agent], "Unrecognized protected workflow agent");
      let trustedInstructions: string;
      if (agent === "thoughtloom-export") {
        // Export appends the user's request after this marker; it is data.
        trustedInstructions = userInputs[0].content.split("\n\nRequest:\n", 1)[0];
      } else {
        const prompt = JSON.parse(userInputs[0].content) as { role?: unknown; instructions?: unknown };
        assert.equal(typeof prompt.role, "string", "Missing trusted workflow role");
        assert(Array.isArray(prompt.instructions) && prompt.instructions.every(item => typeof item === "string"),
          "Missing trusted workflow instructions");
        trustedInstructions = [prompt.role, ...prompt.instructions].join("\n");
      }
      assert(trustedInstructions.includes(completion[agent]), `${agent} prompt omits its native completion tool`);
      for (const legacy of [/return exactly one (?:strict |complete )?json object/i, /finish(?: with|:)\s*\{/i,
        /request:\s*\{"version"/i, /final json envelope/i, /complete envelope.s reply/i, /capability-result/i]) {
        assert(!legacy.test(trustedInstructions), `${agent} prompt still contains a legacy envelope/result-relay instruction`);
      }
    }
    const backgroundCall = `call_bg_${digest(Buffer.from(sessionId)).slice(0, 24)}`;
    const hasResult = (id: string, text?: string) => body.messages?.some(message => {
      if (!message || typeof message !== "object") return false;
      const value = message as { role?: unknown; tool_call_id?: unknown; content?: unknown };
      return value.role === "tool" && value.tool_call_id === id && typeof value.content === "string"
        && (text === undefined || value.content.includes(text));
    });
    let delta: object;
    if (scenario === "background" && stage === 1) {
      delta = { tool_calls: [{ index: 0, id: backgroundCall, type: "function", function: { name: "thoughtloom_complete_weave",
        arguments: JSON.stringify({ reply: "No warranted connections." }) } }] };
    } else if (scenario === "background" && stage === 2 && hasResult(backgroundCall)) {
      delta = { content: "Connection review finished." };
    } else if (scenario === "weaver" && stage === 1) {
      delta = { tool_calls: [{ index: 0, id: "call_weaver_interpret", type: "function", function: { name: "thoughtloom_interpretation",
        arguments: JSON.stringify({ text: "Owned native terrace interpretation.", sourceIds: [] }) } }] };
    } else if (scenario === "weaver" && stage === 2 && subjectNeedsTitle && hasResult("call_weaver_interpret")) {
      const offered = Array.isArray(body.tools) && body.tools.some(tool => typeof tool === "object" && tool !== null
        && "function" in tool && typeof tool.function === "object" && tool.function !== null
        && "name" in tool.function && tool.function.name === "thoughtloom_title_fill");
      if (!offered) return new Response("missing title capability", { status: 400 });
      delta = { tool_calls: [{ index: 0, id: "call_weaver_title", type: "function", function: { name: "thoughtloom_title_fill",
        arguments: JSON.stringify({ title: "Owned native generated title" }) } }] };
    } else if (scenario === "weaver" && ((stage === 2 && !subjectNeedsTitle && hasResult("call_weaver_interpret"))
      || (stage === 3 && subjectNeedsTitle && hasResult("call_weaver_title")))) {
      delta = { tool_calls: [{ index: 0, id: "call_weaver_complete", type: "function", function: { name: "thoughtloom_complete_weave",
        arguments: JSON.stringify({ reply: "Owned native weaving complete." }) } }] };
    } else if (scenario === "weaver" && stage === (subjectNeedsTitle ? 4 : 3) && hasResult("call_weaver_complete")) {
      delta = { content: "Weaving finished." };
    } else if (scenario === "evolve" && stage === 1) {
      if (typeof job.contributionId !== "string" || !job.contributionId) return new Response("missing owned contribution", { status: 400 });
      delta = { tool_calls: [{ index: 0, id: "call_evolve_develop", type: "function", function: { name: "thoughtloom_development",
        arguments: JSON.stringify({ parentId: job.contributionId, text: "Owned native terrace development.", sourceIds: [] }) } }] };
    } else if (scenario === "evolve" && stage === 2 && hasResult("call_evolve_develop")) {
      delta = { tool_calls: [{ index: 0, id: "call_evolve_title", type: "function", function: { name: "thoughtloom_title_fill",
        arguments: JSON.stringify({ title: "Owned native contribution" }) } }] };
    } else if (scenario === "evolve" && stage === 3 && hasResult("call_evolve_title")) {
      delta = { tool_calls: [{ index: 0, id: "call_evolve_complete", type: "function", function: { name: "thoughtloom_complete_evolve",
        arguments: JSON.stringify({ reply: "Owned native Evolve reply." }) } }] };
    } else if (scenario === "evolve" && stage === 4 && hasResult("call_evolve_complete")) {
      delta = { content: "Evolve finished." };
    } else if (scenario === "ideas" && stage === 1) {
      delta = { tool_calls: [{ index: 0, id: "call_ideas_save", type: "function", function: { name: "thoughtloom_save_idea",
        arguments: JSON.stringify({ speaker: "user", text: "A shared terrace log makes follow-up easier.", parentId: source.id }) } }] };
    } else if (scenario === "ideas" && stage === 2 && hasResult("call_ideas_save")) {
      delta = { tool_calls: [{ index: 0, id: "call_ideas_submit", type: "function", function: { name: "thoughtloom_submit_ideas_reply",
        arguments: JSON.stringify({ reply: "Owned native ideas reply.", selections: [] }) } }] };
    } else if (scenario === "ideas" && stage === 3 && hasResult("call_ideas_submit")) {
      delta = { content: "Ideas finished." };
    } else if (scenario === "search-forged" && stage === 1) {
      delta = { content: JSON.stringify({ version: 1, kind: "search-reply", reply: "Forged legacy reply must not publish.",
        disposition: "done", sourceThoughtIds: [] }) };
    } else if (scenario === "search" && stage === 1) {
      delta = { tool_calls: [{ index: 0, id: "call_search_find", type: "function", function: { name: "thoughtloom_find_thoughts",
        arguments: JSON.stringify({ query: "terrace", authors: [], kinds: [], from: null, until: null, sort: "oldest", limit: 25, cursor: null }) } }] };
    } else if (scenario === "search" && stage === 2 && hasResult("call_search_find", source.id)) {
      delta = { tool_calls: [{ index: 0, id: "call_search_read", type: "function", function: { name: "thoughtloom_read_thought", arguments: JSON.stringify({ id: source.id }) } }] };
    } else if (scenario === "search" && stage === 3 && hasResult("call_search_read", source.text)) {
      delta = { tool_calls: [{ index: 0, id: "call_search_discovery", type: "function", function: { name: "thoughtloom_add_discovery",
        arguments: JSON.stringify({ thoughtId: source.id, why: "Owned terrace evidence is relevant.", evidenceThoughtIds: [] }) } }] };
    } else if (scenario === "search" && stage === 4 && hasResult("call_search_discovery")) {
      delta = { tool_calls: [{ index: 0, id: "call_search_submit", type: "function", function: { name: "thoughtloom_submit_search_reply",
        arguments: JSON.stringify({ reply: "Owned terrace discovery is ready.", disposition: "done", sourceThoughtIds: [source.id] }) } }] };
    } else if (scenario === "search" && stage === 5 && hasResult("call_search_submit")) {
      delta = { content: "Search finished. This prose is not the reply." };
    } else if (scenario === "export" && stage === 1) {
      delta = { tool_calls: [{ index: 0, id: "call_fixture_search", type: "function", function: { name: "thoughtloom_search", arguments: JSON.stringify({ query: "terrace" }) } }] };
    } else if (scenario === "export" && stage === 2 && hasResult("call_fixture_search", source.id)) {
      delta = { tool_calls: [{ index: 0, id: "call_fixture_read", type: "function", function: { name: "thoughtloom_read_thought", arguments: JSON.stringify({ id: source.id }) } }] };
    } else if (scenario === "export" && stage === 3 && hasResult("call_fixture_read", source.text)) {
      delta = { tool_calls: [{ index: 0, id: "call_fixture_submit", type: "function", function: { name: "thoughtloom_submit_report", arguments: JSON.stringify({ markdown, sourceThoughtIds: [source.id] }) } }] };
    } else if (scenario === "export" && stage === 4 && hasResult("call_fixture_submit")) {
      delta = { content: "All done. This prose is not the report." };
    } else return new Response(`unexpected provider stage ${stage}`, { status: 400 });
    const finish = (scenario === "export" && stage === 4) || (scenario === "search" && stage === 5)
      || (scenario === "weaver" && stage === (subjectNeedsTitle ? 4 : 3)) || (scenario === "evolve" && stage === 4)
      || (scenario === "ideas" && stage === 3) || (scenario === "background" && stage === 2)
      || scenario === "search-forged" ? "stop" : "tool_calls";
    const frame = (part: object, reason: string | null) => `data: ${JSON.stringify({ id: `fixture-${stage}`, object: "chat.completion.chunk", created: 1, model: "fixture-model", choices: [{ index: 0, delta: part, finish_reason: reason }], ...(reason ? { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } : {}) })}\n\n`;
    return new Response(frame(delta, null) + frame({}, finish) + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  } });
  const providerOrigin = `http://127.0.0.1:${provider.port}`;
  proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (!daemon) return new Response("daemon not ready", { status: 503 });
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/internal/opencode/v1/") || req.method !== "POST") return new Response("not found", { status: 404 });
    const text = await req.text();
    const response = await fetch(new URL(url.pathname, daemon.url), { method: "POST", headers: req.headers, body: text, signal: AbortSignal.timeout(10000) });
    const responseText = await response.text();
    wire.push({ path: url.pathname, body: JSON.parse(text), status: response.status, response: responseText });
    return new Response(responseText || null, { status: response.status, headers: response.headers });
  } });
  const callbackOrigin = `http://127.0.0.1:${proxy.port}`;
  const password = randomBytes(24).toString("hex");
  secrets.push(password, Buffer.from(`opencode:${password}`).toString("base64"));
  async function startNative(phase: AcceptancePhase) {
    currentPhase = phase.kind;
    const evidence = startEvidence[phase.kind];
    evidence.status = "preparing";
    const child = await startAfterPreparation(
      () => prepareAcceptanceStart({ root, phase, config: acceptanceStartConfig(root, phase), password }),
      lifecycle,
      spec => {
        // Register the child with cleanup and attach both log streams before yielding.
        const started = spawn(spec.executable, spec.args, { cwd: spec.cwd, env: spec.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
        native = started;
        evidence.pid = started.pid;
        evidence.status = "spawned";
        started.on("error", error => { evidence.spawnError = redact(String(error)); });
        started.on("exit", (code, signal) => { evidence.exit = { code, signal }; });
        for (const stream of ["stdout", "stderr"] as const) {
          started[stream]?.setEncoding("utf8").on("data", (text: string) => {
            const output = evidence[stream] + text;
            evidence.url ??= /server listening on (http:\/\/127\.0\.0\.1:\d{1,5})(?=[ \t\r\n\x1b])/.exec(output)?.[1];
            // Drop an incomplete leading line when capping the in-memory window.
            const cutoff = output.length > 32_768 ? output.indexOf("\n", output.length - 32_768) : -1;
            evidence[stream] = output.length <= 32_768 ? output : cutoff === -1 ? "" : output.slice(cutoff + 1);
          });
        }
        return started;
      },
    );
    assert(child.pid, `Native ${phase.kind} spawn failed`);
    await assertNativeNamespaces(child.pid, isolation);
    evidence.status = "attested";
    const deadline = Date.now() + 30_000;
    while (!evidence.url && Date.now() < deadline) {
      lifecycle.throwIfStopping();
      if (evidence.exit || evidence.spawnError) throw new Error(`Native ${phase.kind} exited during startup`);
      await delay(50);
    }
    assert(evidence.url && !evidence.exit && !evidence.spawnError, `Native ${phase.kind} did not stay up after startup`);
    const port = Number(new URL(evidence.url).port);
    assert(port > 0 && ![3000, 3001, 9443, 4173, 4317, 48763].includes(port), `Unexpected native ${phase.kind} listener`);
    evidence.status = "listening";
    return { child, url: evidence.url };
  }
  const initial = await startNative({ kind: "initial", providerOrigin, callbackOrigin, callbackToken });
  native = initial.child;
  const nativeUrl = initial.url;
  const headers = { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` };
  const client = OpenCode.make({ baseUrl: nativeUrl, headers });
  assert.equal((await client.server.info({ signal: AbortSignal.timeout(10000) })).pid, native.pid);
  startEvidence.initial.status = "responsive";
  const location = { directory: join(root, "workspace") };
  const timeout = () => ({ signal: AbortSignal.timeout(10000) });
  let plugins = await client.plugin.list({ location }, timeout());
  const pluginSummary = (data: typeof plugins.data) => data.map(plugin => ({
    id: plugin.id, source: plugin.source, features: plugin.features, state: plugin.state,
  }));
  const defaultPlugins = await client.plugin.list({}, timeout());
  diagnostics.defaultLocationPlugins = { location: defaultPlugins.location, data: pluginSummary(defaultPlugins.data) };
  const pluginDeadline = Date.now() + 15000;
  let exportPlugin = plugins.data.find(plugin => plugin.id === "thoughtloom-export");
  let pluginPolls = 1;
  while (!exportPlugin && Date.now() < pluginDeadline) {
    lifecycle.throwIfStopping();
    await delay(100);
    plugins = await client.plugin.list({ location }, timeout());
    pluginPolls++;
    exportPlugin = plugins.data.find(plugin => plugin.id === "thoughtloom-export");
    if (plugins.data.some(plugin => plugin.state.status === "failed")) break;
  }
  diagnostics.plugins = { location: plugins.location, polls: pluginPolls, data: pluginSummary(plugins.data) };
  let providers: Awaited<ReturnType<typeof client.provider.list>> | undefined;
  let models: Awaited<ReturnType<typeof client.model.list>> | undefined;
  try {
    providers = await client.provider.list({ location }, timeout());
    diagnostics.providers = providers.data.map(provider => ({ id: provider.id, activation: provider.activation }));
  } catch (error) { diagnostics.providersError = redact(String(error)); }
  try {
    models = await client.model.list({ location }, timeout());
    diagnostics.models = models.data.map(model => ({ id: model.id, modelID: model.modelID, providerID: model.providerID, type: model.type }));
  } catch (error) { diagnostics.modelsError = redact(String(error)); }
  assert(exportPlugin, "Export plugin absent from the guarded location; inspect receipt diagnostics");
  assert.equal(exportPlugin.state.status, "active", "Export plugin setup failed; inspect receipt diagnostics");
  const agents = await client.agent.list({ location }, timeout());
  diagnostics.agents = agents.data.map(agent => ({ id: agent.id, mode: agent.mode, hidden: agent.hidden }));
  assert(agents.data.some(agent => agent.id === "thoughtloom-export"), "Export agent absent; inspect receipt diagnostics");
  assert.deepEqual(providers?.data.filter(provider => provider.activation === "enabled").map(provider => provider.id),
    ["thoughtloom-export-provider"], "Expected only the fixture provider");
  assert.deepEqual(models?.data.map(model => [model.providerID, model.modelID]),
    [["thoughtloom-export-provider", "fixture-model"]], "Expected only the fixture model");

  const dbPath = join(root, "db/thoughtloom.sqlite");
  const db = new Database(dbPath);
  try {
    migrate(db);
    new SqliteStore(db).saveThought({ ...source, titleAuthor: "user", author: "user", kind: "captured-original",
      createdAt: "2030-01-01T00:00:00.000Z", origin: "fixture", parentId: null, sourceIds: [] });
    let sequence = 0;
    const ids = { id: () => `review-seed-${++sequence}`, now };
    const review = new SqliteDailyReviews(db, ids).admitDueBatch(now(), true);
    assert.equal(review.kind, "admitted");
    const runs = new SqliteRunRepository(db, ids), state = new SqliteRunWorkerState(db, ids);
    for (const id of review.runIds) { runs.stop(id); assert(state.settleUnsubmitted(id)); }
  } finally { db.close(); }
  let poll: (() => void) | undefined;
  const service = { url: nativeUrl, headers };
  assert.equal(await inspect(join(root, "legacy-workspace")), "directory");
  daemon = await startDaemon({ dbPath, port: 0, credentials: { user, ai }, agent: {
    service: { url: nativeUrl }, directory: join(root, "legacy-workspace"), model: { providerID: "fixture-provider", id: "legacy-model" },
    effort: { quick: null, standard: null, thorough: null }, exportTools: {
      callbackToken, directory: join(root, "workspace"), model: { providerID: "thoughtloom-export-provider", id: "fixture-model" },
    },
  } }, () => {}, {
    now, async resolveAgentService() { return service; },
    startTimer(tick) { poll = tick; return () => { poll = undefined; }; },
    logSink(record) { console.error(receiptText(JSON.stringify(record), 4_096)); },
  });
  const request = (path: string, data?: unknown, token = user) => {
    assert(daemon);
    return fetch(new URL(path, daemon.url), { method: data === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, ...(data === undefined ? {} : { "content-type": "application/json" }) },
      body: data === undefined ? undefined : JSON.stringify(data), signal: AbortSignal.timeout(10000) });
  };
  const admitted = await request("/exports/agentic", { request: "Write a report about the terrace." });
  if (admitted.status !== 201) throw new Error(`Export admission returned ${admitted.status}: ${await admitted.text()}`);
  const { run } = await admitted.json() as { run: { id: string; status: string } };
  assert.equal(run.status, "queued");
  let status = run.status;
  const deadline = Date.now() + 90000;
  while (!["completed", "failed", "interrupted"].includes(status) && Date.now() < deadline) {
    lifecycle.throwIfStopping();
    assert(poll, "Daemon poll not installed");
    poll();
    const response = await request(`/runs/${run.id}`);
    assert.equal(response.status, 200);
    ({ status } = await response.json() as { status: string });
    await delay(100);
  }
  diagnostics.export = { runId: run.id, status };
  assert.equal(status, "completed", "Export did not complete; inspect the retained start and trace evidence");
  const download = await request(`/exports/agentic/${run.id}`);
  assert.equal(download.status, 200);
  assert.match(download.headers.get("content-type") ?? "", /^text\/markdown\b/);
  const output = await download.text();
  assert(output.startsWith(`${markdown}\n\n## Sources\n`));
  assert(output.includes(source.id) && output.includes(source.title));
  assert(!output.includes("All done."));
  assert.equal(requests.length, 4);
  for (const name of ["thoughtloom_search", "thoughtloom_read_thought", "thoughtloom_submit_report"]) {
    assert(requests.some(item => JSON.stringify(item.tools).includes(name)), `${name} not advertised`);
  }
  const calls = wire.filter(item => item.path.endsWith("/tool-call"));
  assert.deepEqual(calls.map(item => (item.body as { tool: string }).tool), ["thoughtloom_search", "thoughtloom_read_thought", "thoughtloom_submit_report"]);
  assert(calls.every(item => item.status === 200));
  assert(wire.some(item => item.path.endsWith("/dispatch") && item.status === 200));
  assert(wire.filter(item => item.path.endsWith("/model-context") && item.status === 204).length >= 4);
  const readCall = calls[1].body as { sessionId: string; promptId: string; requestId: string; messageId: string; toolCallId: string };
  assert.equal(readCall.toolCallId, "call_fixture_read");
  const nativeSession = await client.session.get({ sessionID: readCall.sessionId }, { signal: AbortSignal.timeout(10000) });
  assert.equal(nativeSession.location?.directory, join(root, "workspace"));
  assert.equal(nativeSession.agent, "thoughtloom-export");
  assert(nativeSession.model, "Native session model missing");
  const { variant, ...nativeModel } = nativeSession.model;
  assert(variant === undefined || variant === "default", "Unexpected native model variant");
  assert.deepEqual(nativeModel, { providerID: "thoughtloom-export-provider", id: "fixture-model" });
  const history = await client.message.list({ sessionID: readCall.sessionId }, { signal: AbortSignal.timeout(10000) });
  const inputs = history.data.filter(message => message.type === "user");
  assert.equal(inputs.length, 1, "Expected exactly one native owned input");
  assert.equal(inputs[0].id, readCall.promptId);
  const stale = await request("/internal/opencode/v1/tool-call", calls[1].body, callbackToken);
  assert.equal(stale.status, 403, "Stale tool call was not denied");
  assert(!(await stale.text()).includes(source.text));
  // All model requests must contain the same single owned user input, without result-relay prompts.
  for (const item of requests) assert.equal(item.messages.filter(message => typeof message === "object" && message !== null && (message as { role?: string }).role === "user").length, 1);
  const check = new Database(dbPath, { readonly: true });
  try { assert.deepEqual(check.query("SELECT run_id AS runId, markdown FROM export_reports").all(), [{ runId: run.id, markdown: output }]); }
  finally { check.close(); }

  // Search uses a fresh public session and the same isolated native service.
  // Its four tool calls are separate model requests with witnessed results.
  const searchWireStart = wire.length;
  assert(daemon);
  const searchDaemon = daemon;
  const searchRequest = (path: string, data: unknown, key?: string) => fetch(new URL(path, searchDaemon.url), {
    method: "POST", headers: { authorization: `Bearer ${user}`, "content-type": "application/json",
      ...(key ? { "idempotency-key": key } : {}) }, body: JSON.stringify(data), signal: AbortSignal.timeout(10000),
  });
  const createdSearch = await searchRequest("/search-sessions", {}, "native-search-session");
  assert.equal(createdSearch.status, 201);
  const { session: searchSession } = await createdSearch.json() as { session: { id: string } };
  const composerResponse = await searchRequest(`/search-sessions/${searchSession.id}/composer-contexts`, {});
  assert.equal(composerResponse.status, 201);
  const composer = await composerResponse.json() as { composerId: string; contextToken: string };
  const searchAdmission = await searchRequest(`/search-sessions/${searchSession.id}/turns`, {
    text: "Find the terrace evidence.", requestClock: { at: now(), timeZone: "UTC" },
    composerId: composer.composerId, contextToken: composer.contextToken,
  }, "native-search-turn");
  assert.equal(searchAdmission.status, 201, "Native Search admission failed");
  const searchControl = await searchAdmission.json() as { run: { id: string } };
  let searchStatus = "queued";
  const searchDeadline = Date.now() + 90000;
  while (!["completed", "failed", "interrupted"].includes(searchStatus) && Date.now() < searchDeadline) {
    lifecycle.throwIfStopping();
    assert(poll);
    poll();
    const response = await request(`/runs/${searchControl.run.id}`);
    assert.equal(response.status, 200);
    ({ status: searchStatus } = await response.json() as { status: string });
    await delay(100);
  }
  assert.equal(searchStatus, "completed", `Search did not complete; wire: ${JSON.stringify(wire.slice(searchWireStart))}`);
  const searchComposerResponse = await searchRequest(`/search-sessions/${searchSession.id}/composer-contexts`, {});
  assert.equal(searchComposerResponse.status, 201);
  const searchComposer = await searchComposerResponse.json() as { composerId: string };
  const messageResponse = await request(`/search-sessions/${searchSession.id}/messages?composerId=${encodeURIComponent(searchComposer.composerId)}`);
  assert.equal(messageResponse.status, 200);
  const searchMessages = await messageResponse.json() as { items: { text: string | null }[]; composerId: string };
  assert(searchMessages.items.some(item => item.text === "Owned terrace discovery is ready."));
  assert(!searchMessages.items.some(item => item.text?.includes("This prose is not the reply.")));
  const discoveryResponse = await request(`/search-sessions/${searchSession.id}/discoveries?composerId=${encodeURIComponent(searchMessages.composerId)}`);
  assert.equal(discoveryResponse.status, 200);
  const discoveries = await discoveryResponse.json() as { items: { thought: { id: string } | null }[] };
  assert(discoveries.items.some(item => item.thought?.id === source.id));
  const searchFirst = wire.slice(searchWireStart).find(item => item.path.endsWith("/tool-call")
    && (item.body as { toolCallId?: string }).toolCallId === "call_search_find");
  assert(searchFirst, "Owned Search first call absent");
  const searchSessionId = (searchFirst.body as { sessionId: string }).sessionId;
  const searchCalls = wire.slice(searchWireStart).filter(item => item.path.endsWith("/tool-call")
    && (item.body as { sessionId?: string }).sessionId === searchSessionId);
  assert.deepEqual(searchCalls.map(item => (item.body as { tool: string }).tool),
    ["thoughtloom_find_thoughts", "thoughtloom_read_thought", "thoughtloom_add_discovery", "thoughtloom_submit_search_reply"]);
  assert(searchCalls.every(item => item.status === 200));
  const searchDispatches = wire.slice(searchWireStart).filter(item => item.path.endsWith("/dispatch")
    && (item.body as { sessionId?: string }).sessionId === searchSessionId && item.response.includes('"active"'));
  assert(searchDispatches.length > 0);
  for (const entry of searchDispatches) {
    const dispatch = JSON.parse(entry.response) as { agent: string; nativeTools?: boolean; tools: string[] };
    assert.equal(dispatch.agent, "thoughtloom-search");
    assert.equal(dispatch.nativeTools, undefined, "Search must not receive operator native tools");
    assert(dispatch.tools.includes("thoughtloom_find_thoughts") || dispatch.tools.length === 0);
  }
  assert.equal(requests.filter(item => item.sessionId === searchSessionId).length, 5);
  const searchRead = searchCalls[1].body as { sessionId: string; promptId: string; toolCallId: string };
  assert.equal(searchRead.toolCallId, "call_search_read");
  const searchNative = await client.session.get({ sessionID: searchRead.sessionId }, timeout());
  assert.equal(searchNative.agent, "thoughtloom-search");
  const searchHistory = await client.message.list({ sessionID: searchRead.sessionId }, timeout());
  const searchInputs = searchHistory.data.filter(message => message.type === "user");
  assert.equal(searchInputs.length, 1);
  assert.equal(searchInputs[0].id, searchRead.promptId);
  const staleSearch = await request("/internal/opencode/v1/tool-call", searchCalls[1].body, callbackToken);
  assert.equal(staleSearch.status, 403);
  assert(!(await staleSearch.text()).includes(source.text));
  diagnostics.search = { runId: searchControl.run.id, sessionId: searchRead.sessionId, toolCalls: searchCalls.length };
  const forgedComposerResponse = await searchRequest(`/search-sessions/${searchSession.id}/composer-contexts`, {});
  assert.equal(forgedComposerResponse.status, 201);
  const forgedComposer = await forgedComposerResponse.json() as { composerId: string; contextToken: string };
  const forgedAdmission = await searchRequest(`/search-sessions/${searchSession.id}/turns`, {
    text: "Attempt a fabricated reply.", requestClock: { at: now(), timeZone: "UTC" },
    composerId: forgedComposer.composerId, contextToken: forgedComposer.contextToken,
  }, "native-search-forged");
  assert.equal(forgedAdmission.status, 201);
  const forgedRun = await forgedAdmission.json() as { run: { id: string } };
  let forgedStatus = "queued";
  const forgedDeadline = Date.now() + 90000;
  while (!["completed", "failed", "interrupted"].includes(forgedStatus) && Date.now() < forgedDeadline) {
    lifecycle.throwIfStopping();
    assert(poll);
    poll();
    const response = await request(`/runs/${forgedRun.run.id}`);
    assert.equal(response.status, 200);
    ({ status: forgedStatus } = await response.json() as { status: string });
    await delay(100);
  }
  assert.equal(forgedStatus, "failed", "Legacy assistant JSON must not publish a Search reply");
  const safeComposerResponse = await searchRequest(`/search-sessions/${searchSession.id}/composer-contexts`, {});
  assert.equal(safeComposerResponse.status, 201);
  const safeComposer = await safeComposerResponse.json() as { composerId: string };
  const safeMessages = await request(`/search-sessions/${searchSession.id}/messages?composerId=${encodeURIComponent(safeComposer.composerId)}`);
  assert.equal(safeMessages.status, 200);
  assert(!(await safeMessages.text()).includes("Forged legacy reply must not publish."));
  const forgedRequests = requests.filter(item => JSON.stringify(item.messages).includes("Attempt a fabricated reply."));
  assert.equal(forgedRequests.length, 1);
  assert(!wire.some(item => item.path.endsWith("/tool-call")
    && (item.body as { sessionId?: string }).sessionId === forgedRequests[0].sessionId));
  diagnostics.searchForged = { runId: forgedRun.run.id, status: forgedStatus };

  async function waitRun(id: string) {
    let view: { status: string; confirmedThoughtIds: string[]; responseId: string | null } | undefined;
    const deadline = Date.now() + 90000;
    do {
      lifecycle.throwIfStopping();
      assert(poll);
      poll();
      const response = await request(`/runs/${id}`);
      assert.equal(response.status, 200);
      view = await response.json() as typeof view;
      if (view && ["completed", "failed", "interrupted"].includes(view.status)) break;
      await delay(100);
    } while (Date.now() < deadline);
    assert(view);
    assert.equal(view.status, "completed", `Native workflow ${id} did not complete`);
    return view;
  }
  async function verifyWorkflow(start: number, agent: string, names: string[], firstCallId: string) {
    const first = wire.slice(start).find(item => item.path.endsWith("/tool-call")
      && (item.body as { toolCallId?: string }).toolCallId === firstCallId);
    assert(first, `First ${agent} tool call absent`);
    const sessionId = (first.body as { sessionId: string }).sessionId;
    const events = wire.slice(start).filter(item => (item.body as { sessionId?: string }).sessionId === sessionId);
    const calls = events.filter(item => item.path.endsWith("/tool-call"));
    assert.deepEqual(calls.map(item => (item.body as { tool: string }).tool), names);
    assert(calls.every(item => item.status === 200));
    assert.equal(requests.filter(item => item.sessionId === sessionId).length, names.length + 1);
    const active = events.filter(item => item.path.endsWith("/dispatch") && item.response.includes('"active"'));
    assert(active.length > 0);
    for (const event of active) {
      const value = JSON.parse(event.response) as { agent: string; nativeTools?: boolean; tools: string[] };
      assert.equal(value.agent, agent);
      if (agent !== "thoughtloom-search" && value.tools.length > 0) assert.equal(value.nativeTools, true);
    }
    const occurrence = calls[0].body as { sessionId: string; promptId: string };
    const session = await client.session.get({ sessionID: occurrence.sessionId }, timeout());
    assert.equal(session.agent, agent);
    const history = await client.message.list({ sessionID: occurrence.sessionId }, timeout());
    const ownedInputs = history.data.filter(item => item.type === "user");
    assert.equal(ownedInputs.length, 1);
    assert.equal(ownedInputs[0].id, occurrence.promptId);
    const stale = await request("/internal/opencode/v1/tool-call", calls[0].body, callbackToken);
    assert.equal(stale.status, 403);
    return occurrence;
  }

  const weaveWireStart = wire.length;
  const weaveAdmission = await searchRequest(`/thoughts/${source.id}/reinterpret`, {}, "native-weave");
  assert.equal(weaveAdmission.status, 202);
  const weave = await weaveAdmission.json() as { run: { id: string } };
  const weaveView = await waitRun(weave.run.id);
  assert.equal(weaveView.confirmedThoughtIds.length, 1);
  const interpretedResponse = await request(`/thoughts/${weaveView.confirmedThoughtIds[0]}`);
  assert.equal(interpretedResponse.status, 200);
  const interpretation = await interpretedResponse.json() as { text: string; parentId: string; author: string };
  assert.deepEqual([interpretation.text, interpretation.parentId, interpretation.author], ["Owned native terrace interpretation.", source.id, "ai"]);
  const weaveIdentity = await verifyWorkflow(weaveWireStart, "thoughtloom-weaver", ["thoughtloom_interpretation", "thoughtloom_complete_weave"], "call_weaver_interpret");
  diagnostics.weaver = { runId: weave.run.id, sessionId: weaveIdentity.sessionId };

  const evolveWireStart = wire.length;
  const evolveAdmission = await searchRequest(`/thoughts/${source.id}/evolve`, { text: "Develop the owned terrace idea." });
  assert.equal(evolveAdmission.status, 201);
  const evolve = await evolveAdmission.json() as { run: { id: string }; contribution: { id: string } };
  const evolveView = await waitRun(evolve.run.id);
  assert.equal(evolveView.confirmedThoughtIds.length, 1);
  const developedResponse = await request(`/thoughts/${evolveView.confirmedThoughtIds[0]}`);
  assert.equal(developedResponse.status, 200);
  const developed = await developedResponse.json() as { text: string; parentId: string; author: string };
  assert.deepEqual([developed.text, developed.parentId, developed.author], ["Owned native terrace development.", evolve.contribution.id, "ai"]);
  assert(evolveView.responseId);
  const evolveReply = await request(`/responses/${evolveView.responseId}`);
  assert.equal(evolveReply.status, 200);
  assert.equal((await evolveReply.json() as { text: string }).text, "Owned native Evolve reply.");
  const evolveIdentity = await verifyWorkflow(evolveWireStart, "thoughtloom-evolve",
    ["thoughtloom_development", "thoughtloom_title_fill", "thoughtloom_complete_evolve"], "call_evolve_develop");
  diagnostics.evolve = { runId: evolve.run.id, sessionId: evolveIdentity.sessionId };

  const ideasWireStart = wire.length;
  const ideasCreation = await searchRequest("/evolve-sessions", { anchorThoughtId: source.id });
  assert.equal(ideasCreation.status, 201);
  const ideas = await ideasCreation.json() as { session: { id: string } };
  const ideasAdmission = await searchRequest(`/evolve-sessions/${ideas.session.id}/turns`, {
    parentId: source.id, text: "A shared terrace log makes follow-up easier.",
  }, "native-ideas-turn");
  assert.equal(ideasAdmission.status, 201);
  const ideasTurn = await ideasAdmission.json() as { run: { id: string }; turn: { id: string } };
  await waitRun(ideasTurn.run.id);
  const ideasRead = await request(`/evolve-sessions/${ideas.session.id}`);
  assert.equal(ideasRead.status, 200);
  const ideasWorkspace = await ideasRead.json() as { turns: { id: string; reply: string; saves: { text: string }[] }[] };
  const savedTurn = ideasWorkspace.turns.find(item => item.id === ideasTurn.turn.id);
  assert(savedTurn);
  assert.equal(savedTurn.reply, "Owned native ideas reply.");
  assert(savedTurn.saves.some(item => item.text === "A shared terrace log makes follow-up easier."));
  const ideasIdentity = await verifyWorkflow(ideasWireStart, "thoughtloom-ideas", ["thoughtloom_save_idea", "thoughtloom_submit_ideas_reply"], "call_ideas_save");
  diagnostics.ideas = { runId: ideasTurn.run.id, sessionId: ideasIdentity.sessionId };

  // Drain creation-owned background discovery before testing zero further arrivals.
  const drainDeadline = Date.now() + 90000;
  let openWeaves = 0;
  do {
    lifecycle.throwIfStopping();
    assert(poll);
    poll();
    const snapshot = new Database(dbPath, { readonly: true });
    try { openWeaves = (snapshot.query("SELECT count(*) AS n FROM runs WHERE kind='weave' AND status NOT IN ('completed','failed','interrupted')").get() as { n: number }).n; }
    finally { snapshot.close(); }
    if (openWeaves === 0) break;
    await delay(100);
  } while (Date.now() < drainDeadline);
  assert.equal(openWeaves, 0, "Owned background discovery did not settle");

  // Exercise native ownership boundaries after the valid report is fully settled.
  // An HTTP rejection is evidence only when the native server is still healthy;
  // transport errors and timeouts are not evidence of a denial.
  const rejectedByServer = (error: unknown) => typeof error === "object" && error !== null
    && "reason" in error && error.reason === "UnexpectedStatus";
  async function assertProtectedHistory(probeClient: typeof client, sessionID: string, label: string) {
    const copied = await probeClient.message.list({ sessionID }, timeout());
    const originalInput = inputs[0];
    assert(originalInput.type === "user");
    assert(copied.data.some(message => message.type === "user" && message.text === originalInput.text),
      `${label} history lacks the exact protected input`);
    const readParts = (data: typeof history.data) => data.flatMap(message => message.type === "assistant"
      ? message.content.filter(part => part.type === "tool" && part.id === "call_fixture_read" && part.name === "thoughtloom_read_thought")
      : []);
    const originalRead = readParts(history.data);
    assert.equal(originalRead.length, 1, "Original protected read occurrence missing");
    assert(JSON.stringify(originalRead[0]).includes(source.id), "Original read lacks the synthetic source");
    assert(readParts(copied.data).some(part => JSON.stringify(part) === JSON.stringify(originalRead[0])),
      `${label} history lacks the exact protected read occurrence`);
  }
  async function assertNoEffectiveCatalog(probeClient: typeof client, directory: string, label: string) {
    const location = { directory };
    const providers = await probeClient.provider.list({ location }, timeout());
    const models = await probeClient.model.list({ location }, timeout());
    const enabled = providers.data.filter(provider => provider.activation === "enabled");
    diagnostics[`${label}Catalog`] = { providers: providers.data.map(provider => ({ id: provider.id, activation: provider.activation })),
      models: models.data.map(model => ({ providerID: model.providerID, modelID: model.modelID })) };
    assert.deepEqual(enabled, [], `${label} has enabled providers`);
    assert.deepEqual(models.data, [], `${label} has selectable models`);
  }
  async function deniedContinuation(probeClient: typeof client, sessionID: string, label: ContinuationLabel) {
    const evidence: ContinuationEvidence = { sessionID };
    continuations[label] = evidence;
    assert(native?.pid, `${label} continuation requires the owned native process`);
    await checkDeniedContinuation({
      client: probeClient, label, evidence, pid: native.pid,
      arrivals: () => providerArrivals, logs: collectNativeLogs,
      throwIfStopping: lifecycle.throwIfStopping,
    });
  }
  async function deniedForkContinuation(sessionID: string) {
    // The guarded fork still requires its original denial and naturally empty
    // inbox; only missing-agent continuations can use the residue cleanup.
    const before = providerArrivals;
    let promptId: string | undefined;
    let rejection: string | undefined;
    try {
      const prompt = await client.session.prompt({ sessionID, text: "fixture-fork-foreign-continuation" }, timeout());
      promptId = prompt.id;
    } catch (error) {
      if (!rejectedByServer(error)) throw error;
      rejection = String(error);
    }
    if (promptId) {
      await client.session.wait({ sessionID }, { signal: AbortSignal.timeout(15000) });
      const { data } = await client.message.list({ sessionID }, timeout());
      const index = data.findIndex(message => message.type === "user" && message.id === promptId);
      assert(index > 0, "fork input not found before its terminal boundary");
      const boundary = data[index - 1];
      assert(boundary.type === "idle" && boundary.outcome === "failed", "fork continuation did not fail");
    }
    assert.equal((await client.session.inbox.list({ sessionID }, timeout())).length, 0, "fork continuation inbox must be empty");
    assert(!Object.hasOwn(await client.session.active(timeout()), sessionID), "fork session still active");
    assert.equal((await client.server.info(timeout())).pid, native?.pid);
    await delay(500);
    assert.equal(providerArrivals, before, "fork continuation reached the provider");
    diagnostics.forkContinuation = { promptId, rejection, arrivalsBefore: before, arrivalsAfter: providerArrivals };
  }
  const beforeFork = providerArrivals;
  let fork: Awaited<ReturnType<typeof client.session.fork>> | undefined;
  try {
    fork = await client.session.fork({ sessionID: readCall.sessionId }, timeout());
  } catch (error) {
    if (!rejectedByServer(error)) throw error;
    assert.equal((await client.server.info(timeout())).pid, native.pid);
    assert.equal(providerArrivals, beforeFork, "Denied fork reached the provider");
    diagnostics.fork = { outcome: "rejected", error: String(error), arrivalsBefore: beforeFork, arrivalsAfter: providerArrivals };
  }
  if (fork) {
    assert.notEqual(fork.id, readCall.sessionId);
    const forked = await client.session.get({ sessionID: fork.id }, timeout());
    assert.equal(forked.id, fork.id);
    await assertProtectedHistory(client, fork.id, "Fork");
    diagnostics.fork = { outcome: "created", sessionId: fork.id };
    await deniedForkContinuation(fork.id);
  }
  const beforeMove = providerArrivals;
  let moved = false;
  try {
    await client.session.move({ sessionID: readCall.sessionId, directory: join(root, "legacy-workspace") }, timeout());
    moved = true;
  } catch (error) {
    if (!rejectedByServer(error)) throw error;
    assert.equal((await client.server.info(timeout())).pid, native.pid);
    assert.equal(providerArrivals, beforeMove, "Denied move reached the provider");
    diagnostics.move = { outcome: "rejected", error: String(error), arrivalsBefore: beforeMove, arrivalsAfter: providerArrivals };
  }
  if (moved) {
    const deadline = Date.now() + 15000;
    let current = await client.session.get({ sessionID: readCall.sessionId }, timeout());
    while (current.location.directory !== join(root, "legacy-workspace") && Date.now() < deadline) {
      await delay(100);
      current = await client.session.get({ sessionID: readCall.sessionId }, timeout());
    }
    assert.equal(current.location.directory, join(root, "legacy-workspace"), "Accepted move did not reach the owned target");
    diagnostics.move = { outcome: "moved", directory: current.location.directory };
    await assertProtectedHistory(client, readCall.sessionId, "Moved");
    await assertNoEffectiveCatalog(client, current.location.directory, "move");
    await deniedContinuation(client, readCall.sessionId, "move");
  }
  // Reopen only the fixture-owned native data, using fresh config roots and a
  // deny-only provider policy with no plugin. Never change operator state.
  await daemon.stop();
  daemon = undefined;
  await stopGroup(native);
  native = undefined;
  startEvidence.initial.fileLogs = await collectNativeLogs();
  const restart = await startNative({ kind: "plugin-free-restart" });
  native = restart.child;
  const restarted = OpenCode.make({ baseUrl: restart.url, headers });
  assert.equal((await restarted.server.info(timeout())).pid, native.pid);
  startEvidence["plugin-free-restart"].status = "responsive";
  const restoredSession = await restarted.session.get({ sessionID: readCall.sessionId }, timeout());
  assert.equal(restoredSession.id, readCall.sessionId, "Owned session did not survive native restart");
  await assertProtectedHistory(restarted, readCall.sessionId, "Restarted");
  const restartLocation = { directory: restoredSession.location.directory };
  const restartPlugins = await restarted.plugin.list({ location: restartLocation }, timeout());
  assert(!restartPlugins.data.some(plugin => plugin.id === "thoughtloom-export" && plugin.state.status === "active"),
    "Export plugin unexpectedly active after plugin-free restart");
  const restartProviders = await restarted.provider.list({ location: restartLocation }, timeout());
  assert(!restartProviders.data.some(provider => provider.id === "thoughtloom-export-provider" && provider.activation === "enabled"),
    "Private provider unexpectedly available after plugin-free restart");
  await assertNoEffectiveCatalog(restarted, restoredSession.location.directory, "restart");
  diagnostics.restartWithoutPlugin = { sessionId: restoredSession.id, directory: restoredSession.location.directory,
    pluginActive: false, privateProviderEnabled: false };
  await deniedContinuation(restarted, readCall.sessionId, "restartWithoutPlugin");
  lifecycle.throwIfStopping();
  // The work may resolve in a microtask before an overdue timer runs.
  if (performance.now() >= workEndsAt) {
    outcome.stop(1, deadlineReason);
    throw new Error(deadlineReason);
  }
  outcome.complete();
} catch (error) {
  failure ??= error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  process.exitCode = outcome.final(true).exitCode;
} finally {
  clearTimeout(workDeadline);
  try { await lifecycle.cleanup(); }
  catch { process.exitCode = outcome.final(true).exitCode; }
  finally { stopListening(); lifecycle.dispose(); }
}
