import { expect, test } from "bun:test";
import { initialWorkerPrompt } from "../src/agent/worker-prompts";
import { nativeWorkflowPermissions } from "../src/domain/native-workflow-tools";
import type { RunRecord } from "../src/domain/run";
import { mediaThought } from "./fixtures/media-source";
import { mediaPathFixture, pathBinding } from "./fixtures/media-path-worker";
import { admitMediaTitleClear, asyncMediaWeaveFixture, mediaNeighbor, type MediaWeaveFixture } from "./fixtures/media-weave";
import type { NativeWorkflowTestScript } from "./fixtures/evolve-native-client";
import { nativeCompletion, nativeWorkflowWorker } from "./fixtures/native-workflow-worker";

const cases = ["capture","evolve","media regeneration"] as const;
function admit(f: MediaWeaveFixture, kind: typeof cases[number]) {
  const run = kind === "media regeneration" ? admitMediaTitleClear(f) : kind === "capture"
    ? f.ops.admitWeave("user",{subjectId:mediaNeighbor.id,triggerId:"capture:required-title"})
    : f.admissions.admit("user","evolve",{parentId:mediaNeighbor.id,text:"An untitled contribution"}).run;
  const subjectId = kind === "media regeneration" ? mediaThought.id : kind === "capture" ? mediaNeighbor.id : run.inputThoughtId;
  if (!subjectId) throw new Error("Expected native run's fixed subject");
  return {run,subjectId};
}
async function execute(f: MediaWeaveFixture, run: RunRecord, script: NativeWorkflowTestScript) {
  const {instance,client} = nativeWorkflowWorker(f.db,f.sources,"/tmp/opencode/owned-native-title",script);
  try {
    for (let i=0;i<24 && !["completed","failed"].includes(f.runs.get(run.id)?.status ?? "");i++) await instance.tick(run.id);
    expect(client.scriptErrors).toEqual([]);
    expect(client.prompts).toHaveLength(1);
    const initial = client.prompts[0];
    if (!initial) throw new Error("Expected one native title prompt");
    return initial.text;
  } finally { instance.pause(); await instance.drain(); }
}
const finishTool = (run: RunRecord) => run.kind === "weave" ? "thoughtloom_complete_weave" : "thoughtloom_complete_evolve";

test.each(cases)("%s cannot complete successfully while its subject has no title", kind => asyncMediaWeaveFixture(async f => {
  const {run,subjectId} = admit(f,kind);
  expect(f.store.getThought(subjectId)?.title).toBeNull();
  await execute(f,run,turn => nativeCompletion(turn,finishTool(run),{reply:"No title was generated"}));
  expect(f.runs.get(run.id)?.status).toBe("failed");
  expect(f.store.getThought(subjectId)?.title).toBeNull();
  expect(f.runs.reply(run.id)?.state).not.toBe("complete");
}));

test("initial media capture prompt requires a title as well as source interpretation", async () => mediaPathFixture(async f => {
  const run = f.ops.admitWeave("user",{subjectId:f.source.id,triggerId:`media-import:${f.source.mediaSource.id}`});
  const binding = {...pathBinding(run,f.directory),workflowAgent:"thoughtloom-weaver" as const,permissions:nativeWorkflowPermissions([
    "thoughtloom_title_fill","thoughtloom_interpretation","thoughtloom_complete_weave",
  ],true)};
  const prompt = initialWorkerPrompt({job:{kind:"weave",subjectId:f.source.id,purpose:"ordinary"},
    thoughts:[f.source],connections:[],responses:[]},binding,[{thoughtId:f.source.id,path:f.path}]);
  const rendered = JSON.parse(prompt) as {role:string;instructions:string[]};
  const guidance = [rendered.role,...rendered.instructions].join(" ");
  expect(guidance).toMatch(/(?:must|required|always)[^.]*title|title[^.]*(?:must|required)/i);
  expect(guidance).toMatch(/interpretation/i);
},null));

test("a concurrent user title satisfies regeneration without being overwritten", () => asyncMediaWeaveFixture(async f => {
  const run = admitMediaTitleClear(f);
  await execute(f,run,turn => {
    f.titles.setUser("user",mediaThought.id,"A user title");
    return nativeCompletion(turn,"thoughtloom_complete_weave",{reply:"Title already supplied"});
  });
  expect(f.runs.get(run.id)?.status).toBe("completed");
  expect(f.store.getThought(mediaThought.id)).toMatchObject({title:"A user title",titleAuthor:"user"});
}));

test.each(cases)("%s prompt requires an absent title rather than making it optional", kind => asyncMediaWeaveFixture(async f => {
  const {run} = admit(f,kind);
  const input = await execute(f,run,turn => nativeCompletion(turn,finishTool(run),{reply:"No title was generated"}));
  const rendered = JSON.parse(input) as {role:string;instructions:string[]};
  const guidance = [rendered.role,...rendered.instructions].join(" ");
  expect(guidance).toMatch(/(?:must|required|always)[^.]*title|title[^.]*(?:must|required)/i);
  expect(guidance).not.toMatch(/(?:title[^.]*when warranted|no title fill is warranted)/i);
}));
