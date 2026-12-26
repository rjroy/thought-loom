import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { AgentSessionMissingError, AgentUncertainError } from "../src/agent/errors";
import { ConfiguredRunWorker } from "../src/agent/configured-worker";
import { resolveAgentService, type AgentBinding, type InboxItem, type NativeMessage, type NativeSession, type PublicClient, type ResolvedAgentService } from "../src/agent/opencode-adapter";
import { validateAgentConfig, type AgentConfig } from "../src/daemon/agent-config";
import { startDaemon, type DaemonEvent, type RunningDaemon, type RuntimeDependencies } from "../src/daemon/runtime";
import { RunService } from "../src/domain/run";
import { SqliteAgentBindings } from "../src/storage/agent-binding";
import { SqliteRunOperations } from "../src/storage/run-operations";
import { SqliteRunProtocolRepository } from "../src/storage/run-protocol";
import { SqliteRunRepository } from "../src/storage/run";
import { migrate, SqliteStore } from "../src/storage/sqlite";
import { SqliteDailyReviews } from "../src/storage/daily-review";
import { SqliteRunWorkerState } from "../src/storage/run-worker";
import { NativeSearchClient, type NativeSearchProgram } from "./agentic-search-native-client";

const user = "test-user-01234567890123456789012345";
const ai = "test-agent-0123456789012345678901234";
const secret = "test-owned-native-credential-sentinel";
const agent: AgentConfig = { service: { url: "http://127.0.0.1:44991", token: secret }, directory: "/tmp/opencode/owned-agent", model: { providerID: "fixture", id: "model" }, effort: { quick: "q", standard: "s", thorough: "t" } };
const guardedAgent: AgentConfig = {...agent,exportTools:{callbackToken:"owned-search-callback-token-0123456789"}};
function exportConfig(dir: string) {
  return {...agent,effort:{quick:"brief",standard:null,thorough:"deep"},exportTools:{callbackToken:"owned-native-export-callback",
    directory:join(dir,"guarded"),model:{providerID:"owned-export-provider",id:"owned-export-model"}}};
}
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Expected object");
  return Object.fromEntries(Object.entries(value));
}
function string(value: unknown): string { if (typeof value !== "string") throw new Error("Expected string"); return value; }
async function bounded<T>(promise: Promise<T>, label: string): Promise<T> {
  return Promise.race([promise, Bun.sleep(3000).then(() => { throw new Error(`${label} timed out`); })]);
}
async function call(daemon: RunningDaemon, path: string, method = "GET", data?: unknown, token = user) {
  const response = await fetch(new URL(path, daemon.url), { method, headers: { authorization: `Bearer ${token}`, ...(data === undefined ? {} : { "content-type": "application/json" }) }, body: data === undefined ? undefined : JSON.stringify(data), signal: AbortSignal.timeout(1500) });
  return { status: response.status, data: await bounded(response.json() as Promise<unknown>, "response body") };
}

/** Decoded public-client fixture; no service discovery, HTTP or process outside this test. */
class Client implements PublicClient {
  async instructionList(): Promise<never> { throw new Error("Unexpected instruction list"); }
  async instructionPut(): Promise<never> { throw new Error("Unexpected instruction put"); }
  async instructionRemove(): Promise<never> { throw new Error("Unexpected instruction remove"); }
  readonly sessions = new Map<string, NativeSession>();
  readonly messages = new Map<string, NativeMessage[]>();
  readonly prompts: { sessionID: string; id: string; text: string }[] = [];
  readonly models: NativeSession["model"][] = [];
  cancellations = 0;
  unavailable = false;
  completeFirst = false;
  async serverInfo() { if (this.unavailable) throw new Error(`offline ${secret}`); return { version: "99.0.0-fixture" }; }
  async sessionCreate(input: Parameters<PublicClient["sessionCreate"]>[0]): Promise<NativeSession> {
    const session: NativeSession = { id: input.id, location: input.location, model: input.model, permissions: input.permissions, metadata: input.metadata,
      ...(input.agent === undefined ? {} : {agent:input.agent}) };
    this.sessions.set(input.id, session); this.messages.set(input.id, []); this.models.push(input.model); return session;
  }
  async sessionGet(input: { readonly sessionID: string }): Promise<NativeSession> {
    const session = this.sessions.get(input.sessionID);
    if (!session) throw new AgentSessionMissingError("Native session is absent");
    return session;
  }
  async prompt(input: Parameters<PublicClient["prompt"]>[0]): Promise<InboxItem> {
    this.prompts.push(input);
    const messages = this.messages.get(input.sessionID);
    if (!messages) throw new Error("missing fixture history");
    const firstPrompt = this.prompts.filter(p => p.sessionID === input.sessionID)[0];
    if (!firstPrompt) throw new Error("missing first prompt");
    const initial = object(JSON.parse(firstPrompt.text));
    const context = object(initial.context);
    const job = object(context.job);
    const turn = this.prompts.filter(p => p.sessionID === input.sessionID).length;
    const output = job.purpose === "daily-review" ? {version:1,kind:"review-complete",titleCheck:"complete",connectionCheck:"complete"} :
      job.kind === "evolve" && turn === 2 && !this.completeFirst ? { version: 1, kind: "request", request: { capability: "title-fill", arguments: { title: "Fixture contribution title" } } } :
      turn > 1 || this.completeFirst || job.purpose === "connection-only" ? { version: 1, kind: "complete", reply: job.kind === "evolve" ? "fixture human reply" : "no further findings" } :
      job.kind === "evolve" ? { version: 1, kind: "request", request: { capability: "development", arguments: { parentId: string(job.contributionId), text: "fixture development", sourceIds: [] } } } :
        { version: 1, kind: "request", request: { capability: "title-fill", arguments: { title: "Fixture generated title" } } };
    const n = messages.length * 10 + 10;
    messages.push({ id: input.id, type: "user", time: { created: n }, text: input.text },
      { id: `assistant-${input.id}`, type: "assistant", time: { created: n + 1, completed: n + 2 }, content: [{ type: "text", text: JSON.stringify(output) }], finish: "stop" },
      { id: `idle-${input.id}`, type: "idle", time: { created: n + 3 }, outcome: "succeeded" });
    return { id: input.id, sessionID: input.sessionID, type: "user", payload: { text: input.text }, delivery: "queue", time: { created: n } };
  }
  async inbox() { return []; }
  async history(input: Parameters<PublicClient["history"]>[0]) { return { data: this.messages.get(input.sessionID) ?? [], cursor: {} }; }
  async active() { return {}; }
  async cancelInbox() { this.cancellations++; }
  async interrupt() { this.cancellations++; return { interrupted: true }; }
}
const nativeProgram: NativeSearchProgram = async ({agent: role,input,call}) => {
  const context = object(object(JSON.parse(input.text)).context);
  const job = object(context.job);
  if (role === "thoughtloom-weaver") {
    if (job.purpose === "daily-review") {
      await call("thoughtloom_complete_weave",{titleCheck:"complete",connectionCheck:"complete"});
    } else {
      if (job.purpose !== "connection-only") await call("thoughtloom_title_fill",{title:"Fixture generated title"});
      await call("thoughtloom_complete_weave",{reply:"no further findings"});
    }
  } else if (role === "thoughtloom-evolve") {
    await call("thoughtloom_development",{parentId:string(job.contributionId),text:"fixture development",sourceIds:[]});
    await call("thoughtloom_title_fill",{title:"Fixture contribution title"});
    await call("thoughtloom_complete_evolve",{reply:"fixture human reply"});
  } else throw new Error(`Unexpected native agent ${role}`);
};

class WorkflowClient extends NativeSearchClient {
  readonly models: NativeSession["model"][] = [];
  unavailable = false;
  constructor(program: NativeSearchProgram = nativeProgram) { super(program); }
  override async serverInfo() { if (this.unavailable) throw new Error(`offline ${secret}`); return super.serverInfo(); }
  override async sessionCreate(input: Parameters<PublicClient["sessionCreate"]>[0]) {
    const session = await super.sessionCreate(input); this.models.push(input.model); return session;
  }
}
function controlled(client: PublicClient) {
  let callback: (() => void) | undefined;
  let cancels = 0;
  const services: ResolvedAgentService[] = [];
  const deps: RuntimeDependencies = {
    now:() => "2031-01-01T12:00:00.000Z",
    async resolveAgentService(config) { return "url" in config.service ? { url: config.service.url, token: config.service.token } : { url: "http://127.0.0.1:44991", headers: { authorization: `Basic ${secret}` } }; },
    createPublicClient(service) { services.push(service); return client; },
    startTimer(poll) { callback = poll; return () => { cancels++; }; },
  };
  return { deps, services, pulse() { if (!callback) throw new Error("Supervisor timer was not installed"); callback(); }, cancels: () => cancels };
}
async function fixture(action: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join("/tmp/opencode", "agent-runtime-owned-"));
  try { await action(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}
async function progress(daemon: RunningDaemon, timer: ReturnType<typeof controlled>, predicate: () => Promise<boolean>) {
  for (let i = 0; i < 40; i++) { timer.pulse(); if (await predicate()) return; }
  throw new Error("Owned fixture did not reach expected durable state");
}

function seedExport(path: string) {
  const db = new Database(path);
  try {
    migrate(db);
    const store = new SqliteStore(db);
    store.saveThought({ id: "export-source", text: "cobalt existing human thinking", title: "Owned source", titleAuthor: "user", author: "user", kind: "captured-original", createdAt: "2030", origin: "fixture", parentId: null, sourceIds: [] });
    store.saveThought({ id: "export-ai", text: "an AI hypothesis", title: "Owned AI hypothesis", titleAuthor: "ai", author: "ai", kind: "ai-interpretation", createdAt: "2031", origin: "fixture", parentId: "export-source", sourceIds: ["export-source"] });
    // Seal the owned test date using the real admission and Stop boundaries, so export-specific assertions remain isolated.
    let sequence = 0;
    const sources = {id:() => `sealed-export-${++sequence}`,now:() => "2031-01-01T12:00:00.000Z"};
    const batch = new SqliteDailyReviews(db,sources).admitDueBatch(sources.now(),true);
    if (batch.kind !== "admitted") throw new Error("Expected owned sealed review date");
    const runs = new SqliteRunRepository(db,sources), state = new SqliteRunWorkerState(db,sources);
    for (const runId of batch.runIds) { runs.stop(runId); if (!state.settleUnsubmitted(runId)) throw new Error("Expected locally settled owned review"); }
  } finally { db.close(); }
}
function snapshot(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    return ["thoughts", "thought_titles", "thought_sources", "thought_source_seals", "connections", "connection_sources", "responses", "response_thoughts", "response_seals", "rejected_thoughts", "rejected_connections", "thought_search_fts", "response_search_fts"].map(table => [table, db.query(`SELECT * FROM ${table} ORDER BY rowid`).all()]);
  } finally { db.close(); }
}
async function markdown(daemon: RunningDaemon, path: string, token = user) {
  const response = await fetch(new URL(path, daemon.url), { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(1500) });
  return { status: response.status, contentType: response.headers.get("content-type"), text: await bounded(response.text(), "Markdown body") };
}

test("unconfigured Export still protects historical download and never partially admits", async () => fixture(async dir => {
  const path = join(dir, "unconfigured-export.sqlite"); seedExport(path);
  const daemon = await bounded(startDaemon({ dbPath: path, port: 0, credentials: { user, ai } }, () => {}), "start");
  try {
    const before = snapshot(path);
    const unavailable = await call(daemon, "/exports/agentic", "POST", { request: "my question" });
    expect(unavailable.status).toBe(503);
    expect(unavailable.data).toEqual({error:"Agentic Export requires a configured native OpenCode integration"});
    expect((await call(daemon, "/exports/agentic", "POST", { request: "forged" }, ai)).status).toBe(403);
    expect((await markdown(daemon, "/exports/agentic/missing")).status).toBe(404);
    expect((await markdown(daemon, "/exports/agentic/missing", ai)).status).toBe(403);
    const db = new Database(path, { readonly: true });
    try { expect(db.query("SELECT COUNT(*) AS n FROM runs WHERE kind='export'").get()).toEqual({ n: 0 }); } finally { db.close(); }
    expect(snapshot(path)).toEqual(before);
  } finally { await bounded(daemon.stop(), "stop"); }
}));

test.each([
  { effort: "quick", variant: "brief" }, { effort: "standard", variant: null }, { effort: "thorough", variant: "deep" },
] as const)("legacy guarded Export $effort uses the top-level model and its configured native variant", async ({ effort, variant }) => fixture(async dir => {
  const path = join(dir, "effort.sqlite"); seedExport(path);
  const client = new Client(), timer = controlled(client);
  const configured = exportConfig(dir);
  const daemon = await bounded(startDaemon({ dbPath: path, port: 0, credentials: { user, ai }, agent: configured }, () => {}, timer.deps), "start");
  try {
    const admitted = await call(daemon, "/exports/agentic", "POST", { request: `Question ${effort}`, effort });
    expect(admitted.status).toBe(201);
    const runId = string(object(object(admitted.data).run).id);
    await progress(daemon, timer, async () => { await call(daemon, `/runs/${runId}`); return client.models.length > 0; });
    expect(client.models[0]).toEqual({ ...configured.model, ...(variant === null ? {} : { variant }) });
    expect((await call(daemon, "/exports/agentic", "POST", { request: "bad effort", effort: "maximum" })).status).toBe(400);
    expect((await call(daemon, "/exports/agentic", "POST", { request: "bad authority", model: "forged" })).status).toBe(400);
    expect((await call(daemon, "/exports/agentic?scope=history", "POST", { request: "bad query" })).status).toBe(400);
  } finally { await bounded(daemon.stop(), "stop"); }
}));

test("bound Export route survives restart; missing protection RPC never sends the prompt", async () => fixture(async dir => {
  const path = join(dir, "bound-export.sqlite"); seedExport(path);
  const client = new Client(); // Deliberately no native protection RPC.
  let timer = controlled(client);
  const first = exportConfig(dir), second = {...exportConfig(join(dir,"changed")),
    model:{providerID:"new-top-level",id:"changed"},
    effort:{quick:"changed-quick",standard:"changed-standard",thorough:"changed-thorough"},
    exportTools:{...first.exportTools,directory:join(dir,"new-guarded"),model:{providerID:"new-export",id:"changed"}}};
  let daemon: RunningDaemon | undefined;
  try {
    daemon = await bounded(startDaemon({ dbPath: path, port: 0, credentials: { user, ai }, agent: first }, () => {}, timer.deps), "start");
    const admitted = await call(daemon, "/exports/agentic", "POST", { request: "Restart this export", effort: "thorough" });
    expect(admitted.status).toBe(201);
    const runId = string(object(object(admitted.data).run).id);
    await progress(daemon, timer, async () => { if (!daemon) throw new Error("Missing daemon"); await call(daemon, `/runs/${runId}`); return client.models.length > 0; });
    expect(client.models).toEqual([{ ...first.model, variant: "deep" }]);
    const before = new Database(path, { readonly: true }); let binding: unknown;
    try { binding = before.query("SELECT * FROM agent_bindings WHERE run_id=?").get(runId); expect(binding).not.toBeNull(); } finally { before.close(); }
    await bounded(daemon.stop(), "first stop"); daemon = undefined;
    timer = controlled(client);
    daemon = await bounded(startDaemon({ dbPath: path, port: 0, credentials: { user, ai }, agent: second }, () => {}, timer.deps), "restart");
    await progress(daemon, timer, async () => { if (!daemon) throw new Error("Missing daemon"); return object((await call(daemon, `/runs/${runId}`)).data).status === "interrupted"; });
    const after = new Database(path, { readonly: true });
    try { expect(after.query("SELECT * FROM agent_bindings WHERE run_id=?").get(runId)).toEqual(binding); } finally { after.close(); }
    expect(client.models).toEqual([{ ...first.model, variant: "deep" }]);
    expect(client.prompts).toEqual([]);
    expect((await markdown(daemon, `/exports/agentic/${runId}`)).status).toBe(409);
  } finally { if (daemon) await bounded(daemon.stop(), "stop"); }
}));

for (const kind of ["weave", "evolve"] as const) test(`persisted legacy deny ${kind} is retained without upgrading or resubmitting`, async () => fixture(async dir => {
  const path = join(dir, "legacy-deny.sqlite");
  let db = new Database(path), worker: ConfiguredRunWorker | undefined;
  let sequence = 0;
  const sources = { id: () => `legacy-${++sequence}`, now: () => "2030-01-02T03:04:05.000Z" };
  const client = new Client();
  try {
    migrate(db);
    new SqliteStore(db).saveThought({ id: "legacy-root", text: "test-owned legacy context", title: null, author: "user", kind: "captured-original", createdAt: sources.now(), origin: "fixture", parentId: null, sourceIds: [] });
    const runs = new SqliteRunRepository(db, sources);
    const run = kind === "weave" ? new SqliteRunOperations(db, sources).admitWeave("user", { subjectId: "legacy-root", triggerId: "legacy-trigger" })
      : new RunService({ repository: runs, dispatcher: { submit: async () => {}, observe: async () => "running" }, ...sources }).admit("user", "evolve", { parentId: "legacy-root", text: "legacy contribution" }).run;
    const claim = runs.claim(run.id), bindings = new SqliteAgentBindings(db);
    const legacy: AgentBinding = { sessionId: run.sessionId, serviceUrl: "http://127.0.0.1:44991", location: { directory: agent.directory },
      model: { ...agent.model, variant: "legacy-variant" }, permissions: [{ action: "read", resource: "/legacy/*", effect: "deny" }, { action: "*", resource: "*", effect: "deny" }], protocolVersion: 1 };
    // Frozen test-owned predecessor bytes: never regenerate historical inputs using today's renderer.
    const input = JSON.stringify({ version: 1, kind: "job", instructions: ["LEGACY: no native tools; use application capabilities only"],
      context: { job: { kind, ...(kind === "evolve" ? { contributionId: run.inputThoughtId } : { subjectId: "legacy-root" }) } } });
    const protocol = new SqliteRunProtocolRepository(db);
    protocol.prepare(claim, { promptId: run.promptId, input });
    bindings.bind(run.id,legacy,claim);
    protocol.setStepState(claim,run.promptId,"submitting");
    protocol.setStepState(claim,run.promptId,"uncertain");
    client.sessions.set(legacy.sessionId,{id:legacy.sessionId,location:legacy.location,model:legacy.model,permissions:legacy.permissions,metadata:{owner:"thoughtloom",runId:run.id,protocolVersion:"1"}});
    client.messages.set(legacy.sessionId,[{id:run.promptId,type:"user",text:input,time:{created:10}}]);
    expect(runs.get(run.id)?.status).toBe("uncertain");
    const saved = db.query("SELECT * FROM agent_bindings WHERE run_id=?").get(run.id);
    expect(saved).not.toBeNull();
    db.close(); db = new Database(path); migrate(db);
    worker = new ConfiguredRunWorker({ db, ...sources, config: { ...agent, directory: "/tmp/opencode/new-config-directory", model: { providerID: "new-provider", id: "new-model" } },
      resolve: async () => ({ url: legacy.serviceUrl }), client: () => client });
    const reopened = new SqliteRunRepository(db, sources);
    for (let i = 0; i < 12; i++) await worker.tick(run.id);
    expect(reopened.get(run.id)?.status).toBe("uncertain");
    expect(reopened.reply(run.id)).toBeNull();
    const subjectId = kind === "weave" ? "legacy-root" : run.inputThoughtId;
    if (!subjectId) throw new Error("Expected legacy subject");
    expect(new SqliteStore(db).getThought(subjectId)?.title).toBeNull();
    expect(db.query("SELECT * FROM agent_bindings WHERE run_id=?").get(run.id)).toEqual(saved);
    expect(new SqliteAgentBindings(db).get(run.id)).toEqual(legacy);
    expect(new SqliteRunProtocolRepository(db).steps(run.id).map(step => ({ promptId: step.promptId, input: step.input }))).toEqual([{ promptId: run.promptId, input }]);
    expect(client.prompts).toEqual([]);
    expect(client.models).toEqual([]);
    expect(client.sessions.get(legacy.sessionId)?.permissions).toEqual(legacy.permissions);
  } finally { if (worker) { worker.pause(); await worker.drain(); } db.close(); }
}));

test("configured but unreachable export remains durable without a fabricated report", async () => fixture(async dir => {
  const path = join(dir, "unreachable-export.sqlite"); seedExport(path);
  const client = new Client(); client.unavailable = true; const timer = controlled(client);
  const daemon = await bounded(startDaemon({ dbPath: path, port: 0, credentials: { user, ai }, agent:exportConfig(dir) }, () => {}, timer.deps), "start");
  try {
    const before = snapshot(path);
    const admitted = await call(daemon, "/exports/agentic", "POST", { request: "Retain while unavailable" });
    expect(admitted.status).toBe(201);
    const runId = string(object(object(admitted.data).run).id);
    for (let i = 0; i < 8; i++) { timer.pulse(); await call(daemon, `/runs/${runId}`); }
    const status = object((await call(daemon, `/runs/${runId}`)).data);
    expect(["queued", "submitting", "running", "uncertain"]).toContain(string(status.status));
    expect((await markdown(daemon, `/exports/agentic/${runId}`)).status).toBe(409);
    expect(client.prompts).toEqual([]);
    expect(snapshot(path)).toEqual(before);
  } finally { await bounded(daemon.stop(), "stop"); }
}));

test.each(["pinned","discovery-only"] as const)("%s managed attachment fences retained paired bindings before client construction", async mode => fixture(async dir => {
  const db = new Database(join(dir,"pinned-managed.sqlite"));
  let worker: ConfiguredRunWorker | undefined;
  try {
    migrate(db);
    const subjectId = "pinned-subject";
    new SqliteStore(db).saveThought({id:subjectId,text:"test-owned context",title:"Pinned",author:"user",kind:"captured-original",
      createdAt:"2031",origin:"fixture",parentId:null,sourceIds:[]});
    let sequence = 0;
    const sources = {id:() => `pinned-${++sequence}`,now:() => "2031",sessionId:() => "ses_01234567-89ab-4cde-8f01-23456789abcd"};
    const run = new SqliteRunOperations(db,sources).admitWeave("user",{subjectId,triggerId:"pinned-trigger"});
    const bindings = new SqliteAgentBindings(db);
    const url = "http://127.0.0.1:44991", otherUrl = "http://127.0.0.1:44992";
    const authorization = `Basic ${btoa("fixture-user:fixture-password")}`;
    const headers = {authorization};
    const paired = (endpoint: string, installationId?: string): AgentConfig => validateAgentConfig({
      ...agent, service: mode === "pinned" ? {url:endpoint,discover:true} : {discover:true},
      ...(installationId === undefined ? {} : {nativeTools:{installationId}}),
    });
    const client = new Client(), attachments: ResolvedAgentService[] = [];
    const create = (config: AgentConfig, resolve: (config: AgentConfig) => Promise<ResolvedAgentService>) =>
      new ConfiguredRunWorker({db,...sources,config,resolve,client(service) { attachments.push(service); return client; }});
    const owned = paired(url,mode === "pinned" ? "fixture-installation" : undefined);
    const pairing = owned.nativeTools;
    if (!pairing) throw new Error("Fixture configuration did not enable managed tools");
    const {installationId} = pairing;
    const discoveredUrl = mode === "pinned" ? `${url}/` : url;
    let rejectedSnapshot: ResolvedAgentService | undefined;
    worker = create(owned,config => {
      if (rejectedSnapshot) return Promise.resolve(rejectedSnapshot);
      return resolveAgentService(config,{async discover() { return {url:discoveredUrl,headers}; }});
    });
    if (mode === "pinned") {
      for (const snapshot of [{url:otherUrl,headers},{url,token:secret}]) {
        rejectedSnapshot = snapshot;
        await worker.tick(run.id);
        expect(bindings.get(run.id)).toBeNull();
        expect(attachments).toEqual([]);
      }
    }

    rejectedSnapshot = undefined;
    await worker.tick(run.id);
    const saved = bindings.get(run.id);
    expect(saved?.serviceUrl).toBe(url);
    expect(bindings.installation(run.id)).toBe(installationId);
    expect(JSON.stringify(saved)).not.toContain(authorization);
    await worker.tick(run.id);
    expect(attachments).toEqual([{url,headers}]);
    expect(client.sessions.get(run.sessionId)?.metadata.transport).toBe("session-tools-v1");
    expect(client.prompts).toEqual([]);

    // An already bound host session can predate explicit model selection. Missing model
    // readback is not grounds to rewrite the reservation or recreate the session.
    const original = client.sessions.get(run.sessionId);
    if (!original) throw new Error("Missing owned fixture session");
    const { model: _model, ...withoutModel } = original;
    client.sessions.set(run.sessionId,withoutModel);
    for (const [nextUrl,nextInstallation] of [
      [otherUrl,mode === "pinned" ? installationId : undefined], [url,"different-installation"],
    ] as const) {
      await worker.drain();
      worker = create(paired(nextUrl,nextInstallation),config =>
        resolveAgentService(config,{async discover() { return {url:nextUrl,headers}; }}));
      await worker.tick(run.id);
      expect(attachments).toEqual([{url,headers}]);
      expect(bindings.get(run.id)).toEqual(saved);
      expect(bindings.installation(run.id)).toBe(installationId);
      expect(client.prompts).toEqual([]);
    }

    await worker.drain();
    worker = create({...paired(url,mode === "pinned" ? installationId : undefined),
      model:{providerID:"changed-provider",id:"changed-model"},effort:{quick:null,standard:"changed-standard",thorough:null}},config =>
      resolveAgentService(config,{async discover() { return {url,headers}; }}));
    await worker.tick(run.id);
    expect(attachments).toEqual([{url,headers},{url,headers}]);
    expect(bindings.get(run.id)).toEqual(saved);
    expect(bindings.installation(run.id)).toBe(installationId);
    expect(client.sessions.size).toBe(1);
    const variant = owned.effort.standard;
    expect(client.models).toEqual([{...owned.model,...(variant === null ? {} : {variant})}]);
    expect(client.sessions.get(run.sessionId)).toEqual(withoutModel);
    expect(client.prompts).toEqual([]);
  } finally { try { await worker?.drain(); } finally { db.close(); } }
}));

test("a failed pre-dispatch history read retries the same persisted prompt without becoming uncertain", async () => fixture(async dir => {
  class PreflightClient extends WorkflowClient {
    historyCalls = 0;
    failures = 0;
    override async history(input: Parameters<PublicClient["history"]>[0]) {
      this.historyCalls++;
      if (this.failures === 0) { this.failures++; throw new AgentUncertainError("test-owned preflight transport failure"); }
      return super.history(input);
    }
  }
  const db = new Database(join(dir, "preflight.sqlite"));
  try {
    migrate(db);
    new SqliteStore(db).saveThought({ id: "preflight-subject", text: "test-owned context", title: "Preflight", author: "user", kind: "captured-original", createdAt: "2031", origin: "fixture", parentId: null, sourceIds: [] });
    let sequence = 0;
    const sources = { id: () => `preflight-${++sequence}`, now: () => "2031" };
    const operations = new SqliteRunOperations(db, sources);
    const runs = new SqliteRunRepository(db, sources);
    const steps = new SqliteRunProtocolRepository(db);
    const run = operations.admitWeave("user", { subjectId: "preflight-subject", triggerId: "preflight-trigger" });
    const client = new PreflightClient();
    const worker = new ConfiguredRunWorker({ db, config: guardedAgent, ...sources,
      resolve: async () => ({ url: "http://127.0.0.1:44991", token: secret }), client: () => client });
    client.connect(worker);
    try {
      for (let i = 0; i < 8 && client.failures === 0; i++) await worker.tick(run.id);
      expect(client.failures).toBe(1);
      expect(client.prompts).toEqual([]);
      const afterFailure = runs.get(run.id);
      expect(afterFailure?.status).toBe("queued");
      if (!afterFailure) throw new Error("Expected retained run");
      const prepared = steps.steps(run.id)[0];
      if (!prepared || prepared.input === null) throw new Error("Expected persisted initial prompt input");
      expect(prepared.state).toBe("prepared");
      const input = prepared.input;
      const promptId = prepared.promptId;
      const sessionId = afterFailure.sessionId;
      expect(sessionId).toEqual(expect.any(String));
      for (let i = 0; i < 20 && client.prompts.length === 0; i++) await worker.tick(run.id);
      expect(client.prompts).toEqual([{ sessionID: sessionId, id: promptId, text: input }]);
      expect(runs.get(run.id)?.generation).toBe(afterFailure.generation);
      expect(runs.get(run.id)?.status).toBe("running");
      for (let i = 0; i < 20 && runs.get(run.id)?.status !== "completed"; i++) await worker.tick(run.id);
      expect(runs.get(run.id)?.status).toBe("completed");
      expect(client.historyCalls).toBeGreaterThanOrEqual(2);
      expect(client.prompts).toEqual([{ sessionID: sessionId, id: promptId, text: input }]);
      expect(steps.steps(run.id)).toHaveLength(1);
      expect(steps.steps(run.id)[0]).toMatchObject({ promptId, input });
      expect(runs.get(run.id)?.sessionId).toBe(sessionId);
      const finished = runs.get(run.id);
      if (!finished) throw new Error("Expected completed run");
      expect(finished.generation).toBeGreaterThan(afterFailure.generation);
      expect(runs.reply(run.id)).toMatchObject({ text: "no further findings", state: "complete", thoughtIds: ["preflight-subject"] });
    } finally { worker.pause(); await worker.drain(); }
  } finally { db.close(); }
}));

test("lost guarded admission acknowledgement reconciles after worker replacement without a second dispatch", async () => fixture(async dir => {
  const db = new Database(join(dir,"lost-ack.sqlite"));
  let worker: ConfiguredRunWorker | undefined;
  try {
    migrate(db);
    new SqliteStore(db).saveThought({id:"lost-subject",text:"owned context",title:"Owned",author:"user",kind:"captured-original",createdAt:"2031",origin:"fixture",parentId:null,sourceIds:[]});
    let sequence = 0;
    const sources = {id:() => `lost-${++sequence}`,now:() => "2031"};
    const run = new SqliteRunOperations(db,sources).admitWeave("user",{subjectId:"lost-subject",triggerId:"lost-ack"});
    const runs = new SqliteRunRepository(db,sources), steps = new SqliteRunProtocolRepository(db);
    const client = new WorkflowClient(async ({call}) => { await call("thoughtloom_complete_weave",{reply:"confirmed once"}); });
    client.dropNextAck = true;
    const create = () => {
      const next = new ConfiguredRunWorker({db,config:guardedAgent,...sources,
        resolve:async () => ({url:"http://127.0.0.1:44991",token:secret}),client:() => client});
      client.connect(next);
      return next;
    };
    worker = create();
    for (let i=0;i<30 && client.prompts.length === 0;i++) await worker.tick(run.id);
    expect(client.prompts).toHaveLength(1);
    expect(runs.get(run.id)?.status).toBe("uncertain");
    const prompt = client.prompts[0], before = steps.steps(run.id);
    expect(before[0]).toMatchObject({promptId:prompt?.id,input:prompt?.text});
    worker.pause(); await worker.drain(); worker = create();
    for (let i=0;i<30 && runs.get(run.id)?.status !== "completed";i++) await worker.tick(run.id);
    expect(runs.get(run.id)?.status).toBe("completed");
    expect(runs.reply(run.id)).toMatchObject({text:"confirmed once",state:"complete"});
    expect(client.prompts).toEqual([prompt]);
    expect(steps.steps(run.id)).toHaveLength(1);
    expect(steps.steps(run.id)[0]).toMatchObject({promptId:prompt?.id,input:prompt?.text});
    expect(client.models).toEqual([{...agent.model,variant:"s"}]);
  } finally { if (worker) { worker.pause(); await worker.drain(); } db.close(); }
}));

test("unconfigured Evolve is unavailable before contribution admission and user routes are role-restricted", async () => fixture(async dir => {
  const path = join(dir, "owned.sqlite");
  const daemon = await bounded(startDaemon({ dbPath: path, port: 0, credentials: { user, ai } }, () => {}), "start");
  try {
    const captured = await call(daemon, "/thoughts", "POST", { text: "retained offline" });
    expect(captured.status).toBe(201);
    const root = string(object(captured.data).id);
    const evolve = await call(daemon, `/thoughts/${root}/evolve`, "POST", { text: "not admitted" });
    expect(evolve.status).toBe(503);
    expect(JSON.stringify(evolve.data)).toMatch(/unavailable|not configured/i);
    const thoughts = await call(daemon, "/thoughts");
    expect(thoughts.status).toBe(200);
    expect(Array.isArray(thoughts.data) ? thoughts.data.length : -1).toBe(1);
    expect((await call(daemon, `/thoughts/${root}/evolve`, "POST", { text: "forged" }, ai)).status).toBe(403);
    expect((await call(daemon, "/runs/unknown", "GET", undefined, ai)).status).toBe(403);
    expect((await call(daemon, "/runs/unknown/stop", "POST", {}, ai)).status).toBe(403);
  } finally { await bounded(daemon.stop(), "stop"); }
}));

test("configured runtime drives scoped weave and Evolve, exposes honest user status and stops locally", async () => fixture(async dir => {
  const path = join(dir, "owned.sqlite");
  const client = new WorkflowClient(); const timer = controlled(client); const events: DaemonEvent[] = [];
  const daemon = await bounded(startDaemon({ dbPath: path, port: 0, credentials: { user, ai }, agent:guardedAgent }, event => events.push(event), timer.deps), "start");
  client.connectDaemon(daemon.url);
  try {
    expect(timer.services).toEqual([]); // Attaching remains lazy until work is polled.
    const captured = await call(daemon, "/thoughts", "POST", { text: "owned original" });
    expect(captured.status).toBe(201);
    const root = string(object(captured.data).id);
    await progress(daemon, timer, async () => object((await call(daemon, `/thoughts/${root}`)).data).title === "Fixture generated title");
    expect(timer.services).toEqual([{ url: agent.service && "url" in agent.service ? agent.service.url : "", token: secret }]);
    expect(client.models[0]).toEqual({ providerID: "fixture", id: "model", variant: "s" });
    const admitted = await call(daemon, `/thoughts/${root}/evolve`, "POST", { text: "owned question" });
    expect(admitted.status).toBe(201);
    const admission = object(admitted.data); const contribution = object(admission.contribution); const run = object(admission.run);
    const runId = string(run.id); const contributionId = string(contribution.id);
    expect(contribution).toMatchObject({ text: "owned question", author: "user", parentId: root });
    await progress(daemon, timer, async () => object((await call(daemon, `/runs/${runId}`)).data).status === "completed");
    const status = await call(daemon, `/runs/${runId}`);
    expect(status.status).toBe(200);
    const view = object(status.data);
    // Bun's asymmetric matchers can mutate the received object; retain real IDs for HTTP reads.
    expect(structuredClone(view)).toMatchObject({ id: runId, kind: "evolve", status: "completed", confirmedThoughtIds: [expect.any(String)], responseId: expect.any(String) });
    const response = await call(daemon, `/responses/${string(view.responseId)}`);
    expect(response.data).toMatchObject({ text: "fixture human reply", role: "addendum", state: "complete", thoughtIds: view.confirmedThoughtIds });
    const ids = view.confirmedThoughtIds;
    if (!Array.isArray(ids) || typeof ids[0] !== "string") throw new Error("Expected issued development");
    expect((await call(daemon, `/thoughts/${ids[0]}`)).data).toMatchObject({ parentId: contributionId, author: "ai", text: "fixture development" });
    const evolveSession = [...client.sessions.values()].find(session => session.metadata.runId === runId);
    expect(evolveSession?.permissions[0]).toEqual({ action: "*", resource: "*", effect: "allow" });
    expect(evolveSession?.permissions.some(rule => rule.action === "thoughtloom_complete_evolve" && rule.effect === "allow")).toBe(true);
    expect((await call(daemon, `/runs/${runId}?scope=history`)).status).toBe(400);
    expect((await call(daemon, `/thoughts/${root}/evolve`, "POST", { text: "bad", id: "model-owned" })).status).toBe(400);
    const pending = await call(daemon, `/thoughts/${root}/evolve`, "POST", { text: "stop me" });
    const pendingId = string(object(object(pending.data).run).id);
    expect(pending.status).toBe(201);
    const stopped = await call(daemon, `/runs/${pendingId}/stop`, "POST", {});
    expect(stopped.status).toBe(200);
    expect(object(stopped.data).status).toBe("interrupted");
    expect(object((await call(daemon, `/runs/${pendingId}`)).data).status).toBe("interrupted");
    for (const payload of [JSON.stringify(events), JSON.stringify(status.data), JSON.stringify(admitted.data)]) {
      expect(payload).not.toContain(secret); expect(payload).not.toContain(user); expect(payload).not.toContain(ai); expect(payload).not.toContain("requestCapability");
    }
  } finally { await bounded(daemon.stop(), "stop"); }
  expect(timer.cancels()).toBe(1);
  expect(client.interrupts).toEqual([]); // Daemon shutdown is not user Stop on unrelated work.
  const db = new Database(path, { readonly: true });
  try { expect(JSON.stringify(db.query("SELECT * FROM agent_bindings").all())).not.toContain(secret); } finally { db.close(); }
}));

test("a captured URL exposes the completed controlled Weaver outcome as a Full reply", async () => fixture(async dir => {
  const path = join(dir, "weave-outcome.sqlite");
  const client = new WorkflowClient();
  const timer = controlled(client);
  const daemon = await bounded(startDaemon({ dbPath: path, port: 0, credentials: { user, ai }, agent:guardedAgent }, () => {}, timer.deps), "start");
  client.connectDaemon(daemon.url);
  try {
    const captured = await call(daemon, "/thoughts", "POST", { text: "https://example.test/unavailable", title: "Unavailable link" });
    expect(captured.status).toBe(201);
    const root = string(object(captured.data).id);
    const db = new Database(path, { readonly: true });
    let runId: string;
    try { runId = string(object(db.query("SELECT id FROM runs WHERE kind='weave' AND weave_subject_id=?").get(root)).id); }
    finally { db.close(); }
    await progress(daemon, timer, async () => object((await call(daemon, `/runs/${runId}`)).data).status === "completed");
    const replies = await call(daemon, `/thoughts/${root}/responses`);
    expect(replies.status).toBe(200);
    if (!Array.isArray(replies.data)) throw new Error("Expected response list");
    expect(replies.data).toHaveLength(1);
    const reply = object(replies.data[0]);
    expect(reply).toMatchObject({ text: "no further findings", state: "complete", thoughtIds: [root] });
    expect((await call(daemon, `/responses/${string(reply.id)}`)).data).toEqual(reply);
  } finally { await bounded(daemon.stop(), "stop"); }
}));

test("configured but unreachable native service leaves admitted work honest and durable", async () => fixture(async dir => {
  const client = new WorkflowClient(); client.unavailable = true; const timer = controlled(client);
  const daemon = await bounded(startDaemon({ dbPath: join(dir, "owned.sqlite"), port: 0, credentials: { user, ai }, agent:guardedAgent }, () => {}, timer.deps), "start");
  client.connectDaemon(daemon.url);
  try {
    const root = string(object((await call(daemon, "/thoughts", "POST", { text: "offline capture" })).data).id);
    const admission = await call(daemon, `/thoughts/${root}/evolve`, "POST", { text: "retained question" });
    expect(admission.status).toBe(201);
    const runId = string(object(object(admission.data).run).id);
    for (let i = 0; i < 8; i++) { timer.pulse(); await call(daemon, "/thoughts"); }
    const view = object((await call(daemon, `/runs/${runId}`)).data);
    expect(["queued", "submitting", "running", "uncertain"]).toContain(string(view.status));
    expect(view.responseId).toBeNull();
    expect(view.confirmedThoughtIds).toEqual([]);
    expect(client.prompts).toHaveLength(0);
    expect(JSON.stringify(view)).not.toContain(secret);
  } finally { await bounded(daemon.stop(), "stop"); }
}));
