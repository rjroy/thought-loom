import { equal } from "./wire";

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
export const childPrefix = "You are a subagent spawned by another session.\n";
export type ChildBinding = Readonly<{ childId: string; parentId: string; callId: string; messageId: string; agent: string; prompt: string }>;

export function checkChildDispatch(current: unknown, promptId?: string, agent?: string): asserts current is { promptId: string; agent: string; nativeTools: true; tools: string[] } {
  if (!object(current) || current.state !== "active" || current.nativeTools !== true || !Array.isArray(current.tools)
      || current.tools.length === 0 || typeof current.promptId !== "string" || typeof current.agent !== "string"
      || (promptId !== undefined && current.promptId !== promptId) || (agent !== undefined && current.agent !== agent)) throw new Error("Child dispatch sealed");
}

/** Native session ancestry alone is insufficient; match one exact native tool occurrence. */
export function matchChild(child: unknown, parent: unknown, directory: string, agent: string, parentAgent: string): ChildBinding {
  if (!object(child) || typeof child.id !== "string" || typeof child.parentID !== "string" || child.fork !== undefined
      || !object(child.location) || child.location.directory !== directory || child.agent !== agent
      || !["general", "explore"].includes(agent) || !Array.isArray(parent)) throw new Error("Child session denied");
  const matches: ChildBinding[] = [];
  for (const message of parent) {
    if (!object(message) || message.type !== "assistant" || message.agent !== parentAgent || typeof message.id !== "string" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (!object(part) || part.type !== "tool" || part.name !== "subagent" || typeof part.id !== "string"
          || !object(part.state) || part.state.status !== "completed" || !object(part.state.metadata)
          || part.state.metadata.sessionID !== child.id || part.state.metadata.status !== "running"
          || !object(part.state.input) || part.state.input.agent !== agent || typeof part.state.input.prompt !== "string"
          || !part.state.input.prompt || part.state.input.sessionID !== undefined) continue;
      matches.push({ childId: child.id, parentId: child.parentID, callId: part.id, messageId: message.id, agent, prompt: part.state.input.prompt });
    }
  }
  if (matches.length !== 1) throw new Error("Child occurrence unavailable");
  return Object.freeze(matches[0]);
}

export function validateChildMessages(messages: unknown, binding: ChildBinding): void {
  if (!Array.isArray(messages) || messages.length !== 1 || !object(messages[0])
      || messages[0].role !== "user" || !Array.isArray(messages[0].content)
      || messages[0].content.length !== 1 || !object(messages[0].content[0])
      || messages[0].content[0].type !== "text" || messages[0].content[0].text !== childPrefix + binding.prompt) throw new Error("Child input denied");
}

export function validateChildWire(body: unknown, binding: ChildBinding, modelId: string): void {
  if (!object(body) || body.model !== modelId || body.stream !== true || !Array.isArray(body.messages)
      || (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.length !== 0))) throw new Error("Child request denied");
  const content = body.messages.filter(message => !object(message) || message.role !== "system");
  if (body.messages.some(message => !object(message) || (message.role === "system" && typeof message.content !== "string"))
      || !equal(content, [{ role: "user", content: childPrefix + binding.prompt }])) throw new Error("Child wire input denied");
}
