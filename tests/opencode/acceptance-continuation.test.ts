import { expect, test } from "bun:test";
import type { SessionInboxInfo, SessionInboxUser, SessionMessageIdle, SessionMessageInfo } from "@opencode/client";
import { checkDeniedContinuation, type ContinuationEvidence } from "../../scripts/opencode-acceptance-continuation";

type Client = Parameters<typeof checkDeniedContinuation>[0]["client"];
type HistoryInput = Parameters<Client["message"]["list"]>[0];
type HistoryPage = Awaited<ReturnType<Client["message"]["list"]>>;
type PageFixture = (input: HistoryInput, ascending: SessionMessageInfo[]) => HistoryPage;

const sessionID = "ses_owned";
const promptID = "msg_fixture_admission";
const pid = 42;
const time = { created: 1 };
const prior: SessionMessageInfo = { id: "msg_prior", type: "idle", outcome: "succeeded", time };
const failed: SessionMessageIdle = {
  id: "msg_failed", type: "idle", outcome: "failed", time,
  error: { type: "AgentNotFoundError", message: 'Agent not found: "thoughtloom-export"' },
};
const idleWithoutError: SessionMessageIdle = { id: "msg_denied", type: "idle", outcome: "failed", time };
const fixtureTime = Date.parse("2031-01-01T12:00:00.000Z");
const drain = (session: string, at = fixtureTime) =>
  `timestamp=${new Date(at).toISOString()} level=ERROR run=fixture`
    + String.raw` message="Failed to drain Session" cause="Session.AgentNotFoundError: Agent not found: \"thoughtloom-export\"\n    at SessionRunner.prepareContext"`
    + ` role=server sessionID=${session}`;

function fixture(options: {
  inbox?: (row: SessionInboxUser) => SessionInboxInfo[];
  history?: (row: SessionInboxUser) => SessionMessageInfo[];
  baseline?: SessionMessageInfo[];
  page?: PageFixture;
  admitted?: (row: SessionInboxUser) => SessionInboxUser;
  rejection?: object;
  logs?: "none" | "wrong-or-stale";
  active?: boolean;
  cancelLeavesInbox?: boolean;
  cancelIncreasesArrivals?: boolean;
  cancelChangesTerminal?: boolean;
  cancelChangesPid?: boolean;
  cancelLeavesActive?: boolean;
} = {}) {
  const reads: HistoryInput[] = [];
  const prompts: string[] = [];
  const cancellations: { sessionID: string; inboxID: string }[] = [];
  const evidence: ContinuationEvidence = { sessionID };
  let inbox: SessionInboxInfo[] = [];
  const baseline = options.baseline ?? [prior];
  let history = baseline;
  let arrivals = 34;
  let attempted = false;
  let elapsed = 0;
  let logs = options.logs === "wrong-or-stale" ? [drain(sessionID, fixtureTime - 1)] : [];
  const client: Client = {
    session: {
      async prompt(input) {
        expect(input).toEqual({ sessionID, text: "fixture-move-foreign-continuation" });
        prompts.push(input.text);
        attempted = true;
        if (options.rejection) throw options.rejection;
        const row: SessionInboxUser = { id: promptID, sessionID, type: "user", payload: { text: input.text }, delivery: "queue", time };
        inbox = options.inbox ? options.inbox(row) : [row];
        history = [...(options.history?.(row) ?? []), ...baseline];
        logs = options.logs === "wrong-or-stale"
          ? [...logs, drain(`${sessionID}_other`), drain(sessionID).replace("thoughtloom-export", "other-agent"),
            drain(sessionID).replace("Failed to drain Session", "Unrelated")]
          : options.logs === "none" ? [] : [drain(sessionID)];
        return options.admitted?.(row) ?? row;
      },
      async active() {
        const state: Awaited<ReturnType<Client["session"]["active"]>> = {};
        if ((attempted && options.active) || (options.cancelLeavesActive && cancellations.length > 0)) state[sessionID] = { type: "running" };
        return state;
      },
      async wait(input) { expect(input).toEqual({ sessionID }); },
      inbox: {
        async list(input) { expect(input).toEqual({ sessionID }); return inbox; },
        async cancel(input) {
          cancellations.push(input);
          if (!options.cancelLeavesInbox) inbox = [];
          if (options.cancelIncreasesArrivals) arrivals++;
          if (options.cancelChangesTerminal) history = [failed, ...history];
        },
      },
    },
    message: {
      async list(input) {
        reads.push(input);
        expect(input).toEqual(input.cursor === undefined ? { sessionID, order: "asc" } : { sessionID, cursor: input.cursor });
        const ascending = history.toReversed();
        return options.page?.(input, ascending) ?? { data: ascending, cursor: {} };
      },
    },
    server: {
      async info() {
        return { pid: options.cancelChangesPid && cancellations.length > 0 ? pid + 1 : pid,
          version: "2.4.5", urls: [], paths: { tmp: "/unused" } };
      },
    },
  };
  const run = () => checkDeniedContinuation({
    client, label: "move", evidence, pid, arrivals: () => arrivals,
    logs: async () => [{ path: "synthetic.log", tail: logs.join("\n") }], throwIfStopping: () => {},
    clock: { wall: () => fixtureTime + elapsed, monotonic: () => elapsed, pause: async ms => { elapsed += ms; } },
  });
  return { run, evidence, cancellations, reads, prompts };
}

test("after a fresh missing-agent drain, cancels exactly the admitted undelivered fixture prompt", async () => {
  const { run, evidence, cancellations } = fixture();
  await run();
  expect(cancellations).toEqual([{ sessionID, inboxID: promptID }]);
  expect(evidence.denial).toMatchObject({ kind: "failed-drain", log: "synthetic.log" });
  expect(evidence.before).toMatchObject({ active: false, arrivals: 34, inbox: { count: 0 } });
  expect(evidence.denied).toMatchObject({ active: false, arrivals: 34, inbox: { count: 1 } });
  expect(evidence.after).toMatchObject({ active: false, arrivals: 34, inbox: { count: 0 } });
  expect(evidence.after?.history).toEqual(evidence.denied?.history);
  expect(evidence.step).toBe("verified");
});

test("a matching failed idle without residue does not cancel", async () => {
  const { run, evidence, cancellations } = fixture({
    inbox: () => [],
    history: row => [failed, { id: row.id, type: "user", text: row.payload.text, time }],
  });
  await run();
  expect(evidence.denial).toMatchObject({ kind: "failed-idle", idleID: failed.id });
  expect(cancellations).toEqual([]);
});

test("a sole failed idle plus a fresh exact drain permits cancelling the sole admitted queued input", async () => {
  const { run, evidence, cancellations, prompts } = fixture({
    baseline: Array.from({ length: 7 }, (_, index) => ({ ...prior, id: `msg_prior_${index}` })),
    page: ({ cursor }, ascending) => cursor === undefined
      ? { data: ascending.slice(0, 4), cursor: { next: "forward" } }
      : { data: ascending.slice(4), cursor: { previous: "unused-reverse" } },
    history: () => [idleWithoutError],
  });
  await run();
  expect(prompts).toEqual(["fixture-move-foreign-continuation"]);
  expect(cancellations).toEqual([{ sessionID, inboxID: promptID }]);
  expect(evidence.idle).toEqual({ id: idleWithoutError.id, outcome: "failed", errorType: undefined, expectedAgentError: false });
  expect(evidence.denial).toMatchObject({ kind: "failed-idle-undelivered", idleID: idleWithoutError.id, log: "synthetic.log" });
  expect(evidence.before?.history).toMatchObject({ count: 7, pages: 2 });
  expect(evidence.after).toMatchObject({ pid, active: false, arrivals: 34, history: { count: 8, pages: 2 }, inbox: { count: 0 } });
  expect(evidence.after?.history).toEqual(evidence.denied?.history);
});

test("a typed, exact missing-agent error on the sole failed idle needs no log fallback", async () => {
  const { run, evidence, cancellations } = fixture({ logs: "none", history: () => [failed] });
  await run();
  expect(cancellations).toEqual([{ sessionID, inboxID: promptID }]);
  expect(evidence.idle).toMatchObject({ id: failed.id, outcome: "failed", errorType: "AgentNotFoundError", expectedAgentError: true });
  expect(evidence.denial?.kind).toBe("failed-idle-undelivered");
  expect(evidence.denial?.log).toBeUndefined();
});

test("an untyped exact message on an idle still needs fresh evidence for the session and agent", async () => {
  const { run, evidence, cancellations } = fixture({
    logs: "wrong-or-stale",
    history: () => [{ ...failed, error: { type: "UnknownError", message: 'Agent not found: "thoughtloom-export"' } }],
  });
  await expect(run()).rejects.toThrow("[denied.log.fresh-session-agent-drain]");
  expect(evidence.idle).toMatchObject({ outcome: "failed", errorType: "UnknownError", expectedAgentError: false });
  expect(cancellations).toEqual([]);
});

test.each(["succeeded", "interrupted"] as const)("a sole %s idle cannot authorize cancellation", async outcome => {
  const { run, evidence, cancellations } = fixture({ history: () => [{ ...failed, outcome }] });
  await expect(run()).rejects.toThrow("[denied.history.undelivered-idle.failed]");
  expect(evidence.idle).toMatchObject({ id: failed.id, outcome, errorType: "AgentNotFoundError" });
  expect(cancellations).toEqual([]);
});

test("a failed idle explicitly naming the wrong missing agent is not rescued by the expected drain", async () => {
  const { run, evidence, cancellations } = fixture({
    history: () => [{ ...failed, error: { type: "AgentNotFoundError", message: 'Agent not found: "other-agent"' } }],
  });
  await expect(run()).rejects.toThrow("[denied.history.undelivered-idle.agent-conflict]");
  expect(evidence.idle).toMatchObject({ outcome: "failed", expectedAgentError: false });
  expect(cancellations).toEqual([]);
});

test("refuses an idle that reuses the queued admission ID", async () => {
  const { run, cancellations } = fixture({ history: row => [{ ...failed, id: row.id }] });
  await expect(run()).rejects.toThrow("[denied.history.undelivered-idle.distinct-id]");
  expect(cancellations).toEqual([]);
});

test.each([
  { name: "missing", inbox: (): SessionInboxInfo[] => [] },
  { name: "wrong payload", inbox: (row: SessionInboxUser) => [{ ...row, payload: { text: "unowned" } }] },
  { name: "extra row", inbox: (row: SessionInboxUser) => [row, { ...row, id: "msg_extra" }] },
])("a sole failed idle cannot justify a $name inbox", async ({ inbox }) => {
  const { run, cancellations } = fixture({ history: () => [failed], inbox });
  await expect(run()).rejects.toThrow("[denied.history.undelivered-idle.exact-inbox]");
  expect(cancellations).toEqual([]);
});

test("refuses extra history even with a failed idle, exact inbox and fresh drain", async () => {
  const { run, cancellations } = fixture({ history: () => [failed, { ...idleWithoutError }] });
  await expect(run()).rejects.toThrow("[denied.history.only-owned-prompt-and-failed-idle]");
  expect(cancellations).toEqual([]);
});

test("cannot cancel a prompt that is both delivered in history and still in the inbox", async () => {
  const { run, cancellations } = fixture({
    history: row => [failed, { id: row.id, type: "user", text: row.payload.text, time }],
  });
  await expect(run()).rejects.toThrow("[cleanup.inbox.only-exact-undelivered-admission]");
  expect(cancellations).toEqual([]);
});

test.each([
  { opts: { cancelChangesPid: true }, check: "after.server.same-pid" },
  { opts: { cancelLeavesActive: true }, check: "after.active.none" },
  { opts: { cancelIncreasesArrivals: true }, check: "after.provider.unchanged" },
  { opts: { cancelChangesTerminal: true }, check: "after.history.terminal-unchanged" },
])("idle-only cancellation must still pass $check", async ({ opts, check }) => {
  const { run, cancellations, prompts } = fixture({ history: () => [idleWithoutError], ...opts });
  await expect(run()).rejects.toThrow(`[${check}]`);
  expect(prompts).toHaveLength(1);
  expect(cancellations).toEqual([{ sessionID, inboxID: promptID }]);
});

test("a previous-only page is complete without following the reverse link", async () => {
  const { run, evidence, cancellations, reads } = fixture({
    page: (_input, ascending) => ({ data: ascending, cursor: { next: null, previous: "opaque-reverse" } }),
  });
  await run();
  expect(reads).toEqual(Array.from({ length: 4 }, () => ({ sessionID, order: "asc" })));
  expect(evidence.after?.history).toMatchObject({ count: 1, pages: 1, forwardLink: false, reverseLink: true, complete: true });
  expect(cancellations).toEqual([{ sessionID, inboxID: promptID }]);
});

test("an empty page still follows its advancing forward link", async () => {
  const { run, evidence, cancellations } = fixture({
    page: (input, ascending) => input.cursor === undefined
      ? { data: [], cursor: { next: "forward" } }
      : { data: ascending, cursor: { previous: "unused-reverse" } },
  });
  await run();
  expect(evidence.before?.history).toMatchObject({ count: 1, pages: 2, complete: true });
  expect(cancellations).toEqual([{ sessionID, inboxID: promptID }]);
});

const oldest: SessionMessageInfo = { ...prior, id: "msg_oldest" };
const firstPage: HistoryInput = { sessionID, order: "asc" };
const secondPage = { sessionID, cursor: "second+page/opaque=" };
const oneRowPerPage: PageFixture = ({ cursor }, ascending) => {
  const offset = cursor === undefined ? 0 : cursor === secondPage.cursor ? 1 : Number(cursor);
  const end = offset + 1;
  return {
    data: ascending.slice(offset, end),
    cursor: { previous: "unused-reverse", next: end === ascending.length ? null : offset === 0 ? secondPage.cursor : String(end) },
  };
};

test("walks every page forward and preserves equal-timestamp order through the failed idle", async () => {
  const { run, evidence, cancellations, reads } = fixture({
    baseline: [prior, oldest],
    page: oneRowPerPage,
    inbox: () => [],
    history: row => [failed, { id: row.id, type: "user", text: row.payload.text, time }],
  });
  await run();
  const continuation = [firstPage, secondPage, { sessionID, cursor: "2" }, { sessionID, cursor: "3" }];
  expect(reads).toEqual([firstPage, secondPage, ...continuation, ...continuation]);
  expect(evidence.before?.history).toMatchObject({ pages: 2, count: 2, newest: [{ id: prior.id }, { id: oldest.id }], complete: true });
  expect(evidence.after?.history).toMatchObject({ pages: 4, count: 4, newest: [{ id: failed.id }, { id: promptID }, { id: prior.id }] });
  expect(evidence.denial?.kind).toBe("failed-idle");
  expect(cancellations).toEqual([]);
});

test("refuses a new assistant on a later page before cancellation", async () => {
  const { run, evidence, cancellations } = fixture({
    page: oneRowPerPage,
    history: () => [{
      id: "msg_assistant", type: "assistant", content: [], time, agent: "thoughtloom-export",
      model: { providerID: "fixture", id: "fixture" },
    }],
  });
  await expect(run()).rejects.toThrow("[denied.history.only-owned-prompt-and-failed-idle]");
  expect(evidence.denied?.history).toMatchObject({ pages: 2, count: 2, complete: true });
  expect(cancellations).toEqual([]);
});

test("refuses reordered baseline rows across pages even with equal timestamps", async () => {
  let walks = 0;
  const { run, evidence, cancellations } = fixture({
    baseline: [prior, oldest],
    page: (input, ascending) => {
      if (input.cursor === undefined) walks++;
      return oneRowPerPage(input, walks === 1 ? ascending : ascending.toReversed());
    },
  });
  await expect(run()).rejects.toThrow("[denied.history.baseline-unchanged]");
  expect(evidence.denied?.history).toMatchObject({ pages: 2, count: 2, complete: true });
  expect(cancellations).toEqual([]);
});

test("refuses cancellation if the confirmation history no longer completes", async () => {
  let walks = 0;
  const { run, evidence, cancellations } = fixture({
    baseline: [prior, oldest],
    page: (input, ascending) => {
      if (input.cursor === undefined) walks++;
      const page = oneRowPerPage(input, ascending);
      if (walks === 3 && input.cursor) page.cursor.next = input.cursor;
      return page;
    },
  });
  await expect(run()).rejects.toThrow("[preCancel.history.cursor.repeated]");
  expect(evidence.denial?.kind).toBe("failed-drain");
  expect(evidence.denied?.history).toMatchObject({ pages: 2, complete: true });
  expect(evidence.preCancel?.history).toMatchObject({ pages: 2, complete: false });
  expect(cancellations).toEqual([]);
});

const brokenPages: { name: string; page: PageFixture; step: string; pages: number; count: number }[] = [
  {
    name: "repeated cursor",
    page: input => ({ data: [input.cursor ? oldest : prior], cursor: { next: "loop" } }),
    step: "cursor.repeated", pages: 2, count: 2,
  },
  {
    name: "repeated message ID",
    page: input => ({ data: [prior], cursor: { next: input.cursor ? null : "next" } }),
    step: "row-id.repeated", pages: 2, count: 2,
  },
  {
    name: "empty forward token",
    page: () => ({ data: [prior], cursor: { next: "" } }),
    step: "cursor.invalid", pages: 1, count: 1,
  },
  {
    name: "blank message ID",
    page: () => ({ data: [{ ...prior, id: " " }], cursor: {} }),
    step: "row-id.invalid", pages: 1, count: 1,
  },
  {
    name: "page limit",
    page: ({ cursor = "0" }) => ({ data: [{ ...prior, id: `msg_${cursor}` }], cursor: { next: String(Number(cursor) + 1) } }),
    step: "page-limit", pages: 8, count: 8,
  },
  {
    name: "cumulative row limit",
    page: input => ({
      data: input.cursor ? [oldest] : Array.from({ length: 256 }, (_, i) => ({ ...prior, id: `msg_${i}` })),
      cursor: { next: input.cursor ? null : "next" },
    }),
    step: "row-limit", pages: 2, count: 257,
  },
];
test.each(brokenPages)("fails closed at the history $name", async ({ page, step, pages, count }) => {
  const { run, evidence, cancellations, reads } = fixture({ page });
  await expect(run()).rejects.toThrow(`[before.history.${step}]`);
  expect(evidence.before?.history).toMatchObject({ pages, count, complete: false });
  expect(reads).toHaveLength(pages);
  expect(evidence.promptID).toBeUndefined();
  expect(cancellations).toEqual([]);
});

test("an explicit missing-agent rejection without an admission ID does not cancel", async () => {
  const { run, evidence, cancellations } = fixture({
    rejection: { _tag: "AgentNotFoundError", agentID: "thoughtloom-export", message: failed.error?.message },
  });
  await run();
  expect(evidence.promptID).toBeUndefined();
  expect(evidence.denial?.kind).toBe("rejected");
  expect(cancellations).toEqual([]);
});

const unsafeRows: [string, NonNullable<Parameters<typeof fixture>[0]>["inbox"]][] = [
  ["extra row", row => [row, { ...row, id: "msg_other" }]],
  ["different admission ID", row => [{ ...row, id: "msg_other" }]],
  ["different session", row => [{ ...row, sessionID: "ses_other" }]],
  ["different text", row => [{ ...row, payload: { text: `${row.payload.text} modified` } }]],
  ["extra payload data", row => [{ ...row, payload: { ...row.payload, metadata: { unexpected: true } } }]],
  ["non-user row", row => [{ ...row, type: "move", payload: { projectID: "other", location: { directory: "/other" } } }]],
];
test.each(unsafeRows)("does not cancel an inbox with %s", async (_name, inbox) => {
  const { run, cancellations } = fixture({ inbox });
  await expect(run()).rejects.toThrow("[cleanup.inbox.only-exact-undelivered-admission]");
  expect(cancellations).toEqual([]);
});

test("stale, wrong-session and unrelated logs cannot establish denial", async () => {
  const { run, evidence, cancellations } = fixture({ logs: "wrong-or-stale" });
  await expect(run()).rejects.toThrow("[denied.log.fresh-session-agent-drain]");
  expect(evidence.priorDrainFailures).toBe(1);
  expect(evidence.observedDrainFailures).toBe(1);
  expect(cancellations).toEqual([]);
});

test.each([
  { opts: { rejection: { reason: "UnexpectedStatus" } }, check: "prompt.expected-agent-rejection" },
  { opts: { active: true }, check: "denied.active.none" },
  { opts: { admitted: (row: SessionInboxUser) => ({ ...row, id: "" }) }, check: "prompt.exact-admission" },
  {
    opts: { history: (): SessionMessageInfo[] => [{
      id: "msg_new_assistant", type: "assistant", content: [], time, agent: "thoughtloom-export",
      model: { providerID: "fixture", id: "fixture" },
    }] },
    check: "denied.history.only-owned-prompt-and-failed-idle",
  },
])("fails closed before cancellation: $check", async ({ opts, check }) => {
  const { run, cancellations } = fixture(opts);
  await expect(run()).rejects.toThrow(`[${check}]`);
  expect(cancellations).toEqual([]);
});

test.each([
  { opts: { cancelLeavesInbox: true }, check: "after.inbox.empty" },
  { opts: { cancelIncreasesArrivals: true }, check: "after.provider.unchanged" },
  { opts: { cancelChangesTerminal: true }, check: "after.history.terminal-unchanged" },
])("does not accept cancellation alone: $check", async ({ opts, check }) => {
  const { run, cancellations } = fixture(opts);
  await expect(run()).rejects.toThrow(`[${check}]`);
  expect(cancellations).toEqual([{ sessionID, inboxID: promptID }]);
});
