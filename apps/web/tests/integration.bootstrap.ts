import { spawn } from "node:child_process";
import { copyFile, lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// This outer process imports only built-ins; all application imports happen in the owned copy.
const root = fileURLToPath(new URL("../../..", import.meta.url));
const sources = {
  src: ["logging.ts"],
  "src/domain": ["evolve-sessions.ts", "local-work-stop.ts", "background-work.ts", "daily-review.ts", "connection-screening.ts", "agent-instructions.ts", "reinterpretation.ts", "agent.ts", "agentic-export.ts", "export-history.ts", "agentic-search.ts", "agentic-search-workspace.ts", "search-session-guards.ts", "search-time.ts", "search-capability.ts", "search-capability-result.ts", "search-run-context.ts", "investigative-retrieval.ts", "search-publication.ts", "capability.ts", "connection.ts", "creation.ts", "markdown-import.ts", "markdown-import-contract.ts", "markdown-import-parser.ts", "media-import.ts", "rejection.ts", "response.ts", "run-context.ts", "run-protocol.ts", "run-operations.ts", "search.ts", "run.ts", "thought.ts", "simple-export.ts", "shared-response.ts", "weave-scheduling.ts", "validation.ts", "title.ts"],
  "src/backup": ["evolve-records.ts", "config.ts", "scheduler.ts", "run.ts", "workspace.ts", "capture.ts", "capture-files.ts", "capture-process.ts", "capture-source.ts", "capture-worker.ts", "records.ts", "snapshot.ts", "decode.ts", "format.ts", "schema.ts", "git.ts", "git-common.ts", "git-lock.ts", "git-process.ts", "git-payload.ts", "git-checkout.ts"],
  "src/daemon": ["evolve-session-routes.ts", "background-work-routes.ts", "reinterpretation-routes.ts", "runtime.ts", "app.ts", "markdown-import-routes.ts", "import-body.ts", "media-routes.ts", "search-session-routes.ts", "search-http.ts", "search-clock-receipts.ts", "search-workspace-routes.ts", "search-turn-routes.ts", "config.ts", "config-error.ts", "agent-config.ts"],
  "src/agent": ["evolve-prompts.ts", "configured-worker.ts", "daily-review-driver.ts", "system-one-screening.ts", "import-driver.ts", "import-worker.ts", "binding.ts", "history.ts", "errors.ts", "opencode-client.ts", "opencode-adapter.ts", "supervisor.ts", "service.ts", "worker-prompts.ts", "search-cancellation.ts", "search-cleanup-contract.ts", "search-cleanup-history.ts", "worker.ts"],
  "src/storage": ["background-work.ts", "agent-instructions.ts", "reinterpretation.ts", "execution-owner.ts", "execution-owner-path.ts", "execution-owner-schema.ts", "agent.ts", "agent-binding.ts", "weave-admission.ts", "title.ts", "sqlite.ts", "knowledge-write.ts", "shared-response.ts", "search.ts", "investigative-retrieval.ts", "search-migration.ts", "search-schema.ts", "search-sessions.ts", "search-history.ts", "search-purge.ts", "search-composer.ts", "search-context-token.ts", "search-eligibility.ts", "search-invalidation.ts", "search-turns.ts", "search-workspace.ts", "search-workspace-content.ts", "search-workspace-cursor.ts", "search-session-activity.ts", "search-publication.ts", "search-publication-guard.ts", "search-capability.ts", "search-capability-context.ts", "search-capability-result.ts", "search-initial-context.ts", "search-library-read.ts", "search-prompt-clock.ts", "search-cleanup-migration.ts", "search-cleanup-schema.ts", "search-cleanup.ts", "search-cleanup-evidence.ts", "search-cleanup-manifest.ts", "search-cleanup-snapshot.ts", "search-retention.ts", "search-run-authority.ts", "run.ts", "run-worker.ts", "run-schema.ts", "run-record.ts", "run-receipt-schema.ts", "run-protocol.ts", "run-operations.ts", "run-aggregate.ts", "rejection.ts", "rejection-state.ts", "capability.ts", "agentic-export.ts", "agentic-export-schema.ts", "export-lifecycle-sql.ts", "import-authority.ts", "import-inspection.ts", "import-migration.ts", "import-schema.ts", "markdown-import.ts", "transaction.ts",
    "evolve-sessions.ts", "evolve-schema.ts", "evolve-context.ts", "evolve-records.ts", "evolve-save.ts", "evolve-execution.ts", "local-work-stop.ts", "local-work-stop-schema.ts", "local-work-stop-fence.ts",
    "daily-review.ts", "daily-review-schema.ts", "daily-review-authority.ts", "title-scheduling.ts", "run-screening.ts", "run-screening-schema.ts", "run-fences.ts", "restore-fences-schema.ts", "restore-fences.ts", "run-cancellation.ts", "weave-work.ts", "search-projections.ts", "media-source.ts", "media-migration.ts", "media-schema.ts", "media-import.ts", "media-admission.ts", "media-files.ts", "media-file-paths.ts", "media-validator.ts", "media-validator-worker.ts", "media-validation.ts", "media-pdf-validation.ts"],
  "apps/web/src": ["proxy.ts"],
  "apps/web/src/app/exports": ["page.tsx", "new/page.tsx", "[runId]/page.tsx"],
  "apps/web/src/app/api/export/agentic/[id]/metadata": ["route.ts"],
  "apps/web/src/features/export": ["controller.ts", "download.ts", "location.ts"],
  "apps/web/src/features/settings": ["types.ts", "request.ts", "controller.ts"],
  "apps/web/src/features/background-work": ["types.ts", "request.ts", "controller.ts", "server.ts"],
  "apps/web/src/app/api/background-work": ["route.ts", "summary/route.ts", "[type]/[id]/route.ts", "[type]/[id]/local-stop/route.ts", "[type]/[id]/local-stop/by-key/[key]/route.ts"],
  "apps/web/src/app/settings": ["page.tsx"],
  "apps/web/src/app/settings/background-work": ["page.tsx"],
  "apps/web/src/app/api/settings/agent-instructions": ["route.ts"],
  "apps/web/src/features/agentic-search": ["types.ts", "request.ts", "location.ts", "controller.ts"],
  "apps/web/src/features/media": ["types.ts", "request.ts", "controller.ts", "source-controller.ts"],
  "apps/web/src/features/browse": ["query.ts", "results.ts", "request.ts", "controller.ts", "map-controller.ts", "map-layout.ts"],
  "apps/web/src/app/browse": ["page.tsx", "[id]/page.tsx"],
  "apps/web/src/app/api/browse/thoughts": ["route.ts", "[id]/neighborhood/route.ts"],
  "apps/web/src/features/idea": ["reinterpretation.ts", "reinterpretation-controller.ts", "reinterpretation-request.ts"],
  "apps/web/src/components": ["evolve-context.tsx", "evolve-selective.tsx", "evolve-selective-state.ts", "evolve-selective-client.ts", "evolve-selective.module.css", "background-work-entry.tsx", "background-work-view.tsx", "background-work.module.css", "thought-markdown.tsx", "thought-markdown.module.css", "exports-view.tsx", "exports-detail.tsx", "exports.module.css", "settings-view.tsx", "settings.module.css", "browse-view.tsx", "browse-provider.tsx", "browse.module.css", "browse-map-view.tsx", "browse-map-surface.tsx", "browse-map.module.css", "reinterpretation-status.tsx", "media-source-details.tsx", "media-source-status.tsx", "root-splash.tsx", "root-splash-scene.tsx", "root-splash-shell.tsx", "root-splash.module.css", "primary-navigation.tsx", "contextual-back.tsx", "content-glyph.tsx", "content-glyph.module.css", "capture-form.tsx", "capture-provider.tsx", "capture.module.css", "import-view.tsx", "import-provider.tsx", "import-inspection.tsx", "import.module.css", "media-import-provider.tsx", "media-import-view.tsx", "media-import.module.css", "explore-view.tsx", "explore-provider.tsx", "explore.module.css", "idea-view.tsx", "idea-navigation-provider.tsx", "idea.module.css", "connection-editor.tsx", "connection-thought-picker.tsx", "connection-editor.module.css", "evolve-view.tsx", "evolve-provider.tsx", "evolve.module.css", "export-view.tsx", "export-provider.tsx", "export.module.css", "export-markdown.ts", "agentic-search-provider.tsx", "agentic-search-view.tsx", "agentic-search-sessions.tsx", "agentic-search-content.tsx", "agentic-search.module.css"],
  "apps/web/src/app/import/media": ["page.tsx"],
  "apps/web/src/app/api/imports/media": ["route.ts", "by-key/[key]/route.ts"],
  "apps/web/src/app/api/imports/media-sources": ["[id]/route.ts", "[id]/raw/route.ts", "[id]/retry/route.ts"],
  "apps/web/src/app/api/imports/media-runs": ["[id]/route.ts", "[id]/stop/route.ts"],
  "apps/web/src/app/api/ideas/[id]/reinterpret": ["route.ts", "by-key/[key]/route.ts", "retire/[runId]/route.ts"],
  "apps/web/src/app/explore/ask": ["page.tsx", "saved/page.tsx", "[id]/page.tsx", "[id]/history/page.tsx"],
  "apps/web/src/app/api/search-sessions": ["route.ts", "[id]/route.ts", "[id]/composer-contexts/route.ts", "[id]/composer-contexts/[composerId]/route.ts", "[id]/messages/route.ts", "[id]/discoveries/route.ts", "[id]/discoveries/[entryId]/route.ts", "[id]/composer-contexts/[composerId]/thoughts/[thoughtId]/route.ts", "[id]/turns/route.ts", "[id]/turns/by-key/[requestKey]/route.ts"],
  "apps/web/src/app/api/search-runs": ["[id]/route.ts", "[id]/stop/route.ts"],
  "apps/web/src/app/api/evolve-sessions": ["[[...path]]/route.ts"],
  "apps/web/src/app": ["globals.css", "layout.tsx", "page.tsx", "capture/page.tsx", "import/page.tsx", "explore/page.tsx", "ideas/[id]/page.tsx", "evolve/page.tsx", "export/page.tsx", "api/capture/route.ts", "api/search/route.ts", "api/ideas/[id]/route.ts", "api/evolve/thoughts/[id]/route.ts", "api/evolve/thoughts/[id]/responses/[responseId]/route.ts", "api/evolve/runs/[id]/route.ts", "api/export/simple/route.ts", "api/export/agentic/route.ts", "api/export/agentic/[id]/route.ts", "api/export/runs/[id]/route.ts", "api/export/thoughts/[id]/route.ts", "api/imports/markdown/route.ts", "api/imports/markdown/[id]/route.ts", "api/imports/markdown/[id]/files/route.ts", "api/imports/markdown/[id]/files/[fileId]/route.ts", "api/imports/markdown/[id]/seal/route.ts", "api/imports/namespaces/route.ts", "api/imports/runs/[id]/route.ts", "api/imports/runs/[id]/stop/route.ts", "api/imports/sources/route.ts", "api/imports/sources/[id]/route.ts", "api/imports/sources/[id]/parts/route.ts", "api/imports/sources/[id]/raw/route.ts"],
  "apps/web/src/features": ["capture/submission.ts", "import/types.ts", "import/request.ts", "explore/query.ts", "explore/results.ts", "explore/request.ts", "idea/location.ts", "idea/types.ts", "idea/validation.ts", "idea/request.ts", "idea/media.ts", "evolve/location.ts", "evolve/types.ts", "evolve/validation.ts", "evolve/request.ts", "export/types.ts", "export/request.ts", "export/sources.ts"],
  "apps/web/src/server": ["agent-instructions.ts", "browse.ts", "capture.ts", "client.ts", "config.ts", "daemon.ts", "request-guard.ts", "search.ts", "idea.ts", "reinterpretation.ts", "reinterpretation-route.ts", "evolve.ts", "evolve-sessions.ts", "export.ts", "import.ts", "media-import-route.ts", "search-sessions.ts", "search-session-handler.ts", "search-clock.ts", "search-workspace.ts", "search-workspace-handler.ts"],
} satisfies Record<string, readonly string[]>;
// Export tool runtime and backup dependencies are also required in the owned copy.
sources["src/domain"].push("export-tools.ts");
sources["src/backup"].push("export-tool-records.ts");
sources["src/daemon"].push("export-tool-routes.ts");
sources["src/agent"].push("export-tool-history.ts");
sources["src/storage"].push("export-tools.ts", "export-tools-schema.ts");
sources["src/domain"].push("native-workflow-tools.ts");
sources["src/backup"].push("native-workflow-tool-records.ts");
sources["src/storage"].push("native-workflow-tools.ts", "native-workflow-tools-schema.ts", "search-tool-actions.ts", "weave-evolve-tool-actions.ts");
sources["src/storage"].push("native-session-ownership.ts", "native-session-actions.ts", "native-session-actions-schema.ts");
sources["src/backup"].push("native-session-action-records.ts");
sources["apps/web/src/app"].push("favicon.ico", "icon.svg", "apple-icon.png");
const files = ["package.json", "bun.lock", "tsconfig.json", "apps/web/package.json", "apps/web/tsconfig.json", "apps/web/next.config.ts", "apps/web/public/fonts/SourceSans3-VariableFont_wght.ttf", "apps/web/public/fonts/OFL.txt", "apps/web/public/backgrounds/explore-clearing.png", "apps/web/public/backgrounds/capture-canopy.png", "apps/web/public/backgrounds/browse-cat.png", "apps/web/public/backgrounds/settings-notebook.png", "apps/web/public/backgrounds/splash-landscape.webp", "apps/web/public/backgrounds/splash-complete.webp", "apps/web/public/glyphs/lantern.svg", "apps/web/public/glyphs/sprout.svg", "apps/web/public/glyphs/captured-original.svg", "apps/web/public/glyphs/user-contribution.svg", "apps/web/public/glyphs/ai-interpretation.svg", "apps/web/public/glyphs/developing-idea.svg", "apps/web/public/glyphs/imported-original.svg", "apps/web/public/glyphs/full-reply.svg", "apps/web/public/glyphs/evolution.svg", "apps/web/public/glyphs/connection.png", "apps/web/public/glyphs/used-as-source.png", "vendor/sqlite/spellfix.c", "scripts/build-spellfix.sh", "integration/inner.ts", "tests/fixtures/media-rasters.ts", ...Object.entries(sources).flatMap(([dir, names]) => names.map(name => `${dir}/${name}`))];

async function execute(cwd: string, args: string[], env: NodeJS.ProcessEnv, label: string, limit = 120_000): Promise<void> {
  const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "inherit", "inherit"], detached: true });
  const closed = new Promise<number | null>((resolveClose, reject) => { child.once("error", reject); child.once("close", resolveClose); });
  const signalGroup = (signal: NodeJS.Signals) => { if (child.pid !== undefined) { try { process.kill(-child.pid, signal); } catch { /* Already exited. */ } } };
  const timer = setTimeout(() => signalGroup("SIGTERM"), limit);
  const force = setTimeout(() => signalGroup("SIGKILL"), limit + 3000);
  try { const code = await closed; if (code !== 0) throw new Error(`${label} failed or timed out`); }
  finally { clearTimeout(timer); clearTimeout(force); }
}

const temp = await mkdtemp("/tmp/opencode/thoughtloom-integration-");
try {
  const workspace = resolve(temp, "workspace");
  for (const file of files) {
    const source = resolve(root, file);
    if (!(await lstat(source)).isFile()) throw new Error(`Integration input must be a regular file: ${file}`);
    const target = resolve(workspace, file);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(source, target);
  }
  const home = resolve(temp, "home"), tmp = resolve(temp, "tmp");
  await mkdir(home); await mkdir(tmp);
  const env: NodeJS.ProcessEnv = { NODE_ENV: "test", PATH: process.env.PATH, HOME: home, TMPDIR: tmp, NEXT_TELEMETRY_DISABLED: "1" };
  await execute(workspace, ["--no-env-file", "install", "--frozen-lockfile", "--ignore-scripts", "--prefer-offline", "--cache-dir", resolve(homedir(), ".bun/install/cache"), "--backend=copyfile"], env, "Owned install");
  await execute(workspace, ["--no-env-file", "run", "build:spellfix"], env, "Owned spellfix build");
  await execute(workspace, ["--no-env-file", "integration/inner.ts"], env, "Owned integration", 300_000);
} finally { await rm(temp, { recursive: true, force: true }); }
