import { createLogger, type Logger } from "../logging";
import type { Database } from "bun:sqlite";
import type { Thought } from "../domain/thought";
import { createConnection, type Connection } from "../domain/connection";
import type { ResponseRecord } from "../domain/response";
import { SqliteSharedResponses } from "./shared-response";
import { migrateRunSchema } from "./run-schema";
import { nonEmpty } from "../domain/validation";
import type { WeaveSources } from "./weave-admission";
import { migrateImportFoundation } from "./import-migration";
import { migrateSearchFoundation, migrateSearchNativeDiscovery } from "./search-migration";
import { migrateExecutionOwners } from "./execution-owner-schema";
import { installSearchCleanupGuards, migrateSearchCleanup } from "./search-cleanup-migration";
import { immediate } from "./transaction";
import { randomUUID } from "node:crypto";
import { SearchSessionService, type SearchSessionSources, type SearchSessions } from "../domain/agentic-search";
import { SqliteSearchSessions } from "./search-sessions";
import type { SearchPublication } from "../domain/search-publication";
import { SqliteSearchPublication } from "./search-publication";
import type { SearchInvestigation } from "../domain/investigative-retrieval";
import { SqliteSearchInvestigation } from "./investigative-retrieval";
import { SqliteSearchRepository } from "./search";
import type { SqliteSearchRetention } from "./search-retention";
import { SqliteKnowledgeWriter } from "./knowledge-write";
import { migrateMediaFoundation } from "./media-migration";
import { migrateRestoreFences } from "./restore-fences-schema";
import { initializeMediaStore, mediaStoreId, saveMediaSource, storedThought, type MediaSourceWrite } from "./media-source";
import { rebuildResponseSearch } from "./search-projections";
import { migrateAgentInstructions } from "./agent-instructions";
import { migrateExportLifecycle } from "./agentic-export-schema";
import { migrateExportTools } from "./export-tools-schema";
import { migrateNativeWorkflowTools } from "./native-workflow-tools-schema";
import { migrateRunScreening } from "./run-screening-schema";
import { migrateDailyReview } from "./daily-review-schema";
import { migrateLocalWorkStops } from "./local-work-stop-schema";
import { migrateEvolveSessions } from "./evolve-schema";
import { migrateNativeSessionOwnership } from "./native-session-ownership";
import { migrateNativeSessionActions } from "./native-session-actions-schema";

function boundary<T>(logger: Logger, operation: string, action: () => T): T {
  logger.verbose(`[storage] ${operation} attempt`);
  try {
    const result = action();
    logger.verbose(`[storage] ${operation} succeeded`);
    return result;
  } catch (error) {
    logger.verbose(`[storage] ${operation} failed`);
    throw error;
  }
}

/** Bootstrap an existing connection. Safe to call on each opening. */
export function migrate(db: Database, logger: Logger = createLogger()): void {
  boundary(logger, "migrate", () => {
    db.exec("PRAGMA foreign_keys = ON; PRAGMA recursive_triggers = ON;");
    const foreignKeys = db.query("PRAGMA foreign_keys").get() as { foreign_keys: number };
    if (foreignKeys.foreign_keys !== 1) throw new Error("SQLite foreign keys could not be enabled");
    immediate(db, () => {
      db.exec(`
      CREATE TABLE IF NOT EXISTS thoughts (
        id TEXT PRIMARY KEY NOT NULL,
        text TEXT NOT NULL,
        author TEXT NOT NULL CHECK (author IN ('user', 'ai')),
        kind TEXT NOT NULL CHECK (kind IN ('captured-original', 'user-contribution', 'ai-interpretation', 'developing-idea')),
        created_at TEXT NOT NULL,
        origin TEXT NOT NULL,
        parent_id TEXT REFERENCES thoughts(id),
        CHECK (parent_id IS NULL OR parent_id != id)
      );
      CREATE TRIGGER IF NOT EXISTS thoughts_immutable_update BEFORE UPDATE ON thoughts
      BEGIN SELECT RAISE(ABORT, 'thoughts are immutable'); END;
      CREATE TRIGGER IF NOT EXISTS thoughts_immutable_delete BEFORE DELETE ON thoughts
      BEGIN SELECT RAISE(ABORT, 'thoughts are immutable'); END;
      CREATE TABLE IF NOT EXISTS thought_titles (
        thought_id TEXT PRIMARY KEY NOT NULL REFERENCES thoughts(id),
        title TEXT,
        title_author TEXT CHECK (title_author IN ('user', 'ai')),
        CHECK ((title IS NULL AND title_author IS NULL) OR (title IS NOT NULL AND title_author IS NOT NULL))
      );
      CREATE TABLE IF NOT EXISTS thought_sources (
        thought_id TEXT NOT NULL REFERENCES thoughts(id),
        position INTEGER NOT NULL,
        source_id TEXT NOT NULL REFERENCES thoughts(id),
        PRIMARY KEY (thought_id, position)
      );
      CREATE TABLE IF NOT EXISTS thought_source_seals (
        thought_id TEXT PRIMARY KEY NOT NULL REFERENCES thoughts(id)
      );
      -- Thoughts saved by an earlier schema already have their complete source sets.
      INSERT OR IGNORE INTO thought_source_seals (thought_id) SELECT id FROM thoughts;
      CREATE TRIGGER IF NOT EXISTS thought_source_seals_immutable_update BEFORE UPDATE ON thought_source_seals
      BEGIN SELECT RAISE(ABORT, 'thought source seals are immutable'); END;
      CREATE TRIGGER IF NOT EXISTS thought_source_seals_immutable_delete BEFORE DELETE ON thought_source_seals
      BEGIN SELECT RAISE(ABORT, 'thought source seals are immutable'); END;
      CREATE TRIGGER IF NOT EXISTS thought_sources_immutable_insert BEFORE INSERT ON thought_sources
      WHEN EXISTS (SELECT 1 FROM thought_source_seals WHERE thought_id = NEW.thought_id)
      BEGIN SELECT RAISE(ABORT, 'thought sources are immutable'); END;
      CREATE TRIGGER IF NOT EXISTS thought_sources_immutable_update BEFORE UPDATE ON thought_sources
      BEGIN SELECT RAISE(ABORT, 'thought sources are immutable'); END;
      CREATE TRIGGER IF NOT EXISTS thought_sources_immutable_delete BEFORE DELETE ON thought_sources
      BEGIN SELECT RAISE(ABORT, 'thought sources are immutable'); END;
      CREATE TABLE IF NOT EXISTS connections (
        id TEXT PRIMARY KEY NOT NULL,
        from_id TEXT NOT NULL REFERENCES thoughts(id),
        to_id TEXT NOT NULL REFERENCES thoughts(id),
        category TEXT NOT NULL CHECK (category IN ('supports', 'contradicts', 'extends', 'related')),
        proposed_by TEXT NOT NULL CHECK (proposed_by IN ('user', 'ai')),
        explanation TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS connection_sources (
        connection_id TEXT NOT NULL REFERENCES connections(id),
        position INTEGER NOT NULL,
        source_id TEXT NOT NULL REFERENCES thoughts(id),
        PRIMARY KEY (connection_id, position)
      );
      CREATE TABLE IF NOT EXISTS responses (
        id TEXT PRIMARY KEY NOT NULL,
        text TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('addendum', 'fallback')),
        state TEXT NOT NULL CHECK (state IN ('complete', 'interrupted'))
      );
      CREATE TRIGGER IF NOT EXISTS responses_immutable_update BEFORE UPDATE ON responses
      BEGIN SELECT RAISE(ABORT, 'responses are immutable'); END;
      CREATE TRIGGER IF NOT EXISTS responses_immutable_delete BEFORE DELETE ON responses
      BEGIN SELECT RAISE(ABORT, 'responses are immutable'); END;
      CREATE TABLE IF NOT EXISTS rejected_thoughts (
        thought_id TEXT PRIMARY KEY NOT NULL REFERENCES thoughts(id)
      );
      CREATE TABLE IF NOT EXISTS rejected_connections (
        connection_id TEXT PRIMARY KEY NOT NULL REFERENCES connections(id)
      );
      `);
      const columns = db.query("PRAGMA table_info(thoughts)").all() as { name: string }[];
      if (columns.some(column => column.name === "title")) {
        db.exec(`INSERT INTO thought_titles (thought_id, title, title_author)
          SELECT id, title, CASE WHEN title IS NULL THEN NULL ELSE author END FROM thoughts;
          ALTER TABLE thoughts DROP COLUMN title;`);
      }
      db.exec(`CREATE TABLE IF NOT EXISTS response_thoughts (
        response_id TEXT NOT NULL REFERENCES responses(id),
        thought_id TEXT NOT NULL REFERENCES thoughts(id),
        position INTEGER NOT NULL CHECK (position >= 0),
        PRIMARY KEY (response_id, position), UNIQUE (response_id, thought_id)
      );
      CREATE TABLE IF NOT EXISTS response_seals (
        response_id TEXT PRIMARY KEY NOT NULL REFERENCES responses(id)
      );`);
      const responseColumns = db.query("PRAGMA table_info(responses)").all() as { name: string }[];
      if (responseColumns.some(column => column.name === "thought_id")) {
        db.exec(`ALTER TABLE responses ADD COLUMN state TEXT NOT NULL DEFAULT 'complete' CHECK (state IN ('complete', 'interrupted'));
          INSERT INTO response_thoughts (response_id, thought_id, position) SELECT id, thought_id, 0 FROM responses;
          INSERT INTO response_seals (response_id) SELECT id FROM responses;
          ALTER TABLE responses DROP COLUMN thought_id;`);
      }
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS response_thoughts_sealed_insert BEFORE INSERT ON response_thoughts
        WHEN EXISTS (SELECT 1 FROM response_seals WHERE response_id = NEW.response_id)
        BEGIN SELECT RAISE(ABORT, 'response associations are sealed'); END;
        CREATE TRIGGER IF NOT EXISTS response_thoughts_immutable_update BEFORE UPDATE ON response_thoughts
        BEGIN SELECT RAISE(ABORT, 'response associations are immutable'); END;
        CREATE TRIGGER IF NOT EXISTS response_thoughts_immutable_delete BEFORE DELETE ON response_thoughts
        BEGIN SELECT RAISE(ABORT, 'response associations are immutable'); END;
        CREATE TRIGGER IF NOT EXISTS response_seals_immutable_update BEFORE UPDATE ON response_seals
        BEGIN SELECT RAISE(ABORT, 'response seals are immutable'); END;
        CREATE TRIGGER IF NOT EXISTS response_seals_immutable_delete BEFORE DELETE ON response_seals
        BEGIN SELECT RAISE(ABORT, 'response seals are immutable'); END;
      `);
      // Thought FTS content is rebuilt once by migrateMediaFoundation, after media metadata exists.
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS thought_search_fts USING fts5(thought_id UNINDEXED, text, title);
        CREATE VIRTUAL TABLE IF NOT EXISTS response_search_fts USING fts5(response_id UNINDEXED, text);
        CREATE TRIGGER IF NOT EXISTS thought_search_title_insert AFTER INSERT ON thought_titles BEGIN
          INSERT INTO thought_search_fts(thought_id,text,title)
            SELECT t.id,t.text,NEW.title FROM thoughts t WHERE t.id=NEW.thought_id;
        END;
        CREATE TRIGGER IF NOT EXISTS thought_search_title_update AFTER UPDATE ON thought_titles BEGIN
          DELETE FROM thought_search_fts WHERE thought_id=OLD.thought_id;
          INSERT INTO thought_search_fts(thought_id,text,title)
            SELECT t.id,t.text,NEW.title FROM thoughts t WHERE t.id=NEW.thought_id;
        END;
        CREATE TRIGGER IF NOT EXISTS thought_search_title_delete AFTER DELETE ON thought_titles BEGIN
          DELETE FROM thought_search_fts WHERE thought_id=OLD.thought_id;
        END;
        CREATE TRIGGER IF NOT EXISTS response_search_insert AFTER INSERT ON responses BEGIN
          INSERT INTO response_search_fts(response_id,text) VALUES (NEW.id,NEW.text);
        END;
        CREATE TABLE IF NOT EXISTS search_revision (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL);
        INSERT OR IGNORE INTO search_revision(id,revision) VALUES (1,0);
        CREATE TRIGGER IF NOT EXISTS search_revision_title_insert AFTER INSERT ON thought_titles BEGIN UPDATE search_revision SET revision=revision+1 WHERE id=1; END;
        CREATE TRIGGER IF NOT EXISTS search_revision_title_update AFTER UPDATE ON thought_titles BEGIN UPDATE search_revision SET revision=revision+1 WHERE id=1; END;
        CREATE TRIGGER IF NOT EXISTS search_revision_title_delete AFTER DELETE ON thought_titles BEGIN UPDATE search_revision SET revision=revision+1 WHERE id=1; END;
        CREATE TRIGGER IF NOT EXISTS search_revision_response_insert AFTER INSERT ON responses BEGIN UPDATE search_revision SET revision=revision+1 WHERE id=1; END;
        CREATE TRIGGER IF NOT EXISTS search_revision_link_insert AFTER INSERT ON response_thoughts BEGIN UPDATE search_revision SET revision=revision+1 WHERE id=1; END;
        CREATE TRIGGER IF NOT EXISTS search_revision_link_update AFTER UPDATE ON response_thoughts BEGIN UPDATE search_revision SET revision=revision+1 WHERE id=1; END;
        CREATE TRIGGER IF NOT EXISTS search_revision_link_delete AFTER DELETE ON response_thoughts BEGIN UPDATE search_revision SET revision=revision+1 WHERE id=1; END;
        CREATE TRIGGER IF NOT EXISTS search_revision_reject_insert AFTER INSERT ON rejected_thoughts BEGIN UPDATE search_revision SET revision=revision+1 WHERE id=1; END;
        CREATE TRIGGER IF NOT EXISTS search_revision_reject_delete AFTER DELETE ON rejected_thoughts BEGIN UPDATE search_revision SET revision=revision+1 WHERE id=1; END;
      `);
      rebuildResponseSearch(db);
      migrateRunSchema(db);
      migrateImportFoundation(db);
      migrateSearchFoundation(db);
       migrateExecutionOwners(db);
       migrateSearchCleanup(db);
      migrateMediaFoundation(db, logger);
      migrateRestoreFences(db);
      migrateAgentInstructions(db);
      migrateNativeSessionOwnership(db);
      // Install after legacy table rebuilds so existing run identities and history are preserved.
      if (!db.query<{name:string},[]>("PRAGMA table_info(runs)").all().some(column => column.name === "weave_retired_at")) {
        db.exec("ALTER TABLE runs ADD COLUMN weave_retired_at TEXT");
      }
      db.exec(`CREATE TRIGGER IF NOT EXISTS runs_weave_retirement_once BEFORE UPDATE OF weave_retired_at ON runs
        WHEN OLD.weave_retired_at IS NOT NULL OR NEW.weave_retired_at IS NULL
        BEGIN SELECT RAISE(ABORT,'weave retirement immutable'); END;
        CREATE TRIGGER IF NOT EXISTS runs_weave_retirement_terminal BEFORE UPDATE OF status ON runs
        WHEN OLD.weave_retired_at IS NOT NULL AND NEW.status IS NOT OLD.status
         BEGIN SELECT RAISE(ABORT,'retired weave status immutable'); END;`);
      if (!db.query<{name:string},[]>("PRAGMA table_info(runs)").all().some(column => column.name === "weave_schedule_kind")) {
        db.exec("ALTER TABLE runs ADD COLUMN weave_schedule_kind TEXT CHECK(weave_schedule_kind IN ('title-only','connection-review'))");
      }
      db.exec(`DROP TRIGGER IF EXISTS runs_weave_trigger_unique;
        CREATE TRIGGER runs_weave_trigger_unique BEFORE INSERT ON runs
        WHEN NEW.kind='weave' AND NEW.weave_subject_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM runs WHERE kind='weave' AND weave_subject_id=NEW.weave_subject_id AND weave_trigger_id=NEW.weave_trigger_id
            AND weave_schedule_kind IS NEW.weave_schedule_kind)
        BEGIN SELECT RAISE(ABORT,'UNIQUE constraint failed: runs.weave_subject_id, runs.weave_trigger_id'); END;
        CREATE TRIGGER IF NOT EXISTS runs_weave_schedule_immutable BEFORE UPDATE OF weave_schedule_kind ON runs
        BEGIN SELECT RAISE(ABORT,'weave schedule kind immutable'); END;
        CREATE TRIGGER IF NOT EXISTS runs_weave_schedule_valid BEFORE INSERT ON runs
        WHEN NEW.weave_schedule_kind IS NOT NULL AND (NEW.kind!='weave' OR NEW.weave_subject_id IS NULL OR
          NOT ((NEW.weave_schedule_kind='title-only' AND NEW.weave_trigger_id GLOB 'scheduled-title:????-??-??') OR
            (NEW.weave_schedule_kind='connection-review' AND NEW.weave_trigger_id GLOB 'connection-review:????-??-??')))
        BEGIN SELECT RAISE(ABORT,'invalid scheduled weave identity'); END;`);
      migrateRunScreening(db);
       migrateLocalWorkStops(db);
       migrateNativeWorkflowTools(db);
       migrateEvolveSessions(db);
       migrateExportTools(db);
       migrateNativeSessionActions(db);
       installSearchCleanupGuards(db);
       migrateSearchNativeDiscovery(db);
       migrateDailyReview(db);
       migrateExportLifecycle(db);
      if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='search_revisions'").get()) db.exec(`
        CREATE TRIGGER IF NOT EXISTS retrieval_thought_insert AFTER INSERT ON thoughts BEGIN UPDATE search_revisions SET retrieval=retrieval+1 WHERE id=1; END;
        CREATE TRIGGER IF NOT EXISTS retrieval_title_insert AFTER INSERT ON thought_titles BEGIN UPDATE search_revisions SET retrieval=retrieval+1 WHERE id=1; END;
        CREATE TRIGGER IF NOT EXISTS retrieval_title_update AFTER UPDATE ON thought_titles WHEN OLD.title IS NOT NEW.title OR OLD.title_author IS NOT NEW.title_author BEGIN UPDATE search_revisions SET retrieval=retrieval+1 WHERE id=1; END;
        CREATE TRIGGER IF NOT EXISTS retrieval_title_delete AFTER DELETE ON thought_titles BEGIN UPDATE search_revisions SET retrieval=retrieval+1 WHERE id=1; END;
        CREATE TRIGGER IF NOT EXISTS retrieval_response_insert AFTER INSERT ON responses BEGIN UPDATE search_revisions SET retrieval=retrieval+1 WHERE id=1; END;
        CREATE TRIGGER IF NOT EXISTS retrieval_association_insert AFTER INSERT ON response_thoughts BEGIN UPDATE search_revisions SET retrieval=retrieval+1 WHERE id=1; END;
        CREATE TRIGGER IF NOT EXISTS retrieval_source_insert AFTER INSERT ON thought_sources BEGIN UPDATE search_revisions SET retrieval=retrieval+1 WHERE id=1; END;
        CREATE TRIGGER IF NOT EXISTS retrieval_connection_insert AFTER INSERT ON connections BEGIN UPDATE search_revisions SET retrieval=retrieval+1 WHERE id=1; END;
        CREATE TRIGGER IF NOT EXISTS retrieval_connection_update AFTER UPDATE ON connections WHEN OLD.id IS NOT NEW.id OR OLD.from_id IS NOT NEW.from_id OR OLD.to_id IS NOT NEW.to_id OR OLD.category IS NOT NEW.category BEGIN UPDATE search_revisions SET retrieval=retrieval+1 WHERE id=1; END;
        CREATE TRIGGER IF NOT EXISTS retrieval_connection_delete AFTER DELETE ON connections BEGIN UPDATE search_revisions SET retrieval=retrieval+1 WHERE id=1; END;
      `);
      if (!db.query("SELECT 1 FROM import_namespaces WHERE kind='loose-markdown'").get()) {
        db.run("INSERT INTO import_namespaces(id,kind,label,created_at) VALUES (?,'loose-markdown','Loose Markdown',?)",[randomUUID(),new Date().toISOString()]);
      }
    });
    if ((db.query("PRAGMA foreign_keys").get() as {foreign_keys:number}).foreign_keys !== 1) throw new Error("SQLite foreign keys could not be retained");
  });
}

/** Internal raw persistence; future routes and agents must use scoped RejectionService reads. */
export class SqliteStore {
  constructor(private readonly db: Database, private readonly scheduling?: WeaveSources, private readonly logger: Logger = scheduling?.logger ?? createLogger()) {}

  searchSessions(sources: SearchSessionSources, retention?: SqliteSearchRetention): SearchSessions {
    return new SearchSessionService(new SqliteSearchSessions(this.db, sources.logger ?? this.logger,retention,sources), { ...sources, logger: sources.logger ?? this.logger });
  }

  /** Internal AI-normal candidate retrieval; not a full-read witness. */
  searchInvestigation(): SearchInvestigation {
    return new SqliteSearchInvestigation(this.db, new SqliteSearchRepository(this.db, undefined, this.logger), this.logger);
  }

  /** Trusted dispatcher integration only; never expose this facet as user/model-selected authority. */
  searchPublication(sources: SearchSessionSources): SearchPublication {
    return new SqliteSearchPublication(this.db, { ...sources, logger: sources.logger ?? this.logger });
  }

  saveThought(input: Thought): void {
    new SqliteKnowledgeWriter(this.db,this.logger,this.scheduling).saveThought(input);
  }

  mediaStoreId(): string | null {
    return boundary(this.logger, "read media store identity", () => mediaStoreId(this.db));
  }

  initializeMediaStore(storeId: string): string {
    return boundary(this.logger, "initialize media store identity", () => {
      const previous = mediaStoreId(this.db), id = initializeMediaStore(this.db, storeId);
      if (previous === null) this.logger.info("[storage] media store identity initialized");
      return id;
    });
  }

  /** Internal source-first admission; neither publishes files nor schedules interpretation. */
  saveMediaSource(input: MediaSourceWrite): void {
    boundary(this.logger, "save media source", () => {
      saveMediaSource(this.db, input);
      this.logger.info("[storage] media source applied in transaction", { thoughtId: input.thought.id, sourceId: input.thought.mediaSource.id });
    });
  }

  getThought(id: string): Thought | null {
    return boundary(this.logger, "get thought", () => {
      nonEmpty(id, "id");
      const row = this.db.query(`SELECT t.id, t.text, m.title, m.title_author AS titleAuthor, t.author, t.kind, t.created_at AS createdAt,
        t.origin, t.parent_id AS parentId FROM thoughts t JOIN thought_titles m ON m.thought_id = t.id WHERE t.id = ?`).get(id);
      if (!row) return null;
      const sources = this.db.query("SELECT source_id AS id FROM thought_sources WHERE thought_id = ? ORDER BY position").all(id) as { id: string }[];
      return storedThought(this.db, { ...row, sourceIds: sources.map(source => source.id) });
    });
  }

  saveConnection(input: Connection): void {
    new SqliteKnowledgeWriter(this.db,this.logger,this.scheduling).saveConnection(input);
  }

  getConnection(id: string): Connection | null {
    return boundary(this.logger, "get connection", () => {
      nonEmpty(id, "id");
      const row = this.db.query(`SELECT id, from_id AS fromId, to_id AS toId, category,
        proposed_by AS proposedBy, explanation FROM connections WHERE id = ?`).get(id);
      if (!row) return null;
      const sources = this.db.query("SELECT source_id AS id FROM connection_sources WHERE connection_id = ? ORDER BY position").all(id) as { id: string }[];
      return createConnection({ ...row, sourceIds: sources.map(source => source.id) });
    });
  }

  saveResponse(input: ResponseRecord): void {
    boundary(this.logger, "save response", () => {
      new SqliteSharedResponses(this.db,this.logger).save(input);
    });
  }

  getResponse(id: string): ResponseRecord | null {
    return boundary(this.logger, "get response", () => {
      return new SqliteSharedResponses(this.db,this.logger).get(id);
    });
  }
}
