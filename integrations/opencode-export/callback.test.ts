import { expect, test } from "bun:test";
import { callbackFetch } from "./callback";

test("authenticated callback does not forward a redirected body or credential", async () => {
  let forwarded = 0;
  const target = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { forwarded++; return new Response("unexpected"); } });
  const redirect = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    return Response.redirect(`http://127.0.0.1:${target.port}/stolen`, 307);
  } });
  try {
    await expect(callbackFetch(new URL(`http://127.0.0.1:${redirect.port}/callback`), "private-token", { content: "private-content" })).rejects.toThrow();
    expect(forwarded).toBe(0);
  } finally {
    await Promise.resolve(redirect.stop(true));
    await Promise.resolve(target.stop(true));
  }
});
