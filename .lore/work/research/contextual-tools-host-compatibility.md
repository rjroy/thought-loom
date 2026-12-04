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

## Subsequent proof under automation-only scope

The earlier no-go applies to the stronger scope then proposed: support for same-session steering/foreign messages and exact post-hook provider handoff authorization. It is not a failure of the narrower supported automation-only smoke. The smoke below tested a daemon-owned automation root session and a separate control session; it did not inject or test extra messages/steering. The scope is described in the [current contextual tools design](../design/contextual-agent-tools.md).

The parent supplied the installed 2.4.4 package provenance and isolated-network prerequisite. Static checks recorded the direct stock ELF build ID `588d7307f333293c728b74df19b7323c20736899`; the plugin SDK was pinned to exact `@opencode/plugin@2.4.4` in the disposable fixture package/lock. No repository fixture guard was changed. Native run used a fresh owned fixture under `/tmp/opencode/native-proof.vHaLUERX`, clean `env -i`, and `timeout 70s unshare -Urn`; the namespace brought up loopback only. Captured IPv4 and IPv6 route files were empty. The final command exited **0**.

The fake loopback provider observed one control request with no `fixture_echo` tool and two automation requests with the typed direct `fixture_echo` tool. The automation turn had one admitted prompt, one native tool call with `{value: "alpha"}`, returned `fixture-result:alpha` into the next provider request, and completed successfully at idle. The executor log records exactly one invocation for the automation session and the expected input. The initial startup attempt failed because the test client omitted server authentication; the fixture corrected this using its generated fixture credential and the final run passed. Cleanup completed for owned server/provider processes. Relevant compact artifacts are `tool.log`, `server.log`, `routes.log`, `routes6.log`, and the final PASS summary in `proof.log`; the full provider transcript is deliberately not reproduced here.

Reproduction outline (all dependencies already installed in this fixture; no install step during execution):

```sh
cd /tmp/opencode/native-proof.vHaLUERX
timeout 70s unshare -Urn env -i \
  PATH=/usr/bin:/bin HOME="$PWD/home" XDG_CONFIG_HOME="$PWD/xdg-config" \
  XDG_DATA_HOME="$PWD/data" XDG_CACHE_HOME="$PWD/cache" XDG_STATE_HOME="$PWD/state" \
  TMPDIR="$PWD/tmp" OPENCODE_CONFIG_DIR="$PWD/config" OPENCODE_DB="$PWD/db/opencode.db" \
  FIXTURE_ROOT=/tmp/opencode/native-proof.vHaLUERX \
  /bin/sh /tmp/opencode/native-proof.vHaLUERX/namespace.sh
```

This is a bounded native smoke, not proof of the Thoughtloom broker or any actual Export workflow. It did not test local lease revocation, OpenCode 2.2.2, operator service configuration, or unsupported steering/handoff cases. It supports only the narrower claim that the tested stock 2.4.4 runtime can expose a direct typed plugin tool to the designated automation session, withhold it from the control session, execute it, and carry its result into a successful native turn under this isolated fixture.

### Native callback through the contextual route

A subsequent synthetic native proof exercised the actual unmounted `contextual-tools-route` and `contextual-export-read` implementation through its private authenticated HTTP endpoint, backed by test-owned in-memory SQLite authority. This is distinct from the preceding Echo-only executor proof. Under stock OpenCode 2.4.4 in the isolated loopback-only namespace, one admitted automation prompt produced one typed `read_thought` call. The control session's sole provider request had no such tool; the automation's two requests advertised it, and the continuation carried the complete synthetic eligible thought result. The turn reached successful idle. Evidence records one executor call and one saved invocation receipt, unchanged knowledge tables, zero legacy `run_steps`, and zero full-read witnesses. After the fixture grant was closed, both receipt replay and a fresh callback were refused with HTTP 409, and neither disclosed the result. This is fixture grant-closure behavior, not proof of production Stop.

Compact artifacts: `/tmp/opencode/contextual-proof.LhvPNphT/proof.log` (PASS summary), `tool.log` (callback receipt), and `run.ts` (fixture assertions and route wiring). The fixture record reports `PASS`; the exact invocation/exit details remain in the test lane result and are not reconstructed here. IPv4/IPv6 route captures were empty. All inputs and content were synthetic. No transcripts, prompts, credentials, or session identifiers are included.

This proves neither report staging/publication nor durable production authority, and does not test OpenCode 2.2.2 or operator service behavior. It is scoped to the automation-only design; it does not revisit unsupported steering or broader provider-handoff guarantees.

### Pass 2: older-daemon predecessor compatibility

Against the exact predecessor `146a15b` (before the durable contextual schema), an older daemon failed startup with exit **1** on the populated contextual store after the compatible execution-owner lease was released. The populated legacy control started and stopped cleanly (exit **0**). A separate direct predecessor-migration diagnostic exited **1** with `legacy mutation of contextual run fenced`. Post-checks exited **0**: contextual rows were unchanged, no legacy steps were created, and both contextual and legacy execution-owner leases could be reacquired and released. This tests an older daemon against a populated contextual store—not an empty mixed store, and not a general binary-downgrade guarantee.

The compact evidence is under `/tmp/opencode/contextual-predecessor-BBe7FQ`: `contextual.result`, `legacy-populated.result`, `legacy-clean.result`, `migration-diagnostic.log`, `migration-diagnostic.result`, and `check.result`/`check-final.log`. Ordinary logical-11 backup/restore remains supported; contextual capture refuses, with no new logical backup format. This is compatibility evidence only, not authorization to downgrade or roll back a deployed binary.

### Pass 3: native contextual read and report finalization

The final fresh synthetic fixture at `/tmp/opencode/contextual-finalize.H8IWswPa` ran stock OpenCode 2.4.4 with `timeout 75s unshare -Urn env -i ... "$D/namespace.sh"`; exit **0**, empty IPv4/IPv6 routes, and owned-process cleanup succeeded. The separate control session saw no tools. The automation had one admitted prompt, made a native scoped read returning a complete DTO that matched its durable result at the fake-provider continuation, and submitted a typed report. The authenticated model-request assembly hook recorded the same read occurrence from actual native history; the fixture also verified public history call IDs, effective tool inventory, and native session permissions. OpenCode ended silently with native stop followed by successful idle.

Finalization atomically accepted the exact user-only report, preserving CRLF, fenced Markdown, and appendix bytes; the AI-authorized finalization attempt was denied. Knowledge remained unchanged, with no legacy run steps or full-read witness writes. Compact evidence is `proof.log`, `hook.log`, `routes.log`, and `routes6.log`; all inputs and records were synthetic. This validates a fixture path only: no production activation, operator service, or OpenCode 2.2.2 behavior is claimed.

The post-CE-PUB-01/02 retest at `/tmp/opencode/contextual-worker-live.XBVfdNi5` repeated this proof with the real `RunWorker` owning both broker gate and finalizer. The public session/history/inbox/active observer ran asynchronously and was joined; it confirmed the ordinary completed turn. There was no manual input or production mount. Exact Markdown and authorship attribution, isolated control session, unchanged knowledge, and absence of legacy writes passed. The worker was paused and drained before database/owner-lease close; cleanup reported zero pending drain work. The exact command `timeout 75s unshare -Urn env -i ... "$D/namespace.sh"` exited **0**, IPv4/IPv6 routes were empty, and owned cleanup completed. This covers normal completed observation and lifecycle cleanup, **not** a stock-OpenCode held-Stop fault test; that fault path is covered by the checked-in fixture. Evidence is the compact fixture `proof.log` only; it contains no retained excerpt here.
