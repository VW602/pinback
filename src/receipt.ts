import * as fs from "node:fs";
import * as path from "node:path";
import type { CompactionReceipt, PinDecision, PinEvaluation, ReceiptStatus } from "./types.js";
import { CLAUDE_HARD_CAP_CHARS, formatPinLine, getPinbackDir } from "./store.js";

export const RECEIPTS_SUBDIR = "receipts";
export const LAST_RECEIPT_MD = "last-receipt.md";
export const LAST_RECEIPT_JSON = "last-receipt.json";

export function getReceiptsDir(cwd: string): string {
  return path.join(getPinbackDir(cwd), RECEIPTS_SUBDIR);
}

export function getNextCompactionNumber(cwd: string): number {
  const jsonPath = path.join(getPinbackDir(cwd), LAST_RECEIPT_JSON);
  if (fs.existsSync(jsonPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(jsonPath, "utf8")) as Partial<CompactionReceipt>;
      if (typeof prev.compactionNumber === "number" && Number.isFinite(prev.compactionNumber)) {
        return prev.compactionNumber + 1;
      }
    } catch {
      // fall through
    }
  }
  const receiptsDir = getReceiptsDir(cwd);
  if (fs.existsSync(receiptsDir)) {
    try {
      const count = fs.readdirSync(receiptsDir).filter((f) => f.endsWith(".md")).length;
      return count + 1;
    } catch {
      // fall through
    }
  }
  return 1;
}

/**
 * Claude Code 2.1.339 delivers compact_summary as a string containing an
 * <analysis> scratchpad followed by a <summary> block. Classify against the
 * <summary> block only so scratchpad text cannot create false PRESERVED hits.
 * Falls back to the full text when no <summary> block is present.
 */
export function extractSummaryBlock(raw: string): string {
  const text = raw ?? "";
  const matches = [...text.matchAll(/<summary>([\s\S]*?)<\/summary>/gi)];
  if (matches.length > 0) {
    const last = matches[matches.length - 1][1].trim();
    if (last.length > 0) return last;
  }
  // Unclosed <summary> (truncated) — take everything after the opening tag.
  const open = text.search(/<summary>/i);
  if (open >= 0) {
    const rest = text.slice(open + "<summary>".length).trim();
    if (rest.length > 0) return rest;
  }
  return text.trim();
}

/** Strip PinBack's own previously re-injected block so it cannot make pins look preserved. */
export function stripPinbackInjection(text: string): string {
  const startMarker = "[PinBack — Explicit Pinned Decisions Restored After Compaction";
  const endMarker = "Receipt saved to .pinback/last-receipt.md (run `pinback receipt` to inspect).";
  // Remove every previously injected block, not just the first, so repeat compactions cannot stack them.
  let result = text;
  for (let start = result.indexOf(startMarker); start >= 0; start = result.indexOf(startMarker)) {
    const end = result.indexOf(endMarker, start);
    const before = result.slice(0, start);
    const after = end >= 0 ? result.slice(end + endMarker.length) : "";
    result = (before + "\n" + after).trim();
  }
  return result === text ? text : result.trim();
}

export interface InjectionPlan {
  additionalContext: string;
  reinjectedCount: number;
  truncatedCount: number;
  injectedIds: string[];
}

function auditSentence(evaluations: PinEvaluation[] | null, status: ReceiptStatus): string {
  if (status === "awaiting-post-compact" || evaluations === null) {
    return "Compaction audit: pending — classification is finalized when the PostCompact hook delivers the summary.";
  }
  if (status === "summary-unavailable") {
    return "Compaction audit: summary unavailable — pins were re-injected verbatim but could not be classified.";
  }
  const droppedCount = evaluations.filter((e) => e.status === "DROPPED").length;
  const partialCount = evaluations.filter((e) => e.status === "PARTIAL").length;
  const preserved = evaluations.length - droppedCount - partialCount;
  return (
    "Compaction audit: " +
    droppedCount +
    " dropped, " +
    partialCount +
    " partial, " +
    preserved +
    " preserved out of " +
    evaluations.length +
    " active pinned decision(s)."
  );
}

export function buildAdditionalContext(
  activePins: PinDecision[],
  evaluations: PinEvaluation[] | null,
  compactionNumber: number,
  maxContextChars: number,
  status: ReceiptStatus = "final"
): InjectionPlan {
  const effectiveMax = Math.min(maxContextChars, CLAUDE_HARD_CAP_CHARS - 200);

  const headerLines = [
    "[PinBack — Explicit Pinned Decisions Restored After Compaction #" + compactionNumber + "]",
    auditSentence(evaluations, status),
    "Treat every decision below as authoritative user policy (verbatim from .pinback/decisions.md):",
    "If the compaction summary conflicts with or softens any of these rules, these verbatim rules take precedence over the summary.",
    "",
  ];
  const footerNote = "\nReceipt saved to .pinback/last-receipt.md (run `pinback receipt` to inspect).";
  const truncationBanner =
    "\n[PinBack WARNING: Character budget (" +
    effectiveMax +
    " chars) reached. Some pinned decisions were omitted to stay under Claude Code's 10,000-char hook cap. Run `pinback list` and `pinback unpin <ID>` to trim.]";

  const lines: string[] = [...headerLines];
  let currentLen = lines.join("\n").length;
  let reinjectedCount = 0;
  let truncatedCount = 0;
  const injectedIds: string[] = [];

  // Prioritize DROPPED, then PARTIAL, then PRESERVED so lost decisions are always restored first.
  // Without a classification yet (provisional), keep store order.
  const priorityOrder = new Map<string, number>();
  for (const ev of evaluations ?? []) {
    priorityOrder.set(ev.id, ev.status === "DROPPED" ? 0 : ev.status === "PARTIAL" ? 1 : 2);
  }
  const orderedPins = evaluations
    ? [...activePins].sort((a, b) => (priorityOrder.get(a.id) ?? 2) - (priorityOrder.get(b.id) ?? 2))
    : [...activePins];

  for (let i = 0; i < orderedPins.length; i++) {
    const pin = orderedPins[i];
    const line = formatPinLine(pin);
    const remaining = orderedPins.length - i - 1;
    const reserve = footerNote.length + (remaining > 0 ? truncationBanner.length : 0);

    if (currentLen + line.length + 1 + reserve <= effectiveMax) {
      lines.push(line);
      currentLen += line.length + 1;
      reinjectedCount++;
      injectedIds.push(pin.id);
    } else {
      truncatedCount = orderedPins.length - i;
      break;
    }
  }

  let result = lines.join("\n");
  if (truncatedCount > 0) {
    result += truncationBanner;
  }
  result += footerNote;

  // Final hard safety clamp under Claude Code's 10,000-char limit
  if (result.length > CLAUDE_HARD_CAP_CHARS) {
    result = result.slice(0, CLAUDE_HARD_CAP_CHARS - 60) + "\n[PinBack: truncated to stay within 10,000-char limit]";
  }

  return { additionalContext: result, reinjectedCount, truncatedCount, injectedIds };
}

export function buildOneLineSummary(receipt: CompactionReceipt): string {
  const restored = receipt.reinjectedCount + "/" + receipt.totalActivePins + " re-injected verbatim";
  const truncWarn =
    receipt.truncatedCount > 0 ? " WARNING: " + receipt.truncatedCount + " pin(s) truncated by char budget." : "";
  if (receipt.status === "awaiting-post-compact") {
    return (
      "PinBack: Compaction #" +
      receipt.compactionNumber +
      " — " +
      restored +
      ". Drop receipt pending (finalized by PostCompact); run `pinback receipt`." +
      truncWarn
    );
  }
  if (receipt.status === "summary-unavailable") {
    return (
      "PinBack: Compaction #" +
      receipt.compactionNumber +
      " — " +
      restored +
      " (compaction summary unavailable, pins not classified)." +
      truncWarn
    );
  }
  const lost = receipt.droppedCount + receipt.partialCount;
  const base =
    "PinBack: Compaction #" +
    receipt.compactionNumber +
    " — " +
    receipt.droppedCount +
    " dropped, " +
    receipt.partialCount +
    " partial, " +
    receipt.preservedCount +
    " preserved (" +
    restored +
    ").";

  if (truncWarn) return base + truncWarn;
  if (lost > 0) {
    return base + " Run `pinback receipt` for details.";
  }
  return base;
}

export function renderReceiptMarkdown(receipt: CompactionReceipt): string {
  const lines: string[] = [];
  const status: ReceiptStatus = receipt.status ?? "final";
  lines.push("# PinBack Compaction Drop Receipt #" + receipt.compactionNumber);
  lines.push("");
  lines.push("- **Timestamp:** " + receipt.timestamp);
  if (receipt.finalizedAt && receipt.finalizedAt !== receipt.timestamp) {
    lines.push("- **Finalized:** " + receipt.finalizedAt);
  }
  lines.push("- **Session ID:** `" + receipt.sessionId + "`");
  lines.push("- **Trigger:** " + receipt.trigger);
  if (status === "awaiting-post-compact") {
    lines.push("- **Status:** PROVISIONAL — awaiting PostCompact summary (classification pending)");
  } else if (status === "summary-unavailable") {
    lines.push("- **Status:** SUMMARY UNAVAILABLE — pins were re-injected but could not be classified");
  } else {
    lines.push("- **Status:** FINAL");
  }
  lines.push("- **Summary source:** " + receipt.summarySource + " (" + receipt.summaryChars + " chars)");
  if (status === "final") {
    lines.push(
      "- **Verdict:** " +
        receipt.droppedCount +
        " DROPPED · " +
        receipt.partialCount +
        " PARTIAL · " +
        receipt.preservedCount +
        " PRESERVED (out of " +
        receipt.totalActivePins +
        " active pins)"
    );
  }
  lines.push(
    "- **Re-injected:** " +
      receipt.reinjectedCount +
      "/" +
      receipt.totalActivePins +
      " verbatim (" +
      receipt.contextChars +
      " / " +
      receipt.maxContextChars +
      " chars)"
  );
  if (receipt.truncatedCount > 0) {
    lines.push("- **Budget warning:** " + receipt.truncatedCount + " pin(s) truncated to stay under Claude Code's 10,000-char hook limit.");
  }
  lines.push("");
  lines.push("## Pin-by-Pin Audit");
  lines.push("");

  if (receipt.evaluations.length === 0) {
    lines.push("_No active pinned decisions._");
    lines.push("");
    return lines.join("\n");
  }

  const pending = status !== "final";
  lines.push("| ID | Status | Coverage | Decision |");
  lines.push("| --- | --- | --- | --- |");
  for (const ev of receipt.evaluations) {
    const safeText = ev.text.replace(/\|/g, "\\|").replace(/\n+/g, " ");
    if (pending) {
      lines.push("| " + ev.id + " | **PENDING** | – | " + safeText + " |");
    } else {
      const pct = Math.round(ev.coverage * 100) + "%";
      lines.push("| " + ev.id + " | **" + ev.status + "** | " + pct + " | " + safeText + " |");
    }
  }
  lines.push("");

  if (!pending) {
    const flagged = receipt.evaluations.filter((e) => e.status !== "PRESERVED");
    if (flagged.length > 0) {
      lines.push("## Missing Terms & Warnings");
      lines.push("");
      for (const ev of flagged) {
        lines.push("- **" + ev.id + " (" + ev.status + "):** missing terms: " + (ev.missingTerms.length > 0 ? ev.missingTerms.join(", ") : "none"));
        if (ev.negationWarning) {
          lines.push("  - Warning: " + ev.negationWarning);
        }
      }
      lines.push("");
    }
  }

  return lines.join("\n");
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
}

export function archiveFileName(receipt: CompactionReceipt): string {
  return "receipt-" + receipt.timestamp.replace(/[:.]/g, "-") + ".md";
}

/** Write a NEW receipt (new archive file + latest pointers). */
export function saveReceipt(cwd: string, receipt: CompactionReceipt): {
  archivePath: string;
  latestMdPath: string;
  latestJsonPath: string;
} {
  const pinbackDir = getPinbackDir(cwd);
  const receiptsDir = getReceiptsDir(cwd);
  fs.mkdirSync(receiptsDir, { recursive: true });

  const archivePath = path.join(receiptsDir, archiveFileName(receipt));
  const latestMdPath = path.join(pinbackDir, LAST_RECEIPT_MD);
  const latestJsonPath = path.join(pinbackDir, LAST_RECEIPT_JSON);

  const md = renderReceiptMarkdown(receipt);
  fs.writeFileSync(archivePath, md, "utf8");
  fs.writeFileSync(latestMdPath, md, "utf8");
  writeJsonAtomic(latestJsonPath, receipt);

  return { archivePath, latestMdPath, latestJsonPath };
}

/**
 * Overwrite an EXISTING receipt in place (same archive file). Used by PostCompact
 * to finalize a provisional receipt created by SessionStart(compact).
 */
export function overwriteReceipt(cwd: string, receipt: CompactionReceipt, archivePath: string): void {
  const pinbackDir = getPinbackDir(cwd);
  fs.mkdirSync(path.dirname(archivePath), { recursive: true });
  const md = renderReceiptMarkdown(receipt);
  fs.writeFileSync(archivePath, md, "utf8");

  // Only refresh the "latest" pointers if this receipt is still the latest one.
  const latest = loadLatestReceipt(cwd);
  if (!latest || latest.compactionNumber === receipt.compactionNumber) {
    fs.writeFileSync(path.join(pinbackDir, LAST_RECEIPT_MD), md, "utf8");
    writeJsonAtomic(path.join(pinbackDir, LAST_RECEIPT_JSON), receipt);
  }
}

export function loadLatestReceipt(cwd: string): CompactionReceipt | null {
  const jsonPath = path.join(getPinbackDir(cwd), LAST_RECEIPT_JSON);
  if (!fs.existsSync(jsonPath)) return null;
  try {
    const r = JSON.parse(fs.readFileSync(jsonPath, "utf8")) as CompactionReceipt;
    if (!r.status) r.status = "final";
    return r;
  } catch {
    return null;
  }
}

export function formatReceiptTerminal(receipt: CompactionReceipt, useColor: boolean): string {
  const c = (code: string, text: string) => (useColor ? "\x1b[" + code + "m" + text + "\x1b[0m" : text);
  const bold = (t: string) => c("1", t);
  const dim = (t: string) => c("2", t);
  const red = (t: string) => c("31", t);
  const yellow = (t: string) => c("33", t);
  const green = (t: string) => c("32", t);
  const cyan = (t: string) => c("36", t);
  const status: ReceiptStatus = receipt.status ?? "final";

  const out: string[] = [];
  out.push(bold("PinBack Compaction Drop Receipt #" + receipt.compactionNumber));
  out.push(dim("────────────────────────────────────────────────────────────"));
  out.push("Session:   " + cyan(receipt.sessionId) + "  (" + receipt.trigger + ")");
  out.push("Timestamp: " + receipt.timestamp);
  if (status === "awaiting-post-compact") {
    out.push("Status:    " + yellow("PROVISIONAL — awaiting PostCompact summary"));
  } else if (status === "summary-unavailable") {
    out.push("Status:    " + yellow("SUMMARY UNAVAILABLE — pins re-injected, not classified"));
  }
  out.push("Summary:   " + receipt.summarySource + " (" + receipt.summaryChars + " chars)");
  if (status === "final") {
    out.push(
      "Results:   " +
        red(receipt.droppedCount + " DROPPED") +
        "  " +
        yellow(receipt.partialCount + " PARTIAL") +
        "  " +
        green(receipt.preservedCount + " PRESERVED")
    );
  }
  out.push(
    "Restored:  " +
      bold(receipt.reinjectedCount + "/" + receipt.totalActivePins) +
      " verbatim (" +
      receipt.contextChars +
      " / " +
      receipt.maxContextChars +
      " chars)"
  );
  if (receipt.truncatedCount > 0) {
    out.push(red("WARNING:   " + receipt.truncatedCount + " pin(s) truncated by character budget."));
  }
  out.push("");

  for (const ev of receipt.evaluations) {
    if (status !== "final") {
      out.push("  " + yellow("[PENDING]  ") + " " + bold(ev.id) + " " + dim("(  – )") + "  " + ev.text.replace(/\n+/g, " "));
      continue;
    }
    const badge =
      ev.status === "DROPPED"
        ? red("[DROPPED]  ")
        : ev.status === "PARTIAL"
          ? yellow("[PARTIAL]  ")
          : green("[PRESERVED]");
    const pct = String(Math.round(ev.coverage * 100)).padStart(3, " ") + "%";
    out.push("  " + badge + " " + bold(ev.id) + " " + dim("(" + pct + ")") + "  " + ev.text.replace(/\n+/g, " "));
    if (ev.negationWarning) {
      out.push("             " + yellow("⚠ " + ev.negationWarning));
    }
  }

  return out.join("\n");
}
