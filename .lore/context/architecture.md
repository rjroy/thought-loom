---
title: Architecture and working agreement
date: 2026-11-03
status: agreed baseline
tags: [thoughtloom, restart, architecture, workflow]
---

# Architecture and working agreement

## Agreed technology

- **Website:** Next.js with React.
- **Daemon:** Hono.
- **Runtime and tooling:** Bun.
- **Storage:** SQLite through Bun's built-in `bun:sqlite`, selected for the Phase 1 foundation. Each non-root thought has one evolution parent; weaver-discovered connections are stored in a separate linking table, not as additional evolution parents.
- **Agent runtime:** OpenCode, for Weaver, both Evolve modes, Agentic Search and Export, and optional Markdown segmentation.

## OpenCode integration and compatibility

Use the maintained `@opencode/client` from the daemon to discover the running operator-managed OpenCode service and use its authentication headers. Do not make an explicit URL, installation ID or manual credential copy a prerequisite for discovery. Keep credentials and the client server-side. Thoughtloom does not own OpenCode's startup, shutdown or upgrades.

Weaver, Classic Evolve, Save ideas only, Agentic Search and Agentic Export use
native tools. For new configurations the ordinary plugin registers Thoughtloom
tools and forwards calls; OpenCode handles provider configuration, model availability,
endpoints, credentials, execution and result delivery. There is no private
provider, catalog pruning, guarded directory or provider-request interception.
Optional Markdown segmentation is separate. Without a workflow transport,
fresh Classic Evolve, Search turns and Export are refused before admission;
weaving can queue and Save ideas only records messages without an agent run.

New Thoughtloom-managed OpenCode work explicitly selects the top-level
configured model on both transports and for segmentation. Search and Export
use the chosen effort's configured model variant; Weaver, both Evolve modes
and segmentation use Standard. A null effort mapping omits only the variant.
The ordinary plugin leaves agent selection to OpenCode; the legacy guarded
transport still uses named profiles, but `exportTools.model` is accepted only
for compatibility and does not select a model for new work. Connection
screening uses its own configuration. Do not rewrite saved bindings or
retarget existing sessions to apply these settings.

Discovery defaults to native workflows and a stable internal installation ID
for saved session ownership, not authentication. The plugin must still be
installed and configured to reach the intended daemon. Preserve explicit IDs
and pins; saved bindings keep their endpoint, transport and ownership even
when discovery changes ports. Explicit URL-only configuration keeps its
existing opt-in, and `exportTools` alone keeps the legacy guarded transport.
`nativeTools: false` with no legacy transport leaves only segmentation.
Standalone reads are a separate opt-in. See the [configuration contract](../../docs/server-startup.md#agent-configuration).

Do not rewrite prepared legacy inputs or replay entered prompts. Untouched
unbound Search, Weaver or Evolve work can acquire native ownership;
predecessor Export without native-tool ownership is not converted.
Historical guarded validation does not establish production readiness of the
ordinary plugin, and changes to the configuration contract do not authorize
changes to a live service.

OpenCode **2.2.2** is an allowed integration baseline; targeting a newer release is also allowed. Do not reject a service merely because its version is newer than the development baseline. Avoid exact-version equality checks or discovery constraints that silently enforce that restriction. Validate the API capabilities actually needed, and report a concrete incompatibility if one exists; accepting newer versions is not a claim that every future API will be compatible.

Reuse the prior [2.2.2 integration validation](../work/research/opencode-2.2.2-validation.md) and [restricted-generation research](../work/research/opencode-2.2.2-restricted-generation.md) as starting evidence. Their pinned versions and exact-version discovery examples describe historical fixtures, not production version gates. Revalidate relevant behavior with a focused compatibility smoke when integrating or changing versions; do not repeat broad research or alter the operator's service merely to reproduce the baseline.

### Agent tool-access policy

Weaver and both Evolve modes may also use operator-configured native tools and MCPs, including shell and filesystem access, subject to OpenCode permissions and operator policy. Thoughtloom application tools are explicitly scoped per role and, for Weaver, per purpose. An operator tool cannot gain application authority by using a reserved name. This still trusts operator tools with relevant context and any external side effects.

Agentic Search and Agentic Export allow only their named Thoughtloom tools, not other native or MCP tools. Markdown segmentation is separate: it has no library tools and denies native tools, returning a bounded segmentation selection or using structural grouping. After persistence imported thoughts can enter Weaver; that does not broaden segmentation permissions.

Thoughtloom's application capabilities must retain scoped reads, rejection filtering and authorized writes. Permissive native access is not a sandbox: a tool that can reach underlying files or databases can bypass those application boundaries. Stop cannot undo external effects, and session permissions do not sandbox service-level plugins or override operator hard policies.

Existing sessions retain their saved permission bindings rather than gaining access implicitly on restart.

### Native result attribution

The daemon durably reserves the installation and exact session ID before native creation. It checks the saved binding before sending private context. The tokenless loopback callback uses the configured installation and OpenCode's executor-supplied session ID to check the current binding, scope and named grants. Loopback is a trust boundary, not process authentication; never expose the callback through a proxy or tunnel. Authority is session-level: calls in the same active session share it, but different, forked, pending or closed sessions cannot inherit it. Stop, rejection and restore fences still apply. Standalone reads require a distinct credential and explicit opt-in, recognition of the ordinary OpenCode 2.5.1 namespace and an authoritative ownership miss; positive retained or ambiguous facts and lookup failures deny access. Backups do not prove negative ownership coverage.

OpenCode manages plugin metadata and auxiliary history. Thoughtloom checks the saved session binding and verifies the required ownership fields in session metadata, not the entire metadata object. It matches the actual user prompt by ID and content. Opaque metadata in inbox acknowledgements or history, synthetic messages and agent selection events do not change the match or prove completion. This applies to admission, observation and cleanup, including Search's separately sealed prompt match. A different actual user input is a conflict; cleanup does not claim it or intentionally interrupt unrelated work. Missing evidence calls for observation, not resending the prompt.

History helps establish whether the prompt finished; it does not authorize paired tool calls. Role permissions still govern those calls, and paired effects use durable action identities rather than native request leases or occurrence IDs. A completion tool stages its output for publication after successful settlement. Assistant prose or JSON cannot substitute for a tool receipt, and confirmed effects can survive failure. Settlement requires terminal evidence and no active or queued work. An empty snapshot or interrupt acknowledgement is not proof, and queued non-user work is not an owned prompt to cancel. Cleanup can confirm termination without reviving an interrupted run or publishing late output after Stop or rejection. The legacy guarded path still reconciles its occurrence receipts.

**Normal OpenCode history:** rejection blocks fresh Thoughtloom disclosures, not OpenCode's reuse of text already received. A continuation, fork or restarted chat can resend that text without a new callback. Closure, rejection and local deletion neither erase host/provider history nor undo external effects.

As an explicit exception to waiting for remote proof, a user may acknowledge remote uncertainty and retire one failed or interrupted interpretation-capable weave. This permanently fences its local execution and publication and removes only that run as an admission and dispatch blocker. The earlier native work may still run or have external effects, including overlapping a replacement. Retirement is not native settlement or cancellation; existing lawful cleanup remains best effort. Other active or unsettled runs still block, and queued automatic work may proceed under normal serialization. There is no automatic retirement.

The separate user-confirmed **Stop local tracking** decision ends **all** future
local execution, publication and cleanup retries for its exact identity,
including ordinary cancellation, rowless Search cleanup and import waiters,
across restart. It is not retirement or ordinary Stop. The runtime gates new
entry and joins actual entered execution/cleanup lanes before transactionally
recording an append-only receipt/fence and releasing only its blocker or
reservation. Native/cancellation journals, accepted input and saved output stay
retained; no native interrupt, settlement claim, sibling cascade or replacement
admission is implied. Existing queued work may proceed and external tools may
continue or overlap later work. Receipts survive authorized owner deletion and
backup/restore. Recovery after a lost acknowledgment reads the original
target/key; null is not proof a delayed write cannot commit and never authorizes
automatic replay. The [user-only bounded read/command contract](../../docs/daemon-api.md#background-work-reads)
uses normal-scope safe owner metadata, not AI history access or native
diagnostics. Backend authority is implemented separately from the approved
Settings/recovery screen; the browser → Next.js → daemon boundary and visual
approval gate still apply.

## Creation-owned connection discovery

Creation-owned connection discovery uses ordinary durable weave journals and the existing supervisor, not another queue. A connection-only purpose is encoded with its immutable subject/creation-origin trigger and has application-scoped reads plus warranted connections involving that subject, but no thought/title writes or public reply publication. Creation, receipts/issued membership and discovery admission commit together. Ordinary interpretation work remains a distinct dispatch/admission/retirement class. Evolve Stop fences pending discovery for its saved contributions/developments using persisted origins; it does not undo saved connections or establish remote cancellation. Weaver's tool policy is not a sandbox.

Direct contribution/development API creation has no originating run. Its thought and direct-thought discovery identity commit together in the knowledge writer; direct and run-origin triggers have separate validity contracts and retain their exact bytes in backups. Direct owners cannot impersonate a run-created source or be swept into an unrelated Evolve Stop cascade. This uses the existing immutable run journal, not another queue or schema version.

Automated connection writes deduplicate only inside the Weaver/Evolve capability aggregate, by directed endpoints and category. Authorization and full reads precede lookup. An eligible match yields an explicit already-present result with original attribution; any explicitly rejected match yields only an opaque not-created result and prevents an equivalent clone, including when another match is visible. Lookup/effect/no-op, exposures and immutable receipt/result commit together. Replay never reinterprets a no-op after restoration. Direct/manual connections remain multiplicative, with no global unique constraint or category/direction collapse. Existing JSON TEXT journals carry these typed outcomes without changing frozen logical backup inventories.

Local connection screening separately skips unordered pairs with any active AI-visible connection, before the judge and again at initial-prompt publication. Its remaining coverage is exhaustive. Logical-7 adds one private nullable connection FK per screening pair as explicit historical exclusion proof; real probabilities remain unchanged, and exclusions commit atomically with nominations/witnesses/exact input. They are not cross-review negative caches or authority to replay restored work. Connection changes alone do not force search fallback, and an already-prepared prompt is never rewritten. This optimization does not broaden write deduplication or manual restrictions.

## Daily-review core

New bounded daily connection review uses restricted Weaver runs with no title authority or public reply. Immutable UTC-date batches and run-linked members seal admission; successful connection investigation records a member completion time, including no-change reviews. Historical combined reviews retain their two-check protocol and exact identities. Separately, deterministic scheduling admits up to 20 active untitled subjects per UTC day, including media, using title-only runs without original file access. Execution and uncertainty remain in the existing journals and supervisor. Historical creation ownership does not suppress daily screening. Cross-purpose coordination preserves settlement and restore fences. [Admission and scheduling](../../docs/database-schema.md#daily-review-metadata-and-scheduling) run at configured boot and on the shared technical timer. Connection rotation's initial 30-day/20-subject policy is tuning, not a schema constant or a model-effort quota.

The immutable nullable scheduled-purpose marker distinguishes new scheduled runs from old arbitrary trigger strings. Migration and logical-1 through logical-7 restore leave historical markers null; no frozen prompt or run identity is rewritten. Logical-8 carries the marker and validates its purpose-specific authority.

Ordinary Weaver completion and Evolve contribution completion require a current subject title at the fenced publication boundary; media title regeneration and scheduled title work use the same rule. Existing or concurrent user titles satisfy it and are never overwritten. Missing-title completion fails rather than publishing success.

Previously prepared native inputs and bindings are never rewritten or replayed to obtain a title. Missing-title completion is not a successful outcome; confirmed effects can remain. Subjectless generic legacy weave admissions are not title-generation work.

## Client and daemon boundary

The browser client must never access the daemon directly. Browser requests that need daemon functionality go through the Next.js server, which communicates with the daemon.

```text
Browser (React) → Next.js server → Hono daemon
```

The implemented Next.js server uses fixed application routes and server-side HTTP forwarding to the Hono daemon. Credentials remain server-side. See the [web setup and workflows](../../docs/server-startup.md) and [daemon API](../../docs/daemon-api.md). Preserve this boundary when extending either side.

## Working agreement

Work on the daemon and the web client separately, in distinct implementation scopes. A client or visual task does not authorize changing the daemon to make it work.

If visual/client work is blocked because the daemon does not support what is needed, stop and discuss the missing capability with the user before proceeding. Do not silently expand the task into daemon work or bypass the server boundary to work around the gap.

## Daemon-first development

The initial implementation sequence built and validated the daemon before the visual client. The first milestone established immutable thoughts, evolution trees, separate connections, and rejection/restoration through domain logic, SQL storage, and a Hono API, without real AI or UI work. Both agent integration and the Next.js client are now implemented; these phases describe the project's starting sequence, not unfinished prerequisites.

Provide practical Bun scripts so the user can exercise daemon behavior without a visual client. These scripts do not need a polished CLI experience. They complement, rather than replace, automated tests of the business rules.

Agent integration and the Next.js client use the established domain operations and contracts. Search and export must remain exercisable independently of the visual client.

The domain model describes thoughts and their behavior, not screen layouts or cards. A visual change may require a different query or response shape, but must not automatically trigger a domain-model rewrite. If it exposes a genuinely missing business capability, stop and discuss it under the working agreement above.

## Visual-client design gate

The original Phase 5 gate required an **Impeccable comp-led design phase for each screen** with the user before client implementation. The client now exists; the designer-led per-screen approval gate remains in force for future visual implementation. Use the [implemented design system](../../apps/web/DESIGN.md) and approved screen references as current context, not as blanket approval for new visual work.

The designer owns this work using the Impeccable workflow. Establish the relevant screen inventory and shared visual direction, then review and agree screen comps before implementing visual changes. Mockup layout alone does not approve colors or imagery. Settings now implements installation-wide additional instructions for Weaver, Evolve, Agentic Search and Agentic Export, separately from operator model/tool configuration; see the [Settings agreement](agent-instructions.md). Do not invent additional Settings features to complete a comp.

Any daemon capability gap exposed by design still requires discussion, not a silent domain rewrite or an out-of-scope daemon change.

These are the agreed starting constraints and development direction, not a complete architecture or implementation plan. Further architecture decisions remain open for discussion.
