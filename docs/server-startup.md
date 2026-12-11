# Server startup

[Start here](../README.md) · [Daemon API](daemon-api.md) · [Testing](testing.md)

The daemon is a Hono application running on Bun with SQLite storage. It listens only on `127.0.0.1`. The separate Next.js/React client provides Capture, Explore, Idea, Evolve and Export as described below. Optional agents attach to an existing operator-managed OpenCode service; Thoughtloom does not start that service.

## Install

Install [Bun](https://bun.sh), then run from the project root:

```sh
bun install --frozen-lockfile
```

Use the committed lockfile. SQLite support comes from Bun's built-in `bun:sqlite`; a separate database server is not required.

### Internal media validation

Daemon startup constructs [`createMediaValidator`](../src/storage/media-validator.ts), connects it to the private file service and installs the normal worker's [shared-file path resolver](#retained-media-and-shared-filesystem). The [user-only media API](daemon-api.md#retained-media-import-and-source-inspection) accepts images/PDFs even without agent configuration; interpretation remains queued in that case. No browser media workflow is implemented.

The Linux validator requires `/usr/bin/prlimit` from util-linux and the frozen workspace dependencies. It launches an owned Bun child with `--no-env-file` and a minimal fixed environment; Sharp and the PDF parser load only in that child. The lockfile pins Sharp 0.35.5 and `@cantoo/pdf-lib` 2.11.1. No converter, renderer, Python wrapper or package is installed implicitly. The runtime supplies these explicit budgets:

| Boundary | Active limit |
| --- | --- |
| Original bytes | `THOUGHTLOOM_MEDIA_MAX_BYTES`, default `16777216` (16 MiB), for raster/PDF validation and verified original reads. |
| Raster | Per-frame dimension 16384; aggregate 67108864 pixels; 256 frames. |
| PDF | 1024 pages; 100000 objects; depth 128. |
| Validator child | 1073741824 bytes DATA (1 GiB); 8 seconds CPU; 10000 ms wall time; 8192 combined output bytes; core limit zero. |

Only the original-byte limit has an environment setting. The other budgets are fixed runtime values, not additional configuration options.

The parent supervisor imports only core types, not Sharp or the PDF parser. It feeds a borrowed staged-file descriptor from offset zero to one child lane, checks the announced length and file identity/timestamps, and never closes the caller's descriptor. Cancellation stops the affected work; close seals admission and cancels entered work. Both join the child, feed and output collection before releasing the lane. A successful result requires completed input, zero child exit, drained output and a closed, allowlisted response. The private file service separately verifies the staged fingerprint before publication; the supervisor's identity/timestamp check is not a substitute for that digest check.

The raster core fully decodes PNG, JPEG, GIF and WebP, including all GIF/WebP frames, under explicit byte, per-frame dimension, aggregate pixel and frame limits. APNG is refused; SVG, HTML and archives are unsupported. The PDF core loads without a password and rejects encrypted PDFs, including empty-user-password documents with owner restrictions. It checks the parsed object graph, including the trailer's `Encrypt` reference, with explicit page, object and depth limits; unresolved structures and disallowed active content or attachments are refused. The parser may repair benign cross-reference framing, but the resulting structure must pass inspection. Validation does not render, execute PDF code, fetch external resources or create extracted-text thoughts.

DATA is a Linux allocation limit, not a universal RSS cap or a security sandbox. These checks are bounded format validation, not full conformance certification, a malware-free guarantee or a power-loss guarantee. See the [controlled validator checks](testing.md#bounded-media-validation-checks) for their evidence and limits.

### Web client foundation

For a quick local trial, `bash scripts/setup-test.sh` generates matching private launchers. Start `scripts/daemon.local.sh` in one terminal and `scripts/web.local.sh` in another, then open `http://127.0.0.1:3000/capture`. Setup does not start services or reset the database. Starting the daemon with working agent configuration can incur model charges; the helper does not configure a workflow transport by default. See [rough local setup](testing.md#rough-local-agent-setup) for configuration and the optional smoke test. The manual commands below remain available.

The root install includes the `apps/web` Bun workspace and uses the same committed lockfile. Start the web development server from the project root:

```sh
bun --no-env-file run web:dev
```

For the production client:

```sh
bun --no-env-file run web:build
bun --no-env-file run web:start
```

`web:start` is the production server command, not a development server; no separate `web:prod` alias is required. For persistent configuration, process supervision, backups and upgrades, follow [Production deployment](production-deployment.md).

Dev and production listeners bind to `127.0.0.1`; the default web origin is `http://127.0.0.1:3000`. Open that exact origin. An explicit `/` arrival shows the approved 2.4-second constellation intro, dissolves into real Explore, then replaces the root history entry with `/explore` (restoring a remembered search URL when present). **Skip intro** or Escape bypasses it; reduced motion navigates without the animated delay. Without JavaScript, **Open Explore** remains a normal link. Direct `/explore`, Capture at `/capture` and deep links do not show the intro. The `/explore` page is rendered at request time, including its initial search controls; a blank Explore does not search the daemon. The daemon is started separately; starting the web client does not launch the daemon or OpenCode.

| Web server variable | Default / purpose |
| --- | --- |
| `THOUGHTLOOM_WEB_ORIGIN` | `http://127.0.0.1:3000`; the primary trusted browser origin. Accepts loopback HTTP(S) or an explicitly configured remote HTTPS origin, without credentials, paths, queries or fragments. |
| `THOUGHTLOOM_WEB_ADDITIONAL_ORIGINS` | Optional comma-separated additional trusted full origins, subject to the same validation as the primary. Unset means no additions; empty entries are invalid. Whitespace around entries is ignored. |
| `THOUGHTLOOM_DAEMON_URL` | `http://127.0.0.1:3001`; server-only daemon origin. Only loopback HTTP(S) origins are accepted, without embedded credentials, paths, queries, or fragments. |
| `THOUGHTLOOM_USER_TOKEN` | The daemon's user-role bearer credential, validated when the server transport is used. Never expose it through a `NEXT_PUBLIC_*` variable. |
| `THOUGHTLOOM_IMPORT_MAX_BYTES` | Maximum bytes in one imported Markdown file, default `1048576` (1 MiB). Set consistently for the web build, web server and daemon; this is a transport safeguard, not a segmentation or model-effort setting. |
| `THOUGHTLOOM_MEDIA_MAX_BYTES` | Maximum bytes in one imported image or PDF, default `16777216` (16 MiB). Set consistently for the web build, web server and daemon. |

Export these variables in the launching shell. Next.js has its own application environment-file handling; Bun's `--no-env-file` flag is not a guarantee that Next.js will ignore such files. Keep all daemon credentials server-only. The web client does not need the daemon's AI token, database path, or agent configuration. It does not make direct browser-to-daemon requests. Server requests reject redirects, use bounded timeouts and `no-store`, and sanitize failures. The web request boundary requires the actual Host to match a configured origin, and mutation Origin to match the configured origin for that Host. Forwarded headers do not establish trust.

For private Tailscale Serve access, set `THOUGHTLOOM_WEB_ORIGIN=https://gsai.raptor-piranha.ts.net` (using your actual HTTPS hostname), and configure Serve to proxy to the loopback web port while preserving the original Host. HTTPS and tailnet access must be controlled externally. The application has no built-in login; origin checks are not authentication. Do not enable Funnel or otherwise expose it publicly. See [production deployment](production-deployment.md) for the boundary. Use Ctrl-C to stop either web process without stopping the independently running daemon.

Include the external port in each configured origin when the browser URL uses one (for example, `https://host.example:3002`). To allow another port or hostname, set `THOUGHTLOOM_WEB_ADDITIONAL_ORIGINS=https://host.example:3003,https://other.example:8443`; the primary remains trusted. In development, Next automatically allows the configured hostnames for dev assets; its hostname-only check ignores ports and does not replace the application's exact Host and mutation Origin checks or apply to production access control. Restart the web server after changing its configuration.

Next.js development incoming-request logging is disabled in `apps/web/next.config.ts`: search and bookmarked page URLs contain private query text. This does not disable application diagnostics or critical-error logging. Do not re-enable request-URL logging to debug searches; server transport diagnostics intentionally omit query strings and content.

### Capture workflow

Enter thought text and an optional title, then Save. The browser calls the fixed Next.js `POST /api/capture` route; that server forwards only capture fields to daemon `POST /thoughts`. Identity and other defaults remain daemon-owned. A confirmed canonical `201` receipt enables Saved and Capture another; it does not wait for background weaving. Open idea uses the returned ID to open `/ideas/<id>`.

Pending submission prevents repeated saves and retains the submitted text/title. Known pre-creation rejection allows deliberate Retry save. A timeout, dropped response, unexpected server failure, or invalid receipt instead shows **Not sure it saved**: the thought may already exist. No write is automatically replayed. The retained snapshot stays copyable; **Save another copy** is an explicit new capture with a duplicate warning. Opening Explore in a new tab is navigation, not confirmation of the original save.

Drafts and recovery snapshots are held in mounted application memory, including return from Import. There is no application-managed reload/session persistence, offline queue, or autosave guarantee; keep an uncertain draft open. Capture another clears the form after a successful save. Neither UI diagnostics nor server logs include thought content or credentials.

### Markdown import workflow

Choose **Import** beside the Capture heading, then **Markdown** to open `/import`. The same chooser offers **Image or PDF** for the separate single-file media workspace at `/import/media`. Choose Markdown files, then explicitly start the import; selecting files alone sends nothing. Invalid local files are marked **Not sent** and excluded from admitted totals. Each admitted file reports its own state, so a failed file does not stop the others. AI grouping and successful structural fallback both preserve the original wording; empty or metadata-only files may import with zero thoughts.

Reports use `/import?batchId=<id>` and can be bookmarked or reopened through **Recent imports**. Inspect source deliberately opens the retained original for the user, not an extra AI-readable thought. Eligible imported thoughts open the normal Idea view. Identical bytes are skipped across filenames; different bytes are imported even when ordinary selections share a filename. Only reliable known paths in non-loose namespaces receive changed-path protection.

An uncertain admission is not permission to upload another copy. If batch admission is uncertain, no batch ID is confirmed; check Recent imports. If file admission is uncertain, the batch is known but a file ID may not be: keep the mounted workspace, which retains the submitted bytes and key, and check the report. For a known file or run, check that same identity. No replacement request is sent automatically. Stop applies to a known import run, not the whole batch. Leaving the page does not cancel admitted work. Unsent selections and in-flight browser recovery state are not persisted across reloads.

The browser uses fixed `/api/imports/...` Next routes, which attach credentials server-side and forward to the existing daemon import and inspection APIs. Uploads are bounded before multipart parsing; malformed upstream success reports remain unconfirmed rather than becoming successful imports in the UI.

When changing either import byte limit, provide it when building and starting the web server as well as starting the daemon. Next's proxy buffer allows the larger of the Markdown and media file limits, plus 4 KiB of metadata and 64 KiB of multipart framing, with a 10 MiB minimum. Each import boundary still enforces its own individual file limit. This framework buffer is per request, not a global memory budget.

### Image and PDF import workflow

Choose **Import → Image or PDF** from Capture to open `/import/media`. Select one supported image or PDF and optionally provide clarification. Selection sends nothing; **Import file** explicitly uploads the original and exact nonblank clarification. The original is retained separately from its AI interpretation. File authorship is unverified; clarification is attributed to you. Leaving clarification blank requests a summary.

A confirmed upload means the original was saved, not that interpretation finished. An uncertain response retains the original request key, file and clarification in mounted application memory. **Check upload** reads that same key; an explicit resend uses the same frozen request rather than creating another source. No upload is automatically replayed. Reloading loses unsent selections and browser recovery state; leaving does not cancel admitted work. Once a receipt is confirmed, local file references are released and the saved receipt supplies the display.

The source opens in the ordinary Idea view with file details, clarification and **Download original**. Its separately recorded AI interpretation appears in Surrounding context; Full reply remains available when a canonical reply exists. Status reads use the latest non-title source run, not the upload receipt's original run. Queued does not identify why processing has not started. A failed status read does not mean processing failed, and saved interpretations remain visible after later processing failure.

Retry availability comes from the daemon. **Try interpretation again** explicitly requests work against the retained original without uploading it again. After an uncertain retry response, checking reads current processing; resending the same retry request is a separate explicit action that may start work if the earlier request never arrived. Stop targets a known weave run and is not a guarantee that external work stops instantly. Neither action is sent automatically.

Rejected originals are hidden normally. Explicit user inspection can display and download them, but cannot Evolve or request interpretation while rejected. A rejected initial interpretation is not regenerated; use the existing restoration or Evolve actions as appropriate. Rejected content is unavailable to AI. All browser operations use fixed Next server routes; credentials and retained-file paths remain server-side.

### Conversational search

Explore's **Ask your library** opens `/explore/ask`; **Saved searches** opens `/explore/ask/saved`. Ordinary keyword Search remains separate and does not invoke an agent. **New search** explicitly creates an empty saved session and composing context, without calling a model. Sessions use `/explore/ask/<id>`; opening or refreshing a bookmark does not create a session or submit a turn. Use **Resume** to open a composing context when needed.

Send a message with Quick, Standard (default), or Thorough effort to investigate the existing library. Paired Search records that choice without overriding OpenCode's model or variant. Discoveries accumulate beside the conversation on desktop and in a disclosure on narrow screens. Preview reads an eligible idea; Open idea uses the normal Idea screen with a return link. Removing a discovery affects that occurrence only, not the library idea; a later investigation may rediscover it. **History** is a separate user-only view with no composer, not additional AI context.

Session actions include Edit title, Copy link and Delete. Delete removes the session's conversation and discoveries from Thoughtloom, not library thoughts, and does not promise erasure by OpenCode or a provider. Unsent drafts and reading position are retained in browser memory during in-app navigation, not promised across a full refresh or browser restart.

Queued or running searches expose Check and Stop for the known run. Leaving the page does not stop it. An uncertain admission retains a separate request snapshot; Check reconciles the original key rather than submitting another turn. Context changes block the old draft and offer an explicit new blank draft, without silently copying old context. Failed reads are not evidence that a search failed. Rejected material is unavailable in normal conversation, discoveries and previews.

The browser uses fixed Next.js search-session and search-run routes; credentials remain server-side. Requests carry the client's clock and matching time zone, while record timestamps remain daemon-owned. A pending admission retains its original request clock and identity for reconciliation. New model turns require the [OpenCode workflow integration](#native-opencode-workflow-integration); saved-session reads and local management remain available without it.

### Explore workflow and bookmarks

Explore starts with a query, not a recent-thought feed. The browser uses fixed Next.js `GET /api/search`; the daemon owns retrieval, result ordering, counts and context. Author/kind filters, UTC dates, relevance/newest/oldest sorting and inclusive Show rejected are supported. Expand a snippet to read the actual matching text. Retained replies remain distinct results even when they open the same thought as another match.

Search URLs are bookmarkable, for example:

```text
/explore?q=connections&author=ai&kind=developing-idea&sort=newest
```

Opening a valid search URL in a fresh page or reloading initializes its query, filters, date bounds, sort and scope. Search terms are consequently visible in browser history and bookmarks; credentials and result bodies are not embedded in these links. In-app return also preserves result expansion and scroll using per-browser memory, not a shared server cache or persistent result store. Clear filters keeps the query and sort. Narrow screens expose the same refinements through Filters, with Close/Escape and focus return.

Show rejected includes active and rejected results. Thought badges use existing user inspection reads; failed inspection is **Status unknown**, not proof that a result is active or rejected. Replies are not independently rejectable thoughts. Surrounding context remains the daemon's active-only projection. Loading, empty and failed searches are distinct; failures retain the query/selections and offer deliberate retry. Newer searches cannot be replaced by stale responses.

Thought and response links target `/ideas/<id>`, preserving a known response ID and validated local Explore return state where applicable. Rejected inspection intent is carried by that validated return state; it must not become an AI access bypass.

### Idea reading and changes

Direct `/ideas/<id>` bookmarks load the normally visible thought without requiring previous browser state. Optional `responseId` selects only a reply associated with that focused thought. A validated local Explore `returnTo` preserves search state and deliberate Show rejected intent; explicit user inspection scopes are also supported. Invalid or external return targets do not broaden access or redirect outside the app. The contextual header Back arrow follows the previous viewed thought when available, otherwise the preserved Explore results; it is not the evolution parent or blind browser history. Evolve and contextual Export keep their route-return destinations in the same header control. The parent-title link and Export's Back to setup remain separate content actions. Explore and Capture have no invented contextual Back destination.

Thought text, authorship and ancestry are not editable. Edit title and Clear title change separate metadata; clearing permits later generation without promising when it will happen. The immediate parent is a separate visible title link based on `parentId`, not browsing history or an ancestor walk. Surrounding Context includes direct children (including AI interpretations), discovered connections and the focused thought's provenance sources. Each other thought appears once with all applicable relationship labels and connection-specific actions. There is no catch-all History or overlapping Sources disclosure. Full reply and connection rationale remain on demand. Ordinary unavailable sources/parents never silently fall back to broader access; rejected material still requires deliberate user inspection. Response links cannot fetch an unrelated reply by bypassing the focused thought's associations.

Full thought bodies render Markdown consistently for user and AI authors, including headings, emphasis, lists, quotations, code and GFM tables. Single newlines remain visible breaks; blank lines separate paragraphs. Markdown links and plain HTTP(S) URLs are clickable and open a new tab, with an accessible indication. Other URL schemes are inactive; raw HTML is skipped and images show alternative text without remote fetching. Long links wrap and wide code/tables scroll locally. Compact excerpts remain plain text. This is presentation only: stored wording, source inspection, copy and export contracts are unchanged. Export previews retain their separate inactive body-link policy. See the [client reading treatment](../apps/web/DESIGN.md#markdown-thought-reading).

**Connect to another thought** opens an inline guided flow on an active Idea. Search and preview another thought, choose a category and direction, and write the reason for the connection. Optional supporting thoughts record additional material informing the relationship, not verified evidence. Review the summary before creating the connection; authorship is recorded as You. Requests pass through the Next.js server to the existing daemon connection API.

Connection drafts stay intact between wizard steps, but leaving the Idea page or refreshing clears them. Cancel asks before discarding entered work; navigation is not blocked and there is no browser-storage recovery. If a save cannot be confirmed, the submitted details remain readonly and copyable while the editor is open, with a warning that creation may have completed. Leaving does not cancel a sent request, and the client does not automatically resend it.

More actions contains Reinterpret, contextual export and rejection/restoration controls. Evolve and fresh reinterpretation are unavailable for rejected ideas. Individual idea rejection leaves descendants active. Connection restoration applies only to explicitly rejected connections, not links merely hidden because an endpoint is rejected. Restoring an idea or branch does not restore independently rejected connections.

Branch rejection uses the daemon's exact preview and affected count. If confirmation returns `409`, the dialog invalidates the old confirmation, loads a fresh preview, and requires another explicit confirmation. It never automatically repeats the destructive request. Branch restoration uses the existing bodyless operation, without an invented count/preview. Only confirmed command responses show success. Pending changes prevent duplicate submissions and keep their original target; unknown write outcomes stay unconfirmed without automatic replay or false success.

### Reinterpret an idea

Choose **More actions → Reinterpret** to request fresh weaving of the selected active thought, including an AI-created thought or retained media source. No new contribution is required; use Evolve to supply instructions or develop the thought. Reinterpretation preserves earlier thoughts, branches and Full replies. New interpretations appear as direct children in Surrounding Context without navigating away or changing the selected Full reply.

The status area shows queued/running work, **Check interpretation** and **Stop**. Existing interpretation work is shown instead of duplicated. Rejected subjects require restoration, and unresolved or unverified earlier native work blocks a new attempt. With agent configuration available, the existing worker rechecks unverified failed/interrupted weave history against its saved native session; it does not resend the old prompt. Once positive proof clears the blocker, request a fresh interpretation explicitly. Failure to check status preserves the last confirmed display; Stop is not proof that remote work ended. Initial media-processing recovery stays distinct, with one visible status owner rather than duplicate controls for the same run.

If missing evidence leaves a failed or interrupted interpretation blocked, choose **Retire this run…** for that specific blocker. Review its run ID and acknowledge that the old agent may still be running: previously started tools may change external files or services and overlap new work. Retirement removes only that run's local block and permanently prevents its execution or result publication in Thoughtloom. It does not confirm remote cancellation, erase saved output, or request a new interpretation. Previously queued work may become runnable; another historical blocker requires its own acknowledgment. When eligible, choose **More actions → Reinterpret** separately.

If retirement is not confirmed, use **Check retirement**. Reload recovers the same subject/run identity using reads only; it never retires a run or starts reinterpretation automatically. A missing retirement record does not prove that an earlier request cannot still arrive. Restarting servers alone does not retire a run or establish that its remote agent stopped.

Before sending, the browser saves and verifies only subject/request-key identity and recovery classification in `sessionStorage`. If that storage is unavailable, it does not send. This is recovery for the current browser tab session, not an offline queue, cross-device history or a durable saved draft; no thought text or credentials are stored there. Reload checks the existing receipt and never resends automatically. If admission is unconfirmed, **Check request** reads the same identity and **Send same request** explicitly resends that same key; the resend may start work if the first request never arrived. A missing receipt or failed read cannot authorize an automatic replacement request.

The browser uses fixed Next.js routes under `/api/ideas/:id/reinterpret`; credentials stay server-side. Reinterpretation uses normal daemon weaving. Without agent configuration it remains queued. See the [daemon admission and recovery contract](daemon-api.md#reinterpret-post-thoughtsidreinterpret).

### Evolve workspace

`/evolve?thoughtId=<id>` opens a fresh workspace for a normally visible thought. Loading or reloading the page does not send a contribution, resume an earlier run, or stop daemon work. In-app browsing and return retain the mounted workspace's draft, known run references and continuation choice. Explicitly choosing Evolve from an earlier Idea starts from that selected thought instead. This is browser memory, not persistent conversation storage: reload loses that workspace without canceling durable daemon work.

Send submits only the contribution text against the selected continuation. A canonical admission records the user contribution and establishes the known run ID; it is not a completed development. The workspace observes that run and separates recorded developments from its retained reply. Change selects an actual saved continuation; Open idea only browses. Complete fallback replies can use their associated contribution as the development, while interrupted fallback replies do not become continuation points.

Unconfirmed admission retains its submitted snapshot without automatic resend or guessed run lookup. A failed status read does not mark the run failed. Temporary output/reply read errors retain previously confirmed display text with a warning, but unconfirmed points cannot be used for Send until checked successfully. Confirmed normal-scope unavailability removes those records; Change still permits deliberate selection of a remaining eligible thought. Check this run observes a known ID; Stop uses the daemon's existing stop operation and retains saved output and the next draft. An unconfirmed Stop is not proof of cancellation, and leaving the page is not Stop. All input/output reads remain normal-scoped; unavailable records do not silently fall back to rejected-history inspection. Evolve has no client effort or model selector.

### Export workspace

Idea's contextual Export action opens the Simple-only workspace at `/export?thoughtId=<id>`. It uses that read-only, normally visible root plus a positive whole count and breadth/depth traversal. A missing or unavailable root prevents Simple export. Simple previews the actual returned Markdown and downloads those same bytes as `thoughtloom-simple.md`, without another export request. Simple previews are not saved export-history records.

Explore's **Exports** link opens `/exports`, with active exports above history and bounded **More exports** loading. **New export** opens `/exports/new` for a request and Quick/Standard/Thorough effort, not Simple's tree restrictions. Paired Export records the effort choice without overriding OpenCode's model or variant. Confirmed admission opens a bookmarkable `/exports/<runId>` detail page; the submitted request and effort remain read-only. Reopening or reloading reads the saved export rather than submitting another investigation. Closing the browser does not stop admitted daemon work. Missing configuration means no report started; unknown admission is not silently resubmitted or assigned a guessed run ID.

Live exports must be stopped before deletion. Stop requests cancellation; it does not promise immediate native cancellation. Current metadata, not the run status alone, determines when deletion is available: cancellation-pending work remains unavailable even if its status is interrupted. A restored export is an inert local snapshot: its explicit local-discard acknowledgment enables local deletion without contacting the old agent or claiming that remote work stopped. Stop and Delete remain separate actions, with a confirmation before deletion. Observation or mutation errors preserve confirmed state rather than inventing success.

Deleting removes the local export, saved report and export-specific execution records, not library thoughts or unrelated records. It does not erase downloaded copies, backups, SQLite residual bytes or external provider history. See the [history and deletion API](daemon-api.md#history-and-local-deletion) for readiness and retention boundaries.

Completed status is not enough for **Report ready**: the report must also be read successfully. Interrupted/failed work has no invented partial report. A transient artifact error does not replace an already read report with substitute content. Download saves the received artifact bytes as `thoughtloom-report.md` without requesting another report.

Both previews format Markdown without active body links, external images or raw HTML. Local Idea links come only from the producer-appended Sources block after normal-scope identity checks. Later-rejected or unavailable sources do not fall back to history; source attribution is not endorsement. These display checks never rewrite the downloaded Markdown or make historical reports eligible agent context.

### Native spelling extension

The internal spelling-suggestion service uses SQLite's public-domain spellfix1 extension. Build it locally with:

```sh
bun run build:spellfix
```

The build verifies the vendored source hash, then invokes `${CC:-cc}` with `-O2 -fPIC -shared`. It requires Bash, `sha256sum`, a C compiler and compatible SQLite extension headers (`sqlite3ext.h` and `sqlite3.h`). The current build is verified on Linux x86_64; other platforms require their own compatibility validation. It does not install a system extension or link a second SQLite runtime.

The generated `build/sqlite/spellfix.so` is ignored by Git. Rebuild it for the target environment. Source is pinned to SQLite revision `6932c59ee5c280599dfae9e7b431698a7cab9687`; the build script records its URL and SHA-256.

Loading is lazy when spelling support is requested, not part of daemon readiness or exact/prefix FTS5 retrieval. Search can request it when the original query has no scoped hits. A missing or incompatible artifact fails internally with: `Unable to load spellfix1; run bun run build:spellfix and verify compatible SQLite headers and runtime`. HTTP callers receive a sanitized `500`. There is no alternate fuzzy-search fallback. Build the extension before testing typo-tolerant [public search](daemon-api.md#search-get-search).

## Configure

| Variable | Required | Meaning |
| --- | --- | --- |
| `THOUGHTLOOM_USER_TOKEN` | Yes | User-role bearer credential; at least 32 characters after trimming surrounding whitespace. |
| `THOUGHTLOOM_AI_TOKEN` | Yes | AI-role bearer credential; at least 32 characters after trimming surrounding whitespace and different from the user token. |
| `THOUGHTLOOM_DB_PATH` | Yes | SQLite database path. Parent directories are created after configuration validation. An absolute path avoids working-directory surprises. |
| `THOUGHTLOOM_PORT` | No | Integer from `0` through `65535`; default `3001`. `0` selects an available ephemeral port. |
| `THOUGHTLOOM_AGENT_CONFIG` | No | Server-only JSON agent configuration described below. Omit it to use ordinary daemon features without agent configuration. |
| `THOUGHTLOOM_SCREENING_CONFIG` | No | Explicit System One endpoint, model and timeout for optional local connection screening, described below. Omission retains search-driven weaving. |
| `THOUGHTLOOM_BACKUP_CONFIG` | No | Server-only backup JSON. A positive `intervalSeconds` starts capture/Git attempts after readiness; null disables automatic attempts. Absent configuration creates no backup service. See [configuration and scheduling](backup-restore.md#git-configuration-and-scheduling). |
| `THOUGHTLOOM_LOG_LEVEL` | No | `error`, `warning`, `info` (default), or `verbose`; case-insensitive. Controls daemon diagnostics. |
| `THOUGHTLOOM_IMPORT_MAX_BYTES` | No | Positive safe integer, default `1048576` (1 MiB): maximum bytes in one uploaded Markdown file. Invalid values fail startup without echoing the value. |
| `THOUGHTLOOM_MEDIA_DIR` | No | Absolute private directory; default `<canonical-db-path>.media`. The existing parent must be accessible. The daemon and OpenCode must share access to these absolute paths. |
| `THOUGHTLOOM_MEDIA_MAX_BYTES` | No | Positive safe integer, default `16777216` (16 MiB): maximum media upload and verified original-read size. Invalid values fail startup without echoing them. |

The server's bind address is not configurable: it is `127.0.0.1`, not all interfaces. Loopback binding does not replace authentication.

Markdown and media upload routes each allow at most 4 KiB of UTF-8 metadata and 64 KiB of multipart framing/headers; the streamed aggregate is bounded before parsing. Each has two upload receivers; another receives `503 receiver-busy` with `Retry-After: 1`. Media admission shares one file-publication lane and one validator child lane. Its display filename is bounded to 1024 UTF-8 bytes and never selects a storage path. These capacities, metadata/header limits and filename bound are fixed, not environment settings. Configure any server-side proxy for the chosen file bound plus overhead without truncating bytes. These are technical resource bounds, not vault file-count, model-turn, token or cost quotas. Multipart/Markdown parsing remains in-process; its byte limits are not hard process-memory or latency guarantees. Media format decoding has the separate child limits above.

### Additional agent instructions

Open **Settings** (bookmarkable `/settings`) to edit the four optional fields
and select **Save changes**. Clearing a field removes its extra guidance. Saving
applies across the installation, not just the current browser.

Fields remain editable while a save is pending. Confirmation preserves any
newer edits rather than replacing them with the submitted snapshot. Failed
saves retain the draft. A conflicting save from another browser requires a
deliberate reload; copy any wanted draft text before reloading. There is no
autosave or browser-persisted draft.

Global [additional agent instructions](daemon-api.md#additional-agent-instructions)
are stored in SQLite, separately from the operator configuration below. They
supplement built-in instructions without changing model selection, effort,
permissions or retrieval boundaries. A run captures them at initial prompt
preparation; saving new settings does not alter an active or already-prepared
run. Nonempty guidance is reconciled through OpenCode's keyed instruction-entry
API before initial prompt submission. A synchronization failure prevents that
submission; retry retains the original captured guidance. Empty and legacy
snapshots do not require the instruction-entry endpoints. Guidance is private
content, not diagnostic log data.

### Agent configuration

The daemon's base OpenCode configuration has this shape. It can support optional Markdown segmentation but does not configure a managed workflow transport by itself:

```json
{
  "service": {"discover": true},
  "directory": "/absolute/operator-approved/workspace",
  "model": {"providerID": "<provider-id>", "id": "<model-id>"},
  "effort": {"quick": null, "standard": null, "thorough": null}
}
```

Set the serialized JSON in `THOUGHTLOOM_AGENT_CONFIG`. The daemon requires top-level `service`, `directory`, `model` and `effort`, including all three effort entries, even with `nativeTools`. Where Thoughtloom selects a model (the legacy guarded transport or optional Markdown segmentation), use a real model reference rather than the placeholders shown. Effort entries are model-specific variant strings or explicit `null` to omit a variant override. There are no universal `low`/`high` names or application turn, token, cost, search-count or note-count quotas.

Set `service` to one of:

| `service` object | Attachment |
| --- | --- |
| `{"discover": true}` | Use the OpenCode SDK to find an already-running managed service and use its authentication headers. Without a URL, this form cannot pair `nativeTools`. |
| `{"url": "<service-url>", "discover": true}` | Pin the endpoint and use the SDK's discovered authentication headers, including Basic authentication. Do not set `token` or copy the managed service's password. |
| `{"url": "<service-url>", "token": "<optional-bearer-token>"}` | Use the explicit endpoint without discovery. Omit `token` if Bearer authentication is not needed. |

With a pin and discovery, the SDK must find an available service whose full normalized URL matches the configured URL, not just its hostname or origin. The daemon does not attach its client or fall back to unauthenticated requests if discovery fails or returns a different URL. Keep the configured URL spelling unchanged for retained bindings: the discovery comparison does not rewrite saved endpoint identities. Thoughtloom never starts, stops or upgrades OpenCode. Keep service configuration server-side and out of commits or browser code. Credentials are not stored in run bindings or diagnostic errors.

<a id="guarded-native-workflow-integration"></a>

#### Native OpenCode workflow integration

Weaver, Classic Evolve, AI replies in Save ideas only, Agentic Search and Agentic Export use the `thoughtloom` plugin on an operator-managed OpenCode service. OpenCode handles providers, API keys, endpoints, tool execution and delivery of tool results. The plugin registers Thoughtloom tools and forwards calls. It does not install a private provider, prune the provider catalog, inspect model traffic, or require an isolated directory. Assistant text or JSON cannot substitute for a workflow tool.

The plugin ID was previously `thoughtloom-export`. Update any OpenCode rules that refer to the old plugin ID. The package directory and the separate legacy Export agent ID are unchanged.

**Configuration contract only, not a production enablement procedure.** Installation and disclosure of private library content require separate approval. The historical guarded fixtures do not establish readiness of the ordinary plugin or managed effects in production.

For a new pairing, `THOUGHTLOOM_AGENT_CONFIG` uses `nativeTools`. The following is daemon-side JSON with synthetic placeholders, not OpenCode configuration:

```json
{
  "service": {"url": "http://127.0.0.1:4096", "discover": true},
  "directory": "/absolute/operator-approved/workspace",
  "model": {"providerID": "<provider-id>", "id": "<model-id>"},
  "effort": {"quick": null, "standard": null, "thorough": null},
  "nativeTools": {
    "installationId": "example-opencode-installation"
  }
}
```

| `nativeTools` field | Daemon contract |
| --- | --- |
| `installationId` | Required stable, opaque identity for the paired installation (1–256 printable ASCII characters, excluding space). It is not the service URL, a credential, or supplied in a tool call. |
| `standaloneToken` | Optional, separate private read-only bearer. Required if `standaloneReads` is `true`. |
| `standaloneReads` | Optional boolean. Only explicit `true` enables standalone reads; omission or `false` does not. |

Pairing requires an explicit `service.url`, with either SDK discovery as shown or the explicit service form above. The URL identifies OpenCode, not the Thoughtloom daemon. The standalone bearer is nonempty printable ASCII without spaces and must differ from both public daemon role tokens, any retained legacy callback and explicit service token. Keep credentials out of prompts, tool arguments, logs, browser code and commits.

Managed callbacks have no bearer token. The daemon listens on `127.0.0.1` over HTTP; the plugin must connect directly on the same host using `http://127.0.0.1:PORT`. Never expose the tokenless callback route through a proxy or tunnel. Local processes able to reach the daemon and identify an active session can exercise its granted tools; loopback is a trust boundary, not process authentication. Existing `nativeTools.callbackToken` is accepted and ignored, not retained; remove it from configuration. Update the plugin and daemon together and use that direct HTTP endpoint: an old plugin sends a bearer that the new daemon rejects, and a new plugin cannot authenticate to an old daemon. Do not replay uncertain work during an upgrade.

The [plugin source](../integrations/opencode-export/index.ts) takes separate OpenCode-side options:

| Plugin option | Meaning |
| --- | --- |
| `daemonUrl` | Direct daemon address on the plugin host, `http://127.0.0.1:PORT`, without URL credentials, query or fragment. The callback uses a fixed path at that origin and refuses redirects. HTTPS, IPv6 and hostname aliases are not supported. |
| `standaloneToken` | Optional same secret as `nativeTools.standaloneToken`; does not turn on daemon opt-in by itself. |

OpenCode **2.5.1** accepts this entry in the `plugins` array of the existing global or project `opencode.json(c)` for the intended scope. This is a synthetic configuration example, not approval to enable the plugin on a live service or disclose private content; those require separate approvals.

```json
{
  "plugins": [
    {
      "package": "/absolute/path/to/thought-loom/integrations/opencode-export",
      "options": {
        "daemonUrl": "http://127.0.0.1:PORT"
      }
    }
  ]
}
```

Replace the example path and `PORT` (the daemon's listening port). Add `standaloneToken` only if standalone reads are separately opted in on the daemon. Remove any obsolete plugin `callbackToken`. Use the local package directory, not its `index.ts` file: the host skips configured paths to single files. A local package entry does not need `opencode plugin add`; its declared `@opencode/plugin` **2.5.1** dependency must already be resolvable from the package directory. Do not assume OpenCode installs it for a local entry.

See the pinned OpenCode source for the [plugin entry schema](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/schema/src/config/plugin.ts#L6-L14), [configuration loader](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/config/plugin/source.ts#L117-L170), and [package entrypoint resolution](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/plugin/src/host.ts#L25-L37).

New paired managed sessions use the top-level directory. The daemon sends no model, variant or agent override on session creation or prompt submission; OpenCode resolves its normal defaults at prompt time. The top-level model reference is retained in the binding for compatibility, but neither it nor the effort map is a fallback for paired execution. Search and Export keep the effort choice in immutable request intent without overriding OpenCode's model or variant. Admission checks configuration, not service or plugin readiness.

The daemon reserves the native session ID before creation and checks ownership, location and the saved permission policy before sending context. OpenCode's resolved model and agent do not confer application authority. The [callback](daemon-api.md#opencode-session-tool-callback) authorizes each call by the paired installation and host-provided session ID, not by turn or provider request. Standalone OpenCode can optionally read an eligible textual thought without the web client, but only from a recognized ordinary OpenCode 2.5.1 session ID with an authoritative ownership miss. This namespace check is not a global exact-version gate for the service. Standalone calls cannot write, complete work or use a closed managed session as standalone.

**Normal OpenCode history:** rejection prevents fresh Thoughtloom access, but OpenCode may resend text it already received from history, including in continuations or forks. Rejection, Stop and local deletion do not erase OpenCode or provider history.

`exportTools` is retained for the [legacy guarded transport](daemon-api.md#private-opencode-workflow-callback), not for new setups. On that path, `exportTools.model`, when present, selects the model instead of the top-level `model`, and the top-level `effort` map supplies the applicable variant. Existing guarded bindings are not converted to paired ones; compatible legacy configuration can still support their original transport, and applicable Stop/cleanup can observe saved identities without resubmitting an entered prompt. If both transports are configured, new managed bindings use `nativeTools`; guarded provider settings are not fallbacks for those sessions. Predecessor Export runs without native-tool ownership remain inert.

#### Optional connection screening

`THOUGHTLOOM_SCREENING_CONFIG` accepts a JSON object with exactly `url`, `model`, and `timeoutMs`, for example `{"url":"http://localhost:11434/v1/systemone","model":"d3","timeoutMs":10000}`. This is an example, not a default or a compatibility guarantee. The URL must be HTTP(S), without embedded credentials, query or fragment; the model must be nonempty and the timeout an integer from 1 through 120000 milliseconds. Invalid settings fail startup with a sanitized error. The daemon does not start or manage this service and sends no authentication credentials. Choose a trusted endpoint: requests contain the full text of both thoughts. Screening requires agent configuration to have a Weaver run to prepare.

Creation-owned weaving exhaustively screens AI-visible text thoughts other than its fixed subject that are not already connected to it, with up to four local requests in flight, and nominates scores of at least 0.60. Any active AI-visible connection excludes the unordered pair, regardless of direction, category or proposer; rejected connections do not count. Rejected supporting sources are redacted under normal visibility, not a reason to ignore an otherwise active edge. Captures and Markdown originals use ordinary weaving. Evolve contributions and every saved development/interpretation get a durable connection-only Weaver owner, including siblings, media interpretations and new reinterpretation outputs. The ordinary latest-development Evolve follow-up retains its other duties without repeating creation screening/nominations. Media-original descriptors and title-only work are not screened; explicit reinterpretation produces separately screened new text rather than re-screening its old subject. Weaver independently decides why/how a connection is warranted, its category and direction, and may search beyond nominations. Connection-only work cannot create interpretations, developments or titles, and publishes no Full reply. Screening scores are not stored as evidence or exposed as results. If screening fails, times out, or gives an invalid answer, the daemon logs a sanitized error and uses search-driven discovery for that run, without claiming an incomplete scan was exhaustive or retrying the request within the scan. A text-membership eligibility change before prompt commit also discards incomplete nominations; connection changes alone do not select fallback. Prepared prompt bytes and native identity remain durable; no screening is rerun for an already-prepared prompt.

Screening progress is private durable execution history: each completed pair probability is checkpointed with its run/subject, frozen all-text candidate membership and policy/configuration identity. An ordinary daemon restart resumes only unfinished, currently unconnected read-only judgments. Visibility is checked immediately before each call and atomically at initial-prompt commit. An entered call may finish after a connection appears; its genuine score is retained, but the candidate is omitted from nominations. A skipped pair becoming unconnected before commit leaves the prompt pending for another screening tick, without an early native binding. Current connected-pair exclusions, nominees, full-read witnesses and exact prompt commit together; exclusions are historical per-run facts, not negative results reused by future reviews. A known failure remains fallback across restarts, without retrying that run's screening. If the endpoint/model/timeout or screening policy changes (including removing screening configuration) before completion, the run falls back rather than combining incompatible judgments. Stop/rejection/retirement/stale-owner and offline-restore fences deny late screening work; restoring a backup preserves progress as inert history, not permission to resume old calls. This read-only recomputation rule never applies to uncertain native submissions or writes. See [storage](database-schema.md#run_screening_passes-and-run_screening_pairs) and [backup compatibility](backup-restore.md#compatibility-and-evolution).

The direct `/thoughts/:id/contributions` and `/thoughts/:id/developments` API commands also admit one connection-only owner atomically with each new thought, using an explicit direct-thought trigger rather than an originating run. They remain available without model configuration and leave discovery queued until agents are configured. Their POSTs are not automatically replayable after uncertainty; only the internal discovery journal has stable replay identity. Independent direct work is not part of an unrelated Evolve Stop cascade.

The historical [local setup helper](testing.md#rough-local-agent-setup) supplies ordinary service/model settings, not a `nativeTools` pairing. Its example model and variant choices are not daemon defaults or a fallback.

Unknown fields, invalid values or a non-absolute directory produce a sanitized configuration error. Without either workflow transport configured, capture, reads, keyword search and Simple Export remain available. Capture and user title-clear on eligible active notes can still queue Weaver jobs without invoking a model. Clearing a rejected note's title does not invite agent work. Classic Evolve, Agentic Export and new Agentic Search turns return `503` before admission; saved reports, Search workspace operations, local Delete, existing turn replay, by-key, Check and Stop remain available. The [Save-ideas-only daemon API](daemon-api.md#save-ideas-only-evolve) retains admission-only messages without creating a run; it never queues or later starts them. Explicit Keep remains available without a model; any associated discovery is ordinary background work. Optional Search clock headers use a bounded process-local receipt cache; they never determine database record timestamps. See the [Search turn API](daemon-api.md#turn-admission-and-control).

Without agent configuration, a local import driver processes admitted Markdown files using the lossless parser and structural grouping with reason `ai-unconfigured`. Empty/metadata-only sources use `not-needed` and create no thoughts or weave jobs. Each successful file and its ordinary weave admissions commit together; those weave jobs remain queued without an agent and do not hold file/batch completion open. Duplicate waiters are rechecked locally. Local processing creates no new native binding, invokes no model or operator service, and fabricates no native completion. Source artifacts remain user-only. The [import and source-inspection HTTP routes](daemon-api.md#markdown-import-and-source-inspection) also serve the web import workspace through its Next.js boundary.

With ordinary OpenCode configuration, admitted novel Markdown files use a separate restricted import worker on the same managed service with the top-level `model` and `effort.standard`. It requires neither the Thoughtloom plugin nor either callback configuration. Its fresh session denies all native tools, advertises no library capabilities and receives only its own exact document, parser manifest and fixed segmentation instructions. The worker persists preparation, binding and submission intent before sending one prompt. Valid terminal segmentation JSON selects AI grouping; owned terminal failure selects structural `ai-failed`, and completed invalid/empty/non-stop output selects `ai-invalid`. Proven pre-submission service unavailability selects `ai-unavailable`; lost acknowledgement, active work, incomplete history or an outage after intent remains observation-only with the same session/prompt. Structural grouping is not a fallback for managed library workflows.

Service attachment is lazy and does not delay daemon readiness. An untouched, unbound queued Weaver, Search or Evolve admission can receive a new binding; prepared legacy inputs are not rewritten and entered prompts are not replayed. Existing history and applicable Stop/cleanup remain available. Unavailable discovery or transport does not roll back capture or invent a completed result.

The daemon wakes [daily review](database-schema.md#daily-review-metadata-and-scheduling) at startup and on the shared timer when ordinary agent configuration is present. Admitted work still needs a configured workflow transport to execute. At most one nonempty batch is sealed per UTC date, with no missed-day catchup or refill. Empty, busy or failed admission is retried at roughly one-minute intervals. There is no separate setting, HTTP admission route or screen. Review uses the standard Weaver binding and purpose-specific native tools.

For `N` active AI-eligible text thoughts, the initial subject ceiling is `min(20, ceil(N/30))`; an empty library has no batch. Never-reviewed thoughts precede the oldest successful reviews, with attempt age, creation time and ID breaking ties. Busy subjects are skipped before selection. The cap can make large libraries rotate more slowly than 30 days. A batch of `B` subjects has roughly `B(N-1)` possible pairs, with local judgments skipped for already-connected pairs and exhaustive coverage of the remainder. Media-original descriptors are excluded; searchable interpretations are eligible. Optional local screening nominates candidates, with search fallback on failure; Weaver remains authoritative.

New reviews consider warranted connections without title authority. Successful no-change review records a review time. A separate daily title admission selects up to 20 active untitled thoughts, including media sources, independently of the connection rotation; title-only media work uses metadata and does not open originals. Both use configured startup and the shared timer, with no same-day refill after a nonempty admission. Busy or unresolved subjects are deferred and failed untitled work can be reconsidered on a later day. A saved connection can remain after a later failure without recording the review as successful. Prepared prompt identity and uncertain native execution remain durable. Restore preserves historical combined-review records and fences their execution.

Each Agentic Search turn, including a clarification follow-up, gets a fresh managed session with only the named Thoughtloom Search tools. One owned prompt carries bounded eligible SQL conversation context, a frozen request anchor and labeled client/daemon clock observations, not a copied native conversation. The daemon returns read and discovery results through native tool responses, not successor user prompts. `thoughtloom_submit_search_reply` stages the reply for owned settlement without creating library thoughts. Relative time uses the chosen eligible retained intent's original clock pair, not a model-supplied anchor; old conversation and connection/response reads do not grant full-thought evidence.

The ordinary plugin does not attach clock information to subsequent provider requests. The [request-time clock refresh](daemon-api.md#native-search-clock-context) is a legacy callback feature; the initial prepared prompt's clock context is separate.

Search-session metadata, workspace, turn/control and Delete HTTP routes are available through the [conversational search client](#conversational-search), including browser clock forwarding. Runtime exclusivity, setup/submission provenance, retained Stop/rejection cleanup and controller-backed local retention use the sidecar/registry below. The existing configured supervisor also scans purged cleanup metadata. Authorized search cancellation stays pending until its own joined-flight/positive-terminal proof succeeds, never through ordinary cancellation settlement. The default internal no-controller session facet still refuses bound/possibly dispatched deletion. The daemon installs the actual local owner's controller in both configured and configless modes; local purge neither waits for nor certifies remote settlement. Broader recovery/race acceptance remains separate validation work.

Weave instructions direct the model to search existing thinking based on the subject's claims, themes and implications, fully read promising candidates, and propose warranted, explained connections. Search snippets are not evidence; initial-context thoughts are already read, and connection reads do not read their endpoints. Discovery and semantic quality are not guaranteed: no findings is valid. Scoped access and full-read checks enforce eligibility, not the meaning of a proposed relationship.

For captured URLs, Weaver follows the [captured intent](../.lore/context/url-weaving.md): summarize a bare URL, create separate sibling summaries for a bare list, or use contextual sources in a coherent interpretation. It is instructed to retrieve sources afresh through available permitted native/MCP tools, follow relevant references, preserve inline source links and never invent inaccessible content. Authenticated documents and Slack threads depend on operator-configured tool access; Thoughtloom does not install integrations or archive retrieved source snapshots. Successful summaries remain saved when another source is inaccessible. The final completed Weaver outcome is retained as a Full reply on the original capture and issued interpretations, including useful limitations or a no-findings result. These are probabilistic instructions and controlled application behavior, not a guarantee that a particular source can be retrieved or summarized correctly.

Weaver and both Evolve modes may use operator-configured native or MCP tools, including shell and filesystem tools, subject to native permissions and service policy. Their Thoughtloom tools are scoped separately by role and purpose. Search and Export allow only their named application tools. The separate Markdown segmenter denies tools entirely. Operator tools may receive relevant context and cause external side effects; permissions are not a filesystem sandbox.

Bindings retain the location, endpoint and permission policy, not credentials. They also store a model reference: an explicit model and optional variant for legacy guarded workflows and Markdown segmentation, or the compatibility reference for paired workflows, which does not record the host's effective model or agent. Changing configuration or upgrading the daemon does not rebind existing runs or broaden their saved permissions. A different resolved endpoint does not inherit authority over a previously bound run.

Application-provided model context comes from scoped Thoughtloom reads. Permissive Weaver/Evolve tools can obtain additional context independently, including files accessible to the native process; this is a trusted operator environment, not a sandbox or a guarantee that native tools cannot reach rejected material. The application retains its rejection fences for scoped reads, submissions, writes and publication, with best-effort native interruption. Already-sent context cannot be withdrawn, and Stop cannot undo external effects. Restricted-role deny permissions are defense in depth, not a universal sandbox for operator plugins or policies. Use a trusted service and approved workspace.

Each configured Save-ideas-only turn uses a fresh managed session with persisted Evolve guidance and its own tool policy. Explicit input contains the anchor, selected parent and at most six completed prior exchanges (up to 32 KiB of encoded history), subject to eligibility. No original path or unrestricted application read is supplied. `thoughtloom_save_idea` can save a checked current user excerpt, AI-authored synthesis or exact recalled passage from eligible supplied history. A passage from the current assistant reply must be part of `thoughtloom_submit_ideas_reply`, which stages the full reply and zero or more selections. A confirmed early save can survive failure; the staged reply and its selections only publish after owned native settlement. This role does not inherit Classic Evolve's application writes.

For a disposable local run:

```sh
export THOUGHTLOOM_USER_TOKEN="$(bun -e 'console.log(crypto.randomUUID())')"
export THOUGHTLOOM_AI_TOKEN="$(bun -e 'console.log(crypto.randomUUID())')"
export THOUGHTLOOM_DB_PATH="$PWD/.data/thoughtloom.sqlite"
export THOUGHTLOOM_PORT=3001
bun run daemon
```

These assignments generate distinct credentials for this shell session. Store them securely if you need to reuse them. Do not put them in browser code, commits, diagnostic output, or world-readable launch scripts.

If you create a launcher, have it change to the project root before calling `bun run daemon`. Otherwise, Bun may not find this project's package script. Quote paths and variable expansions in shell scripts.

### Native SDK compatibility

The maintained published `@opencode/client` package is pinned to **2.2.5**. The [compatibility agreement](../.lore/context/architecture.md#opencode-integration-and-compatibility) permits newer operator-service versions: do not reject one solely for its version or implicitly start, stop or upgrade it. Validate the API capabilities actually needed; a pinned SDK or synthetic fixture version is not proof of every service's compatibility.

For a managed workflow, the adapter checks the saved binding and correlates the one persisted prompt with paginated parent-session history for settlement. A completion tool stages the reply, report or internal outcome; successful owned settlement with no active or inbox work is required to publish it. Paired calls use a daemon action journal, not legacy request or occurrence receipts. Assistant prose or JSON and intermediate or child output do not become application replies. Queued non-user work can block settlement but is not an owned prompt to cancel. A foreign actual user input is a settlement conflict, not adopted or intentionally cancelled as Thoughtloom work. Missing evidence stays uncertain; a lost acknowledgement does not authorize resubmission. See the [session tool checks](testing.md#opencode-session-tool-checks).

Ordinary run cancellation requires positive terminal evidence for potentially submitted prompts across the retained step journal. An empty inbox, an inactive session, a cancellation acknowledgement, or removal of a queued prompt alone cannot prove that a delayed submission will never arrive or that its execution ended. Cleanup joins local execution before reconciling; genuinely never-submitted initial work can still settle locally. Missing or contradictory native evidence leaves cancellation pending, potentially indefinitely. Stop still fences local publication immediately, but does not certify remote termination or undo external effects. This ordinary adapter path is shared by Weave, Evolve and Agentic export; Markdown import and conversational-search cleanup retain their separate contracts. Historical `settled` flags alone are not a certificate for future replacement work.

Cancellation terminal proof is separate from publishable output. It can settle an owned failed or interrupted native turn without any publishable reply. Legacy guarded cleanup also reconciles its applicable occurrence receipts. If the first fenced observation already proves terminal work with an empty inbox and inactive session, cleanup settles without an extra interrupt or inbox cancellation.

Eligible ordinary cleanup makes its first native attempt immediately when its joined lane is polled. Unresolved results or failures defer subsequent attempts by **2, 4, 8, 16, 32, then 60 seconds**, remaining at 60 seconds. Each delay starts after the preceding attempt finishes; timer ticks during the delay issue no native cleanup call, and overlapping ticks still share the same flight. A backwards daemon-clock jump rebases the wait instead of extending it indefinitely. This cadence is process-local and scoped to the run generation, not durable settlement evidence: settlement, removal from eligible cleanup, restore fencing, durable local stop or worker pause clears it; a generation change or daemon restart permits an immediate attempt only if cleanup is still eligible, then rebuilds the cadence. Retirement still leaves existing lawful native cleanup best effort under this policy; it is not remote settlement. This cadence adds no schema or API/UI timing field, and does not change import/Search's separate retry policies. Explicit local stop below ends retries in all three paths. See [logging](#logging) for sanitized retry diagnostics.

### Durable local tracking stop

The owned daemon installs the user-only [background-work reads and local-stop
controller](daemon-api.md#background-work-reads) before readiness, with or
without agent configuration. No new environment variable, native service
discovery or operator-service change is required. This is a backend capability;
the approved Settings entry and recovery screen are not implemented yet.

An acknowledged **Stop local tracking** permanently ends local execution,
late publication and every future cleanup retry for the selected identity,
including ordinary cancellation, purged Search cleanup and import/waiter work,
across restart. It is distinct from ordinary Stop (which leaves cleanup
pending) and interpretation retirement (whose lawful cleanup continues).
The runtime gates new entry before awaiting actual entered execution/cleanup
promises, including direct ticks, Search ACK tails and import-driver work.
Only after joining does it revalidate the exact generation/reservation and
commit the append-only [receipt/fence](database-schema.md#local_work_stops).
It starts no native interrupt. A held call can delay confirmation; a client
timeout is not proof the command failed or that remote work ended.

Native cancellation/step/cleanup facts, accepted payloads and saved output stay
retained. Only the selected work's local blocker/reservation is released;
sibling owners are not stopped and existing queued work may proceed normally.
No replacement interpretation/import/export is admitted by the command. A
Search turn's slot closes; export deletion can become eligible but remains
separate and explicit. Remote work or already-started tools can continue and
overlap later work; sent context and external effects cannot be undone.

After a lost acknowledgment, recover the original target/key receipt through
reads. A null lookup does not rule out a delayed POST committing later; never
automatically resend or replace the request identity. The recorded decision
continues to fence configured and configless startup, and logical-9 backups
preserve it. Older backups restore with no inferred local-stop decisions.

### Retained media and shared filesystem

**The daemon and OpenCode must share a filesystem.** OpenCode must be able to read the daemon-selected absolute original path. The Linux private file service uses directories owned by the daemon's UID with mode `0700` and files with mode `0600`; deploy OpenCode under that UID with access to those same absolute paths. Thoughtloom does not configure cross-user permissions or remote file sharing.

The normal [`RunWorker`](../src/agent/worker.ts) accepts `mediaPath(sourceId)`, supplied by its trusted caller. [`MediaFiles.originalPath`](../src/storage/media-files.ts) verifies the retained original and returns its stable absolute path. The daemon selects the source ID from an eligible scoped Thought, never from a model-supplied path. Initial Weaver and Classic Evolve context and eligible `thoughtloom_read_thought` native results can include a private path. OpenCode's permitted operator tools open the file. Paths are never fields in public Thought descriptors or public API results.

Interpretations use the existing knowledge operations and become searchable AI children; the normal Full reply records the outcome. Title-clear work on a media root is title-only and does not reopen or summarize the file again. Scoped reads record context before asynchronous path resolution, and ordinary claim/context checks fence later continuation or publication after Stop or rejection, including rejection followed by restoration. Rejection retains the original file. Already-sent paths or context cannot be withdrawn from trusted native tools.

Search, Agentic Export and import segmentation receive no original path or operator tools. Search/Export media reads return only descriptor/clarification metadata; segmentation has no library-read capability. Save ideas only is not given original paths through Thoughtloom. Where Weaver or Evolve can use operator tools, their filesystem access is not a per-file sandbox.

The daemon supplies this resolver to `ConfiguredRunWorker` from its actual private store. Upload validates and retains the original, then atomically admits the source and normal weave. Without a configured workflow transport, upload, receipts, inspection and download still work and weaving remains queued. Source retries reuse ordinary cancellation, eligibility and duplicate-interpretation checks. See the [API](daemon-api.md#retained-media-import-and-source-inspection) and [owned HTTP checks](testing.md#media-import-http-workflow-checks). These checks establish file/path delivery and application behavior, not actual operator-service filesystem access or model understanding.

The private layout contains `store.json`, `objects`, `staging` and private `prepared` scratch. The SQL `media_store.store_id` and marker must match; filenames never choose an object path. Startup opens the store only under the actual database lease. A new empty library receives a matching identity/marker; once sources are retained, a missing directory/marker or any identity mismatch fails startup rather than adopting unrelated files. Unsafe permissions are refused. Do not repair such failures by deleting the marker, replacing the SQL identity or pointing an existing library at an empty directory. Keep the matching database and media directory together.

The daemon checks at most 64 entries for unreferenced orphan cleanup on startup and after admission. Entries must be older than the fixed 24-hour grace; active work and referenced originals are retained, including rejected/failed sources. Scratch and unexpected multi-link files remain conservatively retained. This is bounded opportunistic cleanup, not immediate deletion or a secure-erasure guarantee. Lowering the byte limit can make larger retained originals unavailable to current verified reads; it does not remove them. File/path/validator failures leave existing source records intact. Reconcile an uncertain upload by its existing request key and an uncertain run by its existing run ID, not a fresh duplicate upload/retry.

### Paired media backup and restore

**Current stopped-file procedure, not portable/inert disaster recovery.** The [backup contract](backup-restore.md) includes online capture/Git scheduling, manual backup and a [standalone offline restore command](backup-restore.md#standalone-offline-installation). Positive backup intervals start after readiness; failures do not stop ordinary daemon use, and shutdown joins entered backup work before storage/execution ownership is released. A null interval starts no automatic backup work. Run/import/composer/cleanup authority honors recorded fences. Private staging/recovery retains its marker and must not be started by clearing it. The whole restore service installs only into an empty/new target, holds its actual execution lease on one fixed DB inode, creates a durable marker before restored-data writes, and removes/syncs that marker last after validation. It requires no daemon credentials or native configuration and never starts/stops the daemon or operator service. Interrupted targets remain gated; publication-uncertain errors require inspection, not overwrite/retry or manual marker removal. Git authentication remains host-managed and outside the payload. Implementation alone is not the complete restored-startup/fresh-work walkthrough.

Ordinary backup startup/scheduled and zero-argument manual attempts [survive repeated device-number changes across restarts](backup-restore.md#persistent-ownership-across-restarts) without a recovery command, device rewrites or additional archive scans. New ownership records are device-free v2; valid existing v1 records are normalized read-only, and only a necessary normal state transition writes v2 checkout state. Existing v1 workspace markers and mixed versions remain usable. This assumes the original trusted local-filesystem objects retain their inodes: inode/path replacement, invalid bindings/configuration and unsafe data remain refused, while valid pending operations resume normally. Fresh operation-local device-plus-inode guards and the shared backup lock remain strict. This is not support for inode renumbering or authentication of copied data/ownership records. The former recovery flag is rejected before source work. Do not delete/rewrite ownership records or reset Git to make scheduling resume; live configuration/deployment changes still require operator approval.

1. Record the canonical SQLite path, effective media directory (explicit setting or the SQLite filename plus `.media`), release and private configuration. Keep credentials outside public backup metadata.
2. Stop the web client and daemon normally; confirm successful shutdown and no process still writing either data location. The daemon joins handlers/workers and closes file/validator work before releasing the database lease. Do not replace files under a running daemon or stop/reconfigure the operator-managed OpenCode service implicitly.
3. Copy the stopped SQLite database and its knowledge-DB companions (if present) **together with the entire matching media directory**, including `store.json` and all subdirectories, as one backup set. Exclude the separate `<db>.execution-owner.sqlite` lease and its companions; never transplant a held lease. Preserve the service UID, private directory/file modes and exact bytes; protect backups like the originals. A database-only backup cannot recover retained media. Do not omit originals because their sources are rejected or failed. These binary copies are not the planned Git payload.
4. Rehearse restoration into a new, empty, owned location without overwriting the current library. Restore the matching pair and release, set `THOUGHTLOOM_DB_PATH` and, when needed, `THOUGHTLOOM_MEDIA_DIR`, and preserve `0700` directories/`0600` files. Leave agent configuration absent during this first inspection. Prepared prompts and native sessions may already reference the original shared absolute paths; moving files does not rewrite those immutable inputs. Agentless startup can still process eligible pending local Markdown imports, so this is not an inert historical clone.
5. Start the owned inspection daemon, check readiness and marker/SQL identity acceptance, then use a known receipt and user inspection/download to compare a representative retained original with the backup. The [owned-file walkthrough](testing.md#manual-media-import-walkthrough) demonstrates those checks. A relocated, agentless download check proves neither safe native continuation nor inert configured startup. Adding agent configuration to a raw copy can reactivate old jobs; a file copy does not apply the portable recovery fences or standalone installation protocol.
6. If identity/ownership checks fail, stop and correct the selected pair, directory and permissions while preserving both the backup and failed state. Do not clear rows, mint a replacement marker or discard unresolved run history to force startup. Restoring an older backup loses later writes; preserve them before deciding on production replacement.

See [production upgrades/recovery](production-deployment.md#5-back-up-upgrade-and-recover). The owned tests cover orderly restart, paired copies and mismatch refusal, not arbitrary crashes, power loss or every filesystem/backup utility.

## Logging

`THOUGHTLOOM_LOG_LEVEL` sets the diagnostic threshold:

| Level | Includes |
| --- | --- |
| `error` | Unexpected or terminal failures. |
| `warning` | Errors and recoverable warnings, such as service unavailability. |
| `info` | Warnings/errors plus captures and meaningful work/lifecycle changes. This is the default. |
| `verbose` | All of the above plus routine polling, reads and boundary diagnostics. |

Successful idle polling does not produce Info messages. Invalid configured levels fail startup with a sanitized configuration error. Thought contents, credentials and raw sensitive exceptions are not diagnostic payloads, even at Verbose.

The normal worker's local-processing failure is an Error diagnostic visible at the default level. It includes the run ID, claim generation, a fixed operation stage and a safe category (`protocol-validation`, `binding`, `run-conflict` or `unexpected`). These identify where processing failed and the recognized error type, not the underlying cause; exception messages, stacks, payloads and model output are not logged. Native service unavailability and cancellation retain their separate diagnostics and behavior. The cause of the previously reported first-question Evolve failure remains unknown; its non-recurrence does not establish a fix.

Ordinary cleanup logs `cancellation remains pending` at Warning after its first unresolved attempt in a worker/run generation, or when its retry category changes. It includes `runId`, `generation`, `retryAfterMs` and one fixed category: `native-pending`, `binding-conflict`, `authority-fenced`, `native-unavailable` or `local-failure`. Repeated same-category attempts log `cancellation retry deferred` at Verbose; skipped backoff ticks do not emit a cancellation retry event. Committed native settlement remains an Info event.

The adapter's Verbose cancellation observations include a fixed reason: `terminal-history`, `auxiliary-queued`, `owned-input-queued`, `native-active`, `admission-evidence-missing` or `terminal-evidence-incomplete`. Unresolved calls include the operation and a category of `binding-conflict`, `authority-fenced`, `session-missing` or `native-unresolved`. These classifications describe observed gates or recognized error types, not a proven root cause. They are transient diagnostics, not persisted run reasons, remote-settlement proof or new API/UI fields. Prompt text, model output, raw errors and credentials are never included.

Background-work summary/page/detail read attempt/outcome diagnostics are
Verbose. The local-stop storage boundary logs Info
`[background work] local stop attempt` with `targetType` and `targetId`, then
`[background work] local stop recorded` after commit with those identities,
`replayed` and `remoteState:"unknown"`. A failure inside its commit boundary
logs Warning `local stop refused` with the same prefix and target fields;
preflight or lane-join refusals need not emit that storage outcome. HTTP
attempt/outcome events still report the sanitized route, method and status.
These events include neither request key/expected JSON nor owner content,
private paths, native bindings or raw errors. The durable receipt is the
decision record; a diagnostic attempt alone is not confirmation.

The run storage diagnostic `interruption committed` is an Info event for a committed interruption at the run repository boundary, an agent-service Stop, or an eager media-source rejection. It includes the run ID, categorical reason, previous and new status and generation, and the resulting cancellation state. `stopped` identifies a Stop request; `context-invalidated` means required AI-visible context was no longer eligible; `quarantined` means native ownership or history could not be safely correlated; `interrupted-reply` identifies an interrupted reply passed to the ordinary repository finish operation, not a claim that the normal native worker produces such replies. Pending cancellation is a request for later settlement, not proof that native work has stopped. Local failure cleanup that ends in `failed` is not logged as a committed interruption.

These reasons are diagnostics, not persisted run reasons, and cannot explain interruptions that occurred before this logging was enabled. Events are emitted only when the instrumented boundary owns and successfully commits the transaction. An operation nested in an independently owned transaction is not logged by that inner boundary because its eventual commit or rollback is unknown. Restore, migrations, and separate search-specific invalidation paths are not covered by this event.

```sh
THOUGHTLOOM_LOG_LEVEL=verbose bun run daemon
# Or, with a generated test launcher:
THOUGHTLOOM_LOG_LEVEL=warning scripts/daemon.local.sh
```

Restart the daemon to change its configured level. Each daemon instance owns its logger and threshold; the setting does not alter the operator's OpenCode service logging. The successful startup readiness JSON below remains unconditional because it is a protocol notification used to discover the listening URL, not a filtered diagnostic. API helper results and exported Markdown are also unaffected.

## Startup and readiness

Startup validates configuration, resolves/creates the supported database file and acquires its execution-owner lease. Under that lease it checks for any `.restore-in-progress` entry in the canonical database's parent, without following or modifying it. A present entry or an inspection error fails startup before opening the knowledge database, WAL setup, migration or producers. It then opens the knowledge database and enables and verifies WAL before running the [schema migration](database-schema.md#migrations) and registering that lease's immutable owner record. Failure to enable WAL fails startup. Under that lease it constructs the validator, opens/checks the matching private media store, performs bounded orphan cleanup and installs the normal worker's path resolver, before wiring Hono and starting the listener/queues. The validator child is launched on validation, not merely by constructing startup services. Ownership and media-store checks apply even without agent configuration. Partial-startup failure closes entered resources before the knowledge database and lease. The marker guard does not implement offline restore or historical-work isolation.

### Database execution ownership

The file-backed daemon currently supports Linux local filesystems with the SQLite POSIX locking behavior used here: ext2/3/4, XFS, Btrfs, tmpfs, overlayfs, ZFS and F2FS. Database paths are canonicalized through `realpath`; relative paths and symlink spellings of one file share its owner. The database must be a service-owned regular file with one hard link, not writable by other users, in a service-owned directory not writable by other users. New files are created with mode `0600`. Hard-linked files, individual-file bind mounts, network/unknown filesystem types, non-Linux runtime paths, SQLite URIs and `:memory:` daemon paths are rejected. Isolated `bun:sqlite` in-memory repositories/workers remain supported test boundaries; they are not a deployed runtime ownership bypass.

[`ExecutionOwnerLease`](../src/storage/execution-owner.ts) holds a private `<canonical-db-path>.execution-owner.sqlite` connection in rollback-journal `DELETE` mode with `busy_timeout=0` and an open `BEGIN EXCLUSIVE` for the runtime lifetime. This is **not** a lifetime transaction on the knowledge database: ordinary commands and separate knowledge-DB connections can still write. Same-process acquisition is reserved before a second sidecar handle opens; actual SQLite/VFS locks arbitrate other processes. The sidecar is service-owned mode `0600`, not a symlink or hard link. Keep it in place: do not unlink, rotate or replace a live lock file. Its presence alone does not mean an owner is alive, and no PID/heartbeat/timeout steals ownership. A hung owner stays exclusive; process death releases its OS locks.

**First rollout requires manually stopping/draining every pre-lease daemon before starting this version.** Old versions do not honor the new lock. No service is stopped or upgraded automatically. Do not replace/rename the database or sidecar beneath a running daemon. The capability checks their recorded device/inode identities and held transaction; detected changes poison native execution rather than silently reacquiring ownership. Native calls check this lifetime fence around asynchronous boundaries, including existing cancellation calls; their run/import authority and permissions remain separate and unchanged.

A contender receives only the fixed safe startup diagnostic `Daemon startup failed: execution owner already held`. Other unexpected ownership/path failures remain sanitized `Daemon startup failed`; diagnostics omit paths, credentials and raw causes. No new environment variable or external locking program/package is needed.

The held lease now mints its own opaque ID and records it in [`execution_owners`](database-schema.md#execution_owners), bound to canonical database path/device/inode and protocol `sqlite-sidecar-v1`. New deployed search bindings persist that ID as immutable `execution_owner_id` before the first session-create RPC; new search submission authorization records the current registered lease ID in `run_steps.submit_owner` before dispatch. The lease capability and exact database/registry checks supply authority, never a caller DTO/string. Ordinary/import binding contracts remain unchanged/null. Isolated workers without a deployed lease remain honestly unqualified.

On upgrade, owner migration adds the nullable binding FK without another run/knowledge rebuild. It never backfills old bindings, rewrites existing submission-owner strings or registers historical owners. Each registered runtime lease has a fresh ID; immutable registry records survive shutdown/startup failure. Historical qualification requires matching database identity and protocol, not merely a row in a copied database. A newly acquired lease, registry membership or a drained/aborted SDK call does not prove that an earlier remote request cannot arrive. Search cleanup joins the current execution lane and qualifies all setup/submission owners, then requires positive matching terminal evidence for every authorized prompt. Legacy/copied/unqualified ownership remains pending. The separate explicit retention controller permits local content purge, not inferred native absence or erasure.

The [cleanup journal](database-schema.md#cleanup-journal-and-internal-snapshot) preserves older control rows with nullable submission ownership and immutable all-step manifests. The [retained cancellation path](database-schema.md#retained-search-cancellation) snapshots terminal/pending/closed-slot search runs in the existing lane, after execution joins. It uses only sealed IDs/hashes and strict native binding/history/inbox verification, not retained prompt text or late reply publication. Missing prompts/credentials or endpoint outages remain pending; foreign ownership becomes conflict without foreign interrupts. A valid late ACK can update an existing sealed row before the active-claim fence discards it, but cannot resurrect execution.

Trusted internal code can obtain `ConfiguredRunWorker.searchRetention()` or `RunWorker.searchRetention()` only from an actual held/registered lease, then explicitly pass it to `SqliteStore.searchSessions(sources,controller)` on the same SQLite handle. The daemon does this before readiness, using its actual configured worker or the same local lane owner with an explicitly absent native port. [Controller-backed Delete](database-schema.md#explicit-search-retention-and-purged-cleanup) uses one root immediate transaction to fence generations/slots/composers, tombstone/title-clear, seal or exactly reuse noncontent cleanup identity and purge owned content. Completed outcomes stay completed; no SDK call or await occurs in that transaction. After commit it retires existing lanes without discarding their promises, clears clock metadata and coalesces a configured supervisor wake when present. The local result does not wait for native cleanup. Rollback performs no retirement or wake. Nested-transaction controller deletion is rejected rather than treating a savepoint as commit. The default no-controller refusal remains unchanged.

Purged pending rows are cancellation-only: a missing run is never rebuilt or submitted. The same native verifier and qualified predecessor checks apply, including after restart; empty history, timeout or missing native session remains uncertain without resend. Settled metadata can outlive content. There is no provider/backup/SQLite free-page erasure promise. Configuration and native permissions are unchanged. Configless runtimes have no native producer or cleanup scanner, never resolve/discover a service or construct a client, and leave unresolved cleanup metadata pending/unknown for a future matching configured restart. Local retention authority comes from the real registered lease/lifetime, not fabricated native or all-never-authorized proof.

Core migration includes search indexes, shared responses, durable run steps, capability results and bindings. One daemon-owned technical timer drives independent bounded queues: at most four import file ticks and eight shared Weave/Evolve/export/search execution or cleanup ticks are in flight. These are service concurrency limits, not model-effort or batch-size quotas. The shared supervisor alternates preference between run rows and purged cleanup rows, with separate finite membership high-water marks and ordered cursors; free slots can advance while another native call waits. Retention wakes coalesce into this same lane/capacity, not a new timer or per-run SDK fanout. The import driver rechecks up to fifty waiters before and after each scan and settles proven local cancellation separately. Parsing and native calls run outside SQL transactions. Without agent configuration, import processing remains local and queued model/cleanup work has no native dispatcher.

Imports retain the existing run/step journal, exact private prepared input and write-once partition/evidence choice. A local choice leaves the step `prepared`, native state `unknown` and envelope absent, while finalization completes the run. Genuine terminal completion records native completion even for invalid output; terminal failure retains the last unknown/running native fact rather than fabricating successful completion. Restart resumes a saved partition without discovery, private-input re-exposure or another model call. Without agent configuration, a bound import can also resume structural processing when its retained initial input and queued/prepared/unknown journal prove that no submission intent was recorded. The binding remains historical metadata, not proof of dispatch; this path needs no native cleanup call. Submitted or ambiguous native histories without a saved choice are never reinterpreted as never submitted. Native cancellation pending after choice survives successful file completion and is settled independently; cancellation outages do not undo the source. Logs include safe identities, counts and outcomes, never source text, frontmatter, paths, private prepared inputs or provider exceptions.

Each import worker retains at most four genuine, frozen parser preparations, keyed to its claim generation, file, current prompt and exact input/source fingerprints. Entries contain manifest/fallback data, not an AST, source buffer or native history. Submitted jobs authorize and observe their persisted prompt before any parsing; pending/running/uncertain observations do not parse or refill evicted entries. Terminal selection reuses a matching preparation or parses once to restore it and checks the complete immutable saved job. Unchanged pre-dispatch retries use fixed-size verified-input metadata without reparsing, even after proof-cache eviction. Neither cache nor metadata replaces storage ownership, source-byte or native-history checks. Durable choice, settlement, observed Stop/claim loss and pause/shutdown release preparations; bounded metadata scans also clean up runs settled elsewhere. A stale claim remains only as lightweight live-run metadata to prevent this worker reclaiming a successor generation; no closed-run fenced-ID set is retained. These optimizations add no process isolation, forced garbage collection or model quota.

A successful startup emits a lifecycle event containing the bound URL, for example:

```json
{"phase":"outcome","operation":"start","success":true,"url":"http://127.0.0.1:3001/"}
```

For port `0`, use the URL from the readiness event rather than assuming a port number. HTTP requests must carry the appropriate server credential; see [authentication](daemon-api.md#authentication).

Back up the matching database **and media directory** before upgrading; follow the [paired procedure](#paired-media-backup-and-restore). Existing titles migrate into separate metadata automatically. Tests exercise migrations using isolated databases, never your configured database.

## Connect a manual client

In the client shell, set the daemon URL and the same role credential used at startup:

```sh
export THOUGHTLOOM_DAEMON_URL=http://127.0.0.1:3001
# THOUGHTLOOM_USER_TOKEN must match the running daemon.
bun run api --role user GET /thoughts
```

`THOUGHTLOOM_DAEMON_URL` is a setting for the helper script, not a daemon bind setting. Setting tokens in a child setup script does not export them back into its parent shell; use a securely configured client shell or launcher with matching values.

See [manual requests](daemon-api.md#manual-requests) for capture and title examples, or run the [isolated walkthrough](testing.md#isolated-walkthrough) without configuring a persistent daemon.

## Stop and restart

Use Ctrl+C or send SIGTERM. Shutdown seals new application-handler admission (late arrivals receive `503`), pauses workers/timers and stops the listener, then joins registered handlers and the actual run/import lanes before closing the knowledge database and finally its execution-owner sidecar. Configured service resolution is inside the existing coalesced per-run flight, not an untracked preflight; a final worker/shared-resolver and import-driver join follows the handler drain. Each run's registered promise includes its serialized search-cleanup tail, so direct cleanup ticks and held cleanup RPCs also join before lease release. Retention retirement never drops those held lanes; the supervisor also joins its coalesced notification flight. A local purge committed after pause leaves durable pending metadata without starting another RPC. Pause prevents further cleanup RPCs; unfinished remote work stays durable pending. A listener-stop error does not skip those joins: any surviving listener is sealed from database/application work. An unknown or still-pending local drain does not release ownership merely because a shutdown timeout passed. The lease's `release()` closes a resource; it does not fabricate a drain certificate.

After handlers and normal worker/import work have joined, shutdown closes the private media service and validator, joining their file/subprocess activity, **then** closes the knowledge database and releases the lease. Partial startup uses the same cleanup order. Errors do not skip later cleanup attempts. Originals, marker identity, queued jobs, failed outcomes and unsettled native work remain retained across an orderly restart.

The local driver yields between bounded work phases, cancels its timer before drain, and performs no further durable transition after pause. Local shutdown is not user Stop: it does not undo saved work or request native cancellation merely because the daemon is leaving. Restart reconciles existing identities and resumes eligible local imports. Repeated stop requests do not repeat closure; cleanup continues after individual errors and reports a sanitized failure/nonzero exit status when needed. Forced process death releases local OS locks, not remote admission uncertainty.

Restart after changing code, credentials, or startup configuration. There is no hot-reload process configured by `bun run daemon`.

For disposable data, stop the daemon before replacing or removing its database. Never reset data while the server is using it.

## Failure diagnostics

Known configuration errors name the field and expected format without echoing the supplied value. For example, accidentally assigning a database path to the port produces:

```json
{"operation":"start","phase":"outcome","success":false,"message":"THOUGHTLOOM_PORT must be an integer from 0 to 65535"}
```

Other common checks:

- Missing or short tokens: configure the named token with at least 32 characters after trimming surrounding whitespace.
- Equal tokens: assign separate user and AI credentials.
- Missing database path: set `THOUGHTLOOM_DB_PATH` to the intended location.
- `Daemon startup failed: execution owner already held`: another runtime owns this database, including through another relative/symlink spelling. Stop/drain the actual owner; do not delete its sidecar or infer death from elapsed time.
- Generic `Daemon startup failed`: check whether the port is occupied and the database directory is accessible. Unexpected exception text is intentionally not exposed.
- Media startup refusal: verify the effective media directory, service UID/private modes and matching database/`store.json` pair; do not delete or regenerate identity to bypass it. Ensure `/usr/bin/prlimit` and the frozen validator dependencies are available for uploads.
- Media `503 original-unavailable`: verify the retained original, permissions and configured byte limit; source metadata remains available. Media `422 unsupported-source-content` reports refused validation, including malformed formats or child resource/failure conditions, not a model result. Inspect sanitized diagnostics rather than logging file contents or paths.
- Client `401`: the token is absent or does not match the running daemon; generating another token in a different shell does not update the daemon.

Lifecycle and request boundaries emit attempt/outcome events. Do not add full configuration dumps or request bodies to logs to diagnose failures; they can contain credentials or thought content.

## Browser boundary

The browser client communicates through the Next.js server, never directly with the daemon. Both bearer credentials remain server-side. They represent service roles, not a multiuser account system. The API does not enable permissive browser CORS access.

Implementation: [`config.ts`](../src/daemon/config.ts), [`runtime.ts`](../src/daemon/runtime.ts), and [`main.ts`](../src/daemon/main.ts).
