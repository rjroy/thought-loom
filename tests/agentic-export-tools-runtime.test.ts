import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { SessionInboxCompaction, SessionMessageAssistantTool } from "@opencode/client";
import { AgentSessionMissingError, AgentUncertainError } from "../src/agent/errors";
import { exportHistory } from "../src/agent/export-tool-history";
import { resolveAgentService, type InboxItem, type NativeMessage, type NativeSession, type PublicClient } from "../src/agent/opencode-adapter";
import { captureBackup } from "../src/backup/capture";
import { decodeManifest } from "../src/backup/decode";
import { restoreBackup } from "../src/backup/restore-staging";
import { parseAgentConfig, validateAgentConfig, type AgentConfig } from "../src/daemon/agent-config";
import { startDaemon, type RunningDaemon } from "../src/daemon/runtime";
import type { TextThought } from "../src/domain/thought";
import type { LogSink } from "../src/logging";
import { SqliteDailyReviews } from "../src/storage/daily-review";
import { SqliteRunRepository } from "../src/storage/run";
import { SqliteRunWorkerState } from "../src/storage/run-worker";
import { migrate, SqliteStore } from "../src/storage/sqlite";

const user = "test-user-01234567890123456789012345";
const ai = "test-agent-0123456789012345678901234";
const callbackToken = "test-owned-export-callback-0123456789";
const standaloneToken = "test-owned-standalone-read-0123456789";
const callback = "/internal/opencode/v1";
const serviceUrl = "http://127.0.0.1:44991";
const configuredModel = {providerID:"fixture",id:"model"};
const now = () => "2031-01-01T12:00:00.000Z";
const source = { id: "export-tool-source", title: "Owned terrace notes", text: "A café terrace can retain rainwater." };
const forged = "# Fabricated assistant report";
const early = "# Report submitted before the model received the full read";
const report = "# Terrace findings\n\nThe recorded terrace design retains rainwater.";
const readTool = "thoughtloom_read_thought";
const submitTool = "thoughtloom_submit_report";
const hostMetadata = { "owned:arbitrary": [{ note: "opaque", flags: [true, null] }, 42] };

type Prompt = Parameters<PublicClient["prompt"]>[0];
type DispatchKey = { sessionId: string; promptId: string; requestId: string };
type ToolCall = DispatchKey & {
  messageId: string; toolCallId: string; tool: string; arguments: Record<string, unknown>;
};
type ToolResultWitness = Pick<ToolCall, "messageId" | "toolCallId"> & { contentSha256: string };
type NativeToolOccurrence = { id: string; name: string; state: "completed" };
type ToolMessage = Extract<NativeMessage, { type: "assistant" }> & { toolCalls: readonly NativeToolOccurrence[] };
type Reply = (prompt: Prompt, messages: NativeMessage[]) => Promise<string>;

function sha256(text: string) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function request(daemon: RunningDaemon, path: string, data?: unknown, token: string | null = user) {
  return fetch(new URL(path, daemon.url), {
    method: data === undefined ? "GET" : "POST",
    headers: { ...(token === null ? {} : { authorization: `Bearer ${token}` }), ...(data === undefined ? {} : { "content-type": "application/json" }) },
    body: data === undefined ? undefined : JSON.stringify(data),
    signal: AbortSignal.timeout(1500),
  });
}

type Post = (path: string, data: unknown, token?: string) => Promise<Response>;
type SessionCreate = Parameters<PublicClient["sessionCreate"]>[0] & { readonly agent?: string };
type ExportNativeSession = NativeSession & { readonly agent?: string };

/** Decoded OpenCode transport and paired plugin fake; all HTTP goes to the owned daemon. */
class ExportClient implements PublicClient {
  readonly sessions = new Map<string, ExportNativeSession>();
  readonly messages = new Map<string, NativeMessage[]>();
  readonly prompts: Prompt[] = [];
  readonly protected = new Set<string>();
  readonly executing = new Set<string>();
  callback?: Post;
  reply?: Reply;
  finalFinish = "stop";
  failure?: { error: unknown };
  legacyProtection = true;
  expectedPairedModel: NativeSession["model"];
  queuePrompt = false;
  dropQueuedAck = false;
  queuedDelivery: InboxItem["delivery"] = "queue";
  queuedActive = false;
  queued?: InboxItem;
  queuedCompaction?: SessionInboxCompaction;
  queuedInboxReads = 0;
  hostContext = false;
  hostAck = false;

  throwIfFailed() {
    if (this.failure) throw this.failure.error;
  }

  async serverInfo() { return { version: "99.0.0-fixture" }; }
  async sessionCreate(input: SessionCreate): Promise<NativeSession> {
    const { id, location, model, permissions, metadata, agent } = input;
    if (!this.legacyProtection) {
      try {
        expect(input.model).toEqual(this.expectedPairedModel);
        if (this.expectedPairedModel?.variant === undefined) expect(input.model).not.toHaveProperty("variant");
        expect(input).not.toHaveProperty("variant");
        expect(input).not.toHaveProperty("agent");
      } catch (error) { this.failure = {error}; throw error; }
    }
    // Paired recovery must continue to accept blank SessionInfo without model or agent readback.
    const session: NativeSession = this.legacyProtection
      ? {id,location,model,permissions,metadata,...(agent === undefined ? {} : {agent})}
      : {id,location,permissions,metadata};
    this.sessions.set(id, session);
    this.messages.set(id, []);
    return session;
  }
  async sessionGet({ sessionID }: { sessionID: string }) {
    const session = this.sessions.get(sessionID);
    if (!session) throw new AgentSessionMissingError("No such fixture session");
    return session;
  }
  async protectExportSession({ sessionID }: { sessionID: string }): Promise<void> {
    try {
      await this.sessionGet({ sessionID });
      if (this.legacyProtection) {
        if (!this.callback) throw new Error("Fixture plugin callback was not installed");
        const response = await this.callback("/dispatch", { sessionId: sessionID });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ state: "prepared" });
      }
      this.protected.add(sessionID);
    } catch (error) {
      this.failure = { error };
      throw error;
    }
  }
  async prompt(input: Prompt): Promise<InboxItem> {
    const { id, sessionID, text } = input;
    try {
      const messages = this.messages.get(sessionID);
      if (!messages || (!this.reply && !this.queuePrompt)) throw new Error("Unscripted native prompt");
      if (this.legacyProtection) expect(this.protected.has(sessionID)).toBe(true);
      else {
        expect(input).not.toHaveProperty("model");
        expect(input).not.toHaveProperty("variant");
        expect(input).not.toHaveProperty("agent");
      }
      expect(messages).toHaveLength(0);
      this.prompts.push(input);
      if (this.queuePrompt) {
        this.queued = {id,sessionID,type:"user",payload:{text},delivery:this.queuedDelivery,time:{created:10}};
        if (this.dropQueuedAck) throw new AgentUncertainError("Fixture lost the prompt acknowledgement");
        return this.queued;
      }
      this.executing.add(sessionID);
      messages.push({ id, type: "user", time: { created: 10 }, text });
      if (!this.reply) throw new Error("Unscripted native prompt");
      const output = await this.reply(input, messages);
      appendTerminalHistory(messages, id, output, this.finalFinish);
      return { id, sessionID, type: "user", payload: { text }, delivery: "queue", time: { created: 10 } };
    } catch (error) {
      if (!(this.dropQueuedAck && error instanceof AgentUncertainError)) this.failure = { error };
      throw error;
    } finally {
      this.executing.delete(sessionID);
    }
  }
  startQueuedTurn({ id, sessionID, payload, time }: InboxItem) {
    const messages = this.messages.get(sessionID);
    if (!messages) throw new Error("Fixture session history is missing");
    this.queued = undefined;
    messages.push({ id, type: "user", text: payload.text, time });
    this.executing.add(sessionID);
    return messages;
  }
  async history({ sessionID }: { sessionID: string }) { return { data: this.messages.get(sessionID) ?? [], cursor: {} }; }
  async active() {
    const sessions = new Set(this.executing);
    if (this.queuedActive && this.queued) sessions.add(this.queued.sessionID);
    return Object.fromEntries([...sessions].map(id => [id, {}]));
  }
  async inbox() {
    if (!this.queued) return [];
    this.queuedInboxReads++;
    return [this.queued];
  }
  async cancelInbox() { throw new Error("Unexpected inbox cancellation"); }
  async interrupt(): Promise<never> { throw new Error("Unexpected interruption"); }
  async instructionList(): Promise<never> { throw new Error("Unexpected instruction list"); }
  async instructionPut(): Promise<never> { throw new Error("Unexpected instruction write"); }
  async instructionRemove(): Promise<never> { throw new Error("Unexpected instruction removal"); }
}

/** Serve the existing paired action script over the real SDK transport. */
function serveExportClient(client: ExportClient) {
  return Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    const sessionBody = (session: NativeSession) => ({ ...session, projectID: "fixture-project", cost: 0, tokens: {},
      time: { created: 1, updated: 1 } });
    if (path === "/api/info") return Response.json({ ...await client.serverInfo(), pid: 1, urls: [], paths: { tmp: "/owned" } });
    if (path === "/api/session" && req.method === "POST") {
      return Response.json({ data: sessionBody(await client.sessionCreate(await req.json() as SessionCreate)) });
    }
    if (path === "/api/session/active") return Response.json({ data: await client.active() });
    const [, api, resource, sessionID, action, ...tail] = path.split("/");
    if (api !== "api" || resource !== "session" || !sessionID || tail.length) {
      return new Response("unexpected fixture route", { status: 404 });
    }
    if (!action && req.method === "GET") {
      // The SDK distinguishes authoritative absence from an ambiguous HTTP failure.
      if (!client.sessions.has(sessionID)) {
        return Response.json({ _tag: "SessionNotFoundError", sessionID, message: "Fixture session is absent" }, { status: 404 });
      }
      return Response.json({ data: sessionBody(await client.sessionGet({ sessionID })) });
    }
    if (!client.sessions.has(sessionID)) return new Response("unexpected fixture session", { status: 404 });
    if (action === "prompt" && req.method === "POST") {
      const input = await req.json() as Pick<Prompt, "id" | "text">;
      const receipt = await client.prompt({ ...input, sessionID });
      return Response.json({ data: client.hostAck
        ? { ...receipt, payload: { ...receipt.payload, metadata: hostMetadata } } : receipt });
    }
    if (action === "inbox" && req.method === "GET") {
      const data = await client.inbox();
      return Response.json({ data: client.queuedCompaction ? [...data, client.queuedCompaction] : data });
    }
    if (action === "message" && req.method === "GET") {
      const history = await client.history({ sessionID });
      const data = history.data.flatMap<object>(message => {
        if (message.type === "user" && client.hostContext) return [
          { ...message, metadata: hostMetadata },
          { id: `${message.id}-synthetic`, type: "synthetic", text: "Host-generated context", time: { created: message.time.created + 1 } },
        ];
        if (message.type !== "assistant") return [message];
        const toolErrors = (message.toolCalls ?? []).map((call): SessionMessageAssistantTool => {
          if (call.state !== "error") throw new Error("Wire fixture only scripts terminal tool errors");
          return { type: "tool", id: call.id, name: call.name, executed: true, time: message.time,
            state: { status: "error", input: {}, error: { type: "fixture-tool-error", message: "Local Stop fenced this tool call" } } };
        });
        return [{ ...message, agent: "build", model: configuredModel, rawFinish: message.finish, cost: 0,
          content: [...message.content, ...toolErrors],
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }];
      });
      return Response.json({ data, cursor: {} });
    }
    return new Response("unexpected fixture route", { status: 404 });
  } });
}

function nextTime(messages: readonly NativeMessage[]) {
  return (messages.at(-1)?.time.created ?? 0) + 10;
}

function appendTerminalHistory(messages: NativeMessage[], id: string, output: string, finish = "stop") {
  const created = nextTime(messages);
  messages.push({ id: `${id}-final`, type: "assistant", time: { created, completed: created + 1 },
    content: [{ type: "text", text: output }], finish },
  { id: `${id}-idle`, type: "idle", time: { created: created + 2 }, outcome: "succeeded" });
}

function recordTools(messages: NativeMessage[], messageId: string, calls: readonly ToolCall[]) {
  const created = nextTime(messages);
  const message: ToolMessage = { id: messageId, type: "assistant", time: { created, completed: created + 1 },
    content: [], hasTools: true, finish: "tool-calls",
    toolCalls: calls.map(({ toolCallId, tool }) => ({ id: toolCallId, name: tool, state: "completed" })) };
  messages.push(message);
}

async function authorize(post: Post, key: DispatchKey, results: readonly ToolResultWitness[] = []) {
  const response = await post("/model-context", { ...key, results });
  expect(response.status).toBe(204);
}

async function toolContent(post: Post, call: ToolCall): Promise<string> {
  const response = await post("/tool-call", call);
  expect(response.status).toBe(200);
  const { content } = await response.json() as { content: string };
  expect(typeof content).toBe("string");
  return content;
}

async function denied(post: Post, call: ToolCall, status: 401 | 403, token?: string) {
  const response = await post("/tool-call", call, token);
  expect(response.status).toBe(status);
  expect(await response.text()).not.toContain(source.text);
}

function resultWitness({ messageId, toolCallId }: ToolCall, content: string): ToolResultWitness {
  return { messageId, toolCallId, contentSha256: sha256(content) };
}

async function exerciseToolExport(post: Post, prompt: Prompt, messages: NativeMessage[], download: () => Promise<Response>) {
  const { id: promptId, sessionID: sessionId, text } = prompt;
  const dispatch = await post("/dispatch", { sessionId });
  expect(dispatch.status).toBe(200);
  expect(await dispatch.json()).toEqual({
    state: "active", promptId, inputSha256: sha256(text), agent: expect.any(String),
    tools: expect.arrayContaining([readTool, submitTool]),
  });

  const first = { sessionId, promptId, requestId: "request-first" };
  const read: ToolCall = { ...first, messageId: "msg_read", toolCallId: "call_read", tool: readTool, arguments: { id: source.id } };
  const tooEarly: ToolCall = { ...read, toolCallId: "call_early_submit", tool: submitTool,
    arguments: { markdown: early, sourceThoughtIds: [source.id] } };
  expect((await post("/tool-call", { sessionId })).status).toBe(400);
  for (const call of [read, tooEarly]) {
    await denied(post, { ...call, requestId: "request-ungranted" }, 403);
    await denied(post, { ...call, sessionId: "ses_unowned" }, 403);
  }
  await authorize(post, first);
  for (const call of [read, tooEarly]) await denied(post, call, 401, user);

  const full = await toolContent(post, read);
  expect(full).toContain(source.text);
  // The read receipt exists, but the model request that issued both calls never saw that result.
  const refusal = await toolContent(post, tooEarly);
  recordTools(messages, read.messageId, [read, tooEarly]);

  const second = { sessionId, promptId, requestId: "request-after-read" };
  const witnessed = [resultWitness(read, full), resultWitness(tooEarly, refusal)];
  await authorize(post, second, witnessed);
  const submit: ToolCall = { ...second, messageId: "msg_submit", toolCallId: "call_submit", tool: submitTool,
    arguments: { markdown: report, sourceThoughtIds: [source.id] } };
  const accepted = await toolContent(post, submit);
  expect(accepted).not.toBe(refusal);
  recordTools(messages, submit.messageId, [submit]);
  expect((await download()).status).toBe(409); // A staged report is still private before native settlement.
  await authorize(post, { ...second, requestId: "request-farewell" }, [...witnessed, resultWitness(submit, accepted)]);
  return { read, submit };
}

function seed(path: string, extraThoughts: readonly TextThought[] = []) {
  const db = new Database(path);
  try {
    migrate(db);
    const store = new SqliteStore(db);
    store.saveThought({ ...source, titleAuthor: "user", author: "user", kind: "captured-original",
      createdAt: "2030-01-01T00:00:00.000Z", origin: "fixture", parentId: null, sourceIds: [] });
    for (const thought of extraThoughts) store.saveThought(thought);
    // Seal the owned date through actual admission and Stop, as in the existing Export runtime fixture.
    let sequence = 0;
    const ids = { id: () => `review-seed-${++sequence}`, now };
    const review = new SqliteDailyReviews(db, ids).admitDueBatch(now(), true);
    if (review.kind !== "admitted") throw new Error("Fixture daily review was not admitted");
    const runs = new SqliteRunRepository(db, ids), state = new SqliteRunWorkerState(db, ids);
    for (const id of review.runIds) {
      runs.stop(id);
      if (!state.settleUnsubmitted(id)) throw new Error("Fixture daily review did not settle locally");
    }
  } finally { db.close(); }
}

async function admit(daemon: RunningDaemon, task: string) {
  const response = await request(daemon, "/exports/agentic", { request: task });
  expect(response.status).toBe(201);
  const { run } = await response.json() as { run: { id: string; status: string } };
  expect(run.status).toBe("queued");
  return run.id;
}

async function settled(daemon: RunningDaemon, runId: string, pulse: () => void, client: ExportClient) {
  let status = "queued";
  const deadline = performance.now() + 3000;
  do {
    pulse();
    const response = await request(daemon, `/runs/${runId}`);
    expect(response.status).toBe(200);
    ({ status } = await response.json() as { status: string });
    client.throwIfFailed();
    if (["completed", "failed", "interrupted"].includes(status)) return status;
    await Bun.sleep(10);
  } while (performance.now() < deadline);
  throw new Error(`Export did not settle (last status: ${status})`);
}

type ExportConfiguration = "native" | "guarded-discovery" | "native-pair" | "discovery" | "discovery-opt-out" | "standalone" | "ordinary" | "none";

async function withOwnedExport(run: (fixture: {
  owned: RunningDaemon; dbPath: string; client: ExportClient; pulse: () => void; post: Post;
}) => Promise<void>, extraThoughts: readonly TextThought[] = [], configure: ExportConfiguration = "native",
  { wire = false, logSink }: { wire?: boolean; logSink?: LogSink } = {}) {
  const dir = await mkdtemp(join("/tmp/opencode", "export-tools-runtime-"));
  let daemon: RunningDaemon | undefined;
  let host: ReturnType<typeof serveExportClient> | undefined;
  try {
    const dbPath = join(dir, "export.sqlite");
    seed(dbPath,extraThoughts);
    const client = new ExportClient();
    const unpinned = configure === "discovery" || configure === "discovery-opt-out" || configure === "guarded-discovery";
    const guarded = configure === "native" || configure === "guarded-discovery";
    client.legacyProtection = configure !== "native-pair" && configure !== "discovery" && configure !== "standalone";
    if (wire) host = serveExportClient(client);
    const url = host?.url.origin ?? serviceUrl;
    const service: AgentConfig["service"] = unpinned ? {discover:true}
      : configure === "native-pair" ? {url,discover:true} : {url};
    client.expectedPairedModel = configure === "native-pair" ? {...configuredModel,variant:"fixture-standard"} : configuredModel;
    const agent: AgentConfig = { service, directory: dir, model: configuredModel,
      effort: configure === "native-pair" ? {quick:"fixture-quick",standard:"fixture-standard",thorough:"fixture-thorough"}
        : { quick: null, standard: null, thorough: null }, ...(guarded ? {exportTools:{callbackToken,
        directory:join(dir,"guarded"),model:{providerID:"export-fixture",id:"model"}}} : {}),
      ...(configure === "native-pair" || configure === "standalone" ? {nativeTools:{installationId:serviceUrl,
        ...(configure === "standalone" ? {standaloneToken,standaloneReads:true} : {})}} : {}),
      ...(configure === "discovery-opt-out" ? {nativeTools:false as const} : {}) };
    let poll: (() => void) | undefined;
    const owned = await startDaemon({ dbPath, port: 0, credentials: { user, ai }, ...(configure !== "none" ? {agent} : {}),
      ...(logSink ? { logLevel: "verbose" } : {}) }, () => {}, {
      now, resolveAgentService: config => resolveAgentService(config, { async discover() { return {url}; } }),
      ...(!wire ? { createPublicClient: () => client } : {}),
      logSink,
      startTimer(tick) { poll = tick; return () => { poll = undefined; }; },
    });
    daemon = owned;
    const pulse = () => { if (!poll) throw new Error("Daemon did not install its poll"); poll(); };
    const post: Post = (path, data, token) => request(owned, `${callback}${path}`, data,
      token ?? (path === "/session-tool-call" ? null : callbackToken));
    client.callback = post;
    await run({owned,dbPath,client,pulse,post});
  } finally {
    try { await daemon?.stop(); }
    finally { try { await host?.stop(true); } finally { await rm(dir, { recursive: true, force: true }); } }
  }
}

test.each(["none","ordinary","discovery-opt-out"] as const)("Agentic Export rejects admission without a native integration (%s)", async configure =>
  withOwnedExport(async ({owned,dbPath,client}) => {
    const response = await request(owned,"/exports/agentic",{request:"Do not admit a JSON Export"});
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({error:"Agentic Export requires a configured native OpenCode integration"});
    const db = new Database(dbPath,{readonly:true});
    try {
      expect(db.query("SELECT id FROM runs WHERE kind='export'").all()).toEqual([]);
      expect(db.query("SELECT run_id FROM export_intents").all()).toEqual([]);
    } finally { db.close(); }
    expect(client.sessions.size).toBe(0);
    expect(client.prompts).toEqual([]);
  },[],configure));

test("explicit native pairing is admitted by agent configuration parsing and validation", () => {
  const configured = {service:{url:serviceUrl},directory:"/tmp/opencode/owned-pair",
    model:{providerID:"fixture",id:"model"},effort:{quick:null,standard:null,thorough:null},
    nativeTools:{installationId:serviceUrl}};
  const attempts = [
    () => validateAgentConfig(configured),
    () => parseAgentConfig({THOUGHTLOOM_AGENT_CONFIG:JSON.stringify(configured)}),
  ];
  for (const attempt of attempts) {
    let result: unknown;
    try { result = {config:attempt()}; }
    catch (error) { result = {error:error instanceof Error ? error.message : String(error)}; }
    expect(result).toEqual({config:configured});
  }
  for (const nativeTools of [{callbackToken},{}]) {
    expect(() => validateAgentConfig({...configured,nativeTools})).toThrow();
  }
});

test("native pairing rejects an effective service credential collision with the standalone token", () => {
  const token = standaloneToken;
  const configured = {service:{url:serviceUrl,token:`${token} `},directory:"/tmp/opencode/owned-pair",
    model:{providerID:"fixture",id:"model"},effort:{quick:null,standard:null,thorough:null},
    nativeTools:{callbackToken,installationId:serviceUrl,standaloneToken,standaloneReads:true}};
  expect(() => validateAgentConfig({...configured,service:{url:serviceUrl,token:"distinct-service-token"}})).not.toThrow();
  expect(() => validateAgentConfig(configured)).toThrow();
});

test("native pairing mounts session tool calls with a managed credential distinct from public roles", async () =>
  withOwnedExport(async ({owned,post}) => {
    const read = {sessionId:"ses_unowned",tool:readTool,arguments:{id:source.id}};
    // A malformed managed call distinguishes a mounted endpoint from a generic forbidden response.
    expect((await post("/session-tool-call",{sessionId:"ses_unowned"})).status).toBe(400);
    // Installation is a trusted configuration value, not an argument selected by the caller.
    expect((await post("/session-tool-call",{...read,installationId:serviceUrl})).status).toBe(400);
    const unbound = await post("/session-tool-call",read);
    expect(unbound.status).toBe(403);
    expect(await unbound.text()).not.toContain(source.text);
    for (const token of [user,ai]) {
      const response = await post("/session-tool-call",read,token);
      expect(response.status).toBe(401);
      expect(await response.text()).not.toContain(source.text);
    }
    expect((await request(owned,"/thoughts",undefined,callbackToken)).status).toBe(401);
  },[],"native-pair"));

test("standalone paired reads allow only eligible content for ordinary unbound OpenCode sessions", async () => {
  const rejected: TextThought = {id:"standalone-rejected",title:"Rejected fixture",text:"Private rejected fixture text",
    titleAuthor:"user",author:"user",kind:"captured-original",createdAt:"2030-01-01T00:00:00.000Z",
    origin:"fixture",parentId:null,sourceIds:[]};
  await withOwnedExport(async ({owned,post}) => {
    const sessionId = "ses_0123456789abAbCdEf01234567";
    const read = {sessionId,tool:readTool,arguments:{id:source.id}};
    const eligible = await post("/session-tool-call",read,standaloneToken);
    expect(eligible.status).toBe(200);
    expect(await eligible.text()).toContain(source.text);

    expect((await request(owned,`/thoughts/${rejected.id}/reject`,{})).status).toBe(204);
    const denied = await post("/session-tool-call",{...read,arguments:{id:rejected.id}},standaloneToken);
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain(rejected.text);
    for (const managedId of ["01234567-89ab-4cde-8f01-23456789abcd","ses_01234567-89ab-4cde-8f01-23456789abcd"]) {
      expect((await post("/session-tool-call",{...read,sessionId:managedId},standaloneToken)).status).toBe(403);
    }
    for (const call of [
      {sessionId,tool:"thoughtloom_development",arguments:{parentId:source.id,text:"Not authorized",sourceIds:[]}},
      {sessionId,tool:submitTool,arguments:{markdown:report,sourceThoughtIds:[source.id]}},
    ]) expect((await post("/session-tool-call",call,standaloneToken)).status).toBe(403);
    expect((await post("/session-tool-call",read,callbackToken)).status).toBe(401);
    for (const token of [user,ai]) expect((await post("/session-tool-call",read,token)).status).toBe(401);
    expect((await request(owned,"/thoughts",undefined,standaloneToken)).status).toBe(401);
  },[rejected],"standalone");
});

test.each([
  {delivery:"queue",active:false},
  {delivery:"steer",active:true},
] as const)("acknowledged paired Export keeps its grant while the exact prompt waits in the native inbox ($delivery, active=$active)", async ({delivery,active}) =>
  withOwnedExport(async ({owned,dbPath,client,pulse,post}) => {
    client.queuePrompt = true;
    client.queuedDelivery = delivery;
    client.queuedActive = active;
    const runId = await admit(owned,"Read the owned terrace after queue delivery");
    const deadline = performance.now() + 3000;
    while (!client.queued && performance.now() < deadline) {
      pulse();
      if (client.failure) throw client.failure.error;
      await Bun.sleep(10);
    }
    const queued = client.queued, prompt = client.prompts[0];
    if (!queued || !prompt) throw new Error("Fixture prompt was not acknowledged and queued");
    expect(queued).toMatchObject({id:prompt.id,sessionID:prompt.sessionID,type:"user",delivery,payload:{text:prompt.text}});
    expect(Object.hasOwn(await client.active(),prompt.sessionID)).toBe(active);
    let status = "";
    while (performance.now() < deadline) {
      const response = await request(owned,`/runs/${runId}`);
      ({status} = await response.json() as {status:string});
      if (status === "running") break;
      if (client.failure) throw client.failure.error;
      await Bun.sleep(10);
    }
    expect(status).toBe("running"); // Successful delivery ACK was persisted before observing the queue.
    await Bun.sleep(0); // Release the submission flight before requesting observation.
    const observations = client.queuedInboxReads;
    while (client.queuedInboxReads === observations && performance.now() < deadline) {
      pulse();
      if (client.failure) throw client.failure.error;
      await Bun.sleep(10);
    }
    expect(client.queuedInboxReads).toBeGreaterThan(observations);
    // Let the observation finish before starting the host turn; do not pulse again before the tool call.
    await Bun.sleep(0);
    client.startQueuedTurn(queued);
    const response = await post("/session-tool-call",{sessionId:prompt.sessionID,tool:readTool,arguments:{id:source.id}});
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(source.text);
    const db = new Database(dbPath,{readonly:true});
    try {
      expect(db.query("SELECT tool,thought_id AS thoughtId FROM native_session_actions WHERE run_id=?").all(runId))
        .toEqual([{tool:readTool,thoughtId:source.id}]);
    } finally { db.close(); client.executing.delete(prompt.sessionID); }
  },[],"native-pair"));

test("paired Export does not grant a queued prompt after its delivery ACK is lost", async () =>
  withOwnedExport(async ({owned,dbPath,client,pulse,post}) => {
    client.queuePrompt = true;
    client.dropQueuedAck = true;
    client.queuedDelivery = "steer";
    client.queuedActive = true;
    const runId = await admit(owned,"Read the owned terrace after an uncertain delivery");
    const deadline = performance.now() + 3000;
    let status = "";
    while (performance.now() < deadline) {
      pulse();
      if (client.failure) throw client.failure.error;
      const response = await request(owned,`/runs/${runId}`);
      ({status} = await response.json() as {status:string});
      if (client.queued && status === "uncertain") break;
      await Bun.sleep(10);
    }
    const queued = client.queued, prompt = client.prompts[0];
    if (!queued || !prompt) throw new Error("Fixture did not queue the prompt before losing the ACK");
    expect(status).toBe("uncertain");
    expect(queued).toMatchObject({id:prompt.id,sessionID:prompt.sessionID,type:"user",delivery:"steer",payload:{text:prompt.text}});
    expect(Object.hasOwn(await client.active(),prompt.sessionID)).toBe(true);
    const observations = client.queuedInboxReads;
    while (client.queuedInboxReads === observations && performance.now() < deadline) {
      pulse();
      if (client.failure) throw client.failure.error;
      await Bun.sleep(10);
    }
    expect(client.queuedInboxReads).toBeGreaterThan(observations);
    await Bun.sleep(0);
    // The host starts the turn, but the daemon has not yet observed evidence of running.
    client.startQueuedTurn(queued);
    const response = await post("/session-tool-call",{sessionId:prompt.sessionID,tool:readTool,arguments:{id:source.id}});
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain(source.text);
    const db = new Database(dbPath,{readonly:true});
    try { expect(db.query("SELECT * FROM native_session_actions WHERE run_id=?").all(runId)).toEqual([]); }
    finally { db.close(); client.executing.delete(prompt.sessionID); }
  },[],"native-pair"));

function pairedExportSettlement(configure: "native-pair" | "discovery") {
  return withOwnedExport(async ({owned,dbPath,client,pulse,post}) => {
    client.reply = async () => JSON.stringify({version:1,kind:"report",markdown:forged,sourceThoughtIds:[]});
    const forgedId = await admit(owned,"Attempt a report using assistant prose alone");
    expect(await settled(owned,forgedId,pulse,client)).toBe("failed");
    expect((await request(owned,`/exports/agentic/${forgedId}`)).status).toBe(409);
    const closedSession = client.prompts[0]?.sessionID;
    if (!closedSession) throw new Error("Fixture did not create the first native session");

    client.hostContext = client.hostAck = configure === "native-pair";
    const admission = admit(owned,"Report on the owned terrace");
    client.reply = async ({sessionID}) => {
      const runId = await admission;
      const db = new Database(dbPath,{readonly:true});
      try {
        expect(db.query("SELECT session_id AS sessionId FROM agent_bindings WHERE run_id=?").get(runId))
          .toEqual({sessionId:sessionID});
      } finally { db.close(); }
      const submit = {sessionId:sessionID,tool:submitTool,arguments:{markdown:report,sourceThoughtIds:[source.id]}};
      for (const sessionId of ["ses_unowned",closedSession]) {
        const denied = await post("/session-tool-call",{...submit,sessionId});
        expect(denied.status).toBe(403);
      }
      // A syntactically ordinary, unbound native session has no default standalone access.
      const unbound = await post("/session-tool-call",{
        sessionId:"ses_0123456789abAbCdEf01234567",tool:readTool,arguments:{id:source.id},
      });
      expect(unbound.status).toBe(403);
      expect(await unbound.text()).not.toContain(source.text);
      expect((await request(owned,`/exports/agentic/${runId}`)).status).toBe(409);
      const read = await post("/session-tool-call",{sessionId:sessionID,tool:readTool,arguments:{id:source.id}});
      expect(read.status).toBe(200);
      expect(await read.text()).toContain(source.text);
      const repeatedRead = await post("/session-tool-call",{sessionId:sessionID,tool:readTool,arguments:{id:source.id}});
      expect(repeatedRead.status).toBe(200);
      const staged = await post("/session-tool-call",submit);
      expect(staged.status).toBe(200);
      expect((await post("/session-tool-call",submit)).status).toBe(403);
      expect((await request(owned,`/exports/agentic/${runId}`)).status).toBe(409);
      const stagedDb = new Database(dbPath,{readonly:true});
      try {
        const actions = stagedDb.query<{tool:string;thoughtId:string|null;publication:string|null},[string]>(
          `SELECT tool,thought_id AS thoughtId,publication_json AS publication FROM native_session_actions WHERE run_id=? ORDER BY ordinal`).all(runId);
        expect(actions).toHaveLength(2);
        expect(actions[0]).toEqual({tool:readTool,thoughtId:source.id,publication:null});
        expect(actions[1]?.tool).toBe(submitTool);
        expect(JSON.parse(actions[1]?.publication ?? "null")).toEqual({markdown:report,sourceThoughtIds:[source.id]});
        expect(stagedDb.query("SELECT run_id FROM export_reports WHERE run_id=?").all(runId)).toEqual([]);
      } finally { stagedDb.close(); }
      return "Submission complete.";
    };
    const runId = await admission;
    expect(await settled(owned,runId,pulse,client)).toBe("completed");
    expect(client.prompts).toHaveLength(2);
    expect(client.sessions.size).toBe(2);
    const published = await request(owned,`/exports/agentic/${runId}`);
    expect(published.status).toBe(200);
    const markdown = await published.text();
    expect(markdown.startsWith(`${report}\n\n## Sources\n`)).toBe(true);
    expect(markdown).toContain(source.id);
    expect(markdown).not.toContain(forged);
    for (const tool of [readTool,submitTool]) {
      const args = tool === readTool ? {id:source.id} : {markdown:report,sourceThoughtIds:[source.id]};
      expect((await post("/session-tool-call",{sessionId:client.prompts.at(-1)?.sessionID,tool,arguments:args})).status).toBe(403);
    }
    const original = new Database(dbPath,{readonly:true});
    let actions: unknown[], savedReport: unknown;
    try {
      actions = original.query("SELECT * FROM native_session_actions WHERE run_id=? ORDER BY ordinal").all(runId);
      savedReport = original.query("SELECT * FROM export_reports WHERE run_id=?").get(runId);
      expect(actions).toHaveLength(2);
      expect(savedReport).not.toBeNull();
      expect(original.query("SELECT * FROM export_tool_receipts WHERE run_id=?").all(runId)).toEqual([]);
      expect(original.query("SELECT * FROM export_tool_requests WHERE run_id=?").all(runId)).toEqual([]);
    } finally { original.close(); }
    if (configure === "discovery") return; // Backup compatibility is covered by the pinned case.
    const root = dirname(dbPath), outputDirectory = join(root,"backup");
    await mkdir(outputDirectory,{mode:0o700});
    const backup = await captureBackup({databasePath:dbPath,mediaDirectory:`${dbPath}.media`,outputDirectory});
    const manifest = decodeManifest(await readFile(join(backup.snapshotDirectory,"manifest.json")));
    expect(manifest.appSchema).toBe("thoughtloom-logical-14");
    const restored = await restoreBackup({snapshotDirectory:backup.snapshotDirectory,targetDirectory:join(root,"restored"),restoredAt:now()});
    const recovered = new Database(restored.databasePath,{readonly:true});
    try {
      expect(recovered.query("SELECT * FROM native_session_actions WHERE run_id=? ORDER BY ordinal").all(runId)).toEqual(actions);
      expect(recovered.query("SELECT * FROM export_reports WHERE run_id=?").get(runId)).toEqual(savedReport);
      expect(recovered.query("SELECT * FROM export_tool_receipts WHERE run_id=?").all(runId)).toEqual([]);
      expect(recovered.query("SELECT * FROM export_tool_requests WHERE run_id=?").all(runId)).toEqual([]);
      expect(recovered.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally { recovered.close(); }
  },[],configure,{ wire: configure === "native-pair" });
}

test("paired Export stages a same-session submission after a read and publishes only on settlement", () => pairedExportSettlement("native-pair"),15000);
test("discovery-only Export admits and settles through managed session tools", () => pairedExportSettlement("discovery"),15000);

test("active paired SDK Export keeps its tool grant while compaction waits and publishes only after it drains", async () => {
  let runId: string | undefined;
  let inboxReads = 0;
  let finishPoll: (() => void) | undefined;
  await withOwnedExport(async ({ owned, client, pulse, post }) => {
    async function poll() {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      finishPoll = resolve;
      const timeout = setTimeout(() => reject(new Error("Owned supervisor poll did not finish")), 3000);
      try { pulse(); await promise; client.throwIfFailed(); }
      finally { clearTimeout(timeout); finishPoll = undefined; }
    }
    async function observe() {
      const before = inboxReads;
      await poll();
      expect(inboxReads).toBe(before + 1);
    }

    client.queuePrompt = true;
    runId = await admit(owned, "Report on the owned terrace while compaction waits");
    const reportPath = `/exports/agentic/${runId}`;
    for (let attempt = 0; attempt < 10 && !client.queued; attempt++) await poll();
    const queued = client.queued;
    if (!queued) throw new Error("Fixture did not admit the owned prompt");
    const acknowledged = await request(owned, `/runs/${runId}`);
    expect(acknowledged.status).toBe(200);
    expect(await acknowledged.json()).toMatchObject({ status: "running" });
    const { sessionID, id, payload, time } = queued;
    const messages = client.startQueuedTurn(queued);
    client.queuedCompaction = { id: "owned-compaction", sessionID, type: "compaction", payload: {},
      delivery: "queue", time: { created: time.created + 1 } };

    // Join the worker poll that reads this inbox before making either tool call.
    await observe();
    const read = await post("/session-tool-call", { sessionId: sessionID, tool: readTool, arguments: { id: source.id } });
    expect(read.status).toBe(200);
    expect(await read.text()).toContain(source.text);
    const submitted = await post("/session-tool-call", { sessionId: sessionID, tool: submitTool,
      arguments: { markdown: report, sourceThoughtIds: [source.id] } });
    expect(submitted.status).toBe(200);
    expect((await request(owned, reportPath)).status).toBe(409);

    appendTerminalHistory(messages, id, forged);
    client.executing.delete(sessionID);
    await observe();
    expect((await request(owned, reportPath)).status).toBe(409);

    client.queuedCompaction = undefined;
    await observe();
    const published = await request(owned, reportPath);
    expect(published.status).toBe(200);
    expect((await published.text()).startsWith(report)).toBe(true);
    expect(client.prompts).toEqual([{ sessionID, id, text: payload.text }]);
    expect(client.sessions.size).toBe(1);
  }, [], "native-pair", { wire: true, logSink({ message, context }) {
    if (message === "[agent] native call succeeded" && context?.runId === runId && context?.operation === "inbox.list") inboxReads++;
    if (message === "[supervisor] poll succeeded") finishPoll?.();
  } });
},15000);

test("paired SDK Export Stop settles dispatched host history with a fenced tool error without publishing or replaying", async () =>
  withOwnedExport(async ({ owned, dbPath, client, pulse, post }) => {
    // First persist a clean queue ACK; only the terminal history will carry host metadata.
    client.queuePrompt = true;
    const runId = await admit(owned, "Stop the owned terrace report before publication");
    const admissionDeadline = performance.now() + 3000;
    let status = "";
    do {
      pulse();
      const response = await request(owned, `/runs/${runId}`);
      expect(response.status).toBe(200);
      ({ status } = await response.json() as { status: string });
      client.throwIfFailed();
      if (status === "running") break;
      await Bun.sleep(10);
    } while (performance.now() < admissionDeadline);
    expect(status).toBe("running");
    const queued = client.queued;
    if (!queued) throw new Error("Expected the acknowledged prompt in the fixture inbox");
    const { id, sessionID } = queued;
    const messages = client.startQueuedTurn(queued);
    try {
      expect((await post("/session-tool-call", { sessionId: sessionID, tool: readTool, arguments: { id: source.id } })).status).toBe(200);
      const stopped = await request(owned, `/runs/${runId}/stop`, {});
      expect(stopped.status).toBe(200);
      expect(await stopped.json()).toMatchObject({ status: "interrupted" });
      expect((await post("/session-tool-call", { sessionId: sessionID, tool: submitTool,
        arguments: { markdown: report, sourceThoughtIds: [source.id] },
      })).status).toBe(403);
      const created = nextTime(messages);
      messages.push({ id: `${id}-tool-error`, type: "assistant", time: { created, completed: created + 1 },
        content: [], finish: "tool-calls", toolCalls: [{ id: "fenced-submit", name: submitTool, state: "error" }] });
      appendTerminalHistory(messages, id, forged);
      client.hostContext = true;
    } finally { client.executing.delete(sessionID); }
    const deadline = performance.now() + 3000;
    let deletionState = "";
    do {
      pulse();
      const response = await request(owned, `/exports/agentic/${runId}/metadata`);
      expect(response.status).toBe(200);
      ({ deletionState } = await response.json() as { deletionState: string });
      client.throwIfFailed();
      if (deletionState === "ready") break;
      await Bun.sleep(10);
    } while (performance.now() < deadline);
    expect(deletionState).toBe("ready");
    expect((await request(owned, `/exports/agentic/${runId}`)).status).toBe(409);
    const db = new Database(dbPath,{readonly:true});
    try {
      expect(db.query("SELECT status,cancellation_state FROM runs WHERE id=?").get(runId))
        .toEqual({ status: "interrupted", cancellation_state: "settled" });
      expect(db.query("SELECT tool FROM native_session_actions WHERE run_id=? ORDER BY ordinal").all(runId))
        .toEqual([{ tool: readTool }]);
      expect(db.query("SELECT run_id FROM export_reports WHERE run_id=?").all(runId)).toEqual([]);
      expect(client.prompts).toHaveLength(1);
      expect(client.sessions.size).toBe(1);
      expect(db.query("SELECT prompt_id AS id,input AS text FROM run_steps WHERE run_id=?").all(runId))
        .toEqual([{ id: client.prompts[0]?.id, text: client.prompts[0]?.text }]);
    } finally { db.close(); }
  }, [], "native-pair", { wire: true }),15000);

test("guarded discovery Export still requires a native submission citing a read from a prior model request", async () =>
  withOwnedExport(async ({owned,dbPath,client,pulse,post}) => {
    const unbound = await post("/dispatch", { sessionId: "ses_unowned" });
    expect(unbound.status).toBe(200);
    expect(await unbound.json()).toEqual({ state: "unbound" });

    client.reply = async ({ id: promptId, sessionID: sessionId }) => {
      await authorize(post, { sessionId, promptId, requestId: "request-forged" });
      // This is valid under the legacy envelope protocol, including the honest no-findings shape.
      return JSON.stringify({ version: 1, kind: "report", markdown: forged, sourceThoughtIds: [] });
    };
    const forgedId = await admit(owned, "Report with a fabricated assistant envelope");
    expect(await settled(owned, forgedId, pulse, client)).toBe("failed");
    expect((await request(owned, `/exports/agentic/${forgedId}`)).status).toBe(409);
    expect(client.prompts).toHaveLength(1);

    const download = async () => request(owned, `/exports/agentic/${await admission}`);
    let calls: Awaited<ReturnType<typeof exerciseToolExport>> | undefined;
    client.reply = async (input, messages) => {
      calls = await exerciseToolExport(post, input, messages, download);
      return "All done. This assistant prose is not the downloadable report.";
    };
    const admission = admit(owned, `Write a report about ${source.id}`);
    const runId = await admission;
    expect(await settled(owned, runId, pulse, client)).toBe("completed");
    expect(client.prompts).toHaveLength(2); // One owned OpenCode prompt per export; no result-relay prompts.
    const published = await download();
    expect(published.status).toBe(200);
    expect(published.headers.get("content-type")).toMatch(/^text\/markdown\b/);
    const markdown = await published.text();
    expect(markdown.startsWith(`${report}\n\n## Sources\n`)).toBe(true);
    expect(markdown).toContain(source.id);
    expect(markdown).toContain(source.title);
    expect(markdown).not.toContain("All done.");
    expect((await request(owned,`/exports/agentic/${runId}`,undefined,ai)).status).toBe(403);
    const rejected = await request(owned,`/thoughts/${source.id}/reject`,{});
    expect(rejected.status).toBe(204);
    expect(await (await download()).text()).toBe(markdown);

    if (!calls) throw new Error("Fixture did not execute the native tools");
    for (const call of [calls.read, calls.submit]) await denied(post, call, 403);
    const db = new Database(dbPath, { readonly: true });
    try {
      expect(db.query("SELECT run_id AS runId, markdown FROM export_reports").all()).toEqual([{ runId, markdown }]);
    } finally { db.close(); }
  },[],"guarded-discovery"));

test("reconciled Export with a non-stop final finish fails without publishing its staged report", async () =>
  withOwnedExport(async ({owned,dbPath,client,pulse,post}) => {
    client.finalFinish = "length";
    const admission = admit(owned,"Write a truncated terrace report");
    const download = async () => request(owned, `/exports/agentic/${await admission}`);
    let calls: Awaited<ReturnType<typeof exerciseToolExport>> | undefined;
    client.reply = async (input,messages) => {
      calls = await exerciseToolExport(post,input,messages,download);
      return "Truncated final response";
    };
    const runId = await admission;
    const deadline = performance.now() + 3000;
    do {
      pulse();
      if (client.failure) throw client.failure.error;
      const prompt = client.prompts[0];
      if (prompt && client.messages.get(prompt.sessionID)?.at(-1)?.type === "idle") break;
      await Bun.sleep(10);
    } while (performance.now() < deadline);
    expect(calls).toBeDefined();
    expect(client.prompts).toHaveLength(1);
    const prompt = client.prompts[0];
    if (!prompt || !calls) throw new Error("Fixture did not execute the native prompt and tools");
    const messages = client.messages.get(prompt.sessionID);
    if (!messages) throw new Error("Fixture native history is missing");
    expect(messages.at(-2)).toMatchObject({id:`${prompt.id}-final`,type:"assistant",finish:"length"});
    expect(messages.at(-1)).toMatchObject({id:`${prompt.id}-idle`,type:"idle",outcome:"succeeded"});
    const binding = {sessionId:prompt.sessionID,serviceUrl,location:{directory:"/fixture"},
      model:{providerID:"fixture",id:"model"},permissions:[],protocolVersion:1 as const};
    const persisted = {promptId:prompt.id,input:prompt.text};
    expect(exportHistory(binding,persisted,messages,[],{})).toMatchObject({
      state:"terminal",occurrences:[
        {messageId:calls.read.messageId,toolCallId:calls.read.toolCallId,name:readTool,state:"completed"},
        {messageId:"msg_read",toolCallId:"call_early_submit",name:submitTool,state:"completed"},
        {messageId:calls.submit.messageId,toolCallId:calls.submit.toolCallId,name:submitTool,state:"completed"},
      ],
    });
    expect(exportHistory(binding,persisted,messages.slice(0,-1),[],{}).state).toBe("uncertain");
    const idle = messages.at(-1);
    if (!idle) throw new Error("Fixture idle is missing");
    expect(exportHistory(binding,persisted,[...messages,{...idle,id:"extra-idle",time:{created:idle.time.created+1}}],[],{}).state)
      .toBe("uncertain");
    expect((await download()).status).toBe(409);
    expect(await settled(owned,runId,pulse,client)).toBe("failed");
    expect((await download()).status).toBe(409);
    const db = new Database(dbPath,{readonly:true});
    try {
      expect(db.query("SELECT run_id FROM export_reports WHERE run_id=?").all(runId)).toEqual([]);
    } finally { db.close(); }
  }));

test("attributable malformed native Export arguments get a durable refusal and allow Stop settlement", async () =>
  withOwnedExport(async ({owned,dbPath,client,pulse,post}) => {
    const admitted = admit(owned,"Look up the owned terrace");
    const content = '{"code":"invalid_arguments","ok":false}';
    client.reply = async ({id:promptId,sessionID:sessionId},messages) => {
      const key = {sessionId,promptId,requestId:"malformed-argument-request"};
      await authorize(post,key);
      const occurrence = {...key,messageId:"msg_malformed",toolCallId:"call_malformed",tool:readTool};
      const postRaw = (literal: string, identity = occurrence) => fetch(new URL(`${callback}/tool-call`,owned.url),{
        method:"POST",headers:{authorization:`Bearer ${callbackToken}`,"content-type":"application/json"},
        body:` ${JSON.stringify(identity).slice(0,-1)},"arguments":{ "id":${literal} }}`,signal:AbortSignal.timeout(1500),
      });
      // Both raw numbers are valid JSON and parse as Infinity, but are different malformed argument bytes.
      for (let i = 0; i < 2; i++) {
        const response = await postRaw("1e309");
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({content});
      }
      expect((await postRaw("1e310")).status).toBe(403);
      expect((await postRaw(JSON.stringify(source.id))).status).toBe(403);
      const validOccurrence = {...occurrence,toolCallId:"call_valid"};
      const valid = {...validOccurrence,arguments:{id:source.id}};
      const validContent = await toolContent(post,valid);
      expect(validContent).toContain(source.text);
      const validReplay = await postRaw(JSON.stringify(source.id),validOccurrence);
      expect(validReplay.status).toBe(200);
      expect(await validReplay.json()).toEqual({content:validContent});
      recordTools(messages,occurrence.messageId,[{...occurrence,arguments:{}},valid]);
      const stop = await request(owned,`/runs/${await admitted}/stop`,{});
      expect(stop.status).toBe(200);
      return "Stopped";
    };
    const runId = await admitted;
    expect(await settled(owned,runId,pulse,client)).toBe("interrupted");
    const deadline = performance.now() + 3000;
    let deletionState = "";
    do {
      pulse();
      const response = await request(owned,`/exports/agentic/${runId}/metadata`);
      expect(response.status).toBe(200);
      ({deletionState} = await response.json() as {deletionState:string});
      if (client.failure) throw client.failure.error;
      if (deletionState === "ready") break;
      await Bun.sleep(10);
    } while (performance.now() < deadline);
    expect(deletionState).toBe("ready");
    expect((await request(owned,`/exports/agentic/${runId}`)).status).toBe(409);
    const db = new Database(dbPath,{readonly:true});
    try {
      expect(db.query(`SELECT disposition,content,content_sha256 AS digest,thought_id AS thoughtId FROM export_tool_receipts
        WHERE run_id=? AND tool_call_id='call_malformed'`).all(runId)).toEqual([
        {disposition:"refused-no-effect",content,digest:sha256(content),thoughtId:null},
      ]);
      expect(db.query(`SELECT arguments_sha256 AS digest FROM export_tool_receipts WHERE run_id=? AND tool_call_id='call_valid'`).get(runId))
        .toEqual({digest:sha256(JSON.stringify({id:source.id}))});
    } finally { db.close(); }
  }));

test("private Export routes require the plugin bearer on ordinary and percent-encoded paths", async () =>
  withOwnedExport(async ({owned}) => {
    const paths = [`${callback}/dispatch`,"/%69nternal/opencode/v1/dispatch","/internal/%6fpencode/v1/dispatch",
      `${callback}/%64ispatch`];
    const auth = [{role:"callback",token:callbackToken,status:200},{role:"user",token:user,status:401},{role:"ai",token:ai,status:401}];
    const observed = [];
    for (const path of paths) {
      for (const {role,token} of auth) {
        const response = await request(owned,path,{sessionId:"ses_unowned"},token);
        observed.push({path,role,status:response.status,cache:response.headers.get("cache-control"),body:await response.json()});
      }
    }
    expect(observed).toEqual(paths.flatMap(path => auth.map(({role,status}) => ({path,role,status,cache:"private, no-store",
      body:status === 200 ? {state:"unbound"} : {error:"Unauthorized"},
    }))));
    expect((await request(owned,"/thoughts",undefined,callbackToken)).status).toBe(401);
    expect((await request(owned,"/internal/opencode/v10/dispatch",{sessionId:"ses_unowned"},callbackToken)).status).toBe(401);
  }));

const pluginResponseCap = 1024 * 1024; // The paired plugin caps the final HTTP response stream, not the inner content.
function escapeSizedThought(id: string, targetResponseBytes: number): TextThought {
  const base = {id,title:"Owned escape-heavy note",titleAuthor:"user",author:"user",kind:"captured-original",
    createdAt:"2030-01-01T00:00:00.000Z",origin:"fixture",parentId:null,sourceIds:[]} as const;
  const empty = JSON.stringify({content:JSON.stringify({type:"thought",thought:{...base,text:""}})});
  const textBytes = targetResponseBytes - Buffer.byteLength(empty);
  // One literal backslash encodes to four bytes after the two JSON string encodings; ASCII padding encodes once.
  return {...base,text:"\\".repeat(Math.floor(textBytes / 4)) + "a".repeat(textBytes % 4)};
}

test("Export full-read result is bounded by the final callback response bytes", async () => {
  const within = escapeSizedThought("export-wire-within",pluginResponseCap);
  const over = escapeSizedThought("export-wire-over",pluginResponseCap+1);
  const refusal = '{"code":"result_too_large","ok":false}';
  await withOwnedExport(async ({owned,dbPath,client,pulse,post}) => {
    client.reply = async ({id:promptId,sessionID:sessionId},messages) => {
      const key = {sessionId,promptId,requestId:"wire-budget-request"};
      await authorize(post,key);
      const accepted: ToolCall = {...key,messageId:"msg_wire_budget",toolCallId:"call_within",tool:readTool,arguments:{id:within.id}};
      const oversized = {...accepted,toolCallId:"call_over",arguments:{id:over.id}};
      const acceptedResponse = await post("/tool-call",accepted);
      expect(acceptedResponse.status).toBe(200);
      const acceptedBytes = await acceptedResponse.arrayBuffer();
      expect(acceptedBytes.byteLength).toBe(pluginResponseCap);
      const acceptedResult = JSON.parse(new TextDecoder().decode(acceptedBytes)) as {content:string};
      expect(JSON.parse(acceptedResult.content).thought.text).toBe(within.text);
      const rejectedResponse = await post("/tool-call",oversized);
      expect(rejectedResponse.status).toBe(200);
      const rejectedBytes = await rejectedResponse.arrayBuffer();
      expect(rejectedBytes.byteLength).toBeLessThanOrEqual(pluginResponseCap);
      expect(JSON.parse(new TextDecoder().decode(rejectedBytes))).toEqual({content:refusal});
      expect(await toolContent(post,oversized)).toBe(refusal);
      recordTools(messages,accepted.messageId,[accepted,oversized]);
      return "No report requested by this fixture.";
    };
    const runId = await admit(owned,"Read two test-owned notes");
    expect(await settled(owned,runId,pulse,client)).toBe("failed");
    const db = new Database(dbPath,{readonly:true});
    try {
      expect(db.query(`SELECT disposition,content,content_sha256 AS digest,thought_id AS thoughtId FROM export_tool_receipts
        WHERE run_id=? AND tool_call_id='call_over'`).get(runId)).toEqual({
        disposition:"refused-no-effect",content:refusal,digest:sha256(refusal),thoughtId:null,
      });
      expect(db.query(`SELECT ref_id AS id,full_read AS fullRead FROM run_context WHERE run_id=? AND kind='thought'`).all(runId))
        .toEqual([{id:within.id,fullRead:1}]);
    } finally { db.close(); }
  },[within,over]);
});
