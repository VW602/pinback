import * as fs from "node:fs";
import * as path from "node:path";
import type {
  CompactionReceipt,
  PinDecision,
  PinEvaluation,
  PostCompactHookInput,
  PreCompactHookInput,
  ReceiptStatus,
  SessionStartHookInput,
  SessionStartHookOutput,
} from "./types.js";
import { getActiveDecisions, getPinbackDir, loadStore } from "./store.js";
import { evaluateAllPins } from "./matcher.js";
import { extractLatestCompactionSummary } from "./transcript.js";
import {
  archiveFileName,
  buildAdditionalContext,
  buildOneLineSummary,
  extractSummaryBlock,
  getNextCompactionNumber,
  getReceiptsDir,
  loadLatestReceipt,
  overwriteReceipt,
  saveReceipt,
  stripPinbackInjection,
} from "./receipt.js";

const PRECOMPACT_SNAPSHOT_FILE = "last-precompact.json";
const POSTCOMPACT_SNAPSHOT_FILE = "last-postcompact.json";
const SESSION_START_STATE_FILE = "last-session-start.json";
/** How long after a PreCompact snapshot its compaction is still considered "in progress". */
const COMPACTION_WINDOW_MS = 10 * 60_000;

interface PreCompactSnapshot {
  timestamp: string;
  sessionId: string;
  trigger: string;
  customInstructions: string | null;
  transcriptPath?: string;
  /** Byte size of the transcript when PreCompact fired (to ignore older compaction summaries). */
  transcriptBytes?: number;
  activePinIds: string[];
  activePinCount: number;
}

interface PostCompactSnapshot {
  timestamp: string;
  sessionId: string;
  trigger: string;
  compactSummary: string;
  transcriptPath?: string;
  consumedBySessionStart?: boolean;
}

interface SessionStartState {
  timestamp: string;
  sessionId: string;
  compactionNumber: number;
  receiptArchivePath: string;
  provisional: boolean;
  activePinIds: string[];
  injectedIds: string[];
  reinjectedCount: number;
  truncatedCount: number;
  contextChars: number;
  maxContextChars: number;
  trigger: string;
}

export function parseHookStdin<T>(rawStdin: string): { ok: true; data: T } | { ok: false; error: string } {
  const trimmed = rawStdin.trim();
  if (!trimmed) {
    return { ok: false, error: "Empty stdin payload." };
  }
  try {
    const parsed = JSON.parse(trimmed) as T;
    if (!parsed || typeof parsed !== "object") {
      return { ok: false, error: "Hook stdin JSON was not an object." };
    }
    return { ok: true, data: parsed };
  } catch (err) {
    return { ok: false, error: "Invalid JSON on stdin: " + (err instanceof Error ? err.message : String(err)) };
  }
}

function resolveProjectCwd(inputCwd: string | undefined, fallbackCwd: string): string {
  if (inputCwd && fs.existsSync(inputCwd)) {
    return inputCwd;
  }
  return fallbackCwd;
}

function readJsonFileSafe<T>(filePath: string): T | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

function writeJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
}

function tsMs(iso: string | undefined): number | null {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? t : null;
}

function sessionCompatible(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b || a === "unknown" || b === "unknown") return true;
  return a === b;
}

function fileSizeSafe(filePath: string | undefined): number | undefined {
  if (!filePath) return undefined;
  try {
    return fs.statSync(filePath).size;
  } catch {
    return undefined;
  }
}

/**
 * Return the compaction summary text found AFTER byte offset `fromByte` in the transcript,
 * or null. Restricting to bytes written after PreCompact prevents an older compaction's
 * summary from being mistaken for the current one.
 */
function extractTranscriptSummaryAfter(transcriptPath: string | undefined, fromByte: number | undefined): string | null {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
  if (fromByte === undefined) {
    const s = extractLatestCompactionSummary(transcriptPath);
    return s ? stripPinbackInjection(extractSummaryBlock(s)) || null : null;
  }
  try {
    const buf = fs.readFileSync(transcriptPath);
    if (buf.length <= fromByte) return null;
    // Start at the next full line after the offset.
    let start = fromByte;
    if (start > 0 && buf[start - 1] !== 0x0a) {
      const nl = buf.indexOf(0x0a, start);
      if (nl < 0) return null;
      start = nl + 1;
    }
    const tail = buf.subarray(start).toString("utf8");
    const found = scanSummaryLines(tail);
    return found ? stripPinbackInjection(extractSummaryBlock(found)) || null : null;
  } catch {
    return null;
  }
}

function scanSummaryLines(raw: string): string | null {
  // Minimal mirror of transcript scanning for a tail segment.
  let latest: string | null = null;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const msg = rec.message as { content?: unknown } | undefined;
    const content = msg?.content ?? rec.content;
    let text = "";
    if (typeof content === "string") text = content;
    else if (Array.isArray(content)) {
      text = content
        .map((b) => (typeof b === "string" ? b : b && typeof b === "object" && typeof (b as Record<string, unknown>).text === "string" ? String((b as Record<string, unknown>).text) : ""))
        .join("\n");
    }
    if (typeof rec.compact_summary === "string" && rec.compact_summary.trim()) latest = rec.compact_summary.trim();
    else if (rec.type === "summary" && typeof rec.summary === "string" && rec.summary.trim()) latest = rec.summary.trim();
    else if (rec.isCompactSummary && text.trim()) latest = text.trim();
    else if (
      text.trim() &&
      (text.trim().startsWith("This session is being continued from a previous conversation") ||
        text.includes("Summary of the conversation so far"))
    ) {
      latest = text.trim();
    }
  }
  return latest;
}

export function handlePreCompact(
  rawStdin: string,
  fallbackCwd: string,
  now: Date = new Date()
): { warning?: string } {
  const parsed = parseHookStdin<PreCompactHookInput>(rawStdin);
  if (!parsed.ok) {
    return { warning: "PinBack pre-compact skipped: " + parsed.error };
  }

  const input = parsed.data;
  const cwd = resolveProjectCwd(input.cwd, fallbackCwd);
  const store = loadStore(cwd);
  const active = getActiveDecisions(store);

  const snapshot: PreCompactSnapshot = {
    timestamp: now.toISOString(),
    sessionId: input.session_id ?? "unknown",
    trigger: input.trigger ?? "unknown",
    customInstructions: input.custom_instructions ?? null,
    transcriptPath: input.transcript_path,
    transcriptBytes: fileSizeSafe(input.transcript_path),
    activePinIds: active.map((d) => d.id),
    activePinCount: active.length,
  };

  try {
    writeJson(path.join(getPinbackDir(cwd), PRECOMPACT_SNAPSHOT_FILE), snapshot);
  } catch (err) {
    return {
      warning: "PinBack pre-compact could not write snapshot: " + (err instanceof Error ? err.message : String(err)),
    };
  }

  return {};
}

function classify(activePins: PinDecision[], summaryText: string): PinEvaluation[] {
  return evaluateAllPins(activePins, summaryText);
}

function counts(evaluations: PinEvaluation[], status: ReceiptStatus) {
  if (status !== "final") return { droppedCount: 0, partialCount: 0, preservedCount: 0 };
  return {
    droppedCount: evaluations.filter((e) => e.status === "DROPPED").length,
    partialCount: evaluations.filter((e) => e.status === "PARTIAL").length,
    preservedCount: evaluations.filter((e) => e.status === "PRESERVED").length,
  };
}

export function handlePostCompact(
  rawStdin: string,
  fallbackCwd: string,
  now: Date = new Date()
): { warning?: string; finalized?: boolean } {
  const parsed = parseHookStdin<PostCompactHookInput>(rawStdin);
  if (!parsed.ok) {
    return { warning: "PinBack post-compact skipped: " + parsed.error };
  }

  const input = parsed.data;
  const cwd = resolveProjectCwd(input.cwd, fallbackCwd);
  const dir = getPinbackDir(cwd);
  const sessionId = input.session_id ?? "unknown";
  const rawSummary = typeof input.compact_summary === "string" ? input.compact_summary : "";

  const snapshot: PostCompactSnapshot = {
    timestamp: now.toISOString(),
    sessionId,
    trigger: input.trigger ?? "unknown",
    compactSummary: rawSummary,
    transcriptPath: input.transcript_path,
    consumedBySessionStart: false,
  };

  try {
    writeJson(path.join(dir, POSTCOMPACT_SNAPSHOT_FILE), snapshot);
  } catch (err) {
    return {
      warning: "PinBack post-compact could not write snapshot: " + (err instanceof Error ? err.message : String(err)),
    };
  }

  // Finalize a provisional receipt written earlier by SessionStart(compact), if it belongs to this compaction.
  try {
    const state = readJsonFileSafe<SessionStartState>(path.join(dir, SESSION_START_STATE_FILE));
    if (!state || !state.provisional) return {};

    const stateMs = tsMs(state.timestamp);
    const pre = readJsonFileSafe<PreCompactSnapshot>(path.join(dir, PRECOMPACT_SNAPSHOT_FILE));
    const preMs = tsMs(pre?.timestamp);
    const nowMs = now.getTime();
    if (stateMs === null || nowMs - stateMs > COMPACTION_WINDOW_MS) return {};
    if (!sessionCompatible(state.sessionId, sessionId)) return {};
    // The provisional receipt must belong to the same compaction cycle as the latest PreCompact.
    if (preMs !== null && stateMs < preMs) return {};

    if (!fs.existsSync(state.receiptArchivePath)) return {};

    const store = loadStore(cwd);
    const byId = new Map(store.decisions.map((d) => [d.id, d]));
    const pins: PinDecision[] = state.activePinIds
      .map((id) => byId.get(id))
      .filter((d): d is PinDecision => Boolean(d));

    let summaryText = stripPinbackInjection(extractSummaryBlock(rawSummary));
    let summarySource: CompactionReceipt["summarySource"] = summaryText ? "post-compact" : "none";
    if (!summaryText) {
      const fromTranscript = extractTranscriptSummaryAfter(
        input.transcript_path ?? pre?.transcriptPath,
        pre?.transcriptBytes
      );
      if (fromTranscript) {
        summaryText = fromTranscript;
        summarySource = "transcript";
      }
    }

    const status: ReceiptStatus = summaryText ? "final" : "summary-unavailable";
    const evaluations: PinEvaluation[] =
      status === "final"
        ? classify(pins, summaryText)
        : pins.map((p) => ({
            id: p.id,
            text: p.text,
            tags: p.tags,
            status: "DROPPED" as const,
            coverage: 0,
            matchedTerms: [],
            missingTerms: [],
          }));

    const latest = loadLatestReceipt(cwd);
    const base: Partial<CompactionReceipt> =
      latest && latest.compactionNumber === state.compactionNumber ? latest : {};

    const receipt: CompactionReceipt = {
      compactionNumber: state.compactionNumber,
      timestamp: state.timestamp,
      status,
      finalizedAt: now.toISOString(),
      sessionId: state.sessionId,
      trigger: snapshot.trigger !== "unknown" ? snapshot.trigger : state.trigger,
      summarySource,
      summaryChars: summaryText.length,
      totalActivePins: pins.length,
      ...counts(evaluations, status),
      reinjectedCount: state.reinjectedCount,
      truncatedCount: state.truncatedCount,
      contextChars: state.contextChars,
      maxContextChars: state.maxContextChars,
      injectedIds: state.injectedIds,
      evaluations,
      ...(base.contextChars !== undefined ? {} : {}),
    };

    overwriteReceipt(cwd, receipt, state.receiptArchivePath);
    writeJson(path.join(dir, SESSION_START_STATE_FILE), { ...state, provisional: false });
    writeJson(path.join(dir, POSTCOMPACT_SNAPSHOT_FILE), { ...snapshot, consumedBySessionStart: true });
    return { finalized: true };
  } catch (err) {
    return {
      warning: "PinBack post-compact could not finalize receipt: " + (err instanceof Error ? err.message : String(err)),
    };
  }
}

export function handleSessionStart(
  rawStdin: string,
  fallbackCwd: string,
  now: Date = new Date()
): { output?: SessionStartHookOutput; receipt?: CompactionReceipt; warning?: string } {
  const parsed = parseHookStdin<SessionStartHookInput>(rawStdin);
  if (!parsed.ok) {
    return { warning: "PinBack session-start skipped: " + parsed.error };
  }

  const input = parsed.data;
  // Only re-inject on compaction events
  if (input.source && input.source !== "compact") {
    return {};
  }

  const cwd = resolveProjectCwd(input.cwd, fallbackCwd);
  const store = loadStore(cwd);
  const activePins = getActiveDecisions(store);
  if (activePins.length === 0) {
    return {};
  }

  const pinbackDir = getPinbackDir(cwd);
  const preSnap = readJsonFileSafe<PreCompactSnapshot>(path.join(pinbackDir, PRECOMPACT_SNAPSHOT_FILE));
  const postSnap = readJsonFileSafe<PostCompactSnapshot>(path.join(pinbackDir, POSTCOMPACT_SNAPSHOT_FILE));

  const sessionId = input.session_id ?? preSnap?.sessionId ?? postSnap?.sessionId ?? "unknown";
  const preMs = tsMs(preSnap?.timestamp);
  const postMs = tsMs(postSnap?.timestamp);
  const nowMs = now.getTime();

  // Is there a PreCompact snapshot for the compaction that is happening right now?
  const preIsCurrent =
    preSnap !== null &&
    preMs !== null &&
    nowMs - preMs <= COMPACTION_WINDOW_MS &&
    nowMs - preMs >= -COMPACTION_WINDOW_MS &&
    sessionCompatible(preSnap.sessionId, sessionId);

  const trigger = (preIsCurrent ? preSnap?.trigger : undefined) ?? postSnap?.trigger ?? "compact";

  let summaryText = "";
  let summarySource: CompactionReceipt["summarySource"] = "none";

  // 1. PostCompact already ran for THIS compaction (ordering: PreCompact -> PostCompact -> SessionStart).
  if (
    postSnap &&
    !postSnap.consumedBySessionStart &&
    postSnap.compactSummary.trim().length > 0 &&
    postMs !== null &&
    sessionCompatible(postSnap.sessionId, sessionId) &&
    (preIsCurrent ? postMs >= (preMs as number) : Math.abs(nowMs - postMs) <= 120_000)
  ) {
    summaryText = stripPinbackInjection(extractSummaryBlock(postSnap.compactSummary));
    if (summaryText) summarySource = "post-compact";
  }

  // 2. Transcript fallback — only content written after the current PreCompact snapshot.
  if (!summaryText) {
    const transcriptPath = input.transcript_path ?? preSnap?.transcriptPath ?? postSnap?.transcriptPath;
    const fromByte = preIsCurrent ? preSnap?.transcriptBytes : undefined;
    if (preIsCurrent || !preSnap) {
      const extracted = extractTranscriptSummaryAfter(transcriptPath, fromByte);
      if (extracted) {
        summaryText = extracted;
        summarySource = "transcript";
      }
    }
  }

  // 3. No summary yet: on Claude Code 2.1.339 SessionStart(compact) fires BEFORE PostCompact.
  //    Write a provisional receipt; PostCompact will finalize it in place.
  let status: ReceiptStatus;
  if (summaryText) status = "final";
  else if (preIsCurrent) status = "awaiting-post-compact";
  else status = "summary-unavailable";

  const evaluations: PinEvaluation[] =
    status === "final"
      ? classify(activePins, summaryText)
      : activePins.map((p) => ({
          id: p.id,
          text: p.text,
          tags: p.tags,
          status: "DROPPED" as const,
          coverage: 0,
          matchedTerms: [],
          missingTerms: [],
        }));

  const compactionNumber = getNextCompactionNumber(cwd);

  const plan = buildAdditionalContext(activePins, status === "final" ? evaluations : null, compactionNumber, store.maxContextChars, status);

  const receipt: CompactionReceipt = {
    compactionNumber,
    timestamp: now.toISOString(),
    status,
    sessionId,
    trigger,
    summarySource,
    summaryChars: summaryText.length,
    totalActivePins: activePins.length,
    ...counts(evaluations, status),
    reinjectedCount: plan.reinjectedCount,
    truncatedCount: plan.truncatedCount,
    contextChars: plan.additionalContext.length,
    maxContextChars: store.maxContextChars,
    injectedIds: plan.injectedIds,
    evaluations,
  };

  let warning: string | undefined;
  try {
    const saved = saveReceipt(cwd, receipt);
    const state: SessionStartState = {
      timestamp: receipt.timestamp,
      sessionId,
      compactionNumber,
      receiptArchivePath: saved.archivePath,
      provisional: status === "awaiting-post-compact",
      activePinIds: activePins.map((p) => p.id),
      injectedIds: plan.injectedIds,
      reinjectedCount: plan.reinjectedCount,
      truncatedCount: plan.truncatedCount,
      contextChars: plan.additionalContext.length,
      maxContextChars: store.maxContextChars,
      trigger,
    };
    writeJson(path.join(pinbackDir, SESSION_START_STATE_FILE), state);
    if (summarySource === "post-compact" && postSnap) {
      writeJson(path.join(pinbackDir, POSTCOMPACT_SNAPSHOT_FILE), { ...postSnap, consumedBySessionStart: true });
    }
  } catch (err) {
    warning = "PinBack could not save receipt: " + (err instanceof Error ? err.message : String(err));
  }

  const output: SessionStartHookOutput = {
    systemMessage: buildOneLineSummary(receipt),
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: plan.additionalContext,
    },
  };

  return { output, receipt, warning };
}

// Referenced to keep archive naming consistent for tooling.
export { archiveFileName, getReceiptsDir };
