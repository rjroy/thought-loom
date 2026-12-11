import { Hono } from "hono";
import { timingSafeEqual } from "node:crypto";
import { exportFields, exportIdentity, exportModelContext, exportReportMaxBytes, exportToolCall, exportToolResponseBody,
  exportToolResultMaxBytes } from "../domain/export-tools";
import { ValidationError } from "../domain/validation";
import type { SqliteExportTools } from "../storage/export-tools";
import type { SqliteNativeWorkflowTools } from "../storage/native-workflow-tools";
import { readBytes, strictObject, utf8 } from "./import-body";
import type { SearchEnv } from "./search-http";

export const exportToolPrefix = "/internal/opencode/v1";
export const isExportCallbackPath = (path: string): boolean => path === exportToolPrefix || path.startsWith(`${exportToolPrefix}/`);
const endpoints = new Set(["dispatch","model-context","tool-call"]);
export function exportCallbackPath(path: string): string {
  const endpoint = path.slice(exportToolPrefix.length + 1);
  return endpoints.has(endpoint) ? `${exportToolPrefix}/${endpoint}` : exportToolPrefix;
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

/** Dedicated authentication applies to every matched callback, independently of public role middleware. */
export function createExportToolRoutes({token,tools,workflows,resolveMedia,service,assertServing,assertLive}: ExportToolCallbacks): Hono<SearchEnv> {
  const app = new Hono<SearchEnv>();
  const expected = Buffer.from(`Bearer ${token}`);
  app.use("*",async (c,next) => {
    c.header("cache-control","private, no-store");
    const auth = c.req.header("authorization");
    const supplied = auth === undefined ? null : Buffer.from(auth);
    if (supplied === null || supplied.length !== expected.length || !timingSafeEqual(supplied,expected)) {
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
