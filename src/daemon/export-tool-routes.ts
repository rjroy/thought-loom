import { Hono } from "hono";
import { timingSafeEqual } from "node:crypto";
import { exportFields, exportIdentity, exportModelContext, exportReportMaxBytes, exportToolCall, exportToolResponseBody,
  exportToolResultMaxBytes } from "../domain/export-tools";
import { nonEmpty, record, ValidationError } from "../domain/validation";
import { nativeWorkflowToolName } from "../domain/native-workflow-tools";
import type { SqliteExportTools } from "../storage/export-tools";
import type { SqliteNativeWorkflowTools } from "../storage/native-workflow-tools";
import { ImportHttpError, readBytes, strictObject, utf8 } from "./import-body";
import type { SearchEnv } from "./search-http";

export const exportToolPrefix = "/internal/opencode/v1";
export const isExportCallbackPath = (path: string): boolean => path === exportToolPrefix || path.startsWith(`${exportToolPrefix}/`);
const sessionToolEndpoint = "session-tool-call";
const endpoints = new Set(["dispatch","model-context","tool-call",sessionToolEndpoint]);
export function exportCallbackPath(path: string): string {
  const endpoint = path.slice(exportToolPrefix.length + 1);
  return endpoints.has(endpoint) ? `${exportToolPrefix}/${endpoint}` : exportToolPrefix;
}

const sessionReadTool = "thoughtloom_read_thought";
export type ActiveSessionBinding = { readonly state: "active"; readonly readableIds?: readonly string[]; readonly actions: readonly string[] };
type ReadableSessionBinding = { readonly state: "unmanaged" } | ActiveSessionBinding;
export type SessionToolBinding = ReadableSessionBinding | { readonly state: "pending" | "closed" };
export interface SessionToolScope { readonly installation: string; readonly sessionId: string }

/** Internal port for the paired installation's current ownership and scoped domain operations. */
export interface SessionToolAccess {
  readonly standaloneToken?: string;
  /** Opaque installation identity, not the service URL. */
  readonly installation: string;
  readonly assertServing: () => void;
  readonly standaloneReadsEnabled: () => boolean;
  /** Only return unmanaged after an authoritative miss, including retained and pending ownership. */
  readonly lookup: (installation: string, sessionId: string) => SessionToolBinding;
  /** Apply current AI eligibility, including indirect rejection exclusions; never use raw/user reads. */
  readonly read?: (binding: ReadableSessionBinding, id: string, scope: SessionToolScope) =>
    { readonly id: string; readonly text: string } | null;
  /** Validate action arguments and enforce the live domain and transactional effect fences. */
  readonly invoke: (binding: ActiveSessionBinding, tool: string,
    args: Readonly<Record<string, unknown>>, scope: SessionToolScope) => { readonly content: string } | Promise<{ readonly content: string } | null> | null;
}

export interface ExportToolCallbacks {
  readonly token: string;
  readonly tools: SqliteExportTools;
  readonly workflows?: SqliteNativeWorkflowTools;
  readonly resolveMedia?: (runId: string, sourceId: string) => Promise<string>;
  readonly service: () => Promise<string>;
  readonly assertServing: () => void;
  readonly assertLive: (runId: string) => void;
}

const invalidBody = (): never => { throw new ValidationError("Invalid native Export callback"); };
async function callbackBytes(request: Request, limit: number): Promise<Uint8Array> {
  if (new URL(request.url).search || !/^application\/json(?:\s*;\s*charset\s*=\s*utf-8)?\s*$/i.test(request.headers.get("content-type") ?? "")) return invalidBody();
  return readBytes(request,limit);
}
function parseBody(bytes: Uint8Array, fields: readonly string[]): unknown {
  return strictObject(utf8(bytes,invalidBody),fields,invalidBody);
}
async function body(request: Request, fields: readonly string[], limit: number): Promise<unknown> {
  return parseBody(await callbackBytes(request,limit),fields);
}

const matchesBearer = (supplied: Buffer | null, expected: Buffer | null): boolean =>
  supplied !== null && expected !== null && supplied.length === expected.length && timingSafeEqual(supplied,expected);
const bearer = (token: string): Buffer => Buffer.from(`Bearer ${token}`);
const suppliedBearer = (header: string | undefined): Buffer | null => header === undefined ? null : Buffer.from(header);

async function sessionToolCall(request: Request) {
  const fields = ["sessionId","tool","arguments"];
  const input = exportFields(await body(request,fields,6 * exportReportMaxBytes + 512 * 1024),fields);
  const sessionId = exportIdentity(input.sessionId), tool = exportIdentity(input.tool);
  const args = record(input.arguments);
  if (tool === sessionReadTool) {
    const id = nonEmpty(exportFields(args,["id"]).id,"id");
    if (Buffer.byteLength(id) > 4096) return invalidBody();
    return { kind:"read",sessionId,tool,args,id } as const;
  }
  if (!nativeWorkflowToolName(tool)) return { kind:"unsupported" } as const;
  return { kind:"named",sessionId,tool,args } as const;
}

export function createSessionToolRoutes(sessionAccess: SessionToolAccess): Hono<SearchEnv> {
  const app = new Hono<SearchEnv>();
  const readToken = sessionAccess.standaloneToken;
  const standalone = readToken?.trim() ? bearer(readToken) : null;

  app.post(`/${sessionToolEndpoint}`,async c => {
    c.header("cache-control","private, no-store");
    // The listener is loopback-only. Reject browser origins and non-loopback
    // Host headers as additional defenses against cross-origin and rebinding calls.
    const host = c.req.header("host");
    const loopback = (url: URL) => ["127.0.0.1","[::1]","localhost"].includes(url.hostname);
    try {
      if (c.req.header("origin") !== undefined || !loopback(new URL(c.req.url)) ||
          (host !== undefined && (!loopback(new URL(`http://${host}`)) || /[/?#@\\]/.test(host)))) {
        return c.json({error:"Forbidden"},403);
      }
    } catch { return c.json({error:"Forbidden"},403); }
    const supplied = suppliedBearer(c.req.header("authorization"));
    const isManaged = supplied === null;
    const isStandalone = matchesBearer(supplied,standalone);
    if (!isManaged && !isStandalone) return c.json({error:"Unauthorized"},401);
    const deny = () => c.json({error:"Forbidden"},403);

    let call: Awaited<ReturnType<typeof sessionToolCall>>;
    try {
      call = await sessionToolCall(c.req.raw);
    } catch (error) {
      if (error instanceof ImportHttpError && error.status === 413) return c.json({error:"Payload too large"},413);
      return c.json({error:"Bad request"},400);
    }
    if (call.kind === "unsupported" || (isStandalone && call.kind !== "read")) return deny();

    try {
      sessionAccess.assertServing();
      const installation = sessionAccess.installation;
      const scope = {installation,sessionId:call.sessionId};
      const binding = sessionAccess.lookup(scope.installation,scope.sessionId);
      if (binding.state === "unmanaged") {
        if (!isStandalone || sessionAccess.standaloneReadsEnabled() !== true) return deny();
      } else if (binding.state !== "active" || !isManaged) return deny();

      if (call.kind === "read" && (binding.state === "unmanaged" || binding.readableIds !== undefined)) {
        if (binding.state === "active" && !binding.readableIds?.includes(call.id)) return deny();
        const thought = sessionAccess.read?.(binding,call.id,scope);
        const text = thought?.text;
        if (thought?.id !== call.id || typeof text !== "string") return deny();
        const payload = JSON.stringify({id:call.id,text});
        if (Buffer.byteLength(payload) > exportToolResultMaxBytes) return deny();
        return c.body(payload,200,{"content-type":"application/json"});
      }
      if (binding.state !== "active" || !binding.actions.includes(call.tool)) return deny();
      const result = await sessionAccess.invoke(binding,call.tool,call.args,scope);
      if (result === null) return deny();
      sessionAccess.assertServing();
      const payload = exportToolResponseBody(result.content);
      return Buffer.byteLength(payload) <= exportToolResultMaxBytes ? c.body(payload,200,{"content-type":"application/json"}) : deny();
    } catch {
      // Pairing, lookup or operation failure is not proof of an unmanaged session or permission to retry.
      return deny();
    }
  });
  return app;
}

/** The legacy managed path has independent credentials and dispatch. */
export function createExportToolRoutes({token,tools,workflows,resolveMedia,service,assertServing,assertLive}: ExportToolCallbacks): Hono<SearchEnv> {
  const app = new Hono<SearchEnv>();
  const managed = bearer(token);
  app.use("*",async (c,next) => {
    c.header("cache-control","private, no-store");
    if (!matchesBearer(suppliedBearer(c.req.header("authorization")),managed)) {
      return c.json({error:"Unauthorized"},401);
    }
    await next();
  });
  const requestFields = ["sessionId","promptId","requestId"];
  const guard = (runId: string) => { assertServing(); assertLive(runId); };
  const contextFor = async (sessionId: string) => {
    assertServing();
    const broker = workflows?.hasSession(sessionId) ? workflows : tools.hasSession(sessionId) ? tools : null;
    if (!broker) return null;
    const url = await service();
    assertServing();
    return {broker,url};
  };
  app.post("/dispatch",async c => {
    const fields = ["sessionId"];
    const args = exportFields(await body(c.req.raw,fields,4096),fields);
    const id = exportIdentity(args.sessionId), context = await contextFor(id);
    return c.json(context === null ? {state:"unbound"} : context.broker.dispatch(id,context.url,guard));
  });
  app.post("/model-context",async c => {
    const context = exportModelContext(await body(c.req.raw,[...requestFields,"results"],1024 * 1024));
    const matched = await contextFor(context.sessionId);
    if (matched !== null) {
      if (workflows && matched.broker === workflows) {
        const authorization = workflows.authorizeModelContext(context,matched.url,guard);
        if (authorization !== null) return authorization.clockContext === null ? c.body(null,204) : c.json(authorization,200);
      } else if (matched.broker.authorize(context,matched.url,guard)) return c.body(null,204);
    }
    return c.json({error:"Forbidden"},403);
  });
  app.post("/tool-call",async c => {
    // In JSON the report may be escaped, in addition to occurrence keys and a bounded source-ID list.
    const bytes = await callbackBytes(c.req.raw,6 * exportReportMaxBytes + 512 * 1024);
    const call = exportToolCall(parseBody(bytes,[...requestFields,"messageId","toolCallId","tool","arguments"]));
    const matched = await contextFor(call.sessionId);
    const content = matched === null ? null : matched.broker === workflows && workflows && resolveMedia
      ? await workflows.invokeWithMedia(call,matched.url,guard,resolveMedia,bytes)
      : matched.broker.invoke(call,matched.url,guard,bytes);
    if (content === null) return c.json({error:"Forbidden"},403);
    const payload = exportToolResponseBody(content);
    // Never replay a historical receipt above the transport budget or substitute new bytes for its digest.
    if (Buffer.byteLength(payload) > exportToolResultMaxBytes) return c.json({error:"Forbidden"},403);
    return c.body(payload,200,{"content-type":"application/json"});
  });
  return app;
}
