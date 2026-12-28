import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { drive, knowledge, setup, status } from "./agentic-search-capability-fixture";
import { nativeFixture, nativeWorker, receipts, replyArguments, searchReplyTool } from "./agentic-search-native-fixture";

test("lost ACK reconciles after reopening the owned database without resubmission", async () => {
  await nativeFixture(async ({ call }) => {
    await call("thoughtloom_read_thought", { id: "target" });
    await call(searchReplyTool, replyArguments("Recovered.", ["target"]));
  }, async (db, store, worker, client, id) => {
    const { runId } = setup(db, store, id), before = knowledge(db);
    client.dropNextAck = true;
    client.holdOutput = true;
    for (let i = 0; i < 60 && client.prompts.length === 0; i++) await worker.tick(runId);
    expect(client.prompts).toHaveLength(1);
    const prompt = client.prompts[0];
    if (!prompt) throw new Error("missing native prompt");
    const binding = db.query("SELECT * FROM agent_bindings WHERE run_id=?").get(runId);
    const dbPath = (db.query("PRAGMA database_list").all() as { name: string; file: string }[]).find(row => row.name === "main")?.file;
    if (!dbPath) throw new Error("missing owned database path");
    worker.pause();
    await worker.drain();
    const reopened = new Database(dbPath);
    const replacement = nativeWorker(reopened, client, id);
    try {
      client.holdOutput = false;
      client.historyMode = "empty";
      for (let i = 0; i < 8; i++) await replacement.tick(runId);
      expect(client.prompts).toHaveLength(1);
      expect(["running", "uncertain", "submitting"]).toContain(status(reopened, runId));
      client.historyMode = "outage";
      for (let i = 0; i < 4; i++) await replacement.tick(runId);
      expect(client.prompts).toHaveLength(1);
      expect(reopened.query("SELECT * FROM agent_bindings WHERE run_id=?").get(runId)).toEqual(binding);
      client.historyMode = "normal";
      await drive(replacement, reopened, runId);
      expect(status(reopened, runId)).toBe("completed");
      expect(client.prompts).toHaveLength(1);
      expect(receipts(reopened, runId).map(item => item.tool)).toEqual(["thoughtloom_read_thought", searchReplyTool]);
      expect(reopened.query("SELECT prompt_id,input FROM run_steps WHERE run_id=?").get(runId)).toEqual({ prompt_id: prompt.id, input: prompt.text });
      expect(knowledge(reopened)).toEqual(before);
    } finally { replacement.pause(); await replacement.drain(); reopened.close(); }
  });
});

for (const history of ["foreign", "altered", "native-tool", "compaction"] as const) {
  const name = history === "compaction" ? "completed native compaction history preserves the correlated Search reply"
    : `untrusted ${history} native history fails closed without a reply`;
  test(name, async () => {
    const reply = replyArguments("Owned result.");
    await nativeFixture(async ({ call }) => { await call(searchReplyTool, reply); }, async (db, store, worker, client, id) => {
      const { runId } = setup(db, store, id), before = knowledge(db);
      client.holdOutput = true;
      for (let i = 0; i < 30 && !client.prompts.length; i++) await worker.tick(runId);
      const prompt = client.prompts[0];
      if (!prompt) throw new Error("missing admitted prompt");
      const original = client.messages.get(prompt.sessionID);
      if (!original) throw new Error("missing owned native history");
      if (history === "foreign") original.push({ id: "foreign-message", type: "user", time: { created: 20 }, text: "FOREIGN-NATIVE-SECRET" });
      else if (history === "altered") original[0] = { id: prompt.id, type: "user", time: { created: 10 }, text: "ALTERED-NATIVE-SECRET" };
      else if (history === "native-tool") original.push({ id: "untrusted-native", type: "other", nativeType: "tool", time: { created: 20 } });
      else {
        const idle = original.at(-1);
        if (idle?.type !== "idle") throw new Error("Expected the fixture's terminal idle");
        // This record is completed history, not an item in the native inbox.
        original.splice(original.length - 1, 0, { id: "completed-compaction", type: "other", nativeType: "compaction", time: idle.time });
      }
      client.holdOutput = false;
      await drive(worker, db, runId);
      expect(status(db, runId)).toBe(history === "compaction" ? "completed" : "failed");
      expect(db.query("SELECT text,disposition FROM search_messages WHERE run_id=? AND role='assistant'").all(runId))
        .toEqual(history === "compaction" ? [{ text: reply.reply, disposition: reply.disposition }] : []);
      expect(client.prompts).toHaveLength(1);
      expect(knowledge(db)).toEqual(before);
    });
  });
}
