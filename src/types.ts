export type PinStatus = "active" | "superseded" | "unpinned";

export interface PinDecision {
  id: string;
  status: PinStatus;
  text: string;
  createdAt: string;
  updatedAt?: string;
  tags: string[];
  supersedes?: string;
  supersededBy?: string;
}

export interface PinStoreData {
  version: number;
  maxContextChars: number;
  decisions: PinDecision[];
}

export interface BudgetUsage {
  usedChars: number;
  maxChars: number;
  hardCapChars: number;
  activeCount: number;
  exceeded: boolean;
  percent: number;
}

export type DropStatus = "DROPPED" | "PARTIAL" | "PRESERVED";

export interface PinEvaluation {
  id: string;
  text: string;
  tags: string[];
  status: DropStatus;
  coverage: number;
  matchedTerms: string[];
  missingTerms: string[];
  negationWarning?: string;
}

export type ReceiptStatus = "final" | "awaiting-post-compact" | "summary-unavailable";

export interface CompactionReceipt {
  compactionNumber: number;
  timestamp: string;
  /** "final" once classified; "awaiting-post-compact" for a provisional receipt; absent in v1.0 receipts (= final). */
  status?: ReceiptStatus;
  finalizedAt?: string;
  /** IDs actually re-injected into additionalContext (used to re-render a finalized receipt faithfully). */
  injectedIds?: string[];
  sessionId: string;
  trigger: string;
  summarySource: "post-compact" | "transcript" | "none";
  summaryChars: number;
  totalActivePins: number;
  droppedCount: number;
  partialCount: number;
  preservedCount: number;
  reinjectedCount: number;
  truncatedCount: number;
  contextChars: number;
  maxContextChars: number;
  evaluations: PinEvaluation[];
}

export interface ClaudeCommonHookInput {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  hook_event_name?: string;
}

export interface PreCompactHookInput extends ClaudeCommonHookInput {
  trigger?: "manual" | "auto" | string;
  custom_instructions?: string | null;
}

export interface PostCompactHookInput extends ClaudeCommonHookInput {
  trigger?: "manual" | "auto" | string;
  compact_summary?: string;
}

export interface SessionStartHookInput extends ClaudeCommonHookInput {
  source?: "startup" | "resume" | "clear" | "compact" | "fork" | string;
  model?: string;
  agent_type?: string;
  session_title?: string;
}

export interface SessionStartHookOutput {
  systemMessage?: string;
  hookSpecificOutput: {
    hookEventName: "SessionStart";
    additionalContext: string;
  };
}

export interface AuditSuggestion {
  lineNumber: number;
  directive: string;
  matchedPattern: string;
  suggestedCommand: string;
}
