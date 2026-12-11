type Media = { type: "image_url"; image_url: { url: string } } | { type: "file"; file: { filename: string; file_data: string } };
type Content = { type: "text"; text: string } | { type: "file"; uri: string; mime: string; name?: string };
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** Pinned OpenAI Chat projection of a native occurrence. Only exact supported
 * text, inline image and inline PDF forms are accepted, not arbitrary files. */
export function nativeProjection(state: unknown, modalities: readonly string[]): { text: string; media: Media[] } {
  if (!object(state)) throw new Error("Invalid native result");
  if (state.status === "error") {
    if (!object(state.error) || (state.content !== undefined && (!Array.isArray(state.content) || state.content.length !== 0))) throw new Error("Unsupported native error");
    return { text: JSON.stringify({ error: state.error, content: [] }), media: [] };
  }
  if (state.status !== "completed" || !Array.isArray(state.content)) throw new Error("Unsupported native result");
  const content: Content[] = state.content.map((part: unknown) => {
    if (!object(part)) throw new Error("Unsupported native part");
    if (part.type === "text" && typeof part.text === "string") return { type: "text", text: part.text };
    if (part.type === "file" && typeof part.uri === "string" && typeof part.mime === "string"
        && (part.name === undefined || typeof part.name === "string")) return { type: "file", uri: part.uri, mime: part.mime, ...(typeof part.name === "string" ? { name: part.name } : {}) };
    throw new Error("Unsupported native part");
  });
  const texts: string[] = [];
  const media: Media[] = [];
  for (const part of content) {
    if (part.type === "text") { texts.push(part.text); continue; }
    const mime = part.mime.toLowerCase();
    const isImage = mime.startsWith("image/"), isPdf = mime === "application/pdf";
    if (!isImage && !isPdf) throw new Error("Unsupported native media");
    const kind = isPdf ? "pdf" : "image";
    if (!modalities.includes(kind)) {
      if (!part.name) throw new Error("Unsupported unnamed native media");
      texts.push(`ERROR: Cannot read "${part.name}" (this model does not support ${kind} input). Inform the user.`);
      continue;
    }
    const data = /^data:[^;,]+;base64,([A-Za-z0-9+/]*={0,2})$/i.exec(part.uri);
    const raw = /^[A-Za-z0-9+/]+={0,2}$/.test(part.uri) ? part.uri : undefined;
    const encoded = data?.[1] ?? raw;
    const remoteImage = isImage && /^https?:\/\//i.test(part.uri) ? part.uri : undefined;
    if (!encoded && !remoteImage) throw new Error("Unsupported native media source");
    const url = remoteImage ?? `data:${part.mime};base64,${encoded}`;
    if (isImage) media.push({ type: "image_url", image_url: { url } });
    else media.push({ type: "file", file: { filename: part.name ?? "document.pdf", file_data: url } });
  }
  return { text: texts.join("\n"), media };
}
