import { protocolJson } from "../domain/run-protocol";
import type { ContextualExportCapability } from "./history";
import type { NativeInboxItem, NativeMessage, NativeSession, PersistedPrompt } from "./opencode-adapter";

export const contextualExportNativeNames = Object.freeze({
  search:"thoughtloom_search", readThought:"thoughtloom_read_thought", readConnection:"thoughtloom_read_connection",
  readResponse:"thoughtloom_read_response", submit_report:"thoughtloom_submit_report",
} satisfies Record<ContextualExportCapability,string>);

const names = Object.values(contextualExportNativeNames);
export const contextualExportNativePermissions: NativeSession["permissions"] = Object.freeze([
  Object.freeze({action:"*",resource:"*",effect:"deny" as const}),
  ...names.map(action => Object.freeze({action,resource:"*",effect:"allow" as const})),
]);
export const contextualExportPolicyJson = protocolJson({names:contextualExportNativeNames,permissions:contextualExportNativePermissions});

export interface ContextualExportObservationTarget {
  readonly runId: string;
  readonly serviceUrl: string;
  readonly rootSessionId: string;
  readonly inputId: string;
  readonly inputDigest: string;
}

/** Trusted port: obtain these facts from the authenticated bound service, not from the prompt or a tool callback. */
export interface ContextualExportNativeSnapshot {
  readonly serviceUrl: string;
  readonly parentSessionId: string | null;
  readonly session: NativeSession;
  /** Verified effective runtime inventory, not just the session's requested permission rules. */
  readonly effectiveToolNames: readonly string[];
  readonly messages: readonly NativeMessage[];
  readonly inbox: readonly NativeInboxItem[];
  readonly active: Readonly<Record<string,unknown>>;
}
export type ObserveContextualExport = (target: ContextualExportObservationTarget) => Promise<ContextualExportNativeSnapshot>;

/** Scope the observation first. A mismatch cannot authorize either publication or revocation. */
export function matchesContextualExportOwner(target: ContextualExportObservationTarget, native: ContextualExportNativeSnapshot): boolean {
  try {
    const {session} = native;
    return native.serviceUrl === target.serviceUrl && native.parentSessionId === null &&
      session.id === target.rootSessionId && !session.unsafe && session.metadata.owner === "thoughtloom" &&
      session.metadata.runId === target.runId && session.metadata.protocolVersion === "contextual-v1";
  } catch { return false; }
}

/** Only complete observed policy facts are evidence of drift. The SDK can normalize absent permissions to []. */
export function contextualExportPolicy(native: ContextualExportNativeSnapshot): "matched" | "drift" | "unproven" {
  try {
    const {session:{permissions},effectiveToolNames} = native;
    const nonblank = (value: unknown): value is string =>
      typeof value === "string" && value.length > 0 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
    if (!Array.isArray(permissions) || permissions.length === 0 || ![...permissions].every(rule =>
      rule && nonblank(rule.action) && nonblank(rule.resource) &&
      (rule.effect === "allow" || rule.effect === "deny" || rule.effect === "ask")) ||
      !Array.isArray(effectiveToolNames) || ![...effectiveToolNames].every(nonblank) ||
      new Set(effectiveToolNames).size !== effectiveToolNames.length) return "unproven";
    const rules = permissions.map(({action,resource,effect}) => ({action,resource,effect}));
    return protocolJson(rules) === protocolJson(contextualExportNativePermissions) &&
      protocolJson([...effectiveToolNames].sort()) === protocolJson([...names].sort()) ? "matched" : "drift";
  } catch { return "unproven"; }
}

/** A later input conflicts with the owned turn; it does not erase attribution to the exact first input. */
export function contextualExportInputEvidence(messages: readonly NativeMessage[], prompt: PersistedPrompt): "attributed" | "foreign" | "unproven" {
  if (!Array.isArray(messages)) return "unproven";
  const first: NativeMessage | undefined = messages[0];
  if (first?.type !== "user" || first.id !== prompt.promptId || first.text !== prompt.input || first.unsafe ||
      !Number.isFinite(first.time?.created)) return "unproven";
  const identifiers = new Set([first.id]);
  let foreign = false;
  for (const message of messages.slice(1)) {
    if (!message || typeof message.id !== "string" || !message.id.trim() ||
        identifiers.has(message.id) || !Number.isFinite(message.time?.created)) return "unproven";
    identifiers.add(message.id);
    if (message.type === "user") {
      if (typeof message.text !== "string" || message.time.created < first.time.created) return "unproven";
      foreign = true;
    }
  }
  return foreign ? "foreign" : "attributed";
}

export interface ContextualExportTerminal {
  readonly finalAssistantId: string;
  readonly finalCreatedAt: number;
  readonly finalCompletedAt: number;
  readonly idleId: string;
  readonly idleAt: number;
}

/** Only for a snapshot that has already passed correlateContextualExportHistory. Keep no assistant prose. */
export function contextualExportTerminal(messages: readonly NativeMessage[]): ContextualExportTerminal | null {
  const boundaries = messages.filter(message => message.type === "assistant" || message.type === "idle");
  const idle = boundaries.at(-1), final = boundaries.at(-2);
  if (idle?.type !== "idle" || idle.outcome !== "succeeded" || final?.type !== "assistant" || final.finish !== "stop" ||
      typeof final.time.completed !== "number" || !Number.isFinite(final.time.completed)) return null;
  return {finalAssistantId:final.id,finalCreatedAt:final.time.created,finalCompletedAt:final.time.completed,idleId:idle.id,idleAt:idle.time.created};
}
