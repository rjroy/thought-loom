import { expect } from "bun:test";
import { AgentSessionMissingError } from "../../src/agent/errors";
import type { InboxItem, NativeMessage, NativeSession, PublicClient } from "../../src/agent/opencode-adapter";
import { nativeWorkflowDigest, type NativeWorkflowResultWitness } from "../../src/domain/native-workflow-tools";
import { record } from "../../src/domain/validation";

type Prompt = Parameters<PublicClient["prompt"]>[0];
export type NativeWorkflowTestCallback = (endpoint: string, body: object) => Promise<Response>;
type Speaker = "user" | "ai";
type Selection = { speaker: Speaker; text: string; parentSelection?: number; source?: "passage" | "synthesis"; sourceTurnId?: string };
export interface NativeIdeasReply {
  readonly reply: string;
  readonly selections: readonly Selection[];
  readonly earlySave?: { speaker: Speaker; text: string; parentId: string };
  readonly refusal?: string;
}
interface ScriptedTool {
  readonly name: string;
  readonly args: object;
  readonly response: object;
}
export interface NativeWorkflowTestTurn {
  readonly input: Prompt;
  readonly tools: readonly string[];
  call(name: string, args: object, reportFencedOccurrence?: boolean): Promise<{status:number;content:string | null}>;
}
export type NativeWorkflowTestScript = (turn: NativeWorkflowTestTurn) => Promise<"failed" | "interrupted" | void>;

function weaveTools(text: string, allowed: readonly string[]): ScriptedTool[] {
  const context = record(record(JSON.parse(text)).context), job = record(context.job);
  if (job.kind !== "weave" || !Array.isArray(context.thoughts)) throw new Error("Expected native Weave context");
  const thoughts: unknown[] = context.thoughts;
  const subject = thoughts.map(record).find(thought => thought.id === job.subjectId);
  if (!subject) throw new Error("Fixture Weaver has no fixed subject");
  const result: ScriptedTool[] = [];
  if (allowed.includes("thoughtloom_title_fill") && subject.title === null) {
    result.push({name:"thoughtloom_title_fill",args:{title:"Owned generated title"},response:{type:"title-fill",status:"filled"}});
  }
  result.push({name:"thoughtloom_complete_weave",args:job.purpose === "daily-review"
    ? {titleCheck:"complete",connectionCheck:"complete"} : {reply:"No additional findings."},response:{ok:true,status:"staged"}});
  return result;
}

function ideasTools(plan: NativeIdeasReply): ScriptedTool[] {
  const tools: ScriptedTool[] = [];
  if (plan.earlySave) tools.push({name:"thoughtloom_save_idea",args:plan.earlySave,
    response:{receipt:expect.objectContaining({...plan.earlySave,selectedBy:"ai"})}});
  tools.push({name:"thoughtloom_submit_ideas_reply",args:{reply:plan.reply,selections:plan.selections},
    response:plan.refusal === undefined ? {ok:true,status:"staged"} : {ok:false,code:plan.refusal}});
  return tools;
}

/** Fake OpenCode/plugin pair: real owned HTTP callbacks, exact per-request result digests, decoded native history. */
export class EvolveNativeClient implements PublicClient {
  readonly sessions = new Map<string,NativeSession>();
  readonly prompts: Prompt[] = [];
  readonly scriptErrors: unknown[] = [];
  readonly replies: NativeIdeasReply[] = [];
  readonly interrupts = new Set<string>();
  readonly messages = new Map<string,NativeMessage[]>();
  readonly receipts: {tool:string;content:string}[] = [];
  historyMode: "normal" | "empty" = "normal";
  dropNextAck = false;
  private readonly executing = new Set<string>();
  private readonly protected = new Set<string>();
  private readonly held = new Map<string,readonly NativeMessage[]>();
  private holding = false;
  constructor(private readonly callback: NativeWorkflowTestCallback, private readonly script?: NativeWorkflowTestScript) {}

  set holdOutput(value: boolean) {
    this.holding = value;
    if (!value) {
      for (const [sessionID,terminal] of this.held) this.messages.get(sessionID)?.push(...terminal);
      this.held.clear();
    }
  }
  hasHeldOutput(runId: string): boolean {
    return [...this.held.keys()].some(id => this.sessions.get(id)?.metadata.runId === runId);
  }
  async serverInfo() { return {version:"99.0.0-fixture"}; }
  async sessionCreate(input: Parameters<PublicClient["sessionCreate"]>[0]): Promise<NativeSession> {
    if (!["thoughtloom-weaver","thoughtloom-ideas","thoughtloom-evolve","thoughtloom-search"].includes(input.agent ?? "")) {
      throw new Error("Unexpected configured fixture role");
    }
    this.sessions.set(input.id,input);
    this.messages.set(input.id,[]);
    return input;
  }
  async sessionGet({sessionID}: {sessionID:string}): Promise<NativeSession> {
    const session = this.sessions.get(sessionID);
    if (!session) throw new AgentSessionMissingError("Owned fixture session absent");
    return session;
  }
  async protectExportSession({sessionID}: {sessionID:string}): Promise<void> {
    try {
      const response = await this.callback("/dispatch",{sessionId:sessionID});
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({state:"prepared"});
      this.protected.add(sessionID);
    } catch (error) { this.scriptErrors.push(error); throw error; }
  }
  async prompt(input: Prompt): Promise<InboxItem> {
    const {id:promptId,sessionID:sessionId,text} = input;
    try {
      const session = await this.sessionGet({sessionID:sessionId}), messages = this.messages.get(sessionId);
      if (!messages || !this.protected.has(sessionId) || messages.length !== 0) throw new Error("Expected one fresh protected fixture prompt");
      this.prompts.push(input);
      this.executing.add(sessionId);
      messages.push({id:promptId,type:"user",time:{created:10},text});
      const response = await this.callback("/dispatch",{sessionId});
      expect(response.status).toBe(200);
      const dispatch = record(await response.json());
      expect(dispatch).toMatchObject({state:"active",agent:session.agent,promptId,inputSha256:nativeWorkflowDigest(text)});
      if (!Array.isArray(dispatch.tools)) throw new Error("No native tools were advertised");
      const allowed: string[] = dispatch.tools.map((tool: unknown) => {
        if (typeof tool !== "string") throw new Error("Unexpected advertised tool");
        return tool;
      });
      const witnesses: NativeWorkflowResultWitness[] = [];
      let index = 0;
      const call = async (name: string, args: object, reportFencedOccurrence = false) => {
        index++;
        const key = {sessionId,promptId,requestId:`request-${index}`}, messageId = `${promptId}-tool-${index}`, toolCallId = `call-${index}`;
        expect((await this.callback("/model-context",{...key,results:witnesses})).status).toBe(204);
        const result = await this.callback("/tool-call",{...key,messageId,toolCallId,tool:name,arguments:args});
        if (result.status !== 200) {
          if (reportFencedOccurrence) {
            const created = nextTime(messages);
            messages.push({id:messageId,type:"assistant",time:{created,completed:created+1},content:[],hasTools:true,
              finish:"tool-calls",toolCalls:[{id:toolCallId,name,state:"error"}]});
          }
          return {status:result.status,content:null};
        }
        const content = record(await result.json()).content;
        if (typeof content !== "string") throw new Error("Native callback did not return result bytes");
        this.receipts.push({tool:name,content});
        witnesses.push({messageId,toolCallId,contentSha256:nativeWorkflowDigest(content)});
        const created = nextTime(messages);
        messages.push({id:messageId,type:"assistant",time:{created,completed:created+1},content:[],hasTools:true,
          finish:"tool-calls",toolCalls:[{id:toolCallId,name,state:"completed"}]});
        return {status:result.status,content};
      };
      let outcome: "succeeded" | "failed" | "interrupted" = "succeeded";
      if (this.script) outcome = await this.script({input,tools:allowed,call}) ?? "succeeded";
      else {
        const calls = session.agent === "thoughtloom-weaver" ? weaveTools(text,allowed) : this.plannedIdeas(text);
        for (const {name,args,response:expected} of calls) {
          expect(allowed).toContain(name);
          const result = await call(name,args);
          expect(result.status).toBe(200);
          expect(JSON.parse(result.content ?? "null")).toEqual(expected);
        }
      }
      if (outcome === "succeeded") {
        expect((await this.callback("/model-context",{sessionId,promptId,requestId:"request-farewell",results:witnesses})).status).toBe(204);
      }
      const created = nextTime(messages);
      const terminal: NativeMessage[] = [
        {id:`${promptId}-final`,type:"assistant",time:{created,completed:created+1},
          content:[{type:"text",text:"Ordinary assistant prose is not the saved reply."}],finish:"stop"},
        {id:`${promptId}-idle`,type:"idle",time:{created:created+2},outcome},
      ];
      if (this.holding) this.held.set(sessionId,terminal);
      else messages.push(...terminal);
    } catch (error) { this.scriptErrors.push(error); throw error; }
    finally { this.executing.delete(sessionId); }
    if (this.dropNextAck) {
      this.dropNextAck = false;
      throw new Error("Owned lost native admission acknowledgement");
    }
    return {id:promptId,sessionID:sessionId,type:"user",payload:{text},delivery:"queue",time:{created:10}};
  }
  private plannedIdeas(text: string): ScriptedTool[] {
    const input = record(JSON.parse(text));
    expect(input.kind).toBe("ideas-job");
    expect(text).toContain("thoughtloom_submit_ideas_reply");
    expect(text).not.toContain("Return exactly one complete JSON object");
    const plan = this.replies.shift();
    if (!plan) throw new Error("Unexpected selective execution");
    return ideasTools(plan);
  }
  async history({sessionID}: {sessionID:string}) {
    return {data:this.historyMode === "empty" ? [] : [...(this.messages.get(sessionID) ?? [])],cursor:{}};
  }
  async active() { return Object.fromEntries([...this.executing,...this.held.keys()].map(id => [id,{}])); }
  async inbox() { return []; }
  async cancelInbox(): Promise<never> { throw new Error("Unexpected fixture inbox cancellation"); }
  // The held job may still return a late success, even when the RPC acknowledges the interrupt request.
  async interrupt({sessionID}: {sessionID:string}) {
    this.interrupts.add(sessionID);
    return {interrupted:true};
  }
  async instructionList(_input: Parameters<PublicClient["instructionList"]>[0]): ReturnType<PublicClient["instructionList"]> { throw new Error("Unexpected fixture instruction list"); }
  async instructionPut(_input: Parameters<PublicClient["instructionPut"]>[0]): Promise<void> { throw new Error("Unexpected fixture instruction put"); }
  async instructionRemove(_input: Parameters<PublicClient["instructionRemove"]>[0]): Promise<void> { throw new Error("Unexpected fixture instruction remove"); }
}

function nextTime(messages: readonly NativeMessage[]): number {
  return (messages.at(-1)?.time.created ?? 0) + 10;
}
