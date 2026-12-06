import { OpenCode, isSessionNotFoundError, type SessionInfo, type SessionMessageInfo, type SessionInboxInfo } from "@opencode/client";
import { AgentBindingError, validateServiceUrl } from "./binding";
import { AgentSessionMissingError, AgentUncertainError } from "./errors";
import type { NativeInboxItem, NativeMessage, NativeSession, NativeToolOccurrence, PublicClient, ResolvedAgentService } from "./opencode-adapter";

// Per-HTTP-request transport timeout. It neither interrupts model execution nor imposes an effort budget.
const requestOptions = () => ({signal:AbortSignal.timeout(10_000)});
async function request<T>(action: () => Promise<T>): Promise<T> {
  try { return await action(); }
  catch (error) {
    if (error instanceof AgentBindingError) throw error;
    if (isSessionNotFoundError(error)) throw new AgentSessionMissingError("Native session is absent");
    throw new AgentUncertainError("Native request outcome is uncertain");
  }
}

function session(value: SessionInfo): NativeSession {
  if (!value.metadata) throw new AgentUncertainError("Native session identity is incomplete");
  const permissions = (value.permissions ?? []).map(rule => ({action:rule.action,resource:rule.resource,effect:rule.effect}));
  return {id:value.id,...(value.location ? {location:{directory:value.location.directory}} : {}),...(value.model ? {model:{...value.model}} : {}),
    ...(value.agent === undefined ? {} : {agent:value.agent}),permissions,metadata:{...value.metadata},
    ...(value.parentID || value.fork || value.revert || value.time?.archived ? {unsafe:true} : {})};
}

function inboxItem(value: SessionInboxInfo): NativeInboxItem {
  if (value.type !== "user") return {id:value.id,sessionID:value.sessionID,type:"other",nativeType:value.type,time:{created:value.time.created}};
  if (value.payload.files?.length || value.payload.agents?.length || value.payload.skills?.length || Object.keys(value.payload.metadata ?? {}).length) throw new AgentBindingError("Unexpected native inbox context");
  return {id:value.id,sessionID:value.sessionID,type:"user",payload:{text:value.payload.text},delivery:value.delivery,time:{created:value.time.created}};
}

function assistant(value: Extract<SessionMessageInfo,{type:"assistant"}>, exportTools: boolean): NativeMessage {
  if (!Array.isArray(value.content)) throw new AgentBindingError("Unexpected native assistant context");
  const content: {type:"text";text:string}[] = [];
  const toolCalls: NativeToolOccurrence[] = [];
  let unsafe = false, hasTools = false, toolIdentityInvalid = false;
  for (const item of value.content) {
    if (!item || typeof item !== "object") { unsafe = true; continue; }
    switch (item.type) {
      case "text":
        if (typeof item.text !== "string") unsafe = true;
        else content.push({type:"text",text:item.text});
        break;
      case "reasoning": break; // Known private reasoning is not application output.
      case "tool": {
        hasTools = true;
        if (!exportTools) break;
        const state = item.state?.status;
        if (typeof item.id !== "string" || !item.id || typeof item.name !== "string" || !item.name || !state) { toolIdentityInvalid = true; break; }
        // Native `executed:false` plus an explicit terminal error and no executor start is positive non-execution.
        toolCalls.push({id:item.id,name:item.name,state:state === "error" && item.executed === false && item.time?.ran === undefined ? "not-executed" : state});
        break;
      }
      default: break; // Opaque native parts are not application reply text.
    }
  }
  return {id:value.id,type:"assistant",time:{created:value.time.created,...(value.time.completed === undefined ? {} : {completed:value.time.completed})},
    content,...(hasTools ? {hasTools:true as const,...(exportTools && !toolIdentityInvalid ? {toolCalls} : {})} : {}),...(value.finish === undefined ? {} : {finish:value.finish}),
    ...(value.error ? {error:true} : {}),...(unsafe ? {unsafe:true} : {})};
}

function message(value: SessionMessageInfo, exportTools: boolean): NativeMessage {
  if (value.type === "user") return {id:value.id,type:"user",text:value.text,time:{created:value.time.created},
    ...(value.files?.length || value.agents?.length || value.skills?.length || Object.keys(value.metadata ?? {}).length ? {unsafe:true} : {})};
  if (value.type === "idle") return {id:value.id,type:"idle",time:{created:value.time.created},outcome:value.outcome,...(value.error ? {error:true} : {})};
  if (value.type === "assistant") return assistant(value,exportTools);
  // Do not silently discard synthetic inputs, compaction, switches, shells, or other untracked native context.
  return {id:value.id,type:"other",nativeType:value.type,time:{created:value.time.created},
    ...(exportTools && value.type === "agent-switched" && value.previous === undefined ? {agent:value.agent} : {}),
    ...(exportTools && value.type === "model-switched" && value.previous === undefined ? {model:value.model} : {}),
    ...(exportTools && value.type === "location-switched" && !value.previous ? {directory:value.location.directory} : {})};
}

function connectionHeaders(config: ResolvedAgentService): Headers {
  try {
    const headers = new Headers(config.headers);
    if (config.token !== undefined) {
      if (headers.has("authorization") || !config.token.trim() || /[\r\n\0]/.test(config.token)) throw new AgentBindingError();
      headers.set("authorization",`Bearer ${config.token}`);
    }
    return headers;
  } catch { throw new AgentBindingError("Invalid service authentication configuration"); }
}

/** Actual maintained promise client; the facade only projects decoded SDK types, not fabricated wire APIs. */
export function createPublicClient(config: ResolvedAgentService): PublicClient {
  const url = validateServiceUrl(config.url);
  const headers = connectionHeaders(config);
  const client = OpenCode.make({baseUrl:url,headers});
  return {
    serviceUrl:url,
    serverInfo:() => request(async () => { const info = await client.server.info(requestOptions()); return {version:info.version}; }),
    sessionCreate:input => request(async () => session(await client.session.create(input,requestOptions()))),
    sessionGet:input => request(async () => session(await client.session.get(input,requestOptions()))),
    protectExportSession:({sessionID}) => request(async () => {
      const owned = await client.session.get({sessionID},requestOptions());
      if (owned.id !== sessionID || !owned.location?.directory) throw new AgentBindingError("Native Export RPC location is unavailable");
      const {output}: {output?: unknown} = await client.rpc.call({rpcID:"thoughtloom_export",method:"protect_session",
        location:{directory:owned.location.directory},input:{sessionId:sessionID}},requestOptions());
      if (output === null || typeof output !== "object" || Array.isArray(output) || Object.keys(output).length !== 0) {
        throw new AgentBindingError("Native Export protection RPC did not attest protection");
      }
    }),
    instructionList:input => request(async () => (await client.experimental.session.instructions.entry.list(input,requestOptions())).map(({key,value}) => ({key,value}))),
    instructionPut:input => request(() => client.experimental.session.instructions.entry.put(input,requestOptions())),
    instructionRemove:input => request(() => client.experimental.session.instructions.entry.remove(input,requestOptions())),
    prompt:input => request(async () => { const receipt=inboxItem(await client.session.prompt({sessionID:input.sessionID,id:input.id,text:input.text},requestOptions()));
      if (receipt.type !== "user") throw new AgentBindingError("Unexpected native admission receipt"); return receipt; }),
    inbox:input => request(async () => (await client.session.inbox.list(input,requestOptions())).map(inboxItem)),
    history:({exportTools,...input}) => request(async () => {
      const page = await client.message.list(input,requestOptions());
      return {data:page.data.map(item => message(item,exportTools === true)),cursor:page.cursor.next == null ? {} : {next:page.cursor.next}};
    }),
    active:() => request(() => client.session.active(requestOptions())),
    cancelInbox:input => request(() => client.session.inbox.cancel(input,requestOptions())),
    interrupt:input => request(() => client.session.interrupt({...input,resume:false},requestOptions())),
  };
}
