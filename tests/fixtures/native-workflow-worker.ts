import { expect } from "bun:test";
import type { Database } from "bun:sqlite";
import { OpenCodeAdapter } from "../../src/agent/opencode-adapter";
import { RunWorker, type ConnectionScreeningPort } from "../../src/agent/worker";
import { createExportToolRoutes } from "../../src/daemon/export-tool-routes";
import { nativeWorkflowPermissions } from "../../src/domain/native-workflow-tools";
import type { RunSources } from "../../src/domain/run";
import { SqliteExportTools } from "../../src/storage/export-tools";
import { readNativeWorkflowPolicy } from "../../src/storage/native-workflow-tools-schema";
import { EvolveNativeClient, type NativeWorkflowTestScript, type NativeWorkflowTestTurn } from "./evolve-native-client";

export const ownedWorkflowService = "http://127.0.0.1:44991";
export const ownedWorkflowToken = "test-owned-workflow-callback-0123456789";

/** Actual worker, binding and Hono callback app, with only OpenCode and optional media I/O replaced. */
export function nativeWorkflowWorker(db: Database, sources: RunSources, directory: string, script: NativeWorkflowTestScript,
  options: {screening?:ConnectionScreeningPort;mediaPath?:(sourceId:string) => Promise<string>;client?:EvolveNativeClient} = {}) {
  const client = options.client ?? new EvolveNativeClient((path,body) => Promise.resolve(routes.request(path,{
    method:"POST",headers:{authorization:`Bearer ${ownedWorkflowToken}`,"content-type":"application/json"},body:JSON.stringify(body),
  })),script);
  const instance = new RunWorker({db,...sources,workflowTools:"available",connectionScreening:options.screening,mediaPath:options.mediaPath,
    bindingFor:run => {
      const policy = readNativeWorkflowPolicy(db,run.id);
      if (!policy) throw new Error("Missing native workflow policy in test fixture");
      return {sessionId:run.sessionId,serviceUrl:ownedWorkflowService,location:{directory},
        model:{providerID:"fixture",id:"native-workflow"},protocolVersion:1,
        workflowAgent:policy.agent,permissions:nativeWorkflowPermissions(policy.tools,policy.nativeTools === true)};
    },native:bindings => new OpenCodeAdapter(client,bindings,bindings.assertActive.bind(bindings),sources.logger)});
  const routes = createExportToolRoutes({token:ownedWorkflowToken,tools:new SqliteExportTools(db,sources.logger),
    workflows:instance.workflowToolBroker,resolveMedia:(run,source) => instance.resolveNativeMedia(run,source),
    service:async () => ownedWorkflowService,assertServing:() => {},assertLive:id => instance.assertExportCallbackLive(id)});
  return {instance,client};
}

export async function nativeTool(turn: NativeWorkflowTestTurn, name: string, args: object): Promise<unknown> {
  const result = await turn.call(name,args);
  expect(result.status).toBe(200);
  return JSON.parse(result.content ?? "null");
}

export async function nativeCompletion(turn: NativeWorkflowTestTurn, tool: "thoughtloom_complete_weave" | "thoughtloom_complete_evolve", args: object) {
  expect(await nativeTool(turn,tool,args)).toEqual({ok:true,status:"staged"});
}
