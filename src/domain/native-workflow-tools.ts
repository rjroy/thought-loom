import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import type { Claim, ContextRef, ContextValue, RunRecord } from "./run";
import { protocolJson } from "./run-protocol";
import { record, ValidationError } from "./validation";

export const nativeWorkflowProtocol = "workflow-tools-v1";
export const nativeWorkflowAgents = Object.freeze({
  search: "thoughtloom-search",
  weave: "thoughtloom-weaver",
  evolve: "thoughtloom-evolve",
});
export type NativeWorkflowKind = keyof typeof nativeWorkflowAgents;
export type NativeWorkflowAgent = typeof nativeWorkflowAgents[NativeWorkflowKind] | "thoughtloom-ideas";
export const isNativeWorkflowAgent = (value: unknown): value is NativeWorkflowAgent =>
  value === "thoughtloom-ideas" || Object.values(nativeWorkflowAgents).some(agent => agent === value);
export const nativeWorkflowKind = (kind: RunRecord["kind"]): kind is NativeWorkflowKind =>
  Object.hasOwn(nativeWorkflowAgents,kind);
export function nativeWorkflowAgent(run: Pick<RunRecord,"kind" | "inputThoughtId">): NativeWorkflowAgent | null {
  if (run.kind === "evolve" && run.inputThoughtId === null) return "thoughtloom-ideas";
  return nativeWorkflowKind(run.kind) ? nativeWorkflowAgents[run.kind] : null;
}
export const nativeWorkflowToolName = (name: string): boolean => /^thoughtloom_[a-z][a-z0-9_]{0,95}$/.test(name);
export const nativeWorkflowNames = (tools: readonly string[]): readonly string[] => {
  if (tools.some(tool => !nativeWorkflowToolName(tool)) || new Set(tools).size !== tools.length) {
    throw new ValidationError("Invalid native workflow tool policy");
  }
  return [...tools].sort();
};
export function nativeWorkflowPermissions(tools: readonly string[], operatorTools: boolean) {
  return [
    {action:"*",resource:"*",effect:operatorTools ? "allow" : "deny"} as const,
    ...(operatorTools ? [{action:"thoughtloom_*",resource:"*",effect:"deny"} as const] : []),
    ...nativeWorkflowNames(tools).map(action => ({action,resource:"*",effect:"allow"} as const)),
  ];
}

export interface NativeWorkflowPolicy {
  readonly agent: NativeWorkflowAgent;
  readonly tools: readonly string[];
  readonly nativeTools?: true;
}
export interface NativeWorkflowRequestKey { readonly sessionId: string; readonly promptId: string; readonly requestId: string }
export interface NativeWorkflowOccurrenceKey { readonly messageId: string; readonly toolCallId: string }
export interface NativeWorkflowResultWitness extends NativeWorkflowOccurrenceKey { readonly contentSha256: string }
export interface NativeWorkflowModelContext extends NativeWorkflowRequestKey { readonly results: readonly NativeWorkflowResultWitness[] }
export interface NativeWorkflowToolCall extends NativeWorkflowRequestKey, NativeWorkflowOccurrenceKey {
  readonly tool: string;
  readonly arguments: unknown;
}
export type NativeWorkflowDispatch = { readonly state: "unbound" | "inactive" | "prepared" } |
  (NativeWorkflowPolicy & { readonly state: "active"; readonly promptId: string; readonly inputSha256: string });
export interface NativeWorkflowOccurrence extends NativeWorkflowOccurrenceKey {
  readonly name: string;
  readonly state: "completed" | "error" | "not-executed" | "running" | "streaming";
}
export const nativeWorkflowOccurrenceKey = (occurrence: NativeWorkflowOccurrenceKey): string =>
  JSON.stringify([occurrence.messageId,occurrence.toolCallId]);
export const nativeWorkflowDigest = (text: string): string => createHash("sha256").update(text,"utf8").digest("hex");
export const malformedNativeWorkflowCallDigest = (bytes: Uint8Array): string =>
  createHash("sha256").update("\0thoughtloom-native-workflow-malformed-v1\0","utf8").update(bytes).digest("hex");
export const nativeWorkflowOperationId = (runId: string, call: NativeWorkflowToolCall): string =>
  `native:${nativeWorkflowDigest(protocolJson([runId,call.promptId,call.messageId,call.toolCallId]))}`;

/** Measure the complete JSON response body, including the escaped wrapper. */
export const nativeWorkflowResultMaxBytes = 1024 * 1024;
export const nativeWorkflowArgumentsMaxBytes = 256 * 1024;
export const nativeWorkflowToolResponseBody = (content: string): string => JSON.stringify({content});
export function nativeWorkflowIdentity(value: unknown): string {
  if (typeof value !== "string" || !/^[\x21-\x7e]{1,256}$/.test(value)) throw new ValidationError("Invalid callback identity");
  return value;
}
export function nativeWorkflowFields(value: unknown, fields: readonly string[]): Record<string,unknown> {
  const data = record(value);
  if (Object.keys(data).length !== fields.length || fields.some(field => !Object.hasOwn(data,field))) {
    throw new ValidationError("Invalid callback fields");
  }
  return data;
}
function requestKey(data: Record<string,unknown>): NativeWorkflowRequestKey {
  return {sessionId:nativeWorkflowIdentity(data.sessionId),promptId:nativeWorkflowIdentity(data.promptId),requestId:nativeWorkflowIdentity(data.requestId)};
}
function occurrenceKey(data: Record<string,unknown>): NativeWorkflowOccurrenceKey {
  return {messageId:nativeWorkflowIdentity(data.messageId),toolCallId:nativeWorkflowIdentity(data.toolCallId)};
}
export function nativeWorkflowModelContext(value: unknown): NativeWorkflowModelContext {
  const data = nativeWorkflowFields(value,["sessionId","promptId","requestId","results"]);
  if (!Array.isArray(data.results) || data.results.length > 1024) throw new ValidationError("Invalid callback results");
  const results = data.results.map((item: unknown) => {
    const result = nativeWorkflowFields(item,["messageId","toolCallId","contentSha256"]);
    if (typeof result.contentSha256 !== "string" || !/^[a-f0-9]{64}$/.test(result.contentSha256)) {
      throw new ValidationError("Invalid callback digest");
    }
    return {...occurrenceKey(result),contentSha256:result.contentSha256};
  });
  if (new Set(results.map(nativeWorkflowOccurrenceKey)).size !== results.length) throw new ValidationError("Duplicate callback result");
  return {...requestKey(data),results:results.sort((a,b) => {
    const left = nativeWorkflowOccurrenceKey(a), right = nativeWorkflowOccurrenceKey(b);
    return left < right ? -1 : left > right ? 1 : 0;
  })};
}
export function nativeWorkflowToolCall(value: unknown): NativeWorkflowToolCall {
  const data = nativeWorkflowFields(value,["sessionId","promptId","requestId","messageId","toolCallId","tool","arguments"]);
  return {...requestKey(data),...occurrenceKey(data),tool:nativeWorkflowIdentity(data.tool),arguments:data.arguments};
}

/** Role-owned structured data. The broker validates canonical JSON before retaining it. */
export type NativeWorkflowJsonObject = Readonly<Record<string,unknown>>;
export interface NativeWorkflowReceiptIdentity extends NativeWorkflowOccurrenceKey {
  readonly tool: string;
}
export interface NativeWorkflowAcceptedResult {
  readonly tool: string;
  readonly evidence: NativeWorkflowJsonObject | null;
}
interface NativeWorkflowContext {
  readonly run: RunRecord;
  readonly claim: Claim;
  readonly promptId: string;
  /** Untruncated thought texts supplied in the exact initial input, not later tool results. */
  readonly initialThoughtIds: readonly string[];
  readonly visible: (ref: ContextRef) => ContextValue | null;
}
export interface NativeWorkflowActionContext extends NativeWorkflowContext {
  readonly authority: { readonly mode:"session" } |
    ({ readonly mode:"guarded"; readonly requestId:string } & NativeWorkflowOccurrenceKey);
  readonly operationId: string;
  readonly ordinal: number;
  /** Accepted evidence from the owning guarded lease or paired session, never from model-supplied IDs alone. */
  readonly results: readonly NativeWorkflowAcceptedResult[];
}
export interface NativeWorkflowEffect {
  readonly content: string;
  readonly evidence?: NativeWorkflowJsonObject;
  /** Internal retained-original lookup intent, never serialized as a result or used as a full-read witness unresolved. */
  readonly mediaOriginal?: NativeWorkflowMediaOriginal;
  /** The first accepted stage closes new tool calls without making the run terminal. */
  readonly publication?: object;
}
export interface NativeWorkflowMediaOriginal { readonly thoughtId: string; readonly sourceId: string }
export function safeSharedOriginalPath(value: unknown): value is string {
  return typeof value === "string" && value.isWellFormed() && isAbsolute(value) &&
    !value.includes("\0") && !value.startsWith("/proc/self/fd/");
}
export interface NativeWorkflowPublication extends NativeWorkflowAcceptedResult {
  readonly payload: NativeWorkflowJsonObject;
  readonly results: readonly NativeWorkflowAcceptedResult[];
  /** Recheck the broker-owned, unchanged stage in the settlement transaction. */
  readonly verify: () => boolean;
}
export type NativeWorkflowOutcome = "succeeded" | "failed" | "interrupted";
export type NativeWorkflowSettlement = "completed" | "failed" | "uncertain";
export interface NativeWorkflowTerminalEvidence {
  readonly outcome: NativeWorkflowOutcome;
  /** Successful idle is not enough if the final assistant still requested more work or did not stop normally. */
  readonly publicationReady: boolean;
  readonly occurrences: readonly NativeWorkflowOccurrence[];
}
export interface NativeWorkflowSettlementContext extends NativeWorkflowContext {
  readonly outcome: NativeWorkflowOutcome;
  readonly staged: boolean;
  /** Non-null only after a proven successful idle and a matching, natively completed stage call. */
  readonly publication: NativeWorkflowPublication | null;
}
/** Implementations run synchronously on the broker's SQLite connection, with no external effects. */
export interface NativeWorkflowActions {
  tools(run: RunRecord): readonly string[];
  invoke(context: NativeWorkflowActionContext, tool: string, args: unknown): NativeWorkflowEffect;
  settle(context: NativeWorkflowSettlementContext): NativeWorkflowSettlement;
}
/** The public correction contains a fixed action code, not parser excerpts, IDs, or user data. */
export class NativeWorkflowRefusal extends Error {
  constructor(readonly code: string) {
    super(code);
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(code)) throw new Error("Invalid native tool correction code");
  }
}
