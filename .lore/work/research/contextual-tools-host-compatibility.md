---
title: Contextual tools OpenCode host compatibility evidence
date: 2026-12-03
status: completed
tags: [opencode, contextual-tools, compatibility, host-contract]
modules: [agent, daemon]
related: [.lore/work/design/contextual-agent-tools.md, .lore/work/research/opencode-2.2.2-validation.md]
---

# Contextual tools OpenCode host compatibility evidence

## Key Findings

- The exact public source tags resolve directly to commits: OpenCode 2.2.2 is `098aa7fd6e02b03d6fc410f0b052038c7d4c5e81`; 2.4.4 is `5b84793faccfc258d866080ae3d9bdc3586c6ae9`. GitHub tag-ref responses have `object.type=commit` (not annotated tags). The machine's `opencode --version` reports `opencode v2.4.4`, but that is CLI version only, not evidence about the operator-managed service.
- Both source lines expose model-request hooks and tools, but the hook is **before provider transport**. On 2.4.4 the `model.request` hook receives `sessionID`, agent, model and request kind, then only provider URL/headers; it does not receive final messages/tools/payload or an execution/input/request-occurrence ID. `http.request` sees a Web `Request` but has the same session/request scope and no documented atomic authorization-and-handoff contract.
- The native model loop has stable session, assistant message and provider tool-call IDs, and passes session/message/call identity to tool execution. That is useful invocation context, but it does not publicly join a callback to the exclusive admitted input/turn, distinguish a foreign same-session steer, or provide a single-use provider handoff decision after all mutations.
- Interrupt is session-scoped, not execution/input-scoped. This is not an independent blocker: the approved design permits local authority revocation and observe-only cleanup when a safe execution-specific interrupt is unavailable. Do not issue an unsafe session-wide interrupt after a separate ownership read; require host-attested terminal/idle and closure evidence before claiming settlement.
- Both versions truncate tool results and may spill to a local output file. Neither public model hook establishes that the complete original result was delivered in the provider payload. Full-read evidence requires an application-owned verified delivery path; synthetic large-result proof remains outstanding.
- **Phase 0 blockers:** public host contracts inspected do not prove exclusive effective input lineage at request release or exact final-payload handoff authorization for every provider retry. Do not implement a weaker session-ID-based substitute or cut over a workflow based on this evidence.

## Reproduction and source provenance

Date of inspection: 2026-12-03. No OpenCode server/process, provider, credentials, private configuration, or local application database was accessed. No fixture or process was started. The only installed CLI command was `opencode --version` (exit 0; output `opencode v2.4.4`). Network source lookup used GitHub's public REST API and raw-file endpoints; no repository was cloned and no dependencies were installed.

Tag resolution used:

```sh
curl -q -fsSL https://api.github.com/repos/anomalyco/opencode/git/ref/tags/v2.2.2
curl -q -fsSL https://api.github.com/repos/anomalyco/opencode/git/ref/tags/v2.4.4
```

Both returned HTTP 200. Resolved commits:

| Tag | Fixed source commit |
| --- | --- |
| `v2.2.2` | `098aa7fd6e02b03d6fc410f0b052038c7d4c5e81` |
| `v2.4.4` | `5b84793faccfc258d866080ae3d9bdc3586c6ae9` |

The tree layout at both tags uses `packages/core/src/` (not the older `packages/opencode/src/` guess). Raw file fetches for the initially guessed `packages/opencode/src/{session,tool,plugin}` paths returned HTTP 404; tree inspection corrected the path. Relevant fixed-commit links:

- [2.2.2 model request builder](https://github.com/anomalyco/opencode/blob/098aa7fd6e02b03d6fc410f0b052038c7d4c5e81/packages/core/src/session/model-request.ts)
- [2.2.2 runner step](https://github.com/anomalyco/opencode/blob/098aa7fd6e02b03d6fc410f0b052038c7d4c5e81/packages/core/src/session/runner/step.ts)
- [2.2.2 tool runtime](https://github.com/anomalyco/opencode/blob/098aa7fd6e02b03d6fc410f0b052038c7d4c5e81/packages/core/src/tool.ts)
- [2.2.2 tool output truncation](https://github.com/anomalyco/opencode/blob/098aa7fd6e02b03d6fc410f0b052038c7d4c5e81/packages/core/src/tool-output.ts)
- [2.2.2 execution service](https://github.com/anomalyco/opencode/blob/098aa7fd6e02b03d6fc410f0b052038c7d4c5e81/packages/core/src/session/execution.ts)
- [2.2.2 runner/inbox boundary](https://github.com/anomalyco/opencode/blob/098aa7fd6e02b03d6fc410f0b052038c7d4c5e81/packages/core/src/session/runner/index.ts)
- [2.2.2 retry policy](https://github.com/anomalyco/opencode/blob/098aa7fd6e02b03d6fc410f0b052038c7d4c5e81/packages/core/src/session/runner/retry.ts)
- [2.2.2 plugin hook contracts](https://github.com/anomalyco/opencode/blob/098aa7fd6e02b03d6fc410f0b052038c7d4c5e81/packages/core/src/plugin/hooks.ts)
- [2.2.2 public plugin session hook types](https://github.com/anomalyco/opencode/blob/098aa7fd6e02b03d6fc410f0b052038c7d4c5e81/packages/plugin/src/promise/session.ts)
- [2.2.2 public interrupt handler](https://github.com/anomalyco/opencode/blob/098aa7fd6e02b03d6fc410f0b052038c7d4c5e81/packages/server/src/handlers/session.ts)
- [2.2.2 public MCP context documentation](https://github.com/anomalyco/opencode/blob/098aa7fd6e02b03d6fc410f0b052038c7d4c5e81/packages/server/src/handlers/mcp.ts)
- [2.4.4 model request builder](https://github.com/anomalyco/opencode/blob/5b84793faccfc258d866080ae3d9bdc3586c6ae9/packages/core/src/session/model-request.ts)
- [2.4.4 runner step](https://github.com/anomalyco/opencode/blob/5b84793faccfc258d866080ae3d9bdc3586c6ae9/packages/core/src/session/runner/step.ts)
- [2.4.4 tool runtime](https://github.com/anomalyco/opencode/blob/5b84793faccfc258d866080ae3d9bdc3586c6ae9/packages/core/src/tool.ts)
- [2.4.4 tool output truncation](https://github.com/anomalyco/opencode/blob/5b84793faccfc258d866080ae3d9bdc3586c6ae9/packages/core/src/tool-output.ts)
- [2.4.4 execution service](https://github.com/anomalyco/opencode/blob/5b84793faccfc258d866080ae3d9bdc3586c6ae9/packages/core/src/session/execution.ts)
- [2.4.4 runner/inbox boundary](https://github.com/anomalyco/opencode/blob/5b84793faccfc258d866080ae3d9bdc3586c6ae9/packages/core/src/session/runner/index.ts)
- [2.4.4 retry policy](https://github.com/anomalyco/opencode/blob/5b84793faccfc258d866080ae3d9bdc3586c6ae9/packages/core/src/session/runner/retry.ts)
- [2.4.4 plugin hook contracts](https://github.com/anomalyco/opencode/blob/5b84793faccfc258d866080ae3d9bdc3586c6ae9/packages/core/src/plugin/hooks.ts)
- [2.4.4 public plugin session hook types](https://github.com/anomalyco/opencode/blob/5b84793faccfc258d866080ae3d9bdc3586c6ae9/packages/plugin/src/promise/session.ts)
- [2.4.4 public interrupt handler](https://github.com/anomalyco/opencode/blob/5b84793faccfc258d866080ae3d9bdc3586c6ae9/packages/server/src/handlers/session.ts)
- [2.4.4 public MCP context documentation](https://github.com/anomalyco/opencode/blob/5b84793faccfc258d866080ae3d9bdc3586c6ae9/packages/server/src/handlers/mcp.ts)

Reproduce using public source only:

```sh
out="$(mktemp -d /tmp/opencode/contextual-host-evidence.XXXXXX)" || exit
for rev in 098aa7fd6e02b03d6fc410f0b052038c7d4c5e81 5b84793faccfc258d866080ae3d9bdc3586c6ae9; do
  for path in packages/core/src/session/model-request.ts packages/core/src/session/runner/step.ts \
    packages/core/src/session/runner/index.ts packages/core/src/session/runner/retry.ts \
    packages/core/src/plugin/hooks.ts packages/plugin/src/promise/session.ts \
    packages/server/src/handlers/session.ts packages/server/src/handlers/mcp.ts packages/core/src/tool.ts \
    packages/core/src/tool-output.ts packages/core/src/session/execution.ts; do
    mkdir -p "$out/$rev/$(dirname "$path")" || exit
    curl -q -fsSL "https://raw.githubusercontent.com/anomalyco/opencode/$rev/$path" -o "$out/$rev/$path" || exit
  done
done
printf 'Fetched pinned source into %s\n' "$out"
```

All 22 raw-file requests returned HTTP 200 (exit 0). The inspection additionally checked installed `opencode --version` (exit 0; `opencode v2.4.4`). This documents source retrieval and version output; the installed CLI is not an operator-service attestation.

## Findings by contract

### Request hooks and provider handoff

In both tags, `SessionModelRequest` builds separate request kinds (`primary`, `compaction`, `generate`, `title`). 2.2.2 lines 221–226 and 2.4.4 lines 256–264 define the same four families. Primary maps to the `context` hook; compaction/generate/title use their own hook paths. Thus a policy intended to cover all context-bearing model requests cannot rely on one hook.

In 2.4.4 `model-request.ts` lines 272–322 build hook scope `{ sessionID, agent, model, kind }` and shape messages/tools; line 323 begins `ai.request(...)`, and lines 341–357 populate the final pre-hook system, messages, and tools. Lines 359–373 then trigger `session.model.request` with scope plus `baseURL` and headers; this hook does not receive the prepared request body or effective tool set. Lines 374–405 wrap outgoing HTTP and response, while lines 407–432 add WebSocket hooks. This proves interception points exist, not an atomic post-mutation authorization boundary. Public hooks do not provide a single-use release token, payload digest, or serialization with an application Stop/rejection fence.

At the tool layer, 2.4.4 `runner/step.ts` lines 122–132 invokes prepared execution with `sessionID`, agent, `assistantMessageID`, provider call, progress callback, and cancellation signal. The provider's tool-call event ID is available as `call.id`. This provides per-call correlation, but the hook/runtime fields shown do not identify the durable admitted input, active execution generation, or exclusive turn lineage. Session identity alone is not a capability.

### Steering, retries, and authority

The 2.4.4 runner drains a durable inbox. `runner/index.ts` lines 37–45 distinguish continuation boundaries that promote steers from entry/idle boundaries that can promote queued inputs. Consequently, a same-session `sessionID` does not prove a model request belongs exclusively to one user input. The model-request builder's hook scope contains no inbox/input ID or execution ID. This is the effective-lineage gap: require proof that all steering and carried context belong to the owned input, not merely that the input appears in history.

2.4.4 `runner/retry.ts` constructs retry hook events with session ID and retry decision/attempt (lines 32–53), while `model-request.ts` returns a retry hook callback (lines 435–440). This is retry policy metadata, not evidence that each actual provider attempt receives a fresh application authorization bound to its exact final payload. 2.2.2 has retry hooks as well, but its source does not establish the missing binding either. Model request construction and later transport hooks are separate stages; public source does not show an authorization fence ordered atomically against every retry handoff.

Ordinary permissions and native hard policies remain an independent authority layer. Prior pinned fixture evidence explicitly says native policies can still ask/deny and no public universal bypass was established: `.lore/work/research/opencode-2.2.2-validation.md`, lines 184–195. A tool being present in the filtered catalog is not authorization and a session grant cannot be assumed to override host policy.

### Interrupt and settlement

The public server handler is session-wide in both versions: `packages/server/src/handlers/session.ts` line 611 in 2.2.2 and line 627 in 2.4.4 calls `session.interrupt(ctx.params.sessionID, ...)`. 2.4.4 `session/execution.ts` describes `interrupt(sessionID, ...)` and `awaitIdle(sessionID)` as process-owned session execution operations; `runner/step.ts` lines 105–120 tracks tool fibers and handles user stop cooperatively. No public method takes an execution/input identity or atomically checks that identity before interrupting. This is **not** an independent cutover blocker: design line 81 permits revoking local authority and remaining observe-only when a safe scoped interrupt is unavailable. Never perform a read-then-session-interrupt after a foreign takeover race; settlement requires host-attested terminal/idle and no outstanding work.

The 2.2.2 execution service likewise routes by session ID; neither inspected version supplies the required execution-specific public interrupt contract. An interrupt acknowledgement is not proof that effects or detached external work have settled.

### Output truncation and delivery

Both versions have `ToolOutput.truncate`. Source anchors: 2.2.2 `tool-output.ts` lines 13–14 (threshold constants) and 69–118 (truncate/spill); 2.4.4 lines 83–150 (truncate/spill). In runner step, [2.2.2 lines 126–128](https://github.com/anomalyco/opencode/blob/098aa7fd6e02b03d6fc410f0b052038c7d4c5e81/packages/core/src/session/runner/step.ts#L126-L128) execute calls, truncate output and publish the result; [2.4.4 lines 149–160](https://github.com/anomalyco/opencode/blob/5b84793faccfc258d866080ae3d9bdc3586c6ae9/packages/core/src/session/runner/step.ts#L149-L160) process and publish tool outcomes. This establishes the transformation can occur after callback return and before the next model context. It does not establish delivery of a spilled local file to the provider.

This means a tool callback's complete returned value is not sufficient proof the model received all bytes. The post-callback transformation can truncate content; an output path does not establish that a remote provider read the file. The observed builder source does not supply a host-issued full-delivery receipt. A safe application bridge must either impose a verified full-delivery path with tested size limits or return a typed partial/oversize result without granting full-read evidence. A synthetic large-output check is still needed for any eventual supported path.

## Compatibility conclusion and unblock path

The source supports basic tool registration, request-local tool shaping, native call execution, retries, and cancellation. It does **not** establish the approved design's essential trust contract: exclusive effective input/request lineage and exact final-payload handoff authorization for every provider attempt. No code-level substitute based on session ID, provider call ID, prompt marker, or a cached latest event is justified. Execution-specific interrupt is not required to unblock: revoke local authority and remain observe-only unless host evidence safely settles owned work.

Smallest credible unblock: obtain a supported OpenCode extension/public host contract supplying durable input/effective-lineage identity at model request and tool callbacks, plus authorization immediately before each actual provider transport handoff, bound to that exact post-hook payload/exposures. Then run isolated deterministic compatibility fixtures against both commits, including foreign same-session steer, tool continuation, request kind, retry, hard-deny, held transport/Stop race, tool replacement while a request snapshot is in flight, and synthetic large-result delivery. For cancellation, if no identity-scoped interrupt exists, revoke local authority and observe; require attested terminal/idle and closure rather than interrupting session-wide. Until lineage and handoff proofs pass, keep contextual workflow admission disabled. The installed CLI 2.4.4 version is not proof of the operator service's host version or configuration.

## Limits

This is fixed-source inspection, not execution against either version. The 2.2.2 report cited above separately records prior isolated fixture successes for native calls and MCP direct/Code Mode, but does not validate this contextual authorization boundary. No live service, arbitrary plugin, operator policy, provider handoff, real-model request, restart behavior, or user-private store was tested here.
