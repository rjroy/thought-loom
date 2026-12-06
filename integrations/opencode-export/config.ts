import { isAbsolute, resolve } from "node:path";

/** This slice cannot distinguish Mistral's synthetic completion from a provider frame. */
export function supportedModel(modelId: unknown): modelId is string {
  return typeof modelId === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(modelId)
    && (/^gpt-[A-Za-z0-9._-]+$/i.test(modelId) || modelId === "fixture-model");
}

export function guardedLocation(configured: unknown, actual: string, isolated: unknown): configured is string {
  return typeof configured === "string" && isAbsolute(configured) && resolve(configured) === configured
    && configured === actual && isolated === true;
}

export function inputModalities(input: unknown): ("text" | "image" | "pdf")[] {
  if (input === undefined) return ["text"];
  if (!Array.isArray(input) || !input.includes("text") || input.some(item => !["text", "image", "pdf"].includes(item))
      || new Set(input).size !== input.length) throw new Error("Invalid model input modalities");
  return [...input];
}
