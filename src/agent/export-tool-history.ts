import { exportIdentity, exportOccurrenceKey, isExportTool, type ExportNativeOccurrence } from "../domain/export-tools";
import type { NativeWorkflowOccurrence } from "../domain/native-workflow-tools";
import { AgentBindingError, allowsNativeTools, workflowBindingToolNames, type AgentBinding } from "./binding";
import { hasUntrackedInboxContext, hasUntrackedNativeContext, isIncidentalNativeHistory } from "./history";
import type { NativeInboxItem, NativeMessage, PersistedPrompt } from "./opencode-adapter";

export type ExportTerminalOutcome = "succeeded" | "failed" | "interrupted";

type ManagedHistory<Occurrence extends NativeWorkflowOccurrence> = {
    readonly state: "pending" | "running" | "uncertain";
    readonly occurrences: readonly Occurrence[];
  } | {readonly state:"terminal";readonly outcome:ExportTerminalOutcome;readonly publicationReady:boolean;readonly occurrences:readonly Occurrence[]};

function toolHistory<Name extends string>(binding: AgentBinding, prompt: PersistedPrompt, messages: readonly NativeMessage[],
  inbox: readonly NativeInboxItem[], active: Readonly<Record<string,unknown>>, isApplicationTool: (name: string) => name is Name,
  operatorTools: boolean, paired = false): ManagedHistory<NativeWorkflowOccurrence & {readonly name: Name}> {
  const seen = new Set<string>(), seenOccurrences = new Set<string>();
  const occurrences: (NativeWorkflowOccurrence & {readonly name: Name})[] = [];
  const turn: NativeMessage[] = [];
  let input = false, previous = -Infinity;
  for (const message of messages) {
    if (isIncidentalNativeHistory(message)) continue;
    if (typeof message.id !== "string" || !message.id || seen.has(message.id) ||
        !Number.isFinite(message.time.created) || message.time.created < previous) throw new AgentBindingError("Native Export history order differs");
    seen.add(message.id); previous = message.time.created;
    if (message.type === "user") {
      if (input || message.id !== prompt.promptId || message.text !== prompt.input || hasUntrackedNativeContext(message)) {
        throw new AgentBindingError("Native Export has foreign input");
      }
      input = true;
      continue;
    }
    if (!input || message.type === "other") throw new AgentBindingError("Native Export has untracked history");
    if (message.type === "assistant") {
      if (message.unsafe) throw new AgentBindingError("Native Export has untracked assistant history");
      if (!paired) {
        if (message.hasTools && !message.toolCalls?.length) throw new AgentBindingError("Native Export tool identity unavailable");
        for (const call of message.toolCalls ?? []) {
          const application = isApplicationTool(call.name);
          if ((!application && !(operatorTools && !call.name.startsWith("thoughtloom_"))) ||
              !["completed","error","not-executed","streaming","running"].includes(call.state)) {
            throw new AgentBindingError("Managed session has untracked tools");
          }
          exportIdentity(call.name);
          const occurrence = {messageId:exportIdentity(message.id),toolCallId:exportIdentity(call.id),name:call.name,state:call.state};
          const key = exportOccurrenceKey(occurrence);
          if (seenOccurrences.has(key)) throw new AgentBindingError("Native Export tool identity duplicated");
          seenOccurrences.add(key);
          if (isApplicationTool(occurrence.name)) occurrences.push({...occurrence,name:occurrence.name});
          else if (occurrence.state === "running" || occurrence.state === "streaming") {
            // Do not let a terminal idle with an unresolved operator tool imply publication readiness.
            if (!Object.hasOwn(active,binding.sessionId) && inbox.length === 0) return {state:"uncertain",occurrences};
          }
        }
      }
    }
    turn.push(message);
  }
  const queuedUsers = inbox.filter(item => item.type === "user").length;
  if (inbox.some(item => item.sessionID !== binding.sessionId || (item.type === "user" &&
    (item.id !== prompt.promptId || item.payload.text !== prompt.input || hasUntrackedInboxContext(item)))) ||
    queuedUsers > 1) throw new AgentBindingError("Native Export has foreign pending input");
  const sessionActive = Object.hasOwn(active,binding.sessionId);
  const idleCount = turn.filter(message => message.type === "idle").length;
  if (sessionActive) {
    // Activity after the owned turn's idle boundary does not belong to that prompt.
    if (idleCount > 0) return {state:"uncertain",occurrences};
    if (input && (inbox.length === 0 || (paired && queuedUsers === 0))) {
      return {state:"running",occurrences};
    }
  }
  if (inbox.length) return {state:"pending",occurrences};
  const idle = turn.at(-1);
  if (sessionActive || !input || idle?.type !== "idle" || idleCount !== 1) return {state:"uncertain",occurrences};
  if (idle.outcome === "failed" || idle.outcome === "interrupted") return {state:"terminal",outcome:idle.outcome,publicationReady:true,occurrences};
  const final = turn.at(-2);
  if (idle.outcome !== "succeeded" || final?.type !== "assistant" || !Number.isFinite(final.time.completed) ||
    final.time.completed === undefined || final.time.completed < final.time.created || final.time.completed > idle.time.created) {
    return {state:"uncertain",occurrences};
  }
  if (idle.error || final.error || final.finish === "error") return {state:"terminal",outcome:"failed",publicationReady:true,occurrences};
  return {state:"terminal",outcome:"succeeded",publicationReady:final.finish === "stop",occurrences};
}

export function exportHistory(binding: AgentBinding, prompt: PersistedPrompt, messages: readonly NativeMessage[],
  inbox: readonly NativeInboxItem[], active: Readonly<Record<string,unknown>>): ManagedHistory<ExportNativeOccurrence> {
  return toolHistory(binding,prompt,messages,inbox,active,isExportTool,false);
}
export function workflowHistory(binding: AgentBinding, prompt: PersistedPrompt, messages: readonly NativeMessage[],
  inbox: readonly NativeInboxItem[], active: Readonly<Record<string,unknown>>): ManagedHistory<NativeWorkflowOccurrence> {
  const names = new Set(workflowBindingToolNames(binding.permissions));
  return toolHistory(binding,prompt,messages,inbox,active,(name): name is string => names.has(name),allowsNativeTools(binding));
}

/** Ordinary host turn/inbox/idle evidence only. The daemon is authoritative for its own staged actions. */
export function pairedSessionHistory(binding: AgentBinding, prompt: PersistedPrompt, messages: readonly NativeMessage[],
  inbox: readonly NativeInboxItem[], active: Readonly<Record<string,unknown>>) {
  const result = toolHistory(binding,prompt,messages,inbox,active,(_name): _name is never => false,false,true);
  const waiting = inbox[0];
  // toolHistory already verified exact prompt bytes, ownership and absence of extra user context.
  // OpenCode defaults to steer and can register the run as active before draining the inbox.
  if (result.state === "pending" && inbox.length === 1 && waiting?.type === "user" &&
      (waiting.delivery === "queue" || waiting.delivery === "steer") && !messages.some(message => message.type === "user")) {
    return {state:"session-queued"} as const;
  }
  return result.state === "terminal" ? {state:result.state,outcome:result.outcome,publicationReady:result.publicationReady} as const :
    {state:result.state} as const;
}
