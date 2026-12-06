import { expect, test } from "bun:test";
import { guardedLocation, inputModalities, supportedModel } from "./config";

test("only supported model dialect identities are accepted", () => {
  expect(supportedModel("gpt-4.1")).toBe(true);
  expect(supportedModel("fixture-model")).toBe(true);
  expect(supportedModel("mistral-small")).toBe(false);
  expect(supportedModel("gpt-4/other")).toBe(false);
});

test("model input modalities are explicit and default to text only", () => {
  expect(inputModalities(undefined)).toEqual(["text"]);
  expect(inputModalities(["text", "image", "pdf"])).toEqual(["text", "image", "pdf"]);
  expect(() => inputModalities(["image"])).toThrow();
  expect(() => inputModalities(["text", "image", "image"])).toThrow();
  expect(() => inputModalities(["text", "audio"])).toThrow();
});

test("requires the exact configured guarded directory and catalog attestation", () => {
  expect(guardedLocation("/owned/workspace", "/owned/workspace", true)).toBe(true);
  expect(guardedLocation("/owned/workspace", "/other", true)).toBe(false);
  expect(guardedLocation("/owned/workspace/../workspace", "/owned/workspace", true)).toBe(false);
  expect(guardedLocation("/owned/workspace", "/owned/workspace", false)).toBe(false);
});
