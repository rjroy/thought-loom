const text = { type: "string", minLength: 1, pattern: "\\S" } as const;
const ids = { type: "array", items: text } as const;
const uniqueIds = { ...ids, uniqueItems: true } as const;
const nullableText = { anyOf: [text, { type: "null" }] } as const;
const nullablePosition = { anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }] } as const;
const page100 = { type: "integer", minimum: 1, maximum: 100 } as const;
const page200 = { type: "integer", minimum: 1, maximum: 200 } as const;
const obj = (properties: Record<string, object>, required = Object.keys(properties)) =>
  ({ type: "object", properties, required, additionalProperties: false } as const);
const selection = obj({ speaker: { type: "string", enum: ["user", "ai"] }, text, source: { type: "string", enum: ["passage", "synthesis"] },
  sourceTurnId: text, parentSelection: { type: "integer", minimum: 0 } }, ["speaker", "text"]);

export const schemas = {
  thoughtloom_search: obj({ query: text }),
  thoughtloom_read_thought: obj({ id: text }),
  thoughtloom_read_connection: obj({ id: text }),
  thoughtloom_read_response: obj({ id: text }),
  thoughtloom_submit_report: obj({ markdown: text, sourceThoughtIds: uniqueIds }),
  thoughtloom_find_thoughts: obj({ query: nullableText,
    authors: { type: "array", items: { type: "string", enum: ["user", "ai", "source"] }, uniqueItems: true },
    kinds: { type: "array", items: { type: "string", enum: ["captured-original", "user-contribution", "ai-interpretation", "developing-idea", "imported-original", "media-original"] }, uniqueItems: true },
    from: nullableText, until: nullableText, sort: { type: "string", enum: ["relevance", "newest", "oldest"] }, limit: page100, cursor: nullableText }),
  thoughtloom_add_discovery: obj({ thoughtId: text, why: text, evidenceThoughtIds: uniqueIds }),
  thoughtloom_related_thoughts: obj({ thoughtId: text, relation: { type: "string", enum: ["connections", "children", "parent", "sources", "responses"] }, limit: page100, cursor: nullableText }),
  thoughtloom_read_search_conversation: obj({ beforePosition: nullablePosition, limit: page200 }),
  thoughtloom_list_discoveries: obj({ afterPosition: nullablePosition, limit: page200 }),
  thoughtloom_normalize_time_range: obj({ intentTurnPosition: { type: "integer", minimum: 0 }, interpretation: text, from: text, until: text, timeZone: text }),
  thoughtloom_submit_search_reply: obj({ reply: text, disposition: { type: "string", enum: ["awaiting-user", "done"] }, sourceThoughtIds: uniqueIds }),
  thoughtloom_interpretation: obj({ text, sourceIds: ids }),
  thoughtloom_title_fill: obj({ title: text }),
  thoughtloom_connection: obj({ fromId: text, toId: text, category: { type: "string", enum: ["supports", "contradicts", "extends", "related"] }, explanation: text, sourceIds: ids }),
  thoughtloom_development: obj({ parentId: text, text, sourceIds: ids }),
  thoughtloom_complete_weave: { anyOf: [obj({ reply: text }), obj({ titleCheck: { const: "complete" }, connectionCheck: { const: "complete" } })] },
  thoughtloom_complete_evolve: obj({ reply: text }),
  thoughtloom_save_idea: obj({ speaker: { type: "string", enum: ["user", "ai"] }, text, parentId: text,
    source: { type: "string", enum: ["passage", "synthesis"] }, sourceTurnId: text }, ["speaker", "text", "parentId"]),
  thoughtloom_submit_ideas_reply: obj({ reply: text, selections: { type: "array", maxItems: 16, items: selection } }),
} as const;
export type ToolName = keyof typeof schemas;
const read = ["thoughtloom_read_thought", "thoughtloom_read_connection", "thoughtloom_read_response"] as const;
export const profiles = {
  "thoughtloom-export": ["thoughtloom_search", ...read, "thoughtloom_submit_report"],
  "thoughtloom-search": ["thoughtloom_find_thoughts", ...read, "thoughtloom_add_discovery", "thoughtloom_related_thoughts",
    "thoughtloom_read_search_conversation", "thoughtloom_list_discoveries", "thoughtloom_normalize_time_range", "thoughtloom_submit_search_reply"],
  "thoughtloom-weaver": ["thoughtloom_search", ...read, "thoughtloom_interpretation", "thoughtloom_title_fill", "thoughtloom_connection", "thoughtloom_complete_weave"],
  "thoughtloom-evolve": ["thoughtloom_search", ...read, "thoughtloom_development", "thoughtloom_title_fill", "thoughtloom_connection", "thoughtloom_complete_evolve"],
  "thoughtloom-ideas": ["thoughtloom_save_idea", "thoughtloom_submit_ideas_reply"],
} as const satisfies Record<string, readonly ToolName[]>;
export type Profile = keyof typeof profiles;
export function isProfile(value: unknown): value is Profile {
  return typeof value === "string" && Object.hasOwn(profiles, value);
}
export function profileAllows(profile: Profile, tool: string): tool is ToolName {
  return (profiles[profile] as readonly string[]).includes(tool);
}
export function isApplicationTool(tool: string): tool is ToolName {
  return Object.hasOwn(schemas, tool);
}
export function nativeToolsAllowed(profile: Profile): boolean {
  return profile === "thoughtloom-weaver" || profile === "thoughtloom-evolve" || profile === "thoughtloom-ideas";
}
/** Reserved names cannot masquerade as native tools. */
export function isNativeTool(tool: string): boolean {
  return !isApplicationTool(tool) && !tool.startsWith("thoughtloom_") && !["task", "execute"].includes(tool);
}
