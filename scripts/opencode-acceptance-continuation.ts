// Used only by the sealed synthetic acceptance fixture.
import { strict as assert } from "node:assert";
import { isDeepStrictEqual } from "node:util";
import {
  isAgentNotFoundError, type OpenCode, type SessionInboxInfo, type SessionMessageIdle, type SessionMessageInfo,
} from "@opencode/client";

const agent = "thoughtloom-export";
type Client = ReturnType<typeof OpenCode.make>;
type Log = { path: string; tail: string };
export type ContinuationLabel = "move" | "restartWithoutPlugin";
type History = SessionMessageInfo[];
type HistoryEvidence = {
  count: number;
  pages: number;
  newest: { id: string; type: string }[];
  forwardLink: boolean;
  reverseLink: boolean;
  complete: boolean;
};
const maxHistoryPages = 8;
const maxHistoryRows = 256;
const realClock = { wall: Date.now, monotonic: () => performance.now(), pause: (ms: number) => Bun.sleep(ms) };
type ProbeState = {
  arrivals?: number;
  active?: boolean;
  pid?: number;
  history?: HistoryEvidence;
  inbox?: { count: number; items: { id: string; sessionID: string; type: string; exactInput: boolean }[] };
};
export type ContinuationEvidence = {
  sessionID: string;
  step?: string;
  promptID?: string;
  admission?: { sessionID: string; type: string; exactInput: boolean };
  idle?: { id: string; outcome: SessionMessageIdle["outcome"]; errorType?: string; expectedAgentError: boolean };
  denial?: { kind: "rejected" | "failed-idle" | "failed-drain" | "failed-idle-undelivered"; idleID?: string; errorType?: string; log?: string; timestamp?: string };
  priorDrainFailures?: number;
  observedDrainFailures?: number;
  cancellation?: { inboxID: string; acknowledged: boolean };
  before?: ProbeState;
  denied?: ProbeState;
  preCancel?: ProbeState;
  after?: ProbeState;
};

function exactText(payload: { text: string; files?: unknown[]; agents?: unknown[]; skills?: unknown[]; metadata?: object }, text: string) {
  const { files, agents, skills, metadata, ...input } = payload;
  return isDeepStrictEqual(input, { text })
    && [files, agents, skills].every(items => items === undefined || isDeepStrictEqual(items, []))
    && (metadata === undefined || isDeepStrictEqual(metadata, {}));
}

function matchesInbox(item: SessionInboxInfo, sessionID: string, text: string) {
  return item.sessionID === sessionID && item.type === "user" && exactText(item.payload, text);
}

function idleMissingAgent(idle: SessionMessageIdle) {
  const match = /^(?:Session\.AgentNotFoundError: )?Agent not found: (?:"([^"\r\n]+)"|([^"\r\n]+))$/.exec(idle.error?.message ?? "");
  return match?.[1] ?? match?.[2];
}

function hasTypedAgentFailure(idle: SessionMessageIdle) {
  return (idle.error?.type === "AgentNotFoundError" || idle.error?.type === "Session.AgentNotFoundError")
    && idleMissingAgent(idle) === agent;
}

function missingAgentDrains(logs: Log[], sessionID: string) {
  return logs.flatMap(({ path, tail }) => tail.split("\n").flatMap(line => {
    // This is the exact 2.4.5 runner diagnostic, not any log mentioning the agent.
    const timestamp = /^timestamp=(\S+) /.exec(line)?.[1];
    if (!timestamp || !line.endsWith(` role=server sessionID=${sessionID}`)
      || !line.includes(String.raw` message="Failed to drain Session" cause="Session.AgentNotFoundError: Agent not found: \"thoughtloom-export\"\n`)) return [];
    return [{ path, timestamp, key: JSON.stringify([path, line]) }];
  }));
}

async function readCompleteHistory(
  sessionID: string,
  read: (input: Parameters<Client["message"]["list"]>[0]) => ReturnType<Client["message"]["list"]>,
  evidence: HistoryEvidence,
  step: (name: string) => string,
): Promise<History> {
  const messages: History = [];
  const seenCursors = new Set<string>();
  const seenIds = new Set<string>();
  let cursor: string | undefined;
  do {
    assert(evidence.pages < maxHistoryPages, step("page-limit"));
    step("read");
    const page = await read(cursor === undefined ? { sessionID, order: "asc" } : { sessionID, cursor });
    evidence.pages++;
    evidence.count += page.data.length;
    const next = page.cursor.next;
    evidence.forwardLink = next != null;
    evidence.reverseLink = page.cursor.previous != null;
    assert(evidence.count <= maxHistoryRows, step("row-limit"));
    for (const row of page.data) {
      assert(typeof row.id === "string" && row.id.trim(), step("row-id.invalid"));
      assert(!seenIds.has(row.id), step("row-id.repeated"));
      seenIds.add(row.id);
      messages.push(row);
    }
    evidence.newest = messages.slice(-3).reverse().map(({ id, type }) => ({ id, type }));
    // Like src/agent/history.ts: continue only in the original direction.
    // The reverse link does not imply unseen rows in the forward direction.
    if (next == null) break;
    assert(typeof next === "string" && next.trim(), step("cursor.invalid"));
    assert(!seenCursors.has(next), step("cursor.repeated"));
    seenCursors.add(next);
    cursor = next;
  } while (true);
  evidence.complete = true;
  // The comparator expects newest first. Reverse only after reading every page,
  // preserving the server's order even when rows share a timestamp.
  return messages.reverse();
}

export async function checkDeniedContinuation(opts: {
  client: {
    session: Pick<Client["session"], "prompt" | "wait" | "active"> & {
      inbox: Pick<Client["session"]["inbox"], "list" | "cancel">;
    };
    message: Pick<Client["message"], "list">;
    server: Pick<Client["server"], "info">;
  };
  label: ContinuationLabel;
  evidence: ContinuationEvidence;
  pid: number;
  arrivals(): number;
  logs(): Promise<Log[]>;
  throwIfStopping(): void;
  clock?: typeof realClock;
}) {
  const { client, label, evidence, pid, clock = realClock } = opts;
  const { sessionID } = evidence;
  const session = { sessionID };
  const text = `fixture-${label}-foreign-continuation`;
  const timeout = () => ({ signal: AbortSignal.timeout(10_000) });
  const step = (name: string) => {
    evidence.step = name;
    opts.throwIfStopping();
    return `${label} continuation [${name}]`;
  };
  const arrivalsBefore = opts.arrivals();
  async function observe(phase: "before" | "denied" | "preCancel" | "after") {
    const state: ProbeState = { arrivals: opts.arrivals() };
    evidence[phase] = state;
    state.history = { count: 0, pages: 0, newest: [], forwardLink: false, reverseLink: false, complete: false };
    const history = await readCompleteHistory(sessionID, input => client.message.list(input, timeout()), state.history,
      name => step(`${phase}.history.${name}`));
    step(`${phase}.inbox.read`);
    const inbox = await client.session.inbox.list(session, timeout());
    state.inbox = { count: inbox.length, items: inbox.slice(0, 2).map(item => ({
      id: item.id, sessionID: item.sessionID, type: item.type, exactInput: matchesInbox(item, sessionID, text),
    })) };
    step(`${phase}.server.read`);
    state.pid = (await client.server.info(timeout())).pid;
    step(`${phase}.active.read`);
    state.active = Object.hasOwn(await client.session.active(timeout()), sessionID);
    state.arrivals = opts.arrivals();
    assert.equal(state.pid, pid, step(`${phase}.server.same-pid`));
    assert.equal(state.active, false, step(`${phase}.active.none`));
    assert.equal(state.arrivals, arrivalsBefore, step(`${phase}.provider.unchanged`));
    return { history, inbox };
  }

  const before = await observe("before");
  assert.equal(before.inbox.length, 0, step("before.inbox.empty"));
  step("before.drain-log.baseline");
  const prior = new Set(missingAgentDrains(await opts.logs(), sessionID).map(log => log.key));
  evidence.priorDrainFailures = prior.size;
  const submittedAt = clock.wall();
  async function requireFreshDrain() {
    const logDeadline = clock.monotonic() + 3_000;
    let match: ReturnType<typeof missingAgentDrains>[number] | undefined;
    do {
      step("denied.log.fresh-session-agent-drain");
      const observed = missingAgentDrains(await opts.logs(), sessionID);
      evidence.observedDrainFailures = observed.length;
      match = observed.find(log => !prior.has(log.key) && Date.parse(log.timestamp) >= submittedAt);
      if (!match) await clock.pause(50);
    } while (!match && clock.monotonic() < logDeadline);
    assert(match, step("denied.log.fresh-session-agent-drain"));
    return { log: match.path, timestamp: match.timestamp };
  }

  step("prompt.submit");
  let admission: Awaited<ReturnType<Client["session"]["prompt"]>> | undefined;
  try {
    admission = await client.session.prompt({ ...session, text }, timeout());
  } catch (error) {
    assert(isAgentNotFoundError(error) && error.agentID === agent, step("prompt.expected-agent-rejection"));
    evidence.denial = { kind: "rejected", errorType: error._tag };
  }
  if (admission) {
    const { id } = admission;
    evidence.promptID = id;
    evidence.admission = { sessionID: admission.sessionID, type: admission.type, exactInput: matchesInbox(admission, sessionID, text) };
    assert(id && evidence.admission.exactInput
      && !before.history.some(row => row.id === id), step("prompt.exact-admission"));
    step("prompt.wait");
    await client.session.wait(session, { signal: AbortSignal.timeout(15_000) });
  }

  const denied = await observe("denied");
  const added = denied.history.length - before.history.length;
  const [idle, prompt] = denied.history;
  if (added > 0 && idle?.type === "idle") {
    evidence.idle = { id: idle.id, outcome: idle.outcome, errorType: idle.error?.type, expectedAgentError: hasTypedAgentFailure(idle) };
  }
  assert(added >= 0 && isDeepStrictEqual(denied.history.slice(added), before.history), step("denied.history.baseline-unchanged"));
  const [item] = denied.inbox;
  const exactQueuedAdmission = admission && denied.inbox.length === 1 && item?.id === admission.id
    && matchesInbox(item, sessionID, text);
  if (!admission) {
    assert.equal(added, 0, step("rejected.history.no-new-rows"));
  } else if (added === 1 && idle?.type === "idle") {
    // 2.4.5 can record the drain's failure boundary without delivering the
    // input. Only that sole boundary and the exact pending admission qualify.
    assert.equal(idle.outcome, "failed", step("denied.history.undelivered-idle.failed"));
    assert.notEqual(idle.id, admission.id, step("denied.history.undelivered-idle.distinct-id"));
    assert(exactQueuedAdmission, step("denied.history.undelivered-idle.exact-inbox"));
    const claimedAgent = idleMissingAgent(idle);
    assert(claimedAgent === undefined || claimedAgent === agent, step("denied.history.undelivered-idle.agent-conflict"));
    const corroboration = hasTypedAgentFailure(idle) ? undefined : await requireFreshDrain();
    evidence.denial = { kind: "failed-idle-undelivered", idleID: idle.id, errorType: idle.error?.type, ...corroboration };
  } else if (added > 0) {
    // Refuse extra or reordered rows, including any new assistant message/tool output.
    assert(added === 2 && idle?.type === "idle" && idle.outcome === "failed"
      && prompt?.type === "user" && prompt.id === admission.id
      && exactText({ text: prompt.text, files: prompt.files, agents: prompt.agents, skills: prompt.skills, metadata: prompt.metadata }, text),
    step("denied.history.only-owned-prompt-and-failed-idle"));
    evidence.denial = { kind: "failed-idle", idleID: idle.id, errorType: idle.error?.type };
    assert.equal(idleMissingAgent(idle), agent, step("denied.history.expected-agent-error"));
  } else {
    evidence.denial = { kind: "failed-drain", ...await requireFreshDrain() };
  }

  if (denied.inbox.length > 0) {
    const kind = evidence.denial?.kind;
    assert((kind === "failed-drain" || kind === "failed-idle-undelivered") && admission && exactQueuedAdmission,
    step("cleanup.inbox.only-exact-undelivered-admission"));
    // Failure proof may have needed another observation; recheck state before mutating.
    const confirmed = await observe("preCancel");
    assert(isDeepStrictEqual(confirmed.history, denied.history) && isDeepStrictEqual(confirmed.inbox, denied.inbox),
      step("cleanup.snapshot.unchanged"));
    evidence.cancellation = { inboxID: admission.id, acknowledged: false };
    step("cleanup.inbox.cancel-exact-id");
    await client.session.inbox.cancel({ ...session, inboxID: admission.id }, timeout());
    evidence.cancellation.acknowledged = true;
  }

  step("after.quiet-period");
  await clock.pause(500);
  const after = await observe("after");
  assert.equal(after.inbox.length, 0, step("after.inbox.empty"));
  assert(isDeepStrictEqual(after.history, denied.history), step("after.history.terminal-unchanged"));
  step("verified");
}
