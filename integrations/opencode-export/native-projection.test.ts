import { expect, test } from "bun:test";
import { nativeProjection } from "./native-projection";

test("text-only model preserves exact native unsupported-media messages", () => {
  const state = { status: "completed", content: [{ type: "text", text: "first" },
    { type: "file", name: "fixture.pdf", mime: "application/pdf", uri: "data:application/pdf;base64,QUJD" },
    { type: "file", name: "fixture.png", mime: "image/png", uri: "data:image/png;base64,QUJD" },
    { type: "text", text: "last" }] };
  expect(nativeProjection(state, ["text"])).toEqual({
    text: 'first\nERROR: Cannot read "fixture.pdf" (this model does not support pdf input). Inform the user.\nERROR: Cannot read "fixture.png" (this model does not support image input). Inform the user.\nlast',
    media: [],
  });
});
