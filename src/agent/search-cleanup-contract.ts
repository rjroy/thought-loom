import type { AgentBinding } from "./binding";
import type { SearchCleanupManifest } from "../storage/search-cleanup-manifest";
import type { NativeWorkflowOccurrence } from "../domain/native-workflow-tools";

/** Cancellation-only identity; never carries prompt input, model output or an active execution claim. */
export interface SearchCleanupIdentity {
  readonly runId: string;
  readonly sessionId: string;
  readonly binding: AgentBinding;
  readonly bindingJson: string;
  readonly manifest: SearchCleanupManifest;
  readonly manifestJson: string;
}
export interface SearchAdmissionFact {
  readonly runId: string;
  readonly nativeSessionId: string;
  readonly promptId: string;
  readonly inputSha256: string;
}
export interface SearchTerminalCertificate {
  readonly promptId: string;
  readonly inputSha256: string;
  readonly userMessageId: string;
  readonly assistantMessageId: string | null;
  readonly idleMessageId: string;
  readonly outcome: "completed" | "failed" | "interrupted";
}
/** Transport observation only; the persisted certificate does not repeat native tool states. */
export interface SearchObservedTerminal extends SearchTerminalCertificate {
  readonly nativeOccurrences?: readonly NativeWorkflowOccurrence[];
}
export type SearchCleanupObservation = { readonly state: "ownership-conflict" }
  | { readonly state: "pending" | "terminal"; readonly admissions: readonly SearchAdmissionFact[];
    readonly prompts: readonly SearchObservedTerminal[]; readonly inboxEmpty: boolean | null; readonly inactive: boolean | null };
