---
title: Thoughtloom tools in ordinary OpenCode sessions
date: 2026-12-10
status: draft
tags: [thoughtloom, opencode, native-tools, authorization]
modules: [agent, daemon]
related: [.lore/work/design/opencode-tool-plugin.md, .lore/context/architecture.md]
---

# Thoughtloom tools in ordinary OpenCode sessions

## One plugin, two authorization paths

One ordinary plugin works with or without `thoughtloom-web`. OpenCode owns tool calling, execution, and result delivery, as well as model selection, provider endpoints, and API keys. The plugin registers Thoughtloom tools and forwards their calls to the daemon. It neither registers a provider nor prunes the provider catalog, requires no special directory, and does not inspect provider request or response dialects. Assistant prose or JSON is never a command or completion receipt. There is no separate human preview.

| Path | What the daemon authorizes |
| --- | --- |
| Standalone OpenCode | Explicit read opt-in for a trusted installation and a verified unmanaged session. Use dedicated read-only endpoint authority, not a user token or run credential. No web client, application run, writes, or workflow completion. |
| Thoughtloom-bound OpenCode | An authorized frontend request goes through the web server to the daemon. The daemon creates a fresh native session on the paired trusted installation and maps its ID to the active Thoughtloom run or authorized context before sending any private context. A context binding allows only scoped reads; the daemon must explicitly grant each named action. |

**Authority is session-level.** OpenCode 2.5.1's [`ToolContext`](https://unpkg.com/@opencode/plugin@2.5.1/dist/promise/tool.d.ts) inherits `sessionID` from [`Tool.Context`](https://unpkg.com/@opencode/schema@2.5.1/dist/tool.d.ts). The plugin forwards that runtime value, never a session ID supplied as a model argument. The daemon authenticates the plugin and looks up the paired installation and session ID to determine scope and allowed actions. Every call from that same session, including a direct continuation while the grant is active, gets the same authority subject to current eligibility. A different session, including a fork or child, cannot inherit it.

Durably reserve the paired installation and exact native session ID before creation can make the session visible, following the [existing bind-before-create ordering](../../../src/agent/opencode-adapter.ts#L163-L186); if the host cannot reserve first, require equivalent trusted native proof that the session cannot be mistaken for unmanaged, or leave the bound route disabled. Keep pending or uncertain reservations, including after a lost create acknowledgment, and deny both bound authority and standalone reads until reconciled; missing metadata never proves that a session is unmanaged.

Recheck the live binding and grant on each bound call; after closure, later calls in the same session are denied. Retain minimal ownership even after local deletion so a closed managed session cannot downgrade to standalone reads. Neither credential confers authority at the other endpoint. Keep credentials outside prompts, tool arguments, and logs.

Standalone reads require the dedicated read opt-in, an authenticated, paired OpenCode installation forwarding a host-provided session ID, and a successful lookup of that pair in the daemon’s authoritative current binding state with no owned or reserved record; reuse existing binding persistence and recognition. Because the daemon reserves before creation and retains ownership after closure or deletion, that known-store miss means the session was not daemon-created; missing or unverifiable native metadata does not establish a miss, and lookup failure, incomplete or incompatible binding state, or installation ambiguity must deny access.

## What must survive the change

- **Read scope:** Recheck eligibility at the daemon on each call and before returning private data on retry. Apply the existing [AI read scopes](../../../docs/daemon-api.md#read-scopes), including rejection and indirect provenance/response filtering. Raw storage, user inspection, and retained originals are not general plugin read capabilities.
- **Application effects and recovery:** Validate named actions and their arguments at the daemon. Keep existing domain rules, transactional effect safeguards, and Stop, rejection, restore, and publication fences. Unknown outcomes do not authorize replay. Session authority does not replace those application rules.
- **Tool policy:** Use native permissions to keep Search and Export restricted to their named tools and segmentation without library or operator tools. Preserve eligible operator tools for Weaver and Evolve. Leave a workflow unavailable if its required policy cannot be enforced; application permissions are not a sandbox for operator tools.

## Private data: normal OpenCode history

**Product decision: Normal history.** After rejection, Thoughtloom denies fresh access to the rejected material through its own reads and context. Closed run grants still fail closed. OpenCode retains its ordinary history behavior: a continuation, fork, or restarted chat may send text already received to a model without another Thoughtloom call. The same risk applies to private standalone reads. This is not deletion from host history, a guarantee against resend, or a way to undo external effects.

That history decision does not authorize installation or private disclosure, or change the current no-private-production status. Validate the application boundary with synthetic data. Installation and private disclosure require separate opt-in. Deployment approval does not confer standalone read access, admit a bound context, or grant a named effect. This design adds no per-call approval flow.

## Decision, first delivery, and unknowns

**Decision.** Use one ordinary OpenCode plugin and keep session authority in the daemon. This supersedes the [November design](opencode-tool-plugin.md) without changing the [current guarded implementation](../../../docs/server-startup.md#guarded-native-workflow-integration). Exact turn, request, and occurrence lineage, provider HTTP inspection, and tool-result delivery probes are not gates for this design. Rely on OpenCode's tool plumbing; do not reimplement or validate it.

**First delivery and remaining check.** Start with standalone reads and one daemon-bound context read. Verify only our mapping and authorization on synthetic data: opted-in standalone reads work but writes fail; an active bound session gets scoped reads and only explicitly granted actions; rejected material, a different installation or session, and a closed or uncertain binding cannot gain access outside their scope. A closed managed session cannot fall back to standalone. A host that cannot establish trusted session ownership leaves the bound route off. Do not substitute a proxy, private provider, or assistant-output protocol.
