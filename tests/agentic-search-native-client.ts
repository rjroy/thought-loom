import type { Database } from "bun:sqlite";
import type { ConfiguredRunWorker } from "../src/agent/configured-worker";
import type { InboxItem, NativeMessage, NativeSession, PublicClient } from "../src/agent/opencode-adapter";
import type { AgentConfig } from "../src/daemon/agent-config";
import { nativeWorkflowDigest, type NativeWorkflowDispatch, type NativeWorkflowModelContext, type NativeWorkflowResultWitness, type NativeWorkflowToolCall } from "../src/domain/native-workflow-tools";
import { protocolJson } from "../src/domain/run-protocol";
import { record } from "../src/domain/validation";
import { readRun } from "../src/storage/run-record";
import { immediate } from "../src/storage/transaction";
import { ScriptedClient, config } from "./agentic-search-capability-fixture";

const callbackToken = "owned-search-callback-token-0123456789";
export const nativeSearchConfig: AgentConfig = {...config,exportTools:{callbackToken}};
export const nativeSearchService = "http://127.0.0.1:44991";
export type NativeSearchProgram = (tools: {
  readonly call: (tool: string, args: unknown) => Promise<unknown>;
  readonly probe: (tool: string, args: unknown) => Promise<string | null>;
  readonly input: Parameters<PublicClient["prompt"]>[0];
  readonly agent: string;
}) => Promise<void> | void;
interface ToolCallbacks {
  dispatch(sessionId: string): Promise<NativeWorkflowDispatch>;
  authorize(context: NativeWorkflowModelContext): Promise<boolean>;
  invoke(call: NativeWorkflowToolCall): Promise<string | null>;
}
const submit = "thoughtloom_submit_search_reply";

export function nativeReply(reply: string): NativeSearchProgram {
  return async ({call}) => { await call(submit,{reply,disposition:"done",sourceThoughtIds:[]}); };
}

export function nativeDiscovery(reply: string, afterDiscovery?: () => Promise<void>): NativeSearchProgram {
  return async ({call}) => {
    const page = record(await call("thoughtloom_find_thoughts",{query:"cobalt",authors:[],kinds:[],from:null,until:null,sort:"oldest",limit:25,cursor:null}));
    const first = Array.isArray(page.items) ? record(page.items[0]) : null;
    if (typeof first?.id !== "string" || first.id !== "target") throw new Error("Fixture candidate was not selected from scoped retrieval");
    const {id} = first;
    const full = record(await call("thoughtloom_read_thought",{id}));
    if (record(full.thought).id !== id) throw new Error("Fixture full read differs from candidate");
    const receipt = record(await call("thoughtloom_add_discovery",{thoughtId:id,why:"A useful recorded thought",evidenceThoughtIds:[]}));
    if (receipt.outcome !== "added") throw new Error("Fixture discovery was not committed");
    await afterDiscovery?.();
    await call(submit,{reply,disposition:"done",sourceThoughtIds:[id]});
  };
}

/** One fake OpenCode admission and real broker calls. Each call sees the exact previous tool result bytes. */
export class NativeSearchClient extends ScriptedClient {
  private callbacks?: ToolCallbacks;
  private readonly protectedSessions = new Set<string>();
  constructor(private readonly program: NativeSearchProgram) { super(() => { throw new Error("Native Search must not use an assistant envelope"); }); }
  connect(worker: ConfiguredRunWorker): void {
    const broker = worker.workflowToolBroker, guard = worker.assertExportCallbackLive.bind(worker);
    this.callbacks = {dispatch:async sessionId => broker.dispatch(sessionId,nativeSearchService,guard),
      authorize:async context => broker.authorize(context,nativeSearchService,guard),invoke:async call => broker.invoke(call,nativeSearchService,guard)};
  }
  connectDaemon(url: string): void {
    const post = (endpoint: string, input: object) => fetch(new URL(`/internal/opencode/v1/${endpoint}`,url),{method:"POST",
      headers:{authorization:`Bearer ${callbackToken}`,"content-type":"application/json"},body:JSON.stringify(input),signal:AbortSignal.timeout(3000)});
    this.callbacks = {
      dispatch:async sessionId => {
        const result = await post("dispatch",{sessionId});
        if (!result.ok) throw new Error(`Fixture dispatch callback failed: ${result.status}`);
        return await result.json() as NativeWorkflowDispatch;
      },
      authorize:async context => (await post("model-context",context)).status === 204,
      invoke:async call => {
        const result = await post("tool-call",call);
        if (result.status === 403) { await result.body?.cancel(); return null; }
        if (!result.ok) throw new Error(`Fixture tool callback failed: ${result.status}`);
        const {content} = await result.json() as {content:string};
        return content;
      },
    };
  }

  override async sessionCreate(input: Parameters<PublicClient["sessionCreate"]>[0]): Promise<NativeSession> {
    const base = await super.sessionCreate(input);
    const session = {...base,...(input.agent === undefined ? {} : {agent:input.agent})};
    this.sessions.set(input.id,session);
    return session;
  }
  async protectExportSession({sessionID}: {readonly sessionID:string}): Promise<void> {
    if (!this.sessions.has(sessionID) || (await this.owner().dispatch(sessionID)).state !== "prepared") {
      throw new Error("Fixture protection requires an owned prepared reservation");
    }
    this.protectedSessions.add(sessionID);
  }
  override async prompt(input: Parameters<PublicClient["prompt"]>[0]): Promise<InboxItem> {
    const broker = this.owner();
    await this.beforePrompt?.();
    const messages = this.messages.get(input.sessionID);
    if (!messages || !this.protectedSessions.has(input.sessionID)) throw new Error("Fixture prompt requires a protected native session");
    this.prompts.push(input);
    messages.push({id:input.id,type:"user",time:{created:10},text:input.text});
    let tick = 10, index = 0;
    const witnesses: NativeWorkflowResultWitness[] = [];
    const active = () => broker.dispatch(input.sessionID);
    const dispatch = await active();
    if (dispatch.state === "active") {
      if (dispatch.promptId !== input.id || dispatch.inputSha256 !== nativeWorkflowDigest(input.text)) throw new Error("Fixture dispatch doesn't own the exact input");
      try {
        const invoke = async (tool: string, args: unknown, probe: boolean) => {
          const current = await active();
          if (current.state !== "active") return null; // A Stop/Delete may win while the fake model is waiting.
          if (current.tools.includes(tool) === probe) throw new Error("Fixture program used the wrong tool mode");
          const requestId = `request-${input.id}-${++index}`, messageId = `assistant-${input.id}-${index}`, toolCallId = `call-${index}`;
          const key = {sessionId:input.sessionID,promptId:input.id,requestId};
          if (!await broker.authorize({...key,results:[...witnesses]})) throw new Error("Fixture model context was not authorized");
          const result = await broker.invoke({...key,messageId,toolCallId,tool,arguments:args});
          if (probe) return result;
          ++tick;
          messages.push({id:messageId,type:"assistant",time:{created:tick,completed:tick},content:[],
            finish:"tool-calls",hasTools:true,toolCalls:[{id:toolCallId,name:tool,state:result === null ? "error" : "completed"}]});
          if (result === null) return null;
          witnesses.push({messageId,toolCallId,contentSha256:nativeWorkflowDigest(result)});
          return result;
        };
        await this.program({input,agent:dispatch.agent,probe:(tool,args) => invoke(tool,args,true),call:async (tool,args) => {
          const result = await invoke(tool,args,false);
          const parsed:unknown = result === null ? null : JSON.parse(result);
          return parsed;
        }});
      } catch (error) { this.scriptErrors.push(error); throw error; }
    }
    if ((await active()).state === "active") {
      ++tick;
      messages.push({id:`assistant-${input.id}`,type:"assistant",time:{created:tick,completed:tick},content:[{type:"text",text:"Untrusted assistant prose."}],finish:"stop"},
        {id:`idle-${input.id}`,type:"idle",time:{created:tick+1},outcome:"succeeded"});
    } else messages.push({id:`idle-${input.id}`,type:"idle",time:{created:tick+1},outcome:"interrupted"});
    if (this.dropNextAck) { this.dropNextAck = false; throw new Error("owned lost acknowledgement"); }
    return {id:input.id,sessionID:input.sessionID,type:"user",payload:{text:input.text},delivery:"queue",time:{created:10}};
  }
  override async history(input: Parameters<PublicClient["history"]>[0]): ReturnType<PublicClient["history"]> {
    const result = await super.history(input);
    // Match the real decoder: tool identity is not available in the legacy history projection.
    if (input.exportTools === true) return result;
    return {...result,data:result.data.map((message): NativeMessage => {
      if (message.type !== "assistant") return message;
      const {toolCalls: _toolCalls,...redacted} = message;
      return redacted;
    })};
  }
  private owner(): ToolCallbacks {
    if (!this.callbacks) throw new Error("Native fixture has no connected callbacks");
    return this.callbacks;
  }
}

/** Only explicit historical cleanup tests seed pre-tool relay journals. No current run uses this path. */
export function seedLegacySearchAdmission(db: Database, runId: string, client: ScriptedClient, submitOwner: string, setupOwner: string | null,
  promptCount = 1): void {
  const run = readRun(db,runId);
  if (!run) throw new Error("Historical Search fixture has no admission");
  const model = {model:config.model,location:{directory:config.directory},permissions:[{action:"*",resource:"*",effect:"deny"}] as const};
  immediate(db,() => {
    db.run(`INSERT INTO agent_bindings(run_id,session_id,service_url,directory,model_json,permissions_json,protocol_version,execution_owner_id)
      VALUES (?,?,?,?,?,?,1,?)`,[runId,run.sessionId,nativeSearchService,config.directory,protocolJson(model.model),protocolJson(model.permissions),setupOwner]);
    const history: NativeMessage[] = [];
    for (let position = 0; position < promptCount; position++) {
      const promptId = position === 0 ? run.promptId : `legacy-relay-${runId}-${position}`;
      const input = `Synthetic historic prompt ${position}`;
      if (position > 0) db.run("INSERT INTO run_steps(run_id,position,prompt_id,state) VALUES (?,?,?,'prepared')",[runId,position,promptId]);
      db.run("UPDATE run_steps SET input=? WHERE run_id=? AND prompt_id=?",[input,runId,promptId]);
      db.run("UPDATE run_steps SET state='submitting',submit_owner=? WHERE run_id=? AND prompt_id=?",[submitOwner,runId,promptId]);
      if (position + 1 < promptCount) db.run(`UPDATE run_steps SET state='processed',native_state='completed',envelope_json=?,result_json=?
        WHERE run_id=? AND prompt_id=?`,[protocolJson({version:1,kind:"request",request:{capability:"readThought",arguments:{id:"target"}}}),
        protocolJson({type:"thought",thought:null}),runId,promptId]);
      const time = 10 + position*3;
      history.push({type:"user",id:promptId,text:input,time:{created:time}},
        {type:"assistant",id:`assistant-${promptId}`,time:{created:time+1,completed:time+1},content:[{type:"text",text:"Historic envelope"}],finish:"stop"},
        {type:"idle",id:`idle-${promptId}`,time:{created:time+2},outcome:"succeeded"});
      client.prompts.push({id:promptId,text:input,sessionID:run.sessionId});
    }
    db.run("UPDATE runs SET status='uncertain' WHERE id=?",[runId]);
    client.sessions.set(run.sessionId,{id:run.sessionId,...model,metadata:{owner:"thoughtloom",runId,protocolVersion:"1"}});
    client.messages.set(run.sessionId,history);
  });
}
