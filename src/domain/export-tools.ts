import { createHash } from "node:crypto";
import { parseCapabilityRequest, type ReadCapabilityRequest } from "./capability";
import { protocolJson } from "./run-protocol";
import { nonEmpty, record, references, ValidationError } from "./validation";

export const exportToolAgent = "thoughtloom-export";
export const exportToolProtocol = "export-tools-v1";
export const exportToolNames = ["thoughtloom_search", "thoughtloom_read_thought", "thoughtloom_read_connection",
  "thoughtloom_read_response", "thoughtloom_submit_report"] as const;
// Native session rules are evaluated in order, after the agent policy. No wildcard allowance.
export const exportToolPermissions = Object.freeze([
  Object.freeze({action:"*",resource:"*",effect:"deny"} as const),
  ...exportToolNames.map(action => Object.freeze({action,resource:"*",effect:"allow"} as const)),
]);
export const exportToolPermissionsJson = protocolJson(exportToolPermissions);
export const exportReportStagedContent = protocolJson({ ok: true, status: "report_staged" });
/** The paired plugin measures the complete JSON response body, including the escaped content wrapper. */
export const exportToolResultMaxBytes = 1024 * 1024;
export const exportToolResponseBody = (content: string): string => JSON.stringify({content});
export type ExportToolName = typeof exportToolNames[number];
export const isExportTool = (name: string): name is ExportToolName => exportToolNames.some(tool => tool === name);
export const exportDigest = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
/** Noncanonical JSON must not alias canonical args or another lossy parse of different wire bytes. */
export const malformedExportCallDigest = (bytes: Uint8Array): string =>
  createHash("sha256").update("\0thoughtloom-export-malformed-v1\0","utf8").update(bytes).digest("hex");

export interface ExportRequestKey { readonly sessionId: string; readonly promptId: string; readonly requestId: string }
export interface ExportOccurrenceKey { readonly messageId: string; readonly toolCallId: string }
export interface ExportResultWitness extends ExportOccurrenceKey { readonly contentSha256: string }
export interface ExportModelContext extends ExportRequestKey { readonly results: readonly ExportResultWitness[] }
export interface ExportToolCall extends ExportRequestKey, ExportOccurrenceKey {
  readonly tool: string;
  readonly arguments: unknown;
}
export type ExportDispatch = { readonly state: "unbound" | "inactive" | "prepared" }
  | { readonly state: "active"; readonly promptId: string; readonly inputSha256: string; readonly agent: string; readonly tools: readonly ExportToolName[] };
export interface ExportNativeOccurrence extends ExportOccurrenceKey {
  readonly name: ExportToolName;
  readonly state: "completed" | "error" | "not-executed" | "running" | "streaming";
}
export const exportOccurrenceKey = (occurrence: ExportOccurrenceKey): string =>
  JSON.stringify([occurrence.messageId, occurrence.toolCallId]);

export function exportIdentity(value: unknown): string {
  if (typeof value !== "string" || !/^[\x21-\x7e]{1,256}$/.test(value)) throw new ValidationError("Invalid callback identity");
  return value;
}
export function exportFields(value: unknown, fields: readonly string[]): Record<string, unknown> {
  const data = record(value);
  if (Object.keys(data).length !== fields.length || fields.some(field => !Object.hasOwn(data, field))) throw new ValidationError("Invalid callback fields");
  return data;
}
function requestKey(data: Record<string, unknown>): ExportRequestKey {
  return { sessionId: exportIdentity(data.sessionId), promptId: exportIdentity(data.promptId), requestId: exportIdentity(data.requestId) };
}
function occurrenceKey(data: Record<string, unknown>): ExportOccurrenceKey {
  return { messageId: exportIdentity(data.messageId), toolCallId: exportIdentity(data.toolCallId) };
}
export function exportModelContext(value: unknown): ExportModelContext {
  const data = exportFields(value, ["sessionId", "promptId", "requestId", "results"]);
  if (!Array.isArray(data.results) || data.results.length > 1024) throw new ValidationError("Invalid callback results");
  const results = data.results.map((item: unknown) => {
    const result = exportFields(item, ["messageId", "toolCallId", "contentSha256"]);
    if (typeof result.contentSha256 !== "string" || !/^[a-f0-9]{64}$/.test(result.contentSha256)) throw new ValidationError("Invalid callback digest");
    return { ...occurrenceKey(result), contentSha256: result.contentSha256 };
  });
  const keys = new Set(results.map(exportOccurrenceKey));
  if (keys.size !== results.length) throw new ValidationError("Duplicate callback result");
  return { ...requestKey(data), results: results.sort((a,b) => {
    const left = exportOccurrenceKey(a), right = exportOccurrenceKey(b);
    return left < right ? -1 : left > right ? 1 : 0;
  }) };
}
export function exportToolCall(value: unknown): ExportToolCall {
  const data = exportFields(value, ["sessionId", "promptId", "requestId", "messageId", "toolCallId", "tool", "arguments"]);
  return { ...requestKey(data), ...occurrenceKey(data), tool: exportIdentity(data.tool), arguments: data.arguments };
}

const readNames = {
  thoughtloom_search: "search", thoughtloom_read_thought: "readThought",
  thoughtloom_read_connection: "readConnection", thoughtloom_read_response: "readResponse",
} as const;
export function exportRead(name: Exclude<ExportToolName,"thoughtloom_submit_report">, args: unknown): ReadCapabilityRequest {
  const key = name === "thoughtloom_search" ? "query" : "id";
  const argument = nonEmpty(exportFields(args,[key])[key],key);
  if (Buffer.byteLength(argument) > 4096) throw new ValidationError("Export read argument exceeds its limit");
  const request = parseCapabilityRequest({ capability: readNames[name], arguments: args });
  if (request.capability === "search" || request.capability === "readThought" ||
      request.capability === "readConnection" || request.capability === "readResponse") return request;
  throw new ValidationError("Invalid Export read");
}
export const exportReportMaxBytes = 256 * 1024;
export interface ExportToolReport { readonly markdown: string; readonly sourceThoughtIds: readonly string[] }
export function exportToolReport(value: unknown): ExportToolReport {
  const args = exportFields(value, ["markdown", "sourceThoughtIds"]);
  // JSON can escape unpaired surrogates, and SQLite's text-length check stops at NUL.
  if (typeof args.markdown !== "string" || !args.markdown.isWellFormed() || args.markdown.includes("\0")) {
    throw new ValidationError("Invalid report Markdown");
  }
  if (Buffer.byteLength(args.markdown) > exportReportMaxBytes || !Array.isArray(args.sourceThoughtIds) ||
      args.sourceThoughtIds.length > 256) throw new ValidationError("Invalid report size");
  const sourceThoughtIds = references(args.sourceThoughtIds,"sourceThoughtIds");
  if (new Set(sourceThoughtIds).size !== sourceThoughtIds.length) throw new ValidationError("Duplicate report source");
  return Object.freeze({markdown:nonEmpty(args.markdown,"markdown"),sourceThoughtIds});
}
