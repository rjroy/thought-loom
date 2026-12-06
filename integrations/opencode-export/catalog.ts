type Catalog = {
  list(): readonly { readonly provider: { readonly id: string } }[];
  remove(id: string): void;
};
/** Raw sources include policy-denied templates. Remove all of them, even auto
 * sources that could become usable later. Never inspect or log their settings. */
export function clearBaseCatalog(editor: Catalog, privateId: string): void {
  const ids = new Set<string>();
  for (const { provider } of editor.list()) {
    if (!provider.id || provider.id === privateId || ids.has(provider.id)) throw new Error("Export provider source collision");
    ids.add(provider.id);
  }
  for (const id of ids) editor.remove(id);
  if (editor.list().length !== 0) throw new Error("Export could not clear the base provider catalog");
}

/** The editor contains source topology, not the host's policy-filtered catalog. */
export function checkPrivateSource(editor: {
  list(): readonly {
    readonly provider: { readonly id: string; readonly activation: string; readonly package: string };
    readonly models: ReadonlyMap<string, { readonly id: string; readonly providerID: string }>;
  }[];
}, providerID: string, modelId: string): void {
  const records = editor.list(), source = records[0], model = source?.models.get(modelId);
  if (records.length !== 1 || source?.provider.id !== providerID || source.provider.activation !== "enabled"
      || source.provider.package !== "@opencode/ai/providers/openai-compatible"
      || source.models.size !== 1 || !model || model.id !== modelId || model.providerID !== providerID) {
    throw new Error("Export provider source topology is not isolated");
  }
}
