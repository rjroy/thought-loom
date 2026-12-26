# Daemon API

[Start here](../README.md) · [Server startup](server-startup.md) · [Database schema](database-schema.md) · [Testing](testing.md)

This is the loopback Hono API. Route definitions are in [`src/daemon/app.ts`](../src/daemon/app.ts); business creation and title rules live in [`creation.ts`](../src/domain/creation.ts) and [`title.ts`](../src/domain/title.ts). Public routes have no version prefix. Configured agents run asynchronously; HTTP admission is not model completion.

## Authentication

Public routes require:

```http
Authorization: Bearer <configured-role-token>
```

On public routes, the daemon compares the credential with `THOUGHTLOOM_USER_TOKEN` or `THOUGHTLOOM_AI_TOKEN` and assigns the corresponding role. Body fields, query parameters, and `x-role` headers cannot select or elevate that role. The private [OpenCode session callback](#opencode-session-tool-callback) uses no bearer for managed calls and a separate read-only bearer for explicitly enabled standalone reads. The [legacy callbacks](#private-opencode-workflow-callback) use a separate bearer. Neither separate bearer grants a public role.

These are server-side service credentials, not user accounts. The browser client calls through Next.js; neither credential belongs in browser code. No permissive CORS access is enabled.

## Requests and responses

- Commands with JSON input require an object. Unknown body properties are rejected rather than silently accepted.
- Text and reference fields must satisfy domain validation. Most creation fields are assigned by commands, not supplied by clients.
- Ordinary record read routes accept only the optional `scope` query parameter, once. Browse and Search have their own parameters below. The command routes below reject query parameters.
- Successful creates normally return `201`; queued file admissions and media interpretation retries use the `202`/replay contracts below. Reads and title changes return `200` JSON; rejection/restoration returns `204` with no body.
- Ordinary record collections are plain arrays. Search returns results and filter counts; import, search-session and background-work catalogs have bounded pagination.

### Read scopes

| Scope | User role | AI role |
| --- | --- | --- |
| `normal` (default) | Active material. | Active material with rejected parent/source references redacted. |
| `history` | Active and rejected material for deliberate inspection. | Forbidden. |
| `show-rejected` | Active and rejected material, not rejected-only. | Forbidden. |

Normal connection reads also exclude connections whose endpoints are rejected and connections explicitly rejected on their own. Responses have ordered thought associations: normal user reads remove rejected IDs and hide a reply if no eligible association remains; AI reads hide the entire reply if any associated thought is rejected. User history/show-rejected reads retain all associations. Inspection changes visibility, not the response record shape.

User `history` and `show-rejected` thought and connection reads add `rejected: boolean`. This reports explicit rejection of that record, not rejection of a connection's endpoints. An active connection to a rejected thought can therefore have `rejected: false` in inspection reads. Normal thought/connection reads retain their existing record shapes, without this field. Inspection metadata does not change immutable thought content.

AI can still read an active descendant of a rejected thought, but its returned `parentId` becomes null and rejected source IDs are removed. Persisted ancestry is not changed by this projection.

## Background work reads

These user-only daemon reads expose control metadata across the library. They
do not offer inspection scopes, write state, contact a native agent or discover
an agent service. The owned runtime also installs the separate
[durable local-stop command](#stop-local-tracking) below, with or without agent
configuration. These backend contracts do not imply that the Settings entry or
background-work screen is implemented. Authenticated responses use
`Cache-Control: private, no-store`.

| Method and path | Result |
| --- | --- |
| `GET /background-work/summary` | `200` with `{"counts":{"needs-attention":0,"in-progress":0,"locally-closed":0}}` when there is no listed work. Counts cover each entire view, not just a loaded page. |
| `GET /background-work` | `200` with `{items, nextCursor}`. |
| `GET /background-work/runs/:id` | `200` with `{item}` for a known run, retained rowless Search cleanup identity or local-stop record surviving owner deletion. |
| `GET /background-work/import-files/:id` | `200` with `{item}` for a known import file, including one linked to a run. |

Unknown detail identities return `404`. Missing or invalid credentials return
`401`, and the AI role receives `403`. Unknown or repeated query parameters,
invalid values and malformed or mismatched cursors return `400`. Summary and
detail routes accept no query parameters.

The list accepts only these singleton parameters:

| Parameter | Values and default |
| --- | --- |
| `view` | `needs-attention` (default), `in-progress`, or `locally-closed`. |
| `limit` | Decimal integer from 1 through 100, default 25. |
| `cursor` | Opaque continuation from the preceding page, at most 2048 characters. |

Attention includes uncertainty, pending cancellation, failures and
interruptions, including historically settled Weaver/Evolve work whose
recorded journal does not prove safe cancellation. In-progress includes queued,
submitting and running work, and runless waiting import files. A pending
cancellation takes precedence over an otherwise active status. A durable local
stop instead places its work in `locally-closed`, without claiming remote
settlement or replacing its recorded failure/cancellation reason.

Results include Weaver, Evolve, Search, Export and import work, including
automatic work and unresolved Search cleanup retained after its run is purged.
An import file linked to a run is listed once as that run, not again as a file;
its file identity remains available through the detail route. Successful
settled work and restore-fenced inert work without a local-stop record are
excluded from the views and counts. A known restore-fenced target can still be
read through its safe detail route. Detail can also return known terminal items
not present in a view.

Each item has:

| Field | Meaning |
| --- | --- |
| `target` | `{type:"run" \| "import-file", id}`. |
| `kind` | `weave`, `evolve`, `search`, `export`, or `import`. |
| `status` | Recorded run status (`queued`, `submitting`, `running`, `uncertain`, `completed`, `interrupted`, `failed`); import-file outcome (`imported`, `skipped-identical`, `skipped-changed`, `failed`, `interrupted`) or `waiting`; or retained rowless Search cleanup state (`pending`, `settled`, `ownership-conflict`). A receipt-only deleted owner uses the local `interrupted` projection, not a recovered native outcome. |
| `createdAt` | Original run or import-file creation timestamp, or null for rowless Search cleanup or a receipt-only identity after owner deletion. Never the time of the last poll or a guessed waiting-since time. |
| `owner` | `{type, id, title}`, where type is `thought`, `search-session`, `import`, `export`, or `unknown`; ID and title can be null. |
| `reason` | Null or `uncertain`, `cancellation-pending`, `failed`, `interrupted`, `ownership-conflict`, `waiting`, or `unverified`. |
| `actions` | `{checkStatus:true, stopLocalTracking:boolean}`. A list action is advisory; load fresh detail before confirmation. Without a runtime local-stop controller, `stopLocalTracking` is always false. |
| `localStop` | Detail-only optional `{identity,eligible,reason}` when the controller can identify the target. Identity is defined below; reason is null when eligible, otherwise `already-stopped`, `already-inert`, `nothing-outstanding` or `owner-unavailable`. |

Owner titles follow normal visibility: a rejected thought or deleted Search
session does not reveal its title. Items do not expose thought bodies, prompts,
queries, requests, outputs, import filenames or paths, native bindings, or raw
errors. A reason describes retained state, not a prediction of retry or remote
settlement. There is no waiting-since or next-retry timestamp in this DTO.
In particular, `unverified` is not proof that native work stopped.

The list sorts known creation times oldest first, then null times, with ties
ordered by target type and ID. It never substitutes a Search session timestamp
for a purged run. Cursors are authenticated with a process-local key and bind
the effective view and limit; repeat both on continuation, and start over after
a daemon restart. Pagination is a live keyset walk, not a snapshot. Changes
after the cursor boundary can appear on later pages; changes before it require
a fresh listing, and work can leave a view between requests.

### Stop local tracking

This is a permanent **local** decision, not ordinary Stop, interpretation
retirement, remote cancellation settlement or deletion. It supports all five
run kinds, Search cleanup whose run was purged, linked import files and runless
import waiters. Load the exact target's fresh detail and require
`localStop.eligible`; do not infer authority from a list row or terminal status.
Read-only repository construction does not install the command routes.

| Method and path | Contract |
| --- | --- |
| `POST /background-work/runs/:id/local-stop` | Required `Idempotency-Key` and JSON command below. New decision: `201 {receipt}`; exact replay: `200 {receipt}`. |
| `POST /background-work/import-files/:id/local-stop` | Same contract, with the file's exact reservation identity. |
| `GET /background-work/runs/:id/local-stop/by-key/:key` | `200 {receipt}` or `200 {receipt:null}` for a known target/key; unknown target: `404`. No native call or write. |
| `GET /background-work/import-files/:id/local-stop/by-key/:key` | Same recovery-read contract for the original file target. |

All four routes are user-only and reject query parameters. The key uses the
existing case-sensitive `[A-Za-z0-9._:-]{1,128}` grammar, without trimming or
normalization. POST requires `application/json` (optional UTF-8 charset), a body
of at most 4096 bytes, and exactly:

```json
{
  "acknowledgeRemoteUncertainty": true,
  "expected": {"type":"run","id":"<run-id>","kind":"weave","generation":"3"}
}
```

Copy `expected` from the fresh detail, not from client-generated IDs or native
metadata. Its exact union is:

```text
{type:"run", id, kind:"weave"|"evolve"|"export"|"search"|"import", generation:string|null}
{type:"import-file", id, importId, runId:string|null, generation:string|null,
 waitingOnFileId:string|null, outcome:null|"imported"|"skipped-identical"|"skipped-changed"|"failed"|"interrupted"}
```

Generations are canonical nonnegative decimal strings within signed int64;
Search additionally uses the application's safe-integer bound. A run generation
is null only for rowless Search cleanup. A file generation is null exactly when
`runId` is null; a linked file cannot also have a waiting-on file. Clients supply
no timestamp, native session/prompt identity or receipt fields.

The receipt has exactly `{target,requestKey,identity,stoppedAt,
state:"local-tracking-stopped",remoteState:"unknown"}`. `target` is the original
`{type,id}`; `identity` is the original confirmed expectation, and `stoppedAt`
is the daemon's recorded local decision time, not a remote completion time.
Linked run/file identities share a fence, not interchangeable receipt targets:
retain the original route, key and expected identity.

Exact replay returns the original receipt before fresh eligibility checks,
including after owner rejection or authorized Search/export deletion. Another
key for that stopped work, changed expectation, stale generation/reservation,
wrong target/kind or newly ineligible target returns `409` without retargeting.
Missing targets return `404`; missing/invalid credentials return `401`, AI role
`403`, invalid keys/identities/acknowledgment or extra fields `400`, oversized
bodies `413`, unsupported content type `415`, and unexpected failures a sanitized
`500`. Conflict responses use the ordinary `{error:"Conflict"}` shape, not a
new durable reason or eligibility snapshot.

**An absent receipt is only a read-time observation.** `200 {receipt:null}`
does not prove that an earlier delayed POST cannot later commit. A timeout or
failed read does not prove failure either. After uncertain acknowledgment,
retain the exact target/key/expected payload and read that same receipt; never
automatically replay the command, change keys or stop a replacement identity.
Receipt reads remain user-only control access after rejection/deletion and
expose no owner title, thought content, prompt, output, path or native binding.

The runtime gates new local entry synchronously, joins actual entered execution
and cleanup promises (including Search ACK/cleanup tails and direct/driver import
work), then revalidates and transactionally records the receipt/fence. Success
does not precede that join. It starts no native interrupt or cancellation call.
An already-entered remote call may finish while the local command waits;
subsequent application callbacks cannot publish or restart cleanup.

The durable fence prevents future execution, late publication and **all** local
retries for that identity, including ordinary cancellation, Search cleanup,
import processing and waiter promotion, across restart. Active runs become
locally interrupted without changing generation; pending import files become
interrupted while retaining accepted payloads. Terminal statuses, native facts,
cancellation/step/cleanup journals, saved output and drafts are not rewritten
into success, settlement or a new reply. Ordinary Stop afterward cannot reopen
the stopped work. Retirement remains different: its lawful cleanup continues.

Only the selected work's blockers/reservation are released; a Search turn's
active slot closes. Stopping one import holder does not stop its sibling files
or waiters, which can proceed under normal admission; stopping a waiter cannot
promote it. Evolve's independently owned discovery runs are not cascaded by this
command. Existing queued work may become runnable, but no replacement run,
interpretation, import or export is automatically admitted by the command.
New user work remains a separate action subject to other blockers. Export Delete
is also separate: its metadata can become `ready` after a local stop even while
remote cancellation remains pending. Search Delete retains the fence/receipt
and any existing cleanup facts without starting new cleanup for stopped work.
None of these actions proves the remote agent stopped, withdraws sent context
or undoes external tool effects.

## Additional agent instructions

`GET /settings/agent-instructions` and `PUT /settings/agent-instructions` are
user-only routes. AI-role requests are forbidden. Responses use
`Cache-Control: private, no-store`.

GET returns the global server-side settings:

```json
{"weaver":"","evolve":"","search":"","export":"","revision":0}
```

PUT requires all five fields with no unknown properties. Each instruction is a
string of at most 16 KiB of UTF-8 text. Accepted whitespace and leading BOM are
preserved. Empty strings mean no additional guidance. The JSON request stream
is independently limited to 397,312 bytes.

Submit the revision returned by the last read. The daemon atomically replaces
all four fields, increments the revision, and returns the complete saved object
with status `200`. A stale revision returns `409` without changing settings.
Invalid input returns `400`; oversized bodies return `413`; unsupported content
types return `415`.

These instructions supplement built-in instructions for Weaver, Evolve,
Agentic Search and Agentic Export. They do not configure import segmentation,
models, effort levels, tool permissions or data-access rules. Settings are read
when a run prepares its initial prompt, then retained unchanged through that
run's capability exchanges and recovery. An already-prepared run is not changed
by a save; the next turn in an existing conversation uses the latest settings.
See the [product agreement](../.lore/context/agent-instructions.md).

## Response records

| Record | Fields |
| --- | --- |
| Thought | `id`, `text`, `title`, `titleAuthor`, `author`, `kind`, `createdAt`, `origin`, `parentId`, `sourceIds`; media originals additionally require `mediaSource`. |
| Connection | `id`, `fromId`, `toId`, `category`, `proposedBy`, `explanation`, `sourceIds`. |
| Response | `id`, `text`, `role` (`addendum` or `fallback`), `state` (`complete` or `interrupted`), `thoughtIds` in issued order. |

Thought and connection IDs are generated by the daemon. Thought creation timestamps are UTC ISO strings. `author` describes the immutable thought; `titleAuthor` describes its current title and may differ. Untitled HTTP-created thoughts have `title: null` and `titleAuthor: null`; the display fallback is the first five words of the text, not a generated title stored by capture.

Thought attribution also supports `author:'source'`, `kind:'imported-original'`, `origin:'markdown-import'`: imported wording with unverified original authorship, not user endorsement or AI authorship. Such thoughts are independent roots with empty supporting `sourceIds`. Title authors, connection proposers and credential actors remain only `user`/`ai`. Import membership is not an extra ordinary Thought field; it is available separately through the user-only provenance route below.

Retained media originals are the other source variant: `author:'source'`, `kind:'media-original'`, `text:null`, `origin:'media-import'`, `parentId:null`, `sourceIds:[]`. Their required `mediaSource` is `{id,name,mimeType,byteLength,fileAuthorship:'unverified',clarification,clarificationAuthor}`. Clarification is exact nonblank user wording or null, with `clarificationAuthor:'user'` exactly when present, otherwise null. An absent title uses the display filename, not invented thought text. Ordinary/scoped/inspection reads, nested search context and saved-search thought previews hydrate this variant with the same visibility rules; rejecting a source hides its descriptor from AI access, including through an active descendant's provenance.

The [media import routes](#retained-media-import-and-source-inspection) retain and validate originals, admit normal weaving and support inspection/download/retry. `/thoughts` creation commands still create textual thoughts only. Daemon startup connects the private store, [bounded validators](server-startup.md#internal-media-validation) and normal Weaver/Classic Evolve [shared-file path resolver](server-startup.md#retained-media-and-shared-filesystem). Paths can enter private model context and scoped native tool results, not public Thought or API fields. Search and Agentic Export read eligible descriptors/clarification, not originals; Markdown whole-document exclusion is unchanged. The Next.js client implements media upload through its server boundary, decodes media descriptors and displays clarification and processing/recovery controls. Original download is explicit; the client does not render original binaries inline. See the [web workflow](server-startup.md#image-and-pdf-import-workflow), [agreement](../.lore/context/media-import.md) and [storage contract](database-schema.md#media-source-storage-foundation).

A response has a nonempty, unique association list; a fallback has exactly one associated thought. Shared text is retained once. The state field describes that retained output. A completed Evolve reply links to its issued developments in order, or uses the admitted contribution as fallback when no separate development was recorded. Machine protocol envelopes and malformed output are not conversational replies.

### Read routes

All accept the read scopes above and return `200` JSON:

| Method | Path | Result |
| --- | --- | --- |
| GET | `/thoughts` | Thought array, including parent links for tree inspection. |
| GET | `/thoughts/:id` | One visible thought; otherwise `404`. |
| GET | `/thoughts/:id/responses` | Visible retained responses associated with this thought. |
| GET | `/thoughts/:id/connections` | Visible incoming and outgoing connections, retaining their recorded direction. |
| GET | `/thoughts/:id/children` | Visible direct evolution children, not all descendants. |
| GET | `/connections` | Connection array. |
| GET | `/connections/:id` | One visible connection; otherwise `404`. |
| GET | `/responses/:id` | One visible retained response; otherwise `404`. |

Each per-thought relationship route requires the requested thought to be visible under the same read scope; a missing or hidden thought returns `404`. A visible thought with no visible related records returns an empty array. These reads use existing response, connection, and evolution relationships; they do not traverse discovered connections as evolution ancestry. Child and connection inspection records include the `rejected` field described above. Shared response associations follow the same visibility policy as `/responses/:id`, including the stricter AI rule.

Completed interpretation-capable weaving retains its final outcome through these response routes, associated with the original capture and any issued interpretations. This includes no-findings outcomes and source-access limitations; a failed URL does not create a fake interpretation. Automatic connection-only work retains an internal protocol outcome, not a public/searchable Full reply. Shared-response AI visibility still requires all associated thoughts to be eligible. URL summaries are ordinary searchable interpretation thoughts with inline source links, not a new response or source-record type. Capture requests remain unchanged.

New daily connection review publishes no Full reply or new thoughts and can create only warranted subject connections, not titles. Separate bounded title scheduling fills absent titles, including media titles, without opening originals or publishing a reply. Existing combined reviews retain their saved protocol. Successful review timestamps are private scheduling metadata, not an added Thought DTO field. Configured daemon startup schedules work internally; there is no HTTP daily-review admission endpoint. If internally admitted work is inspected by known run ID, the existing status shape is unchanged and `responseId` remains null. Daily review is not an interpretation retirement candidate; a later interpretation request can remain queued behind active/unsettled daily work without treating that review as the requested interpretation.

### Chronological browse: `GET /browse/thoughts`

Both authenticated roles can browse thoughts without a search query. The response is `{items, nextCursor}` with scoped Thought records and a string continuation or null. This does not include conversational responses; `/thoughts` remains an array.

| Parameter | Values and default |
| --- | --- |
| `sort` | `newest` (default) or `oldest`; ties use thought ID in the same direction. |
| `author` | Repeatable `user`, `ai`, or `source`; omitted means all. Repeated values are deduplicated. |
| `scope` | `normal` (default) or user-only `show-rejected`. `history` is not accepted here. |
| `limit` | Integer 1–200, default 50. |
| `cursor` | Opaque continuation from a preceding page. |

Unknown parameters, repeated singleton parameters, invalid values and invalid or mismatched cursors return `400`; AI inspection returns `403`. Cursors are authenticated with a process-local key and bind the normalized authors, sort, scope, actor and limit. Repeat the same effective query on continuation; a restart requires a fresh listing. Reads use a live `(createdAt,id)` keyset, not a snapshot: changes after the boundary can appear on later pages, while changes before it require refresh. Normal and inspection records retain the visibility, provenance and media projections described above.

### Direct neighborhood: `GET /thoughts/:id/neighborhood`

Both authenticated roles can request a bounded page of direct relationships around a visible thought. Parameters are singleton `scope` (`normal` by default or user-only `show-rejected`), `limit` (1–200, default 50) and an opaque `cursor`. `history`, unknown or repeated parameters, invalid limits and invalid or mismatched cursors return `400`; AI inspection returns `403`, and a missing or hidden focus returns `404`.

The response is `{thought,nodes,edges,nextCursor}`. `thought` is the scoped focus; `nodes` contains the unique other scoped thoughts needed to resolve this page's edge endpoints. Edges are direct and retain direction:

- `{kind:'evolution',id,fromId,toId}` points from parent to child.
- `{kind:'provenance',id,fromId,toId,position}` points from a supporting source to the thought that records it. Distinct persisted source positions remain distinct edges, even when their endpoints match.
- `{kind:'connection',id,fromId,toId,connection}` preserves the existing scoped connection DTO and recorded direction. Its evidence `sourceIds` do not create adjacency.

Edge IDs are stable opaque identities for the same recorded relationship across pages and focus choices. Separate relationship roles are not merged. Each page contains at most `limit` edges; `nextCursor` is null when no further edge is currently visible. Cursors are authenticated with a process-local key and bind the focus, actor, scope and limit; a restart requires a fresh listing. The ordered edge walk is live, not a frozen snapshot: concurrent changes may appear after the continuation boundary, while earlier changes require refresh. Normal rejection rules apply to focus, endpoints and connections; AI parent and source references are redacted. User inspection includes explicit rejection flags on thoughts and connections.

## Save-ideas-only Evolve

These are user-only daemon routes, separate from Classic Evolve. AI credentials get `403`. Responses, including authentication failures, use `Cache-Control: private, no-store`. Bodies require `application/json` (optional UTF-8 charset) and reject duplicate or unknown fields. Only the routes below with documented query parameters accept them. IDs and timestamps are assigned by the daemon.

| Method and path | Contract |
| --- | --- |
| `POST /evolve-sessions` | `{anchorThoughtId}` creates a new workspace and returns `201 {session}`. Missing or rejected anchors return `404`. Each call creates a fresh session. |
| `GET /evolve-sessions/:id` | With `limit=1..20` and optional `before=<turnId>`, returns `{session,turns,nextBefore}`. Without query parameters, the legacy read returns all `{session,turns}` with full receipts in admission order. Missing session returns `404`. Both are explicit user inspection, including retained dialogue after rejection; neither is an AI context read. |
| `POST /evolve-sessions/:id/turns` | `{parentId,text,expectedContinuationThoughtId?}` and `Idempotency-Key` admit a message and, when a workflow transport is configured, its run in the same commit. Returns `201 {receipt,turn,run}` or `200` on exact replay with the same receipt and current turn/run state. Optional `view=receipt` requests bounded recovery metadata. |
| `GET /evolve-sessions/:id/turns/by-key/:key` | Returns `{receipt,turn,run}` or `404`. Optional `view=receipt` requests the same bounded recovery metadata without writing. A missing result does not prove an earlier delayed request cannot commit. |
| `PUT /evolve-sessions/:id/continuation` | `{thoughtId,expectedContinuationThoughtId?}` returns `200 {session}`. Select the active anchor or a confirmed active save from this session; merely opening a thought does not change continuation. |
| `GET /evolve-sessions/:id/turns/:turnId/saves` | With required `limit=1..20` and optional `after=<thoughtId>`, returns `{saves,nextAfter}` in receipt order. Missing session or turn returns `404`. |
| `POST /evolve-sessions/:id/turns/:turnId/saves` | `{speaker:'user'\|'ai',text,parentId}` and `Idempotency-Key` save an exact passage from the indicated message under the original turn parent. Returns `201 {receipt}` or `200` for exact replay. No model is needed. |
| `GET /evolve-sessions/:id/turns/:turnId/saves/by-key/:key` | Returns the original manual `{receipt}` or `404`. Check the original key after an uncertain write rather than automatically reposting. |

The session is `{id,anchorThoughtId,continuationThoughtId,mode:'ideas-only',createdAt}`. A turn is `{id,parentId,text,status,admittedAt,runId,reply,saves}` and the immutable admission receipt is `{sessionId,turnId,admittedAt}`. `reply` is null until a finalized reply and its selections commit; it is not a stream. `status` comes from the [run lifecycle](#status-get-runsid) when present. `run` and `runId` are null for unconfigured or older admission-only records. Their `pending` means recorded locally, **not queued, running or eligible for future automatic execution**. These older records do not block a new explicitly sent turn.

For a bounded admission or by-key lookup, use the singleton `view=receipt` query. It preserves the admission receipt, original user text and parent, and current turn/run IDs and status. It does not load output: `turn.reply` is null, `turn.saves` is empty, and a present `run` has an empty `confirmedThoughtIds` array regardless of what was saved. These placeholders do not mean there was no reply or save; use paged transcript and save reads for output. The response is capped at 256 KiB of encoded JSON without clipping. Oversized metadata returns `413 record-too-large` and does not commit a new admission. Omitting `view` preserves the full legacy envelope. The view does not change what counts as exact replay, and any other view value or additional/duplicate query field returns `400`.

Paged transcript reads take the newest turns before the given cursor (or the newest available on the first page) and return them in chronological admission order. Use `nextBefore`, the oldest returned turn ID, to load earlier turns; null means no earlier turns remain. Each paged turn has `savesHasMore` and `savesNextAfter` in addition to its receipt preview. If `savesHasMore` is true, use the direct saves route with `after=savesNextAfter`, or omit `after` when the preview is empty and its cursor is null. On the direct route, `nextAfter` is the last returned receipt's `thoughtId`, or null when no later receipt remains. Cursors are exclusive, bound to the session or turn that owns them, and survive restart. Malformed, missing-limit, unknown and foreign cursor queries return `400`. Pages are live views, not snapshots across requests.

Paged reads return at most the requested count and 256 KiB of encoded JSON (including escaping and cursor bytes). They may return fewer records, or no preview receipts, to fit the budget. Text, turns and receipts are never clipped; an oversized single record that prevents a page from advancing returns `413 record-too-large`. Legacy non-paged reads are not subject to this page limit.

Each save receipt is `{thoughtId,parentId,speaker,text,selectedBy,source,start}`. `speaker` identifies authorship; `selectedBy` is `user` or `ai`. A `passage` stores its exact original wording; `start` is its UTF-16 offset in the stored message (the first exact match for manual Keep). An automatically recalled passage also has `sourceTurnId`, identifying the earlier completed turn whose user message or finalized reply contained it. That turn must still be eligible and must have been included in this run's scoped prompt. Its identity does not choose the thought's parent. Current-turn passages omit `sourceTurnId`; an AI-authored `synthesis` omits it and has `start:null`. Keep never moves the conversation; an automatic save defaults continuation to the latest new saved thought, while a zero-save completion leaves it at the selected turn parent. A reply can complete with no saves. The transcript is not a library thought, shared Full reply, search hit or branch export result.

Use `expectedContinuationThoughtId` to opt into conditional writes. On Send it must equal `parentId` (`400` otherwise); on continuation PUT supply the last confirmed continuation, which can differ from `thoughtId`. The daemon compares that value to the stored continuation inside the write transaction. A mismatch returns `409 stale-continuation` without changing the continuation or admitting work. Send resolves an existing exact key before comparing to current state, so a later continuation change does not erase the admitted receipt. The expected value is a precondition, not part of the retained send intent. Without it, the legacy deliberate branch selection on Send and unconditional continuation PUT remain available. This compares thought IDs, not versions: changing away and back to the same ID is not distinguishable. After an uncertain change, read current state rather than retrying it blindly.

Keys contain 1–128 ASCII letters, digits, `.`, `_`, `:`, or `-`, excluding `.` and `..`. Text and IDs must be nonempty, well-formed Unicode without NUL and are compared without normalizing. Send limits user text to 4096 UTF-8 bytes; Keep accepts up to 16384. HTTP caps encoded bodies separately (send 28672 bytes, Keep 102400, other JSON 4096). Exact keyed replay precedes current eligibility checks; changed input returns `409 idempotency-conflict`. New work needs the normally visible anchor and selected parent (`404` if missing/rejected). Another active configured turn blocks send and continuation selection with `409 turn-active`. An unrelated or incorrect parent returns `409 invalid-continuation`. New Keep from an ineligible source exchange or for an unverified passage returns `409 invalid-passage`; existing receipts remain available by key and exact replay.

Use `GET /runs/:id` and `POST /runs/:id/stop` for the configured run. The run uses `kind:'evolve'`, reports automatic `confirmedThoughtIds`, and always has `responseId:null` in this mode. `thoughtloom_save_idea` can confirm an early save, while `thoughtloom_submit_ideas_reply` stages the reply and its selections until successful owned settlement. Ordinary assistant text cannot publish either. Stop fences subsequent publication while retaining confirmed saves; it does not establish that the native service has stopped. Rejecting a recalled save makes both its original source turn and the turn that saved it ineligible, and fences active runs that consumed either, even if the saving turn was interrupted. Private user transcript inspection is not AI context authority.

## Agentic search sessions

All routes below are user-only; AI credentials receive `403`. Only fresh turn admission requires a configured [OpenCode workflow transport](server-startup.md#native-opencode-workflow-integration). All responses, including authentication failures, are `Cache-Control: private, no-store`. The metadata routes expose no conversation text or composer context. The [conversational search web client](server-startup.md#conversational-search) uses fixed Next.js server boundaries; the browser never calls the daemon directly. See [`search-session-routes.ts`](../src/daemon/search-session-routes.ts). Keyword `GET /search` does not require any agent.

| Method | Path | Contract |
| --- | --- | --- |
| POST | `/search-sessions` | JSON `{}` and required `Idempotency-Key` (1–128 ASCII letters, digits, `.`, `_`, `:`, `-`). Returns `201 {session}` or `200` for an exact live replay. Reusing a deleted key returns `409 session-deleted`. |
| GET | `/search-sessions` | Optional singleton `limit` (1–200, default 50) and `cursor`; returns `{items,nextCursor}` ordered by last activity. |
| GET | `/search-sessions/:id` | Returns `{session,activeRun,eligibilityRevision}` atomically. `activeRun` is the current open-slot search control DTO or null; it contains no message text or native identity. |
| PATCH | `/search-sessions/:id` | JSON `{title}` and required `If-Match` containing the unquoted nonnegative decimal session revision; returns `{session}`. A stale revision is `409 revision-conflict`. |
| DELETE | `/search-sessions/:id` | No body or query. Returns `204` after local purge/fence, including bound work, and for known tombstone replay; unknown ID is `404`. The owned daemon installs its retention controller with or without agent configuration. |

Session metadata is `{id,title,createdAt,lastActivityAt,revision}`. Active control is `{id,kind:'search',status,searchSessionId,userMessageId,assistantMessageId,outcomeReason,cancellation}`. Catalog cursors are opaque, process-authenticated, bounded and tied to this endpoint and limit; omission of `limit` on continuation preserves its size. Restart invalidates them; ordering changes yield `409 list-changed`, requiring a fresh walk. JSON requests use `application/json` with optional UTF-8 charset, reject duplicate/unknown fields, and have a 4096-byte bound. Unknown or repeated query parameters and malformed singleton headers are rejected. Errors include `400 invalid-search-request`, `413 request-too-large`, `415 unsupported-media-type`, `401`, `403`, `404`, `409`, and sanitized `500`.

Delete removes local session content and search execution inputs transactionally, preserves library records, and leaves a title-free creation-key tombstone plus any sealed non-content native-cleanup evidence. It returns without awaiting native cancellation or settlement. Without agent configuration there is no native producer or cleanup polling; unresolved metadata stays pending for a future matching configured runtime. A held local lease excludes qualified predecessor issuers, not delayed network admission. This is local logical deletion, not erasure from native/provider history, backups or SQLite free pages/WAL. The internal no-controller storage facet still refuses bound or potentially dispatched deletion with `native-cleanup-required`.

### Composer and workspace reads

These user-only routes share the same authentication, privacy, validation and error rules. They make no model call. See [`search-workspace-routes.ts`](../src/daemon/search-workspace-routes.ts).

| Method | Path | Contract |
| --- | --- | --- |
| POST | `/search-sessions/:id/composer-contexts` | JSON `{}` creates a new blank composer and returns `201 {composerId,contextToken,eligibilityRevision}`. |
| GET | `/search-sessions/:id/composer-contexts/:composerId` | Revalidates the same composer's complete offered union and returns its current token; invalidated, consumed or discarded contexts return `409 context-changed`. |
| DELETE | `/search-sessions/:id/composer-contexts/:composerId` | No body/query. Discards an active draft; known terminal drafts replay as `204`. Saved session content is unchanged. |
| GET | `/search-sessions/:id/messages` or `/discoveries` | `scope=normal` (default) requires `composerId`; optional `limit` 1–200 and `cursor`. The response is `{items,nextCursor,sessionRevision,eligibilityRevision,composerId,contextToken}` after registering the entire offered page. `scope=history` forbids `composerId` and returns only `{items,nextCursor}`, including deliberate user-only history. |
| GET | `/search-sessions/:id/composer-contexts/:composerId/thoughts/:thoughtId` | Registers eligible AI-normal preview dependencies before returning `{thought,sessionRevision,eligibilityRevision,composerId,contextToken}`; missing/invisible thought is `404`. It does not grant a model full-read witness. |
| DELETE | `/search-sessions/:id/discoveries/:entryId` | No body/query. Returns `204` with `Search-Session-Revision` for both first removal and replay of that exact occurrence. |

Normal unavailable messages have `text:null` and empty evidence; unsafe discovery rationales are redacted. Explicit history never supplies a composer token and is not a normal-read fallback. A context token represents offered coverage, not authentication. Normal cursors are bound to collection/session/limit, not to a composer: using one with another valid composer registers the returned page for that composer. History cursors are separately authenticated and bound to collection, session, history scope and limit; neither cursor type crosses scopes. Both use bounded high-water walks and process-local signatures, so restart requires a fresh walk. A `409 context-changed` cannot be repaired by silently opening a blank composer.

Thought previews use the full Thought union, including a media descriptor when eligible. Discovery summaries retain their existing fields (`id,title,titleAuthor,author,kind,createdAt`); a media summary uses `kind:'media-original'`, source attribution and the filename fallback, not a binary payload. The internal AI-normal investigative facet accepts the media kind for lexical and date-only retrieval; its candidates contain clarification-only snippets, not full reads. A subsequent `readThought` exposes descriptor/clarification only and grants no file-read evidence.

### Turn admission and control

`POST /search-sessions/:id/turns` requires an `Idempotency-Key` and JSON `{text,requestClock:{at,timeZone},composerId,contextToken,startingThoughtIds?,effort?,contextMode?}`. `requestClock.at` must be an offset-bearing timestamp consistent with its IANA zone; it is the user's intent anchor, not a daemon record timestamp. Effort is `quick`, `standard` (default) or `thorough`; context mode is `continue` (default) or `restart`. The daemon assigns all run/message/native IDs and record times. A fresh admission returns `201`, exact replay `200`; both return only `{receipt,run,session}`, never message text, token, native binding or tool output. `receipt` is `{searchSessionId,runId,userMessageId,admittedAt}`; `run` has the search control fields above.

The daemon retains effort in immutable turn intent. On both paired and legacy guarded Search, new bindings select the [configured top-level model](server-startup.md#agent-configuration) and use `effort.quick`, `effort.standard` or `effort.thorough` as its variant. A `null` entry omits `model.variant`, not the model.

`GET /search-sessions/:id/turns/by-key/:requestKey` returns that control-only view or `404` for an absent/deleted owner. An exact replay resolves before checking current composer, active turn or configuration; changed payload under the same key is `409 idempotency-conflict`, and a new key with active work is `409 turn-active`. Without a configured workflow transport, a fresh turn returns `503 agents-not-configured` before admission or ID allocation. Known replay, by-key, Check and Stop remain available. Configuration is checked, not service connectivity: an unavailable configured service can leave work queued or uncertain. The handler notifies the supervisor without calling OpenCode. Each admitted turn has one native prompt; `thoughtloom_submit_search_reply` stages its reply for successful owned settlement. Assistant-authored JSON is not an alternative.

A permanently restore-fenced composer cannot authorize a new turn, even with its still-valid token (`409 context-changed`); known exact turn-key replay still resolves first. Saved sessions are not globally fenced, so a fresh composer remains available under ordinary admission rules. Local Delete uses the existing retention boundary, retaining permanent fences and old cleanup evidence without creating a new native certificate for historical runs.

`GET /runs/:id` returns search control for a live owned search run. `POST /runs/:id/stop` requires JSON `{}` and returns the current search control after local fencing; user messages and confirmed discoveries remain retained. Both use `private, no-store`, are user-only, and do not dispatch or re-submit. Search run IDs from deleted sessions return `404`.

Search-session requests and known search-run Check/Stop accept optional `X-Thoughtloom-Client-Time` and `X-Thoughtloom-Client-Zone` **together**. The time must be a full ISO timestamp with `Z` or numeric offset matching the IANA zone; a missing partner, ambiguous/duplicate header or invalid calendar/zone/offset gives `400 invalid-search-request`. Large valid skew is accepted. User authentication precedes validation. Direct API clients can omit both headers; turn `requestClock` remains mandatory and is the immutable original intent anchor.

The daemon stamps a valid header sample with its own receipt time and keeps at most 128 transient active-run associations. It records an admitted turn's sample after commit and before waking the existing supervisor; later polls can update the in-memory sample without a SQL write or model call. Owner/session/native identity and current execution generation are checked before the configured worker can use it. New turns never inherit a prior run's sample. Stop and successful local Delete forget the affected associations. The web client forwards paired clock headers through Next.js while retaining the original turn `requestClock` for uncertain-admission reconciliation.

The initial prepared prompt includes the frozen intent anchor and labeled clock observations. The [legacy guarded transport](#native-search-clock-context) can also attach refreshed observations to an eligible model request; the ordinary plugin does not intercept provider traffic to do this. Checking status, receiving a browser sample or observing remote execution does not request a model step.

## Search: `GET /search`

Both authenticated roles can search; AI callers may use only normal scope. Unknown parameters and repeated singleton parameters are rejected.

| Parameter | Values and default |
| --- | --- |
| `q` | Required nonempty search text. Words combine with AND and match prefixes. |
| `scope` | One read scope above; default `normal`. |
| `author` | Repeatable `user`, `ai`, or `source`; omitted means any. |
| `kind` | Repeatable `captured-original`, `user-contribution`, `ai-interpretation`, `developing-idea`, `imported-original`, `media-original`; omitted means any. |
| `from`, `to` | Optional inclusive creation-time bounds. Accept `YYYY-MM-DD` or UTC timestamps ending in `Z`, with seconds and optional 1–3 fractional digits. Date-only bounds include the whole UTC day. `from` must not exceed `to`. |
| `sort` | `relevance` (default), `newest`, `oldest`. Chronological sorts use creation time. |

Selections within one filter group combine with OR; groups combine with AND. Date presets are client choices expressed as these date bounds, not separate daemon settings.

The response is `{results, counts: {authors, kinds}}`. Each result has:

- `kind`: match identity, `thought` or `response`; `id`: that record's ID.
- `thoughtId`: eligible destination for opening the result.
- `text`: full matching record text for textual thoughts/responses. A media thought hit instead has `text:null` and its required `mediaSource` descriptor.
- `snippet`: the first 160 characters of matching record text or media clarification (empty when absent), not a generated summary.
- `title`: destination thought's current title, otherwise its filename for media or first five text words for other kinds.
- `author`: matching record's author. Response hits are AI-authored even when their destination is a user contribution.
- `materialKind`, `createdAt`: destination thought's classification and creation time.
- `context`: `null`, `{kind: "connection", thought, connection}`, or `{kind: "predecessor", thought}`. Nested records use the normal scoped Thought and Connection projections above.

Thought and response matches are distinct results. A shared response opens its latest eligible association; an interrupted fallback opens its associated input without becoming a completed development. Response visibility follows the read-scope rules above.

Context belongs to the result's destination thought, including for response hits. Prefer a normally visible directly connected thought whose own text (clarification for media) matches the effective search query. Choose the best text relevance regardless of the selected result sort; break ties by thought ID, then connection ID. Context candidates need not satisfy the result's author, kind, or date filters. Connection direction and recorded explanation are preserved. If there is no qualifying connection, use the immediate normally visible evolution parent; do not skip a hidden parent to find a more distant ancestor. Otherwise return `context: null`.

Context always excludes rejected thoughts and explicitly rejected connections, even when the result scope includes rejected records for user inspection. AI context applies the existing parent/source redaction rules. Spelling-corrected searches use the effective corrected query for context selection too. Context adds no generated explanation and does not alter result identity, ordering, or filter counts.

Author counts apply the query, dates and kind filter, but omit the selected author filter. Kind counts similarly omit the selected kind filter. Both maps include zero-valued options. Counts count matching records, not unique destination thoughts. There is no count for Show rejected: user `scope=show-rejected` adds rejected material alongside active results, while normal search excludes it server-side.

The exhaustive count maps include `authors.source`, `kinds['imported-original']` and `kinds['media-original']`, including zero when no matching material exists. Source results, scoped agent candidates and export citations preserve thought attribution without fetching whole-document artifacts or media bytes. For media roots, only clarification and explicit titles are indexed; filename fallback, MIME, digest and other metadata are not search/spelling input unless deliberately recorded as a title. A root without clarification or title has no lexical body to match.

FTS5 retrieves words and prefixes. If the original query has no scoped hits, search can retry with modest spellfix1 corrections drawn only from scope-visible vocabulary. This does not invoke an agent, expand acronyms or modify saved text. A query requiring spelling support fails with sanitized `500` if the [native extension](server-startup.md#native-spelling-extension) is unavailable; it does not silently substitute another search engine.

```sh
bun run api --role user GET '/search?q=thinking&author=user&sort=newest'
bun run api --role user GET '/search?q=thinking&scope=show-rejected'
```

## Simple export: `POST /exports/simple`

**Role:** user. **Body:** exactly `rootId`, `count`, and `traversal`. Query parameters are not accepted.

```json
{"rootId":"<thought-id>","count":20,"traversal":"breadth"}
```

`count` is a positive integer. `traversal` is `breadth` or `depth`. The root must exist and be normally visible; a missing or rejected root returns `404`. AI access returns `403`; invalid requests return `400`.

Success returns `200` with `Content-Type: text/markdown`. The root counts toward the limit. Only evolution descendants are visited, never discovered connections. Rejected descendants are omitted without consuming the count, but traversal continues through them to active descendants. Full response addenda are excluded; a retained fallback recorded as thought text is included like any other thought.

Each Markdown section includes the current title or display fallback, thought ID, immutable author, material kind, creation time, origin and eligible source IDs. Textual thoughts include their original text. A media root instead includes labeled filename, media type, byte length and unverified file authorship, plus a separately labeled **User clarification** section containing exact wording when supplied. It includes no binary or extracted text. Rejected source IDs are omitted. Export reads knowledge without creating or changing thoughts, titles, connections or rejection state.

```sh
bun run api --role user POST /exports/simple '{"rootId":"<thought-id>","count":20,"traversal":"depth"}'
```

## Agentic export

The public Agentic Export routes are user-only. AI credentials receive `403` and missing credentials receive `401`. Responses, including failures, use `Cache-Control: private, no-store`.

### History and local deletion

| Method | Path | Contract |
| --- | --- | --- |
| GET | `/exports/agentic` | Optional singleton `limit` (1–200, default 50) and `cursor`; returns `{items,nextCursor}`. |
| GET | `/exports/agentic/:runId/metadata` | Returns one history item, or `404` if absent or not an export with retained intent. No query parameters. |
| DELETE | `/exports/agentic/:runId` | Deletes a ready export locally and returns `204` with no body; unknown or non-export IDs return `404`, and work requiring Stop or settlement returns `409`. No query parameters. |

Each item contains `id`, `status`, `createdAt`, the original `request`, `effort`, `restored` and `deletionState` (`stop-required`, `settling`, or `ready`). Legacy export runs without retained intent are not catalog entries. History exposes neither native identity nor protocol input. Results use a live descending `(createdAt,id)` keyset, not a snapshot. The opaque process-authenticated cursor binds the endpoint and limit; omitting the limit on continuation preserves it. Restart requires a fresh listing. Unknown or repeated parameters, invalid limits and malformed or mismatched cursors return `400`.

Use `POST /runs/:id/stop` before deleting active work, then wait for cancellation settlement until metadata says `ready`. Alternatively, an explicit [Stop local tracking](#stop-local-tracking) can acknowledge permanent local closure despite unknown remote work; Delete is still a separate command. For a restored export, Stop acknowledges local discard without contacting the old provider; it does not imply remote work stopped. Local deletion removes the export's execution history and Markdown while preserving thoughts, unrelated records and any durable local-stop receipt. It does not erase provider history, backups, or SQLite free pages/WAL.

### Admission: `POST /exports/agentic`

**Role:** user. **Body:** required nonempty `request`, optional `effort` (`quick`, `standard`, or `thorough`; default `standard`). Unknown fields and query parameters return `400`.

```json
{"request":"Gather the recorded arguments about this approach","effort":"thorough"}
```

Returns `201 {run}` using the run-status shape below. Missing [workflow configuration](server-startup.md#native-opencode-workflow-integration) returns `503 {"error":"Agentic Export requires a configured native OpenCode integration"}` before admitting a run or intent. Ordinary discovery enables the native workflow transport by default. Admission checks configuration, not service or plugin readiness; an unreachable service can leave work queued. For the paired transport, the daemon reserves the session before creation and verifies the binding before sending prompt content. Poll `GET /runs/:id`; use the existing Stop command to request interruption.

The daemon retains effort in immutable export intent. On both paired and legacy guarded Export, new bindings select the [configured top-level model](server-startup.md#agent-configuration) and use `effort.quick`, `effort.standard` or `effort.thorough` as its variant. A `null` entry omits `model.variant`, not the model. Restart does not replace saved bindings. Effort does not impose application turn, token, cost, search-count or note-count quotas.

The agent investigates existing, AI-eligible thinking through read/search capabilities only. It cannot create thoughts, change titles or connections, reject/restore material, or schedule new development. Structured source IDs must identify fully read, currently eligible thoughts before publication. For a media source, this is a descriptor/clarification read, not a binary read. The report appends validated IDs, titles (including media filename fallback) and thought attribution; arbitrary prose and body links remain model text, not independently fact-checked evidence.

Export uses one owned prompt with restricted application tools. OpenCode delivers tool results in the native conversation, not through successor user prompts. On the paired path, citations require a durable full-read witness from the same run and current eligibility, not evidence that a specific provider request received the result. Export completes only after `thoughtloom_submit_report` stages the report and the owned native turn settles with a publishable final finish (`stop`). Final assistant text is not the report, and staged Markdown is not downloadable.

A definitively terminal owned turn with a nonpublishable final finish (for example, `length`) settles as `failed`, even if a report was staged. Successful terminal idle without a submission also fails. Missing or ambiguous terminal evidence remains `uncertain`; it does not prove failure. Neither outcome retries the prompt or publishes a report. Stop remains a separate action that fences publication. Predecessor Export runs without native-tool ownership are retained for history and applicable Stop, not converted, executed, or replayed. Old guarded bindings retain their separate transport. Previously published reports and Simple Export are unchanged.

### Download: `GET /exports/agentic/:runId`

**Role:** user. No query parameters. A completed artifact returns `200 text/markdown`. Missing or non-export runs return `404`; queued, submitting, running, uncertain, interrupted or failed runs return `409` rather than partial machine output. AI callers receive `403` for admission and download.

Historical artifacts are retained for deliberate user download, including after later source rejection. They are not indexed as thoughts or made available through AI capabilities. Rejection or Stop during investigation fences further Thoughtloom work and publication. Already-sent native context cannot be withdrawn; OpenCode may reuse text it already received in ordinary history.

```sh
bun run api --role user POST /exports/agentic '{"request":"Summarize the existing thinking about search","effort":"quick"}'
bun run api --role user GET '/runs/<run-id>'
bun run api --role user GET '/exports/agentic/<run-id>'
```

## OpenCode session tool callback

`POST /internal/opencode/v1/session-tool-call` is a private plugin-to-daemon callback mounted when [native workflows](server-startup.md#native-opencode-workflow-integration) are enabled, including by default with ordinary discovery. It is not a browser or public-role API. Every response from the handler uses `Cache-Control: private, no-store`. The daemon chooses the installation identity (using a stable internal default in discovery mode when no ID is specified). Absence of Authorization selects managed authority; the separate standalone bearer selects only explicitly enabled standalone read authority and grants no public role.

When creating a paired managed session, the daemon explicitly selects the [saved model and optional variant](server-startup.md#agent-configuration) and leaves agent selection to OpenCode. Prompt submission does not change either selection. The daemon does not retarget existing sessions or require model or agent readback to establish paired ownership.

The request body has exactly `sessionId`, `tool` and `arguments`. For example, with synthetic IDs:

```json
{"sessionId":"ses_000000000000AbCdEf01234567","tool":"thoughtloom_read_thought","arguments":{"id":"example-thought"}}
```

Use `application/json` (optional UTF-8 charset) without query parameters or duplicate keys. `sessionId` and `tool` are 1–256 printable ASCII characters excluding spaces; `arguments` is an object. `thoughtloom_read_thought` requires exactly one nonblank string `id` of at most 4096 UTF-8 bytes. The body limit is 2 MiB. The plugin obtains the session ID from OpenCode's executor context (`sessionID`), never from model-supplied arguments. There is no installation ID, prompt ID, provider request ID, message ID or tool occurrence ID in the body.

| Authorization | Scope and response |
| --- | --- |
| No `Authorization` header | A live binding for the paired installation and exact session gets its current named application grants and scoped reads. Production success is `200 {"content":"..."}` with the tool result string. Any call in that active session shares the current scope, even if it comes from a direct continuation; a different session (including a fork or child) does not inherit it. Pending, uncertain or closed work cannot gain authority by reusing a session ID. |
| `Authorization: Bearer <nativeTools.standaloneToken>` | Requires explicit `standaloneReads:true`, a recognized ordinary OpenCode 2.5.1 session ID, and a successful ownership lookup with no matching binding or ownership record for that session ID. The current standalone capability is only `thoughtloom_read_thought`, returning `200 {id,text}` for an eligible textual thought. It provides no listing, retained-original file access, writes or completion authority. |

Reserved, retained, ambiguous or unavailable ownership cannot authorize standalone access. The plugin tries the standalone credential only after a definite managed `403` for a registered read, never after an uncertain transport failure or for an effect. The daemon still rechecks standalone eligibility. Rejected material cannot be freshly disclosed through either path; this does not clear OpenCode history or prevent it from resending previously delivered text.

An invalid Authorization header returns `401`; malformed input returns `400`; oversized bodies return `413`. Browser Origin headers and non-loopback hosts are refused. Never expose this tokenless route through a proxy or tunnel: local processes with an active session ID can use that session's grants. Unsupported tools, refused scope/authority, unavailable standalone material and failed ownership checks return an opaque `403`. The response limit is 1 MiB of encoded JSON. Managed tools can return structured application refusals inside `content`; `200` alone does not mean an effect committed or a staged publication became final. An uncertain outcome does not authorize a retry of an effect.

<a id="private-opencode-export-callback"></a>

### Private OpenCode workflow callback

**Legacy guarded transport only; not a new setup contract.** `exportTools` still mounts these separate callbacks for the older guarded plugin and unpaired native-tool bindings. New work uses the top-level model, not `exportTools.model`; named profile selection is unchanged. The ordinary plugin does not call them and the legacy bearer cannot authorize the session callback. All responses, including errors, are `Cache-Control: private, no-store`. Use `Authorization: Bearer <exportTools.callbackToken>`; missing/wrong credentials, including either public role token, return `401`. The callback bearer grants no access to public routes and is never part of prompts or tool arguments.

| POST path | Exact JSON body | Successful response |
| --- | --- | --- |
| `/internal/opencode/v1/dispatch` | `{sessionId}` | `200 {state}` with `unbound`, `inactive`, or `prepared`; or `200 {state:"active",promptId,inputSha256,agent,tools,nativeTools?}`. `nativeTools`, when present, is `true`. No thought text. |
| `/internal/opencode/v1/model-context` | `{sessionId,promptId,requestId,results}`; `results` is an array of `{messageId,toolCallId,contentSha256}`. | Authorizes the attested outgoing model request and its recorded result set. `200 {clockContext}` only for an eligible [native Search clock attachment](#native-search-clock-context), otherwise `204` without a body. |
| `/internal/opencode/v1/tool-call` | `{sessionId,promptId,requestId,messageId,toolCallId,tool,arguments}` | `200 {content}`; `content` is the exact result string to return to OpenCode, not a string to parse and reserialize. |

`prepared` is read-only and permits `thoughtloom_export.protect_session({sessionId})` to durably register the managed root. The daemon requires its `{}` acknowledgment and rechecks the saved root, owner, transport marker, named profile and exact session tool policy before sending private guidance or prompt content. `active` requires durable submission intent and live ownership. Its `inputSha256` is the lowercase SHA-256 hex digest of the exact UTF-8 input; `tools` contains only the allowed Thoughtloom names, or is empty after staging. An `unbound` lookup grants no tool access and does not clear a native protection record. The plugin must verify native request and call origin; a matching user message alone is not sufficient.

| Named profile | Completion tool | Other authority |
| --- | --- | --- |
| `thoughtloom-weaver` | `thoughtloom_complete_weave` | Purpose-scoped Thoughtloom reads and writes; eligible operator tools. Title-only and connection-only jobs have narrower application tools than interpretation. |
| `thoughtloom-evolve` | `thoughtloom_complete_evolve` | Scoped reads and authorized title, development and connection tools; eligible operator tools. |
| `thoughtloom-ideas` | `thoughtloom_submit_ideas_reply` | `thoughtloom_save_idea`; eligible operator tools, but no general Thoughtloom reads or Classic Evolve writes. |
| `thoughtloom-search` | `thoughtloom_submit_search_reply` | Scoped search, read, discovery and time tools; no operator tools or library writes. |
| `thoughtloom-export` | `thoughtloom_submit_report` | The read tools below; no operator tools or library writes. |

Managed workflows execute one owned prompt. The private broker records request authorization and exact occurrence receipts; successful owned settlement is required to publish the staged result. Confirmed non-publication effects, such as a discovery or an early save, can survive a later failure. Historical records are readable through their public contracts but prepared or dispatched legacy prompts cannot be converted or replayed. Markdown import segmentation does not use these callbacks.

`model-context` rechecks current eligibility of all material previously exposed to the run, including snippets, and validates the digests of intact prior tool results actually present in this request. A result digest covers the exact UTF-8 tool content. Stopped or restore-fenced runs, runs with ineligible context, and missing or conflicting execution identities cannot receive context.

#### Native Search clock context

On the legacy `model-context` callback, the daemon attaches a clock refresh only to an already-occurring, authorized `thoughtloom-search` model request, when more than one hour has elapsed since the last attachment or a backwards clock discontinuity is detected. There is no clock timer, additional native user prompt or change to the original input or tool results. The old guarded plugin adds a validated attachment as system context to that outgoing provider request only, not to the stored native conversation.

- `clockContext.requestAnchor` is `{clock:{at,timeZone},daemonObservedAt}`: the original `requestClock` paired with the daemon admission instant.
- `clockContext.observedNow` contains the reported `clock:{at,timeZone}`, its `daemonObservedAt` receipt time, and `daemonNow` at attachment. `source` is `latest` when using an available scoped observation, or `last-reported` when using the last retained sample. `ageMs` is the elapsed wall time since receipt, or `null` if the daemon time precedes the receipt. `clientMinusDaemonMs` uses that receipt instant and has `offsetBasis:"apparent-including-transit-delay"`; `backwardClockDiscontinuity` flags a detected reversal.

A refresh is observational data: it is not a live reading of the user's clock, verified synchronization, or authority to re-anchor relative phrases or change record times. A still-eligible exact retry of the same lease returns its recorded attachment or original `204` without sampling again, even after cache loss or daemon restart. Changed witnesses or tool authority, Stop, and loss of eligibility still deny the retry. A committed attachment records issuance, not proof of provider delivery or settlement; it does not authorize resending the model request. See the [native workflow journal](database-schema.md#native-workflow-tool-journal) for persistence and restore behavior.

#### Export-specific tools and citations

On the legacy callback, only a full thought read present in the submitting request's verified context can support a citation. Search snippets and related connection/response reads do not qualify; neither does a parallel read issued by the same model request. A dropped or altered read result does not count. On the paired path the same tool names and argument shapes are used, but citation authority is the current run's accepted full-read witness, not provider-request attestation.

| Tool | Exact `arguments` | Effect |
| --- | --- | --- |
| `thoughtloom_search` | `{query}` | Existing AI-scoped candidate snippets. |
| `thoughtloom_read_thought` | `{id}` | Existing scoped full thought or no result. |
| `thoughtloom_read_connection` | `{id}` | Eligible connection or no result; no full thought-read witness. |
| `thoughtloom_read_response` | `{id}` | Eligible response or no result; no full thought-read witness. |
| `thoughtloom_submit_report` | `{markdown,sourceThoughtIds}` | Stages one Markdown report. Source IDs must be unique; an honest no-findings report may use an empty array. |

An accepted submission returns the content `{"ok":true,"status":"report_staged"}` (JSON key order is not an argument contract). An attributable, recoverable refusal returns `200` with content encoding `{ok:false,code}`, where `code` is `invalid_arguments`, `citation_not_eligible`, `report_already_staged`, or `result_too_large`. It has no effect and grants no citation evidence. An exact eligible retry reuses the original result and never repeats an effect. If arguments cannot be represented as canonical JSON (for example, a number that decodes as Infinity), retrying that refusal requires the same callback body bytes. A request after staging can still be authorized to let the native model finish, but gets no new tools. A frozen, restored, missing or conflicting execution identity is denied with an opaque `403` on the model-context or tool-call route; a late attributable call after Stop can record private no-effect cleanup evidence and still returns `403`.

Use JSON without query parameters or duplicate object keys; invalid callback input returns `400`. Request bodies are limited to 4 KiB for dispatch, 1 MiB for model-context (at most 1024 witness entries), and 2 MiB for tool-call; oversized bodies return `413`. Tool Markdown must be well-formed Unicode without NUL characters and fit within 256 KiB of UTF-8, with at most 256 source IDs. Unpaired surrogates and NUL are refused as `invalid_arguments`, even when JSON-escaped. The plugin's 1 MiB tool response limit includes the entire UTF-8 JSON body, including the `{content}` wrapper and its escaping. An oversized fresh read returns `result_too_large` without exposing the read result or recording citation evidence. Availability failures do not establish safe replay or remote settlement. See the [storage and settlement rules](database-schema.md#agentic-export-artifacts).

## Agent runs

These routes are **user-only**; AI-role credentials return `403`. Query parameters are not accepted.

### Reinterpret: `POST /thoughts/:id/reinterpret`

Body: exactly `{}`. Supply an `Idempotency-Key` matching case-sensitive `[A-Za-z0-9._:-]{1,128}`; keys are not trimmed or normalized. The selected active thought can have any authorship. This requests a fresh weave without a new user contribution; use Evolve for additional instructions or development.

Fresh admission returns `202`; an exact subject/key replay returns `200` with the original run, including after completion. Both return:

```text
{
  receipt: {subjectId, requestKey, runId} | null,
  run: {id, kind, status, confirmedThoughtIds, responseId} | null,
  eligibility: {eligible, reason, blockingRun}
}
```

Eligibility reasons are `null`, `subject-rejected`, `work-active`, `work-unsettled`, or `work-unverified`. Eligibility is advisory; admission transactionally checks all interpretation-capable weave work for the subject. A text title-clear job participates; genuinely media-title-only and automatic connection-only jobs do not fulfill or block interpretation. Unverified historical cancellation settlement cannot itself authorize replacement work. With agent configuration, the existing cleanup worker can re-observe the saved native identity and journal; positive terminal proof clears that blocker without resubmitting or reviving the old run. Missing or conflicting evidence remains blocked unless the user explicitly retires that specific eligible run as described below or uses [Stop local tracking](#stop-local-tracking). A fresh interpretation still requires an explicit new key; replaying the old key returns its old receipt. Configuration absence permits durable queue admission without native execution.

New interpretations are immutable children of the selected thought, not replacements for earlier output. Each run retains its own Full reply through the existing response readers. A media reinterpretation can create one new interpretation for that run; a historical child cannot satisfy completion. If it produces no new interpretation, the run fails while retaining its complete limitation reply. Ordinary text/URL weaving may finish honestly with a fallback reply and no new thoughts.

Conflicting work returns `409` with `error`, `code` and the snapshot. Codes are `interpretation-active` or `interpretation-unsettled`. An unadmitted key has null `receipt` and `run`; the existing work is identified only by `eligibility.blockingRun`. Returning existing work does not assign the new key to it.

Missing or freshly requested rejected subjects return `404`; restore a rejected subject before new work. Exact receipt replay remains user-only control access after rejection, does not resume work, and exposes no thought text, Full reply, file path or native binding. Anonymous requests return `401`, AI requests `403`, invalid input `400`, oversized bodies `413`, and unsupported content types `415`. Responses use `Cache-Control: private, no-store`.

### Reinterpret receipt: `GET /thoughts/:id/reinterpret/by-key/:key`

Returns `200` with the same control snapshot, including a null receipt if no admission is recorded for that subject/key at this read. A missing subject returns `404`. The route is user-only and can recover a known receipt after subject rejection without granting AI history access.

After an uncertain POST, retain the original subject/key. Lookup absence cannot prove that a delayed POST will never arrive. An explicit resend uses the identical empty payload and the same key; never turn a timeout, missing receipt or advisory eligibility into an automatic new-key submission. Once a run is known, use its existing status and Stop routes. A terminal status alone does not certify native cancellation settlement.

### Retire a historical weave: `GET` and `POST /thoughts/:id/reinterpret/retire/:runId`

These user-only, private/no-store control routes select one existing weave by its exact subject and run ID. GET returns `200 {runId, retiredAt, eligibility}` where `retiredAt` is a recorded timestamp or `null`, and `eligibility` is the current overall reinterpretation eligibility. GET does not change state or contact the native service.

POST requires exactly `{"acknowledgeRemoteUncertainty":true}` and returns `200 {runId, retiredAt, remoteState:"unknown", eligibility}`. Repeating it returns the same recorded timestamp. Only failed or interrupted, intent-backed interpretation-capable weaves can be retired. Active, uncertain, completed, wrong-subject, missing-intent, media-title-only and connection-only runs cannot be retired. Missing or mismatched identities return `404`; an ineligible run returns `409`. Invalid bodies and query parameters return `400`; anonymous and AI callers receive `401` and `403` respectively. Retirement is available without agent configuration while the daemon holds its execution lease.

Retirement joins the run's local execution flight, permanently fences local execution and publication, and removes only that run as a blocker. It does not create a new run or change cancellation and native journal facts. Existing lawful cancellation cleanup remains best effort. The remote operation may still be running or cause external effects, including overlapping later work. Other blockers still apply, and already queued automatic work can resume under ordinary serialization.

Retirement does **not** end future cleanup retries. Use the separately confirmed
[Stop local tracking](#stop-local-tracking) decision for that stronger local
boundary; it is not an alias for this interpretation-only command.

### Evolve: `POST /thoughts/:id/evolve`

Body: exactly `{"text":"A contribution to this discussion"}`. The path selects a normally visible parent. Missing or rejected parents return `404`; unknown body fields return `400`.

Success returns `201 {contribution, run}`. The daemon creates the user contribution, queued Evolve run and the contribution's internal connection-only discovery owner atomically. IDs, timestamps, authorship, classification and ancestry defaults are daemon-owned. The returned `run` is the Evolve run and uses the status shape below; it does not claim generation or background discovery has finished. No discovery ID or screening result is added to this response.

During the run, Evolve may fill an absent title only on the admitted contribution and may record warranted connections after scoped full reads. Successful completion requires the contribution to have a title at publication; a concurrent user title satisfies this requirement and wins over a late AI fill. A missing title fails the run and retains its final reply as interrupted rather than publishing it as successful. Every saved development also acquires its own connection-only discovery owner in the creation/receipt transaction, including non-latest developments. Confirmed changes remain saved on Stop or failure. A completed run still schedules ordinary title/interpretation-capable follow-up weaving on its latest issued development when one exists, without repeating that thought's creation screening/nominations. A reply without a development remains associated with the contribution; its already-admitted connection-only work does not create interpretations or another Full reply.

Without a configured [OpenCode workflow transport](server-startup.md#native-opencode-workflow-integration), this returns `503` before saving the contribution. With configuration present, service unavailability can leave admitted work queued rather than discarding the contribution. `thoughtloom_complete_evolve` stages the Full reply for successful owned settlement. The daemon owns execution; disconnecting the HTTP client does not cancel it.

### Status: `GET /runs/:id`

Returns `200` with `{id, kind, status, confirmedThoughtIds, responseId}`; missing runs return `404`. Status is one of `queued`, `submitting`, `running`, `uncertain`, `completed`, `interrupted`, or `failed`. Confirmed thought IDs refer to saved output, not uncommitted native proposals. `responseId` is null until a canonical reply exists. No native binding, credentials, protocol envelopes or provider reasoning are returned.

An import run instead returns `{id,kind:'import',status,importId,fileId}` without an unbounded thought-ID list or private segmentation input/result. A search run returns its distinct control-only shape described above. Existing Evolve/Export projections are unchanged.

## Retained media import and source inspection

All routes here are **user-only**. Missing/invalid authentication returns `401`; AI credentials receive `403` before handler body reading or route upload-limit checks. Responses, including these errors, use `Cache-Control: private, no-store`. See [`media-routes.ts`](../src/daemon/media-routes.ts). The source ID in these paths is `thought.mediaSource.id`, not the Thought ID.

| Method and path | Input | Success |
| --- | --- | --- |
| `POST /imports/media` | `Idempotency-Key`; multipart `metadata` JSON text and exactly one named, typed `file` | Fresh `202 {thought,run}`; matching replay `200 {thought,run}`. Retention/admission has finished, not interpretation. |
| `GET /imports/media/by-key/:key` | No body/query; the upload's request key | `200 {thought,run}` for the original admission; unknown key `404`. |
| `GET /media-sources/:id` | Optional `scope=normal` (default) or `scope=history`, once | `200 {thought,run,retry}`; missing or normally hidden source `404`. |
| `GET /media-sources/:id/raw` | Same scope rules | `200` exact verified original bytes. |
| `POST /media-sources/:id/retry` | `Idempotency-Key`; `Content-Type: application/json` with exactly `{}`; no query | Fresh `202 {run}`; same source/retry-key replay `200 {run}`. |

`thought` is the media Thought above. `run` is the ordinary [status projection](#status-get-runsid): `{id,kind:'weave',status,confirmedThoughtIds,responseId}`. Poll `GET /runs/:id`; the normal response/Thought routes expose confirmed interpretations and Full replies. No native IDs, file paths, digests or private inputs are returned. History inspection includes rejection state, with `rejected: true` for a rejected source. Both normal and history inspection/download are forbidden to AI credentials.

Source inspection returns the latest source-interpretation weave in `run`, or `null` if none exists. Later retries replace that selection; title-clear work does not. This differs from an upload receipt, whose run remains the original admission. A queued status does not identify why processing has not started.

`retry` describes eligibility for a **fresh** retry: `{eligible:true,reason:null}` or `{eligible:false,reason}`. Reasons are `source-rejected`, `interpretation-exists` (including a rejected interpretation), `work-active`, `work-unsettled` (failed/interrupted work whose cancellation has not settled), and `work-completed`. The read and retry admission share the same eligibility rules. This snapshot is advisory: admission rechecks the current state and can return `409` after a race. Replaying an existing retry key is a receipt lookup through the POST, not a fresh retry, and may succeed even when fresh retry eligibility is false.

### Media upload and replay

The `metadata` part must be a UTF-8 JSON object containing only optional `clarification`: omit it or use null for default summary instructions; otherwise supply exact nonblank user wording. Duplicate JSON keys, extra fields (including paths or caller-selected identities), duplicate/extra parts and malformed framing are rejected. The `file` part supplies the display filename and a declared supported MIME: `image/png`, `image/jpeg`, `image/gif`, `image/webp` or `application/pdf`. The filename is not opened as a path: slash, backslash, CR, LF and NUL are refused, and its UTF-8 length is at most 1024 bytes. The daemon generates source/Thought/run identities and timestamps.

Fresh file bytes pass the actual format validator; the **detected MIME** is stored and used on download, not inferred from the extension or trusted from the declaration. The file limit defaults to 16 MiB and is configurable; metadata is at most 4 KiB and multipart framing/headers at most 64 KiB. At most two upload receivers buffer concurrently. See [configuration and validation limits](server-startup.md#configure).

The key is an opaque 1–128 character ASCII token using letters, digits, `.`, `_`, `:`, `-`. Reusing it requires the same display filename, exact clarification, byte length and SHA-256 of the uploaded bytes. A match reuses the retained source and original run without publishing another file or scheduling another weave; it retains the original validated MIME. Changing an allowed MIME declaration alone does not replace that stored MIME. A new key creates an independent source even for identical bytes.

After an uncertain admission response, look up the same upload key; do not invent another key to recover it. Lookup and upload replay are user command receipts and can return retained metadata for a rejected source, but do not open its file or resume work. Their `run` is always the **original** weave's current status, not a later retry's run.

### Media download, rejection and retry

Raw download uses the stored validated `Content-Type`, `Content-Disposition: attachment; filename="source.<extension>"` (`png`, `jpg`, `gif`, `webp`, `pdf`) and `X-Content-Type-Options: nosniff`. The untrusted display name is not inserted into response headers. Normal scope excludes rejected sources; explicit user history can inspect/download them. Eligibility is checked again after file reading. Rejection does not delete the original; unavailable/corrupt originals produce a sanitized failure, not substituted content.

A deliberate retry uses the retained source without another upload. The source must be normally eligible; a fresh retry also requires no confirmed initial interpretation and safely settled previous interpretation work. Admission checks all relevant subject runs, including reinterpretation, not only the latest run. Active, uncertain, unsettled or unverified work is not duplicated. Retry keys are scoped to their source and separate from the upload key. Matching replay returns its existing run, not a new execution. An existing interpretation prevents another initial summary even if later rejected. Use Reinterpret for a fresh interpretation alongside retained output, or Evolve for additional instructions and development. Clearing a media title schedules title-only work, not a summary. Without agent configuration, retention succeeds and weaving stays queued; enabling agents later can process that queue.

### Media errors

Except for the general `401 {error:'Unauthorized'}`, errors have sanitized `{error,code}` bodies:

| Status | Code / meaning |
| --- | --- |
| `400` | `invalid-media-request`: invalid key, metadata/filename, body, duplicate/unknown fields or scope/query. |
| `403`, `404` | `forbidden`; `not-found` for unknown or normally hidden sources/receipts. |
| `409` | `idempotency-conflict` for changed upload input; `media-processing-conflict` for unavailable retry/admission state. |
| `413`, `415` | `source-too-large`; `unsupported-media-type` for unsupported request/file declarations. |
| `422` | `unsupported-source-content`: empty or refused fresh media validation, including corrupt pixels/PDF policy or validation resource failure. |
| `503` | `receiver-busy` with `Retry-After: 1`; `storage-unavailable` or `original-unavailable` when retention/read cannot complete. |
| `500` | `media-request-failed`: unexpected failure without raw exception, content or filesystem path. |

A later interpretation failure is recorded on its ordinary run and retained outcome, not retroactively returned as an upload error. See the [owned HTTP checks and manual walkthrough](testing.md#media-import-http-workflow-checks).

## Markdown import and source inspection

All routes in this section require user-role bearer authentication; AI credentials receive `403` before a request body is read. Responses use `Cache-Control: private, no-store`. Browser clients must use a server-side boundary; there is no browser import interface or direct browser-to-daemon access.

| Method and path | Input | Success |
| --- | --- | --- |
| `GET /import-namespaces` | None | `200 {items:[{id,kind,label}]}`; the built-in loose Markdown namespace. |
| `POST /imports/markdown` | JSON `{}` or `{namespaceId}`, `Idempotency-Key` | `201 {import}` for new admission, `200` for replay. |
| `POST /imports/markdown/:id/files` | Multipart `metadata` text containing exactly `{"relativePath":"notes/a.md"}` and one `file` byte part; `Idempotency-Key` | `202 {file}` for new queued/waiting work; `200` for an immediate skip or replay. Multipart filename is not the source identity. |
| `POST /imports/markdown/:id/seal` | JSON `{}` | `200 {import}`; closes new admission, allowing same-key replay. |
| `GET /imports/markdown` | Optional `limit`, `cursor` | `200 {items,nextCursor}` batch summaries. |
| `GET /imports/markdown/:id` | None | `200 {import}`. |
| `GET /imports/markdown/:id/files` | Optional `limit`, `cursor` | `200 {items,nextCursor}` file reports. |
| `GET /imports/markdown/:id/files/:fileId` | None | `200 {file}` if the file belongs to the batch. |
| `GET /import-sources` | Required `scope=history`; optional `limit`, `cursor` | `200 {items,nextCursor}` retained source metadata. |
| `GET /import-sources/:id` | Required `scope=history` | `200 {source}` metadata, not inline bytes. |
| `GET /import-sources/:id/parts` | Required `scope=history`; optional `limit`, `cursor` | `200 {items,nextCursor}` ordered original byte ranges and current rejection flags. |
| `GET /import-sources/:id/raw` | Required `scope=history` | `200` original bytes, `text/markdown; charset=utf-8`, constant attachment filename and `nosniff`. |
| `GET /thoughts/:id/import-source` | Optional existing user `scope` | `200 {importSource:null}` for a visible non-import thought, otherwise `{importSource:{documentId,ordinal,startByte,endByte}}`. Invisible thought: `404`. |

Batch summaries contain `id`, `namespaceId`, `createdAt`, `sealedAt`, `state` (`open`, `processing`, `completed`) and counts `admitted`, `pending`, `imported`, `skippedIdentical`, `skippedChanged`, `failed`, `interrupted`. File reports contain `id`, `importId`, `position`, `relativePath`, `byteLength`, `createdAt`, `state`, `runId`, `documentId`, `thoughtCount`, `segmentation`, and `error`. Queued and waiting work is not yet imported; poll the file. After a successful import, ordinary weaving proceeds independently. Structural fallback is reported as a successful import with its segmentation reason. Stopping an import run uses the existing run Stop endpoint and does not undo an already committed source.

Source metadata contains `id`, `originalNamespaceId`, `originalPath`, `sha256`, `byteLength`, `encoding`, `createdAt`, `parserVersion`, `segmentation` and `thoughtCount`. Parts contain `position`, `kind`, `startByte`, `endByte`, `thoughtId`, `ordinal`, and for thought parts `rejected`. Byte ranges are zero-based and half-open. Original source bytes, paths, frontmatter, and source metadata are unavailable to AI routes, including when every segment is active. Provenance itself does not authorize a source inspection without history scope.

The request key is an opaque 1–128 character ASCII token drawn from letters, digits, `.`, `_`, `:`, `-`, not an entity ID. Reuse it only with identical inputs: the daemon checks path and bytes, returns the current file and original identity on replay, and returns `409 idempotency-conflict` for different inputs. A nonexistent requested namespace returns `404` even on replay. A new key after sealing returns `409 import-sealed`. In the default `loose-markdown` namespace, whether selected implicitly or explicitly, `relativePath` is metadata, not identity: different bytes import even under the same name, and exact bytes already retained anywhere in the library skip without new agent work. In a non-loose namespace a known locator with changed bytes skips without overwriting or restoring, even if those bytes match another document; otherwise identical bytes skip across namespaces without binding an alias. Submitted bytes must be UTF-8 without NUL. Unknown or repeated singleton parameters/parts/fields, duplicate JSON keys, bad paths, missing keys and malformed input return `400 invalid-import-request`. Missing source history scope returns `400 inspection-scope-required`; oversized transport returns `413 source-too-large`; unsupported media returns `415 unsupported-media-type`; invalid encoding or NUL returns `422 unsupported-source-encoding` or `unsupported-source-content`. Busy upload receivers return recoverable `503 receiver-busy` with `Retry-After`. Import errors use `{error,code}`; no raw source or exception is returned. An admitted file's later failure is reported on its file record, not as a retroactive upload error.

A restore-fenced import batch is closed to new file keys (`409 import-sealed`), but exact batch/file key replays remain historical receipts. Seal on that batch returns its stored state without setting a missing `sealedAt`. A fence on the batch, file or associated run prevents old local/native processing, including Stop/cancellation writes and payload deletion. No fence fields are added to public records. Offline recovery adds missing fences and interrupts historical pending reservations while retaining accepted payloads; final installation preserves that recovered state under an actual target lease/marker. It exposes no daemon route and requires no daemon role credentials. Internal stages retain their marker; only the complete validated installation protocol removes the target marker.

List pages default to 50 items, maximum 200. A continuation is authenticated and bound to route, parent, scope, limit, last position and the first page's high-water mark. Later arrivals require a fresh listing; status and rejection flags remain live. Wrong-parent, altered or otherwise invalid cursors return `400`. Cursor signing uses a random process-local key: daemon restart invalidates outstanding cursors, so refresh from the first page.

Upload and in-process parser resource limitations are described in [server startup](server-startup.md#configure). There are no file-count, model-turn, token, or cost quotas in this API.

Native completion is not local completion: a response may still need validation and transactional finalization. A definitely pre-dispatch failure leaves the prepared run retryable with its existing identities. Once submission intent is durable, ambiguous outcomes are observation-only. `uncertain` does not authorize the caller to submit a replacement run. Poll the same run while the daemon reconciles its stable native identities.

### Stop: `POST /runs/:id/stop`

Body: `{}`. Returns the same run-status shape after local authority is fenced, without waiting for native cancellation to settle. Confirmed saved thoughts remain saved; Stop does not reject or undo them. Pending native cancellation is reconciled separately. A safely identified unfinished reply can remain interrupted; raw machine JSON is not published as partial prose. Weaver/Evolve native tools run in a trusted operator environment; Stop cannot undo their external side effects. See the [tool-access policy](server-startup.md#agent-configuration).

This Stop is not [Stop local tracking](#stop-local-tracking): ordinary Stop
retains cleanup retries. For an already locally stopped identity, it is an
idempotent control read and cannot rewrite native/cancellation facts, cascade
into related work or re-enable local retries.

Stopping an Evolve run also transactionally interrupts its still-pending connection-only owners for saved contributions/developments, using their durable creation origins. This fences held screening and late results across restart; completed connections remain. It is not a promise of immediate remote cancellation. The response continues to describe the selected Evolve run only.

For a run with a [restore fence](backup-restore.md#small-durable-guard-not-a-second-execution-engine), or an import run whose file/batch is fenced, Stop preserves the stored execution status, generation and cancellation facts and authorizes no old native call. For a locally terminal, intent-backed restored export only, the application adapter additionally records an export-owned local-discard acknowledgement. This acknowledges local Stop, **not** remote cancellation: old remote work remains unknown/unaffected. Other fenced runs retain the idempotent history-read behavior. The Stop response shape is unchanged; use `GET /exports/agentic/:runId/metadata` to read export deletion eligibility before calling `DELETE /exports/agentic/:runId`. See [offline restore](backup-restore.md#standalone-offline-installation) for recovery.

```sh
bun run api --role user POST '/thoughts/<thought-id>/evolve' '{"text":"What if we explore the opposite?"}'
bun run api --role user GET '/runs/<run-id>'
bun run api --role user POST '/runs/<run-id>/stop' '{}'
```

## Creation commands

### Capture: `POST /thoughts`

**Role:** user. **Body:** `text` and optional `title` (string or null).

```json
{"text":"An idea to explore"}
```

The returned thought contains daemon-generated `id` and `createdAt`, `author: "user"`, `kind: "captured-original"`, `origin: "capture"`, `parentId: null`, and `sourceIds: []`. If supplied, the title is user-authored metadata.

Do not send `id`, `createdAt`, `author`, `kind`, `origin`, `parentId`, or `sourceIds` to capture. Copy the returned ID for later operations. Each successful capture creates a distinct thought, even if its text is identical to another capture; the helper does not automatically retry writes.

### Contribution: `POST /thoughts/:id/contributions`

**Role:** user. **Body:** `text` and optional `title`.

The path selects an existing, normally visible parent. The daemon derives `kind: "user-contribution"`, `origin: "contribution"`, the parent link, an empty source list, and the generated identity/time. It atomically saves the thought and one internal connection-only discovery owner, then returns the new thought with `201`. This direct command does not create an Evolve run.

### Development: `POST /thoughts/:id/developments`

**Role:** AI. **Body:** `text`, optional `title`, and optional `sourceIds` (defaults to `[]`).

The daemon derives `kind: "developing-idea"`, `origin: "development"`, and the path-selected parent. The parent and every supplied source must be visible to the caller in normal scope. A rejected or missing reference gives `404`. It returns the new thought with `201`.

This command accepts a supplied development; it does not ask a model to create one. Extra source references do not become evolution parents.

Both direct creation commands atomically queue one connection-only Weaver owner for the new text, even without agent configuration; execution waits for configured agents. The development's discovery admission also commits with its thought. These owners use their direct thought identity, not a fictitious creator run, and cannot create recursive interpretations or public Full replies. Discovery failure does not undo a successfully admitted thought; an admission transaction failure rolls back both. Responses and request fields are unchanged. These POSTs have no idempotency key: another POST creates another thought, so a timeout or uncertain acknowledgement does not authorize automatic replay. Internal owner replay reuses the recorded journal and never restarts a stopped/restored owner. Stopping an unrelated Evolve does not stop independently admitted direct work.

### Connection: `POST /connections`

**Role:** user or AI. **Body:**

```json
{"fromId":"<thought-id>","toId":"<other-thought-id>","category":"related","explanation":"Why these thoughts matter together","sourceIds":[]}
```

`sourceIds` is optional. Categories are `supports`, `contradicts`, `extends`, and `related`. Endpoints and supporting sources must be normally visible to the caller. The daemon generates the connection ID and derives `proposedBy` from the credential, then returns the connection with `201`. Do not supply `id` or `proposedBy`.

This direct command does not deduplicate: deliberate repeated submissions create distinct connections, for either credential. The internal Weaver/Evolve `connection` capability instead deduplicates the same directed endpoints and category after its run/purpose and full-read checks. Its typed results are `created` with the new connection, `already-present` with the eligible existing connection and unchanged attribution, or opaque `not-created` without a connection identity or details. A rejected matching relation suppresses an automated clone without exposing it. Capability receipts replay the original outcome; these internal statuses do not change this HTTP route's request/response shape or authorize automatic POST replay.

## Title commands

### User edit or clear: `PUT /thoughts/:id/title`

**Role:** user. **Body:** required `title`, a non-empty string or null to clear.

```json
{"title":"A better title"}
```

The user can edit a title even on an AI-authored or rejected note. The response is the full thought with updated `title` and `titleAuthor`, status `200`. Text, note authorship, creation time and ancestry stay unchanged. Clearing sets title and title author to null and permits a future fill. For an eligible active note, the daemon atomically queues a new weaving invitation, including when its title was already absent. Rejected notes remain excluded from agent work.

### AI fill: `POST /thoughts/:id/title/fill`

**Role:** AI. **Body:** required non-empty `title` string.

The supplied title is saved only if the thought exists, is not rejected, and still has no title. An existing title gives `409`; a missing or rejected thought gives `404`. Success returns `200` with the thought and AI title attribution. The eligibility check and write are transactional, so a late fill cannot overwrite a current user title.

**This endpoint does not generate a title:** it accepts a supplied value. Separately, configured background weaving can generate and conditionally fill missing titles after capture or user clearing. Ordinary weaving and media title regeneration cannot complete successfully while their subject remains untitled; a concurrent title satisfies the check. Failed work does not itself guarantee a later retry. Without agent configuration, jobs remain queued and the first-five-word display fallback applies until a supplied fill or user edit occurs. A late model fill still cannot overwrite a current user title.

## Rejection and restoration

All operations in this section are **user-only**. They change availability state, never erase recorded thoughts.

| Method | Path | Result |
| --- | --- | --- |
| POST | `/thoughts/:id/reject` | Reject only this thought; descendants remain active. `204`. |
| POST | `/thoughts/:id/restore` | Restore only this thought. `204`. |
| POST | `/connections/:id/reject` | Explicitly reject this connection. `204`. |
| POST | `/connections/:id/restore` | Remove this connection's explicit rejection. Normal visibility still requires active endpoints. `204`. |
| GET | `/thoughts/:id/branch/preview` | Current branch confirmation payload. `200`. |
| POST | `/thoughts/:id/branch/reject` | Confirm rejection using the exact preview body. `204`. |
| POST | `/thoughts/:id/branch/restore` | Restore the subtree beginning here. `204`. |

Single-item and branch-restore commands need no body. Branch preview returns:

```text
rootId       selected starting thought
branchIds    that thought and all evolution descendants
affectedIds  currently active thoughts that would become rejected
count        affectedIds.length
```

POST the unchanged preview JSON to the corresponding branch-reject path. The daemon revalidates current membership and state transactionally; mismatched or stale confirmation gives `409` without partial rejection. Branch operations never walk discovered connections. Restoring a later subtree need not restore its ancestors, and it does not restore independently rejected connections.

## Errors

Registered handlers return a sanitized JSON object such as:

```json
{"error":"Bad request"}
```

| Status | Error string | Typical cause |
| --- | --- | --- |
| `400` | `Bad request` | Invalid JSON/object, unknown body fields, invalid values or query parameters. |
| `401` | `Unauthorized` | Missing or unmatched bearer credential. |
| `403` | `Forbidden` | Wrong role or AI request for a user inspection scope. |
| `404` | `Not found` | Missing or invisible record/reference. |
| `409` | `Conflict` | Stale/mismatched branch confirmation or title already present during fill. |
| `500` | `Internal server error` | Unexpected failure; raw SQL, exception text and credentials are not exposed. |

Malformed branch-confirmation field types are handled as conflicts after body parsing; malformed JSON or unknown body keys remain bad requests. Unknown routes may use Hono's plain-text `404`, rather than this JSON error shape. The manual helper retains that HTTP status without echoing an arbitrary non-JSON body.

## Manual requests

Follow [server startup](server-startup.md) first and configure the helper with the same credential as the running daemon:

```sh
export THOUGHTLOOM_DAEMON_URL=http://127.0.0.1:3001
bun run api --role user POST /thoughts '{"text":"An idea to explore"}'
```

The helper prints the status followed by JSON. Replace the placeholder below with the returned thought ID:

```sh
THOUGHT_ID='paste-the-returned-id'
bun run api --role user PUT "/thoughts/$THOUGHT_ID/title" '{"title":"A working title"}'
bun run api --role user PUT "/thoughts/$THOUGHT_ID/title" '{"title":null}'
bun run api --role user POST "/thoughts/$THOUGHT_ID/contributions" '{"text":"A further thought"}'
bun run api --role ai POST "/thoughts/$THOUGHT_ID/developments" '{"text":"A simulated development"}'
bun run api --role user GET '/thoughts?scope=show-rejected'
bun run api --role user POST "/thoughts/$THOUGHT_ID/reject"
bun run api --role user GET "/thoughts/$THOUGHT_ID/branch/preview"
```

Development uses a supplied test thought, not a real model. Copy only the preview's JSON body, not the printed status, when confirming branch rejection. These commands affect your selected daemon; use [the isolated walkthrough](testing.md#isolated-walkthrough) for a complete disposable scenario instead.
