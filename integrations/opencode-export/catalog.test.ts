import { expect, test } from "bun:test";
import { checkPrivateSource, clearBaseCatalog } from "./catalog";

type RecordValue = {
  provider: { id: string; activation: string; package: string; settings?: Record<string, unknown> };
  models: Map<string, { id: string; providerID: string }>;
};
function catalog(records: RecordValue[]) {
  const entries = [...records];
  return {
    list: () => entries,
    add(record: RecordValue) { entries.push(record); },
    remove(id: string) { const index = entries.findIndex(record => record.provider.id === id); if (index >= 0) entries.splice(index, 1); },
  };
}
const privateId = "thoughtloom-export-provider", modelId = "fixture-model";
const privateSource = (): RecordValue => ({
  provider: { id: privateId, activation: "enabled", package: "@opencode/ai/providers/openai-compatible" },
  models: new Map([[modelId, { id: modelId, providerID: privateId }]]),
});

test("policy-denied raw sources with settings do not block private-only topology", () => {
  const editor = catalog([{ provider: { id: "korouter", activation: "auto", package: "native", settings: { apiKey: "secret-value" } }, models: new Map() }]);
  clearBaseCatalog(editor, privateId);
  editor.add(privateSource());
  expect(() => checkPrivateSource(editor, privateId, modelId)).not.toThrow();
  expect(editor.list()).toHaveLength(1);
});

test("rejects private alias collisions before removing anything", () => {
  const editor = catalog([privateSource()]);
  expect(() => clearBaseCatalog(editor, privateId)).toThrow("Export provider source collision");
  expect(editor.list()).toHaveLength(1);
});

test("requires exactly the enabled private source and its single matching model", () => {
  const source = privateSource();
  const competitor: RecordValue = { provider: { id: "other", activation: "enabled", package: "native" }, models: new Map() };
  expect(() => checkPrivateSource(catalog([source, competitor]), privateId, modelId)).toThrow();
  expect(() => checkPrivateSource(catalog([]), privateId, modelId)).toThrow();
  expect(() => checkPrivateSource(catalog([{ ...source, models: new Map() }]), privateId, modelId)).toThrow();
  expect(() => checkPrivateSource(catalog([{ ...source, provider: { ...source.provider, activation: "disabled" } }]), privateId, modelId)).toThrow();
  expect(() => checkPrivateSource(catalog([{ ...source, models: new Map([[modelId, { id: modelId, providerID: "other" }]]) }]), privateId, modelId)).toThrow();
});

test("source errors do not disclose settings", () => {
  const source = privateSource();
  source.provider.settings = { apiKey: "secret-value" };
  try { checkPrivateSource(catalog([source, source]), privateId, modelId); } catch (error) {
    expect(String(error)).not.toContain("secret-value");
  }
});
