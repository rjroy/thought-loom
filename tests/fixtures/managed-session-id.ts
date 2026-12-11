import { createHash } from "node:crypto";

/** Turn a test-owned unique source ID into a deterministic UUIDv4-shaped identity. */
export function fixtureUuid(id: string): string {
  const hex = createHash("sha256").update(id).digest("hex");
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-4${hex.slice(13,16)}-8${hex.slice(17,20)}-${hex.slice(20,32)}`;
}

/** Search uses its ID source for both business IDs and the prefixed native session ID. */
export const searchFixtureIds = (id: () => string): (() => string) => () => fixtureUuid(id());
