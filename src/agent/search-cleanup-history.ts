import { createHash } from "node:crypto";
import type { SearchAdmissionFact, SearchCleanupIdentity, SearchObservedTerminal } from "./search-cleanup-contract";
import { AgentBindingError, assertBindingPermissions, workflowBindingToolNames } from "./binding";
import type { NativeInboxItem, NativeMessage } from "./opencode-adapter";
import { hasUntrackedInboxContext, hasUntrackedNativeContext } from "./history";
import { isExportSetup } from "./export-tool-history";
import { nativeWorkflowIdentity, type NativeWorkflowOccurrence } from "../domain/native-workflow-tools";
import { nativeWorkflowOccurrencesMatch } from "../storage/native-workflow-tools";

export interface SearchHistoryFacts {
  readonly admissions: readonly SearchAdmissionFact[];
  readonly prompts: readonly SearchObservedTerminal[];
  readonly inboxIds: readonly string[];
  readonly inboxEmpty: boolean;
  readonly inactive: boolean;
  readonly whollyOwned: boolean;
  /** An observed idle bounds interruption authority even when its receipt coverage is incomplete. */
  readonly terminalBoundaryCount: number;
  readonly terminal: boolean;
}
export const searchInputHash = (input: string): string => createHash("sha256").update(input,"utf8").digest("hex");

/** Inspect IDs/hashes and terminal boundaries only. Never interpret or retain assistant prose. */
export function searchHistoryFacts(identity: SearchCleanupIdentity, messages: readonly NativeMessage[], inbox: readonly NativeInboxItem[],
  active: Readonly<Record<string,unknown>>): SearchHistoryFacts {
  assertBindingPermissions("search",identity.binding);
  const paired = identity.manifest.version === 3;
  const receipts = identity.manifest.version === 2 ? identity.manifest.receiptIdentities : null;
  const managed = paired || receipts !== null;
  if (managed !== (identity.binding.workflowAgent !== undefined)) throw new AgentBindingError("Search cleanup mode differs");
  const toolNames = new Set(workflowBindingToolNames(identity.binding.permissions));
  const occurrences: NativeWorkflowOccurrence[] = [];
  const authorized = identity.manifest.steps.filter(step => step.authorization === "authorized-uncertain");
  const known = new Map(authorized.map(step => [step.promptId,step]));
  const seen = new Set<string>(), inboxIds = new Set<string>();
  const admissions: SearchAdmissionFact[] = [], prompts: SearchObservedTerminal[] = [];
  let current: typeof authorized[number] | undefined;
  let userCreated = 0;
  let previous = -Infinity;
  let terminalBoundaryCount = 0;
  let turn: NativeMessage[] = [];
  const conflict = (): never => { throw new AgentBindingError("Search native cleanup ownership differs"); };
  const finish = () => {
    if (!current) return;
    const terminal = turn.at(-1), final = turn.at(-2);
    const assistant = final?.type === "assistant" ? final : null;
    if (!terminal || terminal.type !== "idle") return;
    if (managed ? turn.filter(message => message.type === "idle").length !== 1 :
      turn.length !== 1 && !(turn.length === 2 && assistant)) return;
    if (terminal.time.created < userCreated || (assistant && (assistant.time.created < userCreated || terminal.time.created < assistant.time.created))) return;
    if (!["succeeded","failed","interrupted"].includes(terminal.outcome)) return;
    if (terminal.outcome === "succeeded" && (!assistant || !Number.isFinite(assistant.time.completed))) return;
    if (assistant && assistant.time.completed !== undefined && !Number.isFinite(assistant.time.completed)) return;
    if (assistant?.time.completed !== undefined && (assistant.time.completed < assistant.time.created ||
      (managed && assistant.time.completed > terminal.time.created))) return;
    const outcome = terminal.outcome === "interrupted" ? "interrupted" : terminal.outcome === "failed" || terminal.error || assistant?.error || assistant?.finish === "error" ? "failed" : "completed";
    if (current.inputSha256 === null) return;
    terminalBoundaryCount++;
    if (receipts !== null && !nativeWorkflowOccurrencesMatch(receipts,occurrences,true)) return;
    prompts.push(Object.freeze({promptId:current.promptId,inputSha256:current.inputSha256,userMessageId:current.promptId,
      assistantMessageId:assistant?.id ?? null,idleMessageId:terminal.id,outcome,
      ...(receipts === null ? {} : {nativeOccurrences:Object.freeze(occurrences.slice())})}));
  };
  for (const message of messages) {
    if (typeof message.id !== "string" || !message.id.trim() || !Number.isFinite(message.time.created) || seen.has(message.id) ||
      (managed ? message.time.created < previous : hasUntrackedNativeContext(message))) conflict();
    seen.add(message.id); previous = message.time.created;
    if (message.type === "user") {
      if (hasUntrackedNativeContext(message)) conflict();
      finish();
      const owned = known.get(message.id);
      const hash = searchInputHash(message.text);
      if (!owned || owned.inputSha256 === null || owned !== authorized[admissions.length] || hash !== owned.inputSha256) conflict();
      current = owned; userCreated = message.time.created; turn = [];
      admissions.push(Object.freeze({runId:identity.runId,nativeSessionId:identity.binding.sessionId,promptId:message.id,inputSha256:hash}));
    } else if (message.type !== "other") {
      if (!current) conflict();
      if (paired && message.type === "assistant" && message.unsafe) conflict();
      if (receipts !== null && message.type === "assistant") {
        if (message.unsafe || (message.hasTools && !message.toolCalls?.length)) conflict();
        for (const call of message.toolCalls ?? []) {
          if (!toolNames.has(call.name) || !["completed","error","not-executed","running","streaming"].includes(call.state)) conflict();
          try { occurrences.push({messageId:nativeWorkflowIdentity(message.id),toolCallId:nativeWorkflowIdentity(call.id),name:call.name,state:call.state}); }
          catch { conflict(); }
        }
      }
      turn.push(message);
    } else if (managed && (current || !isExportSetup(message,identity.binding,paired))) {
      conflict();
    }
  }
  finish();
  for (const item of inbox) {
    if (item.sessionID !== identity.binding.sessionId || !Number.isFinite(item.time.created)) conflict();
    if (item.type !== "user") continue;
    const owned = known.get(item.id);
    if (hasUntrackedInboxContext(item) || !owned ||
      owned.inputSha256 === null || searchInputHash(item.payload.text) !== owned.inputSha256 || inboxIds.has(item.id)) conflict();
    inboxIds.add(item.id);
  }
  const represented = new Set([...admissions.map(item => item.promptId),...inboxIds]);
  const whollyOwned = !inbox.some(item => item.type !== "user") && authorized.length > 0 && authorized.every(step => represented.has(step.promptId)) &&
    (receipts === null || nativeWorkflowOccurrencesMatch(receipts,occurrences,false));
  const inactive = !Object.hasOwn(active,identity.binding.sessionId);
  return Object.freeze({admissions:Object.freeze(admissions),prompts:Object.freeze(prompts),inboxIds:Object.freeze([...inboxIds]),inboxEmpty:inbox.length === 0,inactive,whollyOwned,
    terminalBoundaryCount,terminal:admissions.length === authorized.length && prompts.length === authorized.length && inbox.length === 0 && inactive});
}
