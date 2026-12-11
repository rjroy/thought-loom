import { nativeWorkflowAgent, nativeWorkflowArgumentsMaxBytes, nativeWorkflowDigest, nativeWorkflowIdentity, nativeWorkflowModelContext,
  nativeWorkflowFields, nativeWorkflowNames, nativeWorkflowOccurrenceKey, nativeWorkflowOperationId, nativeWorkflowPermissions, nativeWorkflowResultMaxBytes,
  nativeWorkflowToolResponseBody, safeSharedOriginalPath, type NativeWorkflowModelContext } from "../domain/native-workflow-tools";
import { normalizeBinding, workflowBindingToolNames } from "../agent/binding";
import { capabilityOperation, parseCapabilityRequest } from "../domain/capability";
import { parseEnvelope, protocolJson } from "../domain/run-protocol";
import { record } from "../domain/validation";
import { searchToolReply } from "../storage/search-tool-actions";
import { validatePairedActionBytes } from "./native-session-action-records";
import { searchInputHash } from "../agent/search-cleanup-history";
import { parseSearchCleanupEvidence } from "../storage/search-cleanup-evidence";
import { parseSearchCleanupManifest, searchCleanupFocus } from "../storage/search-cleanup-manifest";
import { check as checkCapture } from "./capture-files";
import type { RawRow } from "./format";
import type { CapturedTable, SqlSnapshot } from "./records";

interface Records {
  text(row: RawRow, column: string): string;
  bytes(row: RawRow, column: string): Uint8Array;
  integer(row: RawRow, column: string): bigint;
  table(snapshot: SqlSnapshot, name: string): CapturedTable;
}
const pair = (a: string, b: string): string => JSON.stringify([a,b]);
const sha = /^[a-f0-9]{64}$/;
function check(value: unknown, code: "inconsistent-source"): asserts value { checkCapture(Boolean(value),code); }

/** Validate the portable representation separately from live authority, which is never restored. */
export function validateNativeWorkflowBytes(snapshot: SqlSnapshot, records: Records): void {
  const {text,integer,table} = records;
  const markers = snapshot.tables.find(value => value.shape.name === "native_workflow_tool_runs");
  validateSearchCleanupSeals(snapshot,records,markers !== undefined);
  if (!markers) return; // Frozen logical-1 through logical-12 inventories.
  const rows = (name: string) => table(snapshot,name).rows;
  const nullable = (row: RawRow, column: string): string | null => row.values[column].storage === "null" ? null : text(row,column);
  const offered = new Map<string,ReadonlySet<string>>();
  const modes = new Map(markers.rows.map(row => [text(row,"run_id"),row]));
  const runs = new Map(rows("runs").map(row => [text(row,"id"),row]));
  const bindings = new Map(rows("agent_bindings").map(row => [text(row,"run_id"),row]));
  const paired = new Set([...bindings].filter(([,row]) => row.values.installation_id?.storage === "text").map(([id]) => id));
  const pairedStages = validatePairedActionBytes(snapshot,records,stageMatches);
  const scheduledTitles = new Map([...runs].flatMap(([id,row]) => row.values.weave_schedule_kind?.storage === "text" &&
    text(row,"weave_schedule_kind") === "title-only" && modes.has(id) ? [[id,text(row,"weave_subject_id")] as const] : []));
  const titleReceipts = new Map(rows("run_operation_receipts").filter(row => scheduledTitles.has(text(row,"run_id")))
    .map(row => [pair(text(row,"run_id"),text(row,"operation_id")),row]));
  const titleTools = protocolJson(nativeWorkflowNames(["thoughtloom_title_fill","thoughtloom_complete_weave"]));
  const titleStageAck = protocolJson({ok:true,status:"staged"});
  const steps = new Map<string,RawRow>();
  const initialWitnesses = new Set(rows("run_context").filter(row => text(row,"kind") === "thought" && integer(row,"full_read") === 1n)
    .map(row => pair(text(row,"run_id"),text(row,"ref_id"))));
  const ideasTurns = new Map(rows("evolve_turns").map(row => [text(row,"id"),nullable(row,"run_id")]));
  const savedIdeas = new Set(rows("evolve_saves").flatMap(row => {
    const owner = ideasTurns.get(text(row,"turn_id"));
    return owner && text(row,"selected_by") === "ai" ? [pair(owner,text(row,"thought_id"))] : [];
  }));
  const mediaSources = new Map(rows("media_sources").map(row => [text(row,"source_thought_id"),text(row,"id")]));
  const requests = new Map<string,{runId:string; value:NativeWorkflowModelContext; enabled:boolean}>();
  const occurrences = new Map<string,RawRow>(), operations = new Map<string,RawRow>(), staged = new Map<string,RawRow>();
  const requestFirst = new Map<string,bigint>(), messageOwners = new Map<string,string>();
  try {
    for (const row of rows("run_steps")) {
      const id = text(row,"run_id");
      if (!modes.has(id)) continue;
      check(!steps.has(id) && integer(row,"position") === 0n && nullable(row,"envelope_json") === null &&
        nullable(row,"result_json") === null && text(row,"state") !== "processed","inconsistent-source");
      steps.set(id,row);
    }
    for (const [id,mode] of modes) {
      const run = runs.get(id), step = steps.get(id), binding = bindings.get(id);
      check(run && step && integer(mode,"version") === 1n && text(step,"prompt_id") === text(run,"prompt_id"),"inconsistent-source");
      const kind = text(run,"kind"), inputThoughtId = nullable(run,"input_thought_id");
      check(kind === "search" || kind === "weave" || kind === "evolve","inconsistent-source");
      const agent = nativeWorkflowAgent({kind,inputThoughtId});
      const tools = stringArray(text(mode,"tools_json")), operator = integer(mode,"operator_tools");
      const permissions = protocolJson(nativeWorkflowPermissions(tools,operator === 1n));
      check(agent === text(mode,"agent") && protocolJson(nativeWorkflowNames(tools)) === text(mode,"tools_json") &&
        [0n,1n].includes(operator) && (kind !== "search" || operator === 0n) && permissions === text(mode,"permissions_json") &&
        (!binding || (text(binding,"session_id") === text(run,"session_id") && integer(binding,"protocol_version") === 1n &&
          text(binding,"permissions_json") === permissions)),"inconsistent-source");
      offered.set(id,new Set(tools));
      const protection = integer(mode,"protected"), input = nullable(step,"input"), initial = nullable(mode,"initial_thought_ids_json");
      check(paired.has(id) ? protection === 0n : (protection === 1n && binding && input !== null) ||
        (protection === 0n && text(step,"state") === "prepared"),"inconsistent-source");
      check((initial === null) === (input === null),"inconsistent-source");
      const titleSubject = scheduledTitles.get(id);
      if (titleSubject !== undefined) {
        check(agent === "thoughtloom-weaver" && text(mode,"tools_json") === titleTools &&
          (initial === null || initial === protocolJson([titleSubject])),"inconsistent-source");
      }
      if (initial !== null && input !== null) {
        const ids = stringArray(initial);
        check(ids.every(thoughtId => initialWitnesses.has(pair(id,thoughtId))) &&
          protocolJson(nativeInitialThoughtIds(input,agent)) === initial,"inconsistent-source");
      }
    }
    for (const row of rows("native_workflow_tool_requests")) {
      const runId = text(row,"run_id"), run = runs.get(runId), mode = modes.get(runId), step = steps.get(runId);
      const enabled = integer(row,"tools_enabled"), requestId = text(row,"request_id"), results = text(row,"results_json");
      check(run && mode && step && integer(mode,"protected") === 1n && text(step,"state") !== "prepared" && [0n,1n].includes(enabled),"inconsistent-source");
      const value = nativeWorkflowModelContext({sessionId:text(run,"session_id"),promptId:text(run,"prompt_id"),requestId,results:JSON.parse(results)});
      check(protocolJson(value.results) === results,"inconsistent-source");
      requests.set(pair(runId,requestId),{runId,value,enabled:enabled === 1n});
    }
    // Raw backup row order is unrelated to execution order.
    for (const row of rows("native_workflow_tool_receipts")) {
      const id = text(row,"run_id"), tool = text(row,"tool"), requestId = text(row,"request_id"), requestKey = pair(id,requestId);
      const request = requests.get(requestKey), run = runs.get(id);
      const messageId = nativeWorkflowIdentity(text(row,"message_id")), toolCallId = nativeWorkflowIdentity(text(row,"tool_call_id"));
      const occurrence = pair(id,nativeWorkflowOccurrenceKey({messageId,toolCallId})), message = pair(id,messageId);
      const ordinal = integer(row,"ordinal"), operation = text(row,"operation_id"), digest = text(row,"arguments_sha256");
      const prev = requestFirst.get(requestKey), owner = messageOwners.get(message);
      check(request?.enabled && run && offered.get(id)?.has(tool) && ordinal >= 0n && ordinal <= BigInt(Number.MAX_SAFE_INTEGER) &&
        !operations.has(operation) && !occurrences.has(occurrence) && (owner === undefined || owner === requestId) &&
        nativeWorkflowOperationId(id,{...request.value,messageId,toolCallId,tool,arguments:null}) === operation && sha.test(digest),"inconsistent-source");
      requestFirst.set(requestKey,prev !== undefined && prev < ordinal ? prev : ordinal);
      occurrences.set(occurrence,row); operations.set(operation,row); messageOwners.set(message,requestId);
      const content = nullable(row,"content"), contentDigest = nullable(row,"content_sha256"), args = nullable(row,"arguments_json"),
        evidence = nullable(row,"evidence_json"), publication = nullable(row,"publication_json"), disposition = text(row,"disposition");
      check(content === null ? contentDigest === null :
        Buffer.byteLength(nativeWorkflowToolResponseBody(content)) <= nativeWorkflowResultMaxBytes &&
          nativeWorkflowDigest(content) === contentDigest,"inconsistent-source");
      if (disposition === "refused-no-effect") {
        check(args === null && evidence === null && publication === null &&
          (content === null ? ["failed","interrupted"].includes(text(run,"status")) : validCorrection(content)),"inconsistent-source");
        continue;
      }
      check(disposition === "accepted" && args !== null && content !== null && nativeWorkflowDigest(args) === digest,"inconsistent-source");
      const argumentsObject = canonicalObject(args);
      if (scheduledTitles.has(id)) {
        check(evidence === null,"inconsistent-source");
        if (tool === "thoughtloom_title_fill") {
          const receipt = titleReceipts.get(pair(id,operation));
          const expected = capabilityOperation(parseCapabilityRequest({capability:"title-fill",arguments:argumentsObject}));
          const result = record(JSON.parse(content));
          check(receipt && expected?.type === "title-fill" && text(receipt,"format") === "native" &&
            nullable(receipt,"thought_id") === null && text(receipt,"operation_json") === protocolJson(expected) &&
            text(receipt,"result_json") === content && (result.status === "filled" || result.status === "unchanged") &&
            content === protocolJson({type:"title-fill",status:result.status}) && publication === null,"inconsistent-source");
        } else {
          check(tool === "thoughtloom_complete_weave" && publication !== null && content === titleStageAck,"inconsistent-source");
        }
      }
      if (evidence !== null) {
        const {thoughtId,mediaOriginal} = canonicalObject(evidence);
        if (thoughtId !== undefined) {
          check(typeof thoughtId === "string" && (tool === "thoughtloom_save_idea" ? savedIdeas : initialWitnesses).has(pair(id,thoughtId)) &&
            returnedThoughtId(content) === thoughtId,"inconsistent-source");
        }
        if (mediaOriginal !== undefined) {
          const original = record(mediaOriginal), result = record(JSON.parse(content)), paths = result.originals;
          const mode = modes.get(id), agent = mode && text(mode,"agent");
          check(typeof thoughtId === "string" && original.thoughtId === thoughtId && original.sourceId === mediaSources.get(thoughtId) &&
            typeof original.sourceId === "string" && tool === "thoughtloom_read_thought" && mode && integer(mode,"operator_tools") === 1n &&
            (agent === "thoughtloom-weaver" || agent === "thoughtloom-evolve") && Array.isArray(paths) && paths.length === 1,
          "inconsistent-source");
          const path = record(paths[0]);
          check(path.thoughtId === thoughtId && safeSharedOriginalPath(path.path),"inconsistent-source");
        }
      }
      if (publication !== null) {
        const mode = modes.get(id);
        check(mode && !staged.has(id) && stageMatches(text(mode,"agent"),tool,argumentsObject,publication),"inconsistent-source");
        staged.set(id,row);
      }
    }
    for (const [key,{runId,value,enabled}] of requests) {
      const first = requestFirst.get(key);
      check(enabled || staged.has(runId),"inconsistent-source");
      for (const witness of value.results) {
        const row = occurrences.get(pair(runId,nativeWorkflowOccurrenceKey(witness)));
        check(row && nullable(row,"content_sha256") === witness.contentSha256 && text(row,"request_id") !== value.requestId &&
          (first === undefined || integer(row,"ordinal") < first),"inconsistent-source");
      }
    }
    for (const row of operations.values()) if (text(row,"disposition") === "accepted") {
      const last = staged.get(text(row,"run_id"));
      check(last === undefined || integer(row,"ordinal") <= integer(last,"ordinal"),"inconsistent-source");
    }
    for (const row of rows("run_operation_receipts")) if (text(row,"format") === "native" && !paired.has(text(row,"run_id"))) {
      const tool = operations.get(text(row,"operation_id"));
      check(tool && text(tool,"run_id") === text(row,"run_id") && text(tool,"disposition") === "accepted" &&
        text(tool,"content") === text(row,"result_json") &&
        (!scheduledTitles.has(text(row,"run_id")) || text(tool,"tool") === "thoughtloom_title_fill"),"inconsistent-source");
    }
    const searchReplies = new Map(rows("search_messages").filter(row => text(row,"role") === "assistant")
      .map(row => [text(row,"run_id"),row]));
    for (const [id,mode] of modes) {
      const run = runs.get(id), step = steps.get(id), stage = paired.has(id) ? pairedStages.get(id) : staged.get(id);
      check(run && step,"inconsistent-source");
      const completed = text(run,"status") === "completed";
      if (completed) check(stage && text(step,"state") === "completed" && text(step,"native_state") === "completed","inconsistent-source");
      if (scheduledTitles.has(id) && stage) {
        nativeWorkflowFields(JSON.parse(text(stage,"arguments_json")),["reply"]);
        check(text(stage,"tool") === "thoughtloom_complete_weave" &&
          parseEnvelope(text(stage,"publication_json")).kind === "complete","inconsistent-source");
      }
      if (text(mode,"agent") === "thoughtloom-search") {
        const assistant = searchReplies.get(id);
        check(completed === (assistant !== undefined),"inconsistent-source");
        if (assistant) {
          check(stage,"inconsistent-source");
          const reply = searchToolReply(JSON.parse(text(stage,"publication_json")));
          check(reply.reply === text(assistant,"text") && reply.disposition === text(assistant,"disposition") &&
            protocolJson(reply.sourceThoughtIds) === text(assistant,"evidence_json"),"inconsistent-source");
        }
      }
    }
  } catch { check(false,"inconsistent-source"); }
}

function validateSearchCleanupSeals(snapshot: SqlSnapshot, {text,bytes,integer,table}: Records, nativeInventory: boolean): void {
  const rows = (name: string) => table(snapshot,name).rows;
  const nullable = (row: RawRow, column: string): string | null => row.values[column].storage === "null" ? null : text(row,column);
  const runs = new Map(rows("runs").map(row => [text(row,"id"),row]));
  const sessions = new Map(rows("search_sessions").map(row => [text(row,"id"),row]));
  const ownershipRows = snapshot.tables.find(value => value.shape.name === "native_session_ownership")?.rows;
  const ledger = new Set(ownershipRows?.map(row => pair(text(row,"installation_id"),text(row,"session_id"))));
  const bindings = new Map(rows("agent_bindings").map(row => [text(row,"run_id"),row]));
  const steps = new Map(rows("run_steps").map(row => [text(row,"prompt_id"),row]));
  const byRun = new Map<string,RawRow[]>();
  if (nativeInventory) for (const row of rows("native_workflow_tool_receipts")) {
    const id = text(row,"run_id"), history = byRun.get(id) ?? [];
    history.push(row); byRun.set(id,history);
  }
  try {
    for (const row of rows("search_native_cleanup")) {
      const bindingJson = text(row,"binding_json"), metadata = record(JSON.parse(bindingJson));
      const manifestJson = nullable(row,"prompt_manifest_json");
      const version = manifestJson === null ? null : record(JSON.parse(manifestJson)).version;
      if (metadata.workflowAgent === undefined && version !== 2 && version !== 3) continue;
      check(nativeInventory && manifestJson !== null,"inconsistent-source");
      const binding = normalizeBinding(metadata), manifest = parseSearchCleanupManifest(manifestJson);
      const focus = searchCleanupFocus(manifest), runId = text(row,"run_id"), sessionId = text(row,"session_id");
      const run = runs.get(runId), session = sessions.get(sessionId), state = text(row,"state");
      check(binding.workflowAgent === "thoughtloom-search" && manifest.version !== 1 && protocolJson(binding) === bindingJson &&
        protocolJson(manifest) === manifestJson && manifest.runId === runId && manifest.searchSessionId === sessionId &&
        manifest.nativeSessionId === binding.sessionId && focus.promptId === text(row,"last_prompt_id") &&
        focus.submitOwnerId === nullable(row,"submit_owner") &&
        (row.values.prompt_sha256.storage === "null" ? null : Buffer.from(bytes(row,"prompt_sha256")).toString("hex")) === focus.inputSha256 &&
        session && (run ? text(run,"kind") === "search" && integer(run,"generation") >= BigInt(manifest.fencedGeneration) :
          nullable(session,"deleted_at") !== null),"inconsistent-source");
      if (manifest.version === 3) {
        check(ownershipRows && ledger.has(pair(manifest.installationId,binding.sessionId)),"inconsistent-source");
        if (run) {
          const saved = bindings.get(runId), step = steps.get(focus.promptId);
          check(saved && step && text(step,"run_id") === runId && text(run,"session_id") === binding.sessionId &&
            nullable(saved,"installation_id") === manifest.installationId && text(saved,"session_id") === binding.sessionId &&
            text(saved,"service_url") === binding.serviceUrl && text(saved,"directory") === binding.location.directory &&
            text(saved,"model_json") === protocolJson(binding.model) && text(saved,"permissions_json") === protocolJson(binding.permissions) &&
            nullable(saved,"execution_owner_id") === manifest.setupOwnerId && nullable(step,"submit_owner") === focus.submitOwnerId &&
            (step.values.input.storage === "null" ? null : searchInputHash(text(step,"input"))) === focus.inputSha256,"inconsistent-source");
        }
      } else {
        const names = new Set(workflowBindingToolNames(binding.permissions));
        check(manifest.receiptIdentities.every(item => names.has(item.tool)),"inconsistent-source");
        if (run) {
          const identities = (byRun.get(runId) ?? []).sort((a,b) => Number(integer(a,"ordinal")-integer(b,"ordinal")))
            .map(item => ({messageId:text(item,"message_id"),toolCallId:text(item,"tool_call_id"),tool:text(item,"tool")}));
          const prefix = identities.slice(0,manifest.receiptIdentities.length);
          check(protocolJson(manifest.receiptIdentities) === protocolJson(prefix) &&
            (state === "pending" || identities.length === prefix.length),"inconsistent-source");
        }
      }
      const evidence = parseSearchCleanupEvidence({runId,sessionId,binding,bindingJson,manifest,manifestJson},nullable(row,"evidence_json"));
      if (state === "settled" && text(row,"admission_state") === "terminal") {
        check(evidence.inactive === true && evidence.inboxEmpty === true && evidence.admissions.length === 1 && evidence.prompts.length === 1,
          "inconsistent-source");
      }
    }
  } catch { check(false,"inconsistent-source"); }
}

function stringArray(value: string): readonly string[] {
  const parsed: unknown = JSON.parse(value);
  check(Array.isArray(parsed) && parsed.every((item: unknown): item is string => typeof item === "string" && item.length > 0) &&
    new Set(parsed).size === parsed.length && protocolJson(parsed) === value,"inconsistent-source");
  return parsed;
}
function nativeInitialThoughtIds(input: string, agent: string | null): readonly string[] {
  const job = record(JSON.parse(input));
  if (agent === "thoughtloom-search" || agent === "thoughtloom-ideas") return []; // References and bounded previews are not full reads.
  const {thoughts} = record(job.context), {nominations = []} = job;
  check(Array.isArray(thoughts) && Array.isArray(nominations),"inconsistent-source");
  return [...new Set([...thoughts,...nominations].map(item => {
    const {id} = record(item);
    check(typeof id === "string","inconsistent-source");
    return id;
  }))];
}
function validCorrection(content: string): boolean {
  const {ok,code} = record(JSON.parse(content));
  return ok === false && typeof code === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(code) && protocolJson({ok,code}) === content;
}
function canonicalObject(text: string): Record<string,unknown> {
  const object = record(JSON.parse(text));
  check(Buffer.byteLength(text) <= nativeWorkflowArgumentsMaxBytes && protocolJson(object) === text,"inconsistent-source");
  return object;
}
function returnedThoughtId(content: string): unknown {
  const result = record(JSON.parse(content));
  return result.thought ? record(result.thought).id : result.receipt ? record(result.receipt).thoughtId : null;
}
function stageMatches(agent: string, tool: string, args: Record<string,unknown>, publication: string): boolean {
  const payload = canonicalObject(publication);
  if (agent === "thoughtloom-search") return tool === "thoughtloom_submit_search_reply" && protocolJson(searchToolReply(args)) === publication;
  const expected = agent === "thoughtloom-ideas" ? "thoughtloom_submit_ideas_reply" :
    agent === "thoughtloom-evolve" ? "thoughtloom_complete_evolve" : agent === "thoughtloom-weaver" ? "thoughtloom_complete_weave" : null;
  if (tool !== expected) return false;
  const kind = tool === "thoughtloom_submit_ideas_reply" ? "ideas-reply" : tool === "thoughtloom_complete_weave" && payload.kind === "review-complete"
    ? "review-complete" : "complete";
  return protocolJson(parseEnvelope(protocolJson({...args,version:1,kind}))) === publication;
}
