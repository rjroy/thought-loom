import { expect, test } from "bun:test";
import { isApplicationTool, isNativeTool, isProfile, nativeToolsAllowed, profileAllows, profiles, schemas } from "./profiles";

test("profile grants are explicit and all named tools have schemas", () => {
  for (const [name, tools] of Object.entries(profiles)) {
    expect(isProfile(name)).toBe(true);
    expect(new Set(tools).size).toBe(tools.length);
    for (const tool of tools) expect(Object.hasOwn(schemas, tool)).toBe(true);
  }
  expect(profileAllows("thoughtloom-search", "thoughtloom_development")).toBe(false);
  expect(profileAllows("thoughtloom-weaver", "thoughtloom_development")).toBe(false);
  expect(profileAllows("thoughtloom-evolve", "thoughtloom_interpretation")).toBe(false);
  expect(profileAllows("thoughtloom-ideas", "thoughtloom_save_idea")).toBe(true);
});

test("only writing profiles can receive native catalog grants; reserved names cannot impersonate native tools", () => {
  expect(nativeToolsAllowed("thoughtloom-export")).toBe(false);
  expect(nativeToolsAllowed("thoughtloom-search")).toBe(false);
  expect(nativeToolsAllowed("thoughtloom-weaver")).toBe(true);
  expect(nativeToolsAllowed("thoughtloom-evolve")).toBe(true);
  expect(nativeToolsAllowed("thoughtloom-ideas")).toBe(true);
  expect(isApplicationTool("thoughtloom_read_thought")).toBe(true);
  expect(isNativeTool("thoughtloom_fake")).toBe(false);
  expect(isNativeTool("shell")).toBe(true);
  expect(isNativeTool("subagent")).toBe(true);
  expect(isNativeTool("task")).toBe(false);
  expect(isNativeTool("execute")).toBe(false);
});

test("completion and effect schemas expose only model-owned arguments", () => {
  expect(schemas.thoughtloom_submit_search_reply.required).toEqual(["reply", "disposition", "sourceThoughtIds"]);
  expect(schemas.thoughtloom_development.required).toEqual(["parentId", "text", "sourceIds"]);
  expect(schemas.thoughtloom_connection.required).toEqual(["fromId", "toId", "category", "explanation", "sourceIds"]);
  expect(schemas.thoughtloom_save_idea.required).toEqual(["speaker", "text", "parentId"]);
  expect(schemas.thoughtloom_submit_ideas_reply.required).toEqual(["reply", "selections"]);
  expect(schemas.thoughtloom_complete_weave.anyOf.map(item => item.required)).toEqual([["reply"], ["titleCheck", "connectionCheck"]]);
  for (const [name, schema] of Object.entries(schemas)) {
    const variants = "anyOf" in schema ? schema.anyOf : [schema];
    for (const variant of variants) {
      expect(variant.additionalProperties).toBe(false);
      expect(Object.keys(variant.properties)).not.toContain("requestId");
      expect(Object.keys(variant.properties)).not.toContain("sessionId");
    }
  }
});
