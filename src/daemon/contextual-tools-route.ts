import { createHash, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { uniqueKeys } from "../domain/run-protocol";
import type { Logger } from "../logging";
import { ContextualExportReads, ContextualReadRefusal, contextualReadRequest, contextualReportRequest } from "../storage/contextual-export-read";
import { bytes, SearchHttpError } from "./search-http";

const fields = ["rootSessionId","assistantMessageId","toolCallId","capability","arguments"] as const;
const readRequestLimit = 16 * 1024;
const reportRequestLimit = 1024 * 1024;

function identity(value: unknown): string {
  if (typeof value !== "string" || value.trim() !== value || value.length === 0 || value.length > 512 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new ContextualReadRefusal("invalid");
  }
  return value;
}

/** Unmounted private adapter. Never use a user or AI bearer as its credential. */
export function createContextualToolsRoute(options: {
  readonly credential: string;
  readonly reads: ContextualExportReads;
  readonly logger: Logger;
}): Hono {
  if (!options.credential || options.credential.trim() !== options.credential) throw new Error("Private bridge credential required");
  const digest = (value: string) => createHash("sha256").update(value).digest();
  const expected = digest(options.credential);
  const app = new Hono();
  app.post("/internal/contextual-tools/invoke", async c => {
    c.header("cache-control","no-store");
    options.logger.verbose("[contextual tools] invocation attempt");
    const auth = c.req.header("authorization") ?? "";
    if (!auth.startsWith("Bearer ") || !timingSafeEqual(digest(auth.slice(7)),expected)) {
      options.logger.warning("[contextual tools] invocation refused",{reason:"credential"});
      return c.json({error:"unauthorized"},401);
    }
    try {
      if (!/^application\/json(?:\s*;\s*charset\s*=\s*utf-8)?\s*$/i.test(c.req.header("content-type") ?? "")) {
        return c.json({error:"invalid-request"},415);
      }
      // The operation discriminator is inside JSON. Only validated report envelopes may exceed the read limit.
      const body = await bytes(c.req.raw,reportRequestLimit);
      const oversizedRead = body.byteLength > readRequestLimit;
      let value: unknown;
      try {
        const raw = new TextDecoder("utf-8",{fatal:true}).decode(body);
        value = JSON.parse(raw);
        uniqueKeys(raw);
      } catch { throw new ContextualReadRefusal(oversizedRead ? "too-large" : "invalid"); }
      if (value === null || typeof value !== "object" || Array.isArray(value) ||
          Object.keys(value).length !== fields.length || fields.some(field => !Object.hasOwn(value,field))) {
        throw new ContextualReadRefusal(oversizedRead ? "too-large" : "invalid");
      }
      const input = value as Record<string,unknown>;
      if (oversizedRead && input.capability !== "submit_report") throw new ContextualReadRefusal("too-large");
      const result = options.reads.invoke({
        rootSessionId:identity(input.rootSessionId), assistantMessageId:identity(input.assistantMessageId),
        toolCallId:identity(input.toolCallId), request:input.capability === "submit_report" ?
          contextualReportRequest(input.arguments) : contextualReadRequest(input.capability,input.arguments),
      });
      if (result.type === "report-refused") {
        options.logger.warning("[contextual tools] invocation refused",{reason:"unavailable"});
        return c.json({error:"unavailable"},409);
      }
      options.logger.verbose("[contextual tools] invocation succeeded",{capability:result.type});
      return c.json(result,200);
    } catch (error) {
      const reason = error instanceof ContextualReadRefusal ? error.reason : error instanceof SearchHttpError ? "too-large" : "invalid";
      if (!(error instanceof ContextualReadRefusal) && !(error instanceof SearchHttpError)) {
        options.logger.error("[contextual tools] invocation failed",{reason:"internal"});
        return c.json({error:"internal-error"},500);
      }
      options.logger.warning("[contextual tools] invocation refused",{reason});
      if (reason === "conflict" || reason === "fenced") return c.json({error:"unavailable"},409);
      if (reason === "forbidden") return c.json({error:"forbidden"},403);
      if (reason === "too-large") return c.json({error:"invalid-request"},413);
      return c.json({error:"invalid-request"},400);
    }
  });
  return app;
}
