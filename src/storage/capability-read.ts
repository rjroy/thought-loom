import type { Database } from "bun:sqlite";
import type { ReadCapabilityRequest, ReadCapabilityResult } from "../domain/capability";
import { RejectionService } from "../domain/rejection";
import type { ContextRef } from "../domain/run";
import { SearchService } from "../domain/search";
import type { Logger } from "../logging";
import { SqliteRejectionRepository } from "./rejection";
import { SqliteSearchRepository } from "./search";

const scope = { actor: "ai", mode: "normal" } as const;

/** Complete means the result contains the full scoped DTO, not that it was delivered to a model. */
export interface ReadExposure {
  readonly ref: ContextRef;
  readonly complete: boolean;
}

export interface ScopedCapabilityRead {
  readonly result: ReadCapabilityResult;
  readonly exposures: readonly ReadExposure[];
}

/** References actually present in a scoped result, including indirect dependencies. */
export function capabilityReadExposures(result: ReadCapabilityResult): readonly ReadExposure[] {
  const exposures: ReadExposure[] = [];
  const expose = (ref: ContextRef, complete = false) => exposures.push({ref,complete});
  if (result.type === "search") {
    for (const candidate of result.candidates) {
      expose({kind:candidate.kind,id:candidate.id});
      expose({kind:"thought",id:candidate.thoughtId});
    }
  } else if (result.type === "thought" && result.thought) {
    const thought = result.thought;
    expose({kind:"thought",id:thought.id},true);
    for (const id of [...(thought.parentId === null ? [] : [thought.parentId]),...thought.sourceIds]) expose({kind:"thought",id});
  } else if (result.type === "connection-read" && result.connection) {
    const connection = result.connection;
    expose({kind:"connection",id:connection.id},true);
    for (const id of [connection.fromId,connection.toId,...connection.sourceIds]) expose({kind:"thought",id});
  } else if (result.type === "response" && result.response) {
    expose({kind:"response",id:result.response.id},true);
    for (const id of result.response.thoughtIds) expose({kind:"thought",id});
  }
  return exposures;
}

/** Read only. The caller must authorize the request and persist any evidence in the same transaction. */
export class SqliteCapabilityReads {
  private readonly rejection: RejectionService;
  private readonly search: SearchService;

  constructor(private readonly db: Database, logger: Logger) {
    this.rejection = new RejectionService(new SqliteRejectionRepository(db,logger));
    this.search = new SearchService(new SqliteSearchRepository(db,undefined,logger));
  }

  read(request: ReadCapabilityRequest): ScopedCapabilityRead {
    if (!this.db.inTransaction) throw new Error("Scoped capability reads require a transaction");
    let result: ReadCapabilityResult;
    if (request.capability === "search") {
      const candidates = this.search.query(scope,request.arguments.query).results.map(({kind,id,thoughtId,title,author,snippet}) => ({kind,id,thoughtId,title,author,snippet}));
      result = { type:"search", candidates };
    } else if (request.capability === "readThought") {
      const thought = this.rejection.listThoughts(scope).find(item => item.id === request.arguments.id) ?? null;
      result = { type:"thought", thought };
    } else if (request.capability === "readConnection") {
      const connection = this.rejection.listConnections(scope).find(item => item.id === request.arguments.id) ?? null;
      result = { type:"connection-read", connection };
    } else {
      const response = this.rejection.getResponse(scope,request.arguments.id);
      result = { type:"response", response };
    }
    return { result, exposures: capabilityReadExposures(result) };
  }
}
