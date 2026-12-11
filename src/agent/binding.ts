import type { ModelRef as SdkModelRef } from "@opencode/client";
import { isAbsolute } from "node:path";
import { nonEmpty, record } from "../domain/validation";
import { protocolJson } from "../domain/run-protocol";
import type { RunKind } from "../domain/run";
import type { NativeSession } from "./opencode-adapter";
import { AgentUncertainError } from "./errors";
import { exportToolAgent, exportToolPermissionsJson, exportToolProtocol } from "../domain/export-tools";
import { isNativeWorkflowAgent, nativeWorkflowAgents, nativeWorkflowPermissions, nativeWorkflowProtocol, nativeWorkflowToolName,
  type NativeWorkflowAgent } from "../domain/native-workflow-tools";

export type ModelRef = Readonly<SdkModelRef>;
export interface AgentBinding {
  readonly sessionId: string;
  readonly serviceUrl: string;
  readonly location: { readonly directory: string };
  /** Required by the stored format; only legacy/guarded transports use it to select or verify a native model. */
  readonly model: ModelRef;
  readonly permissions: readonly { readonly action: string; readonly resource: string; readonly effect: "allow" | "deny" }[];
  readonly protocolVersion: 1;
  /** Separate, immutable Export transport opt-in, not a reinterpretation of envelope version 1. */
  readonly exportAgent?: typeof exportToolAgent;
  readonly workflowAgent?: NativeWorkflowAgent;
}
export class AgentBindingError extends Error {}

/** Only this exact session policy grants native tools; saved deny rules retain their original order and meaning. */
export function allowsNativeTools(binding: Pick<AgentBinding,"permissions" | "workflowAgent">): boolean {
  const rule = binding.permissions[0];
  return (binding.workflowAgent !== undefined || binding.permissions.length === 1) &&
    rule?.action === "*" && rule.resource === "*" && rule.effect === "allow";
}
export const managedToolAgent = (binding: AgentBinding): string | undefined => binding.workflowAgent ?? binding.exportAgent;
export const managedToolProtocol = (binding: AgentBinding): string | undefined =>
  binding.workflowAgent ? nativeWorkflowProtocol : binding.exportAgent ? exportToolProtocol : undefined;
export const pairedNativeProtocol = "session-tools-v1";
export const workflowBindingToolNames = (permissions: AgentBinding["permissions"]): readonly string[] =>
  permissions.filter(rule => rule.effect === "allow" && nativeWorkflowToolName(rule.action)).map(rule => rule.action);

export function assertBindingPermissions(kind: RunKind, binding: AgentBinding): void {
  if (allowsNativeTools(binding) && kind !== "weave" && kind !== "evolve") throw new AgentBindingError("Run kind requires deny-all native permissions");
  if (binding.exportAgent !== undefined && (kind !== "export" || protocolJson(binding.permissions) !== exportToolPermissionsJson)) {
    throw new AgentBindingError("Native Export requires its own exact tool policy");
  }
  if (binding.workflowAgent !== undefined &&
      (kind === "search" ? binding.workflowAgent !== nativeWorkflowAgents.search :
        kind === "weave" ? binding.workflowAgent !== nativeWorkflowAgents.weave :
          kind !== "evolve" || (binding.workflowAgent !== nativeWorkflowAgents.evolve && binding.workflowAgent !== "thoughtloom-ideas"))) {
    throw new AgentBindingError("Native workflow profile differs from the saved run kind");
  }
}

export function validateServiceUrl(input: unknown): string {
  try {
    const value = nonEmpty(input,"service URL");
    const url = new URL(value);
    if (/[\u0000-\u0020\u007f]/.test(value) || !["http:","https:"].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) throw new AgentBindingError();
    return value;
  } catch { throw new AgentBindingError("Invalid agent service URL"); }
}

/** Whitelist persisted facts. Authentication headers, tokens, and arbitrary metadata never enter the binding. */
export function normalizeBinding(input: unknown): AgentBinding {
  try {
    const data = record(input);
    const fields = (value: Record<string,unknown>, required: readonly string[], optional: readonly string[] = []) => {
      if (required.some(key => !Object.hasOwn(value,key)) || Object.keys(value).some(key => ![...required,...optional].includes(key))) throw new AgentBindingError();
    };
    fields(data,["sessionId","serviceUrl","location","model","permissions","protocolVersion"],["exportAgent","workflowAgent"]);
    const {workflowAgent,exportAgent} = data;
    if (data.protocolVersion !== 1 || (exportAgent !== undefined && exportAgent !== exportToolAgent) ||
        (workflowAgent !== undefined && (!isNativeWorkflowAgent(workflowAgent) || exportAgent !== undefined))) throw new AgentBindingError();
    const location = record(data.location); fields(location,["directory"]);
    const directory = nonEmpty(location.directory,"directory");
    if (!isAbsolute(directory) || directory.includes("\0")) throw new AgentBindingError();
    const model = record(data.model); fields(model,["providerID","id"],["variant"]);
    if (!Array.isArray(data.permissions)) throw new AgentBindingError();
    const permissions = data.permissions.map((value: unknown) => {
      const rule = record(value); fields(rule,["action","resource","effect"]);
      if (rule.effect !== "deny" && rule.effect !== "allow") throw new AgentBindingError();
      return Object.freeze({action:nonEmpty(rule.action,"action"),resource:nonEmpty(rule.resource,"resource"),effect:rule.effect});
    });
    const denied = permissions.every(rule => rule.effect === "deny") && permissions.some(rule => rule.action === "*" && rule.resource === "*");
    const operatorTools = permissions[0]?.effect === "allow";
    const validPolicies = workflowAgent !== undefined ?
      (workflowAgent !== nativeWorkflowAgents.search || !operatorTools) &&
        protocolJson(permissions) === protocolJson(nativeWorkflowPermissions(workflowBindingToolNames(permissions),operatorTools)) :
      exportAgent !== undefined ? protocolJson(permissions) === exportToolPermissionsJson : denied || allowsNativeTools({permissions});
    if (!validPolicies) {
      throw new AgentBindingError();
    }
    return Object.freeze({sessionId:nonEmpty(data.sessionId,"sessionId"),serviceUrl:validateServiceUrl(data.serviceUrl),
      location:Object.freeze({directory}), model:Object.freeze({providerID:nonEmpty(model.providerID,"providerID"),id:nonEmpty(model.id,"id"),
        ...(model.variant === undefined ? {} : {variant:nonEmpty(model.variant,"variant")})}),
      permissions:Object.freeze(permissions),protocolVersion:1,
      ...(exportAgent === undefined ? {} : {exportAgent}),
      ...(workflowAgent === undefined ? {} : {workflowAgent}),
    });
  } catch { throw new AgentBindingError("Invalid immutable agent binding"); }
}

export function sameBinding(left: AgentBinding, right: AgentBinding): boolean { return protocolJson(left) === protocolJson(right); }
export function sameModel(left: ModelRef, right: ModelRef): boolean {
  // Native create/get normalizes an omitted variant to "default"; this is not catalog selection.
  return left.providerID === right.providerID && left.id === right.id && (left.variant ?? "default") === (right.variant ?? "default");
}

/** Shared owned-session identity. Cancellation may use this without adopting drifted execution settings. */
export function assertNativeSessionOwner(runId: string, binding: AgentBinding, session: NativeSession, paired = false): void {
  const {owner,runId:ownerRun,protocolVersion,transport} = session.metadata;
  if ((session.id && session.id !== binding.sessionId) || (owner !== undefined && owner !== "thoughtloom") ||
      (ownerRun !== undefined && ownerRun !== runId) || (protocolVersion !== undefined && protocolVersion !== "1")) {
    throw new AgentBindingError("Native session ownership differs");
  }
  if (!session.id || owner === undefined || ownerRun === undefined || protocolVersion === undefined) throw new AgentUncertainError("Native session ownership is incomplete");
  const agent = managedToolAgent(binding);
  if (paired && agent === undefined) throw new AgentBindingError("Paired session requires a saved workflow policy");
  if (agent !== undefined && (transport !== (paired ? pairedNativeProtocol : managedToolProtocol(binding)) || session.unsafe ||
      session.location?.directory !== binding.location.directory ||
      (!paired && (session.agent !== agent || !session.model || !sameModel(binding.model,session.model))) ||
      protocolJson(session.permissions) !== protocolJson(binding.permissions))) {
    throw new AgentBindingError("Native session does not match its saved workflow binding");
  }
}

/** Ownership and the saved deny policy are required; mutable native execution settings are not identity. */
export function assertNativeSessionBinding(runId: string, binding: AgentBinding, session: NativeSession, paired = false): void {
  assertNativeSessionOwner(runId,binding,session,paired);
  if (binding.exportAgent === undefined && !allowsNativeTools(binding) && protocolJson(session.permissions) !== protocolJson(binding.permissions)) {
    throw new AgentBindingError("Native session deny policy differs");
  }
}

/** Search cleanup retains its sealed, stricter cancellation authority. */
export function assertSearchCleanupSessionBinding(runId: string, binding: AgentBinding, session: NativeSession, paired = false): void {
  assertNativeSessionOwner(runId,binding,session,paired);
  if (session.unsafe || session.location?.directory !== binding.location.directory ||
      (!paired && (!session.model || !sameModel(binding.model,session.model))) ||
      protocolJson(session.permissions) !== protocolJson(binding.permissions) ||
      protocolJson(session.metadata) !== protocolJson({owner:"thoughtloom",runId,protocolVersion:"1",
         ...(binding.workflowAgent === undefined ? {} : {transport:paired ? pairedNativeProtocol : nativeWorkflowProtocol})})) {
    throw new AgentBindingError("Native session does not match its owned binding");
  }
}
