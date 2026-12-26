import { describe, expect, spyOn, test } from "bun:test";
import { parseAgentConfig } from "../src/daemon/agent-config";
import { ConfigError, parseConfig, validateConfig } from "../src/daemon/config";
import { AgentUnavailableError, requireAgentConfig, resolveAgentService } from "../src/agent/opencode-adapter";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { startDaemon } from "../src/daemon/runtime";

const base = { THOUGHTLOOM_USER_TOKEN: "user-0123456789-0123456789-abcdef", THOUGHTLOOM_AI_TOKEN: "agent-0123456789-0123456789-abcdef", THOUGHTLOOM_DB_PATH: "/owned/test.sqlite" };
const configured = {
  service: { url: "http://127.0.0.1:44999", token: "fixture-service-token" },
  directory: "/owned/workspace", model: { providerID: "fixture-provider", id: "fixture-model" },
  effort: { quick: "fixture-quick", standard: null, thorough: "fixture-thorough" },
};
const nativeTools = { installationId: "fixture-managed-installation" };
const pinnedService = { url: configured.service.url, discover: true } as const;
const discoveryOnly = { ...configured, service: { discover: true } } as const;
const authorization = `Basic ${btoa("fixture-user:fixture-password")}`;

function daemonConfig(agent: object) {
  return {
    port: 0, dbPath: base.THOUGHTLOOM_DB_PATH,
    credentials: { user: base.THOUGHTLOOM_USER_TOKEN, ai: base.THOUGHTLOOM_AI_TOKEN }, agent,
  };
}

function agentEnv(agent: object) {
  return { ...base, THOUGHTLOOM_AGENT_CONFIG: JSON.stringify(agent) };
}

describe("optional agent configuration", () => {
  test("absence keeps the daemon configured without choosing an arbitrary model", () => {
    expect(parseAgentConfig(base)).toBeNull();
    expect(parseConfig(base).agent ?? null).toBeNull();
    expect(() => requireAgentConfig(null)).toThrow(AgentUnavailableError);
  });
  test("explicit service, model and effort variants are parsed without leaking values", () => {
    const env = { ...base, THOUGHTLOOM_AGENT_CONFIG: JSON.stringify(configured) };
    expect(parseAgentConfig(env)).toEqual(configured);
    expect(parseConfig(env).agent).toEqual(configured);
    expect(validateConfig(daemonConfig(configured)).agent).toEqual(configured);
  });
  test("discovery alone enables managed tools with a stable internal installation identity", () => {
    const env = agentEnv(discoveryOnly);
    const parsed = parseAgentConfig(env);
    const pairing = parsed?.nativeTools || undefined;
    expect(pairing?.installationId).toEqual(expect.any(String));
    expect(pairing?.installationId).not.toBe("");
    expect(pairing?.standaloneReads).not.toBe(true);
    expect(pairing?.standaloneToken).toBeUndefined();
    expect(parsed).toEqual({ ...discoveryOnly, nativeTools: pairing });
    expect(parseConfig(env).agent).toEqual(parsed);
    expect(validateConfig(daemonConfig(discoveryOnly)).agent).toEqual(parsed);
    // A fresh startup using the same operator input must retain the identity, as must revalidation.
    expect(parseConfig(agentEnv(discoveryOnly)).agent).toEqual(parsed);
    expect(validateConfig({ ...daemonConfig(discoveryOnly), agent: parsed }).agent).toEqual(parsed);
    expect(parseConfig(agentEnv({ ...discoveryOnly, nativeTools: {} })).agent).toEqual(parsed);
    expect(validateConfig(daemonConfig({ ...discoveryOnly, nativeTools: {} })).agent).toEqual(parsed);
  });
  test("an optional discovery pin does not require a nativeTools override", () => {
    const input = { ...configured, service: pinnedService };
    const parsed = parseConfig(agentEnv(input)).agent;
    const pairing = parsed?.nativeTools || undefined;
    expect(pairing?.installationId).toEqual(expect.any(String));
    expect(parsed?.service).toEqual(pinnedService);
    expect(validateConfig(daemonConfig(input)).agent).toEqual(parsed);
  });
  test("explicit opt-out survives environment parsing and repeated startup validation", () => {
    const agent = { ...discoveryOnly, nativeTools: false as const };
    const parsed = parseConfig(agentEnv(agent));
    expect(parsed.agent).toEqual(agent);
    expect(validateConfig(parsed).agent).toEqual(agent);
    const validated = validateConfig(daemonConfig(agent));
    expect(validated.agent).toEqual(agent);
    expect(validateConfig(validated).agent).toEqual(agent);
  });
  test("unpinned discovery honors an explicit installation identity and standalone opt-in", () => {
    const agent = {
      ...discoveryOnly,
      nativeTools: { ...nativeTools, standaloneReads: true, standaloneToken: "fixture-standalone-read-token" },
    };
    expect(parseConfig(agentEnv(agent)).agent).toEqual(agent);
    expect(validateConfig(daemonConfig(agent)).agent).toEqual(agent);
  });
  test("both daemon validation paths accept a pinned managed service for native pairing", () => {
    const agent = { ...configured, service: pinnedService, nativeTools };
    const env = { ...base, THOUGHTLOOM_AGENT_CONFIG: JSON.stringify(agent) };
    const direct = { port: 0, dbPath: base.THOUGHTLOOM_DB_PATH,
      credentials: { user: base.THOUGHTLOOM_USER_TOKEN, ai: base.THOUGHTLOOM_AI_TOKEN }, agent };
    expect(parseConfig(env).agent).toEqual(agent);
    expect(validateConfig(direct).agent).toEqual(agent);
  });
  test.each([
    { ...pinnedService, token: configured.service.token },
    { ...pinnedService, password: "fixture-password" },
    { ...pinnedService, discover: false },
    { ...pinnedService, url: null },
    { ...pinnedService, url: "http://fixture-user:fixture-password@127.0.0.1:44999" },
  ])("paired config rejects combined credentials or an invalid discovery pin", service => {
    const parse = () => parseAgentConfig({ THOUGHTLOOM_AGENT_CONFIG: JSON.stringify({ ...configured, service, nativeTools }) });
    expect(parse).toThrow(new ConfigError("THOUGHTLOOM_AGENT_CONFIG must contain a valid explicit agent configuration"));
  });
  test("export tools opt in with a dedicated callback token and leave legacy configuration unchanged", () => {
    const callbackToken = "fixture-export-callback-secret";
    const info = spyOn(console, "info").mockImplementation(() => {});
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const legacy = parseAgentConfig({ THOUGHTLOOM_AGENT_CONFIG: JSON.stringify(configured) });
      expect(legacy).toEqual(configured);
      expect(Object.hasOwn(legacy ?? {}, "exportTools")).toBe(false);
      const optedIn = { ...configured, exportTools: { callbackToken } };
      const env = { ...base, THOUGHTLOOM_AGENT_CONFIG: JSON.stringify(optedIn) };
      expect(parseAgentConfig(env)).toEqual(optedIn);
      expect(parseConfig(env).agent).toEqual(optedIn);
      expect(JSON.stringify([info.mock.calls, warn.mock.calls, error.mock.calls])).not.toContain(callbackToken);
    } finally {
      info.mockRestore(); warn.mockRestore(); error.mockRestore();
    }
  });
  test("daemon config accepts a dedicated export callback credential through both validation paths", () => {
    for (const baseAgent of [configured, discoveryOnly]) {
      const agent = { ...baseAgent, exportTools: { callbackToken: "fixture-dedicated-callback" } };
      expect(parseConfig(agentEnv(agent)).agent).toEqual(agent);
      expect(validateConfig(daemonConfig(agent)).agent).toEqual(agent);
    }
  });
  test("validates legacy guarded settings and normalizes the guarded directory", () => {
    const callbackToken = "fixture-export-callback-secret";
    const model = {providerID:"fixture-guarded-provider",id:"fixture-export-model"};
    const exportTools = {callbackToken,directory:"/owned/isolated/../guarded",model};
    const env = (value: object) => ({...base,THOUGHTLOOM_AGENT_CONFIG:JSON.stringify({...configured,exportTools:value})});
    expect(parseConfig(env(exportTools)).agent).toEqual({...configured,exportTools:{...exportTools,directory:"/owned/guarded"}});
    for (const routing of [{callbackToken,model},{callbackToken,directory:"/owned/guarded"},
      {...exportTools,directory:"/owned/path/../workspace/"},{...exportTools,directory:"relative"},
      {...exportTools,model:{...model,token:"unallowed"}}]) {
      expect(() => parseConfig(env(routing))).toThrow(ConfigError);
    }
  });
  test.each(["fixture-legacy-model", "fixture-selected-model"])("legacy guarded settings may retain %s from the same provider as the top-level model", legacyId => {
    const model = {providerID:"fixture-provider",id:"fixture-selected-model"};
    const agent = {...configured,model,exportTools:{callbackToken:"fixture-export-callback-secret",
      directory:"/owned/guarded",model:{providerID:model.providerID,id:legacyId}}};
    const parsed = parseConfig(agentEnv(agent));
    expect(parsed.agent).toEqual(agent);
    expect(validateConfig(parsed).agent).toEqual(agent);
    expect(validateConfig(daemonConfig(agent)).agent).toEqual(agent);
  });
  test("real daemon transport requires the legacy guarded routing settings, not just a callback token", async () => {
    const config = parseConfig({...base,THOUGHTLOOM_AGENT_CONFIG:JSON.stringify({
      ...configured,exportTools:{callbackToken:"fixture-export-callback-secret"},
    })});
    await expect(startDaemon(config,() => {})).rejects.toThrow("Native Export requires isolated exportTools.directory and exportTools.model");
  });
  test.each([
    ["environment", "user", base.THOUGHTLOOM_USER_TOKEN],
    ["environment", "ai", base.THOUGHTLOOM_AI_TOKEN],
    ["direct", "user", base.THOUGHTLOOM_USER_TOKEN],
    ["direct", "ai", base.THOUGHTLOOM_AI_TOKEN],
  ])("daemon config rejects %s export callback credential matching the %s credential", (path, _actor, callbackToken) => {
    const agent = { ...configured, exportTools: { callbackToken } };
    const env = { ...base, THOUGHTLOOM_AGENT_CONFIG: JSON.stringify(agent) };
    const direct = { port: 0, dbPath: base.THOUGHTLOOM_DB_PATH,
      credentials: { user: base.THOUGHTLOOM_USER_TOKEN, ai: base.THOUGHTLOOM_AI_TOKEN }, agent };
    let failure: unknown;
    try { if (path === "environment") parseConfig(env); else validateConfig(direct); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(ConfigError);
    for (const secret of [base.THOUGHTLOOM_USER_TOKEN, base.THOUGHTLOOM_AI_TOKEN, configured.service.token]) {
      expect(String(failure)).not.toContain(secret);
    }
  });
  test.each([
    null, {}, { callbackToken: "" }, { callbackToken: "   " }, { callbackToken: 1 },
    { callbackToken: "fixture-export-callback-secret\ninjected" },
    { callbackToken: "fixture-export-callback-secret", unexpected: true },
  ])("malformed export tool configuration is rejected without exposing the callback token", exportTools => {
    const env = { ...base, THOUGHTLOOM_AGENT_CONFIG: JSON.stringify({ ...configured, exportTools }) };
    let failure: unknown;
    try { parseConfig(env); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(ConfigError);
    expect(String(failure)).not.toContain("fixture-export-callback-secret");
  });
  test.each([
    "{",
    JSON.stringify({ ...configured, model: { id: "fixture-model" } }),
    JSON.stringify({ ...configured, model: { providerID: "fixture-provider", id: "" } }),
    JSON.stringify({ ...configured, directory: "" }),
    JSON.stringify({ ...configured, service: { url: "http://user:fixture-secret@127.0.0.1:9" } }),
    JSON.stringify({ ...configured, service: { url: "file:///fixture-secret" } }),
    JSON.stringify({ ...configured, effort: { quick: null, standard: null } }),
    JSON.stringify({ ...configured, unexpected: "fixture-secret" }),
  ])("malformed configured agent data fails safely during startup parsing", value => {
    const env = { ...base, THOUGHTLOOM_AGENT_CONFIG: value };
    let failure: unknown;
    try { parseConfig(env); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(ConfigError);
    if (!(failure instanceof ConfigError)) throw new Error("Expected ConfigError");
    expect(failure.message).toMatch(/THOUGHTLOOM_AGENT_CONFIG/);
    for (const secret of [value, "fixture-secret", "fixture-service-token", base.THOUGHTLOOM_USER_TOKEN, base.THOUGHTLOOM_AI_TOKEN]) expect(failure.message).not.toContain(secret);
  });
  test("discovery only attaches to a returned service; absence is explicit", async () => {
    const discovered = { ...configured, service: { discover: true } } as const;
    let calls = 0;
    expect(await resolveAgentService(discovered, { async discover() { calls++; return { url: "http://127.0.0.1:44555" }; } })).toEqual({ url: "http://127.0.0.1:44555" });
    expect(calls).toBe(1);
    await expect(resolveAgentService(discovered, { async discover() { return null; } })).rejects.toThrow(AgentUnavailableError);
  });
  test("discovery preserves authoritative managed authentication headers without emitting secrets", async () => {
    const discovered = { ...configured, service: { discover: true } } as const;
    const result = await resolveAgentService(discovered, { async discover() { return { url: "http://127.0.0.1:44555", headers: { authorization } }; } });
    expect(result).toEqual({ url: "http://127.0.0.1:44555", headers: { authorization } });
    let failure: unknown;
    try { await resolveAgentService(discovered, { async discover() { throw new Error(`untrusted ${authorization} fixture-password`); } }); }
    catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(AgentUnavailableError);
    expect(String(failure)).not.toContain(authorization);
    expect(String(failure)).not.toContain("fixture-password");
  });
  test("explicit Bearer or unauthenticated attachment never enters discovery", async () => {
    const discovery = { async discover(): Promise<never> { throw new Error("Unexpected discovery"); } };
    expect(await resolveAgentService(configured, discovery)).toEqual(configured.service);
    const service = { url: configured.service.url };
    expect(await resolveAgentService({ ...configured, service }, discovery)).toEqual(service);
  });
  test("a normalized full URL match returns managed headers and the original configured pin", async () => {
    const service = { url: "http://LOCALHOST:80/fixture/../managed", discover: true } as const;
    const endpoint = { url: "http://localhost/managed", headers: { Authorization: authorization } };
    expect(await resolveAgentService({ ...configured, service, nativeTools }, { async discover() { return endpoint; } }))
      .toEqual({ url: service.url, headers: { authorization } });
  });
  test.each([
    "http://127.0.0.1:44998", "https://127.0.0.1:44999", "http://localhost:44999",
    `${pinnedService.url}/different-base`, "http://fixture-user:fixture-password@127.0.0.1:44999",
  ])("pinned discovery refuses an invalid or different endpoint before reading headers", async url => {
    let headersRead = 0;
    const discovery = { async discover() {
      return { url, get headers() { headersRead++; return { authorization }; } };
    } };
    await expect(resolveAgentService({ ...configured, service: pinnedService, nativeTools }, discovery))
      .rejects.toThrow(new AgentUnavailableError("Configured agent service is unavailable"));
    expect(headersRead).toBe(0);
  });
  test("pinned discovery does not fall back to the explicit URL when discovery is unavailable", async () => {
    const agent = { ...configured, service: pinnedService, nativeTools };
    const unavailable = new AgentUnavailableError("Configured agent service is unavailable");
    await expect(resolveAgentService(agent, { async discover() { return null; } })).rejects.toThrow(unavailable);
    await expect(resolveAgentService(agent, { async discover() { throw new Error(`untrusted ${authorization}`); } }))
      .rejects.toThrow(unavailable);
  });
  test("without agent configuration capture, read, search and simple export stay available", async () => {
    const dir = await mkdtemp(join("/tmp/opencode", "no-agent-config-"));
    try {
      const config = parseConfig({ ...base, THOUGHTLOOM_DB_PATH: join(dir, "db.sqlite"), THOUGHTLOOM_PORT: "0" });
      const daemon = await startDaemon(config, () => {});
      try {
        const headers = { authorization: `Bearer ${base.THOUGHTLOOM_USER_TOKEN}`, "content-type": "application/json" };
        const request = (path: string, init: RequestInit = {}) => fetch(new URL(path, daemon.url), { ...init, headers, signal: AbortSignal.timeout(2000) });
        const created = await request("/thoughts", { method: "POST", body: JSON.stringify({ text: "fixture capture word" }) });
        expect(created.status).toBe(201);
        const thought = await created.json();
        expect((await request(`/thoughts/${thought.id}`)).status).toBe(200);
        expect((await request("/search?q=fixture")).status).toBe(200);
        const exported = await request("/exports/simple", { method: "POST", body: JSON.stringify({ rootId: thought.id, count: 1, traversal: "breadth" }) });
        expect(exported.status).toBe(200);
        expect(exported.headers.get("content-type")).toMatch(/^text\/markdown/i);
        expect(await exported.text()).toContain("fixture capture word");
      } finally { await Promise.race([daemon.stop(), Bun.sleep(3000).then(() => { throw new Error("Daemon stop timed out"); })]); }
    } finally { await rm(dir, { recursive: true, force: true }); }
  }, 10000);
});
