import * as fs from "node:fs";
import type { AuditSuggestion, PinDecision } from "./types.js";
import { evaluatePinAgainstSummary } from "./matcher.js";

interface RawTranscriptRecord {
  type?: string;
  role?: string;
  summary?: string;
  compact_summary?: string;
  isCompactSummary?: boolean;
  isMeta?: boolean;
  content?: unknown;
  message?: {
    role?: string;
    content?: unknown;
  };
}

function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === "string") {
        parts.push(block);
      } else if (block && typeof block === "object") {
        const obj = block as Record<string, unknown>;
        if (obj.type === "text" && typeof obj.text === "string") {
          parts.push(obj.text);
        }
      }
    }
    return parts.join("\n");
  }
  return "";
}

export function extractLatestCompactionSummary(transcriptPath: string): string | null {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return null;
  }

  let raw: string;
  try {
    raw = fs.readFileSync(transcriptPath, "utf8");
  } catch {
    return null;
  }

  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  let latestSummary: string | null = null;

  for (const line of lines) {
    let rec: RawTranscriptRecord;
    try {
      rec = JSON.parse(line) as RawTranscriptRecord;
    } catch {
      continue;
    }

    if (typeof rec.compact_summary === "string" && rec.compact_summary.trim().length > 0) {
      latestSummary = rec.compact_summary.trim();
      continue;
    }

    if (rec.type === "summary" && typeof rec.summary === "string" && rec.summary.trim().length > 0) {
      latestSummary = rec.summary.trim();
      continue;
    }

    if (rec.isCompactSummary) {
      const txt = extractTextContent(rec.message?.content ?? rec.content).trim();
      if (txt.length > 0) {
        latestSummary = txt;
        continue;
      }
    }

    // Claude Code also emits a synthetic user message beginning with "This session is being continued from a previous conversation"
    const msgText = extractTextContent(rec.message?.content ?? rec.content).trim();
    if (
      msgText.length > 0 &&
      (msgText.startsWith("This session is being continued from a previous conversation") ||
        msgText.includes("Summary of the conversation so far"))
    ) {
      latestSummary = msgText;
    }
  }

  return latestSummary;
}

const DIRECTIVE_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "never", regex: /\bnever\s+[a-z0-9_./:-]+/i },
  { label: "do not / don't", regex: /\b(?:do\s+not|don't|dont)\s+(?:use|touch|modify|change|edit|delete|remove|add|commit|push|migrate|upgrade|rewrite|break)\b/i },
  { label: "always", regex: /\balways\s+(?:use|keep|return|validate|run|check|write|prefer)\b/i },
  { label: "must / must not", regex: /\bmust\s+(?:not\s+)?(?:use|be|keep|stay|run|have|remain|support)\b/i },
  { label: "only use", regex: /\bonly\s+(?:use|touch|modify|edit|allow)\b/i },
  { label: "stick to / keep using", regex: /\b(?:stick\s+to|keep\s+using|do\s+not\s+switch)\b/i },
];

function shellEscapeDoubleQuotes(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "\\$").replace(/`/g, "\\`");
}

function splitIntoCandidateSentences(text: string): string[] {
  return text
    .replace(/\r\n/g, "\n")
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.replace(/^[-*•\s]+/, "").trim())
    .filter((s) => s.length >= 16 && s.length <= 240);
}

/**
 * Strictly read-only, opt-in audit of a Claude Code .jsonl transcript.
 * Finds unpinned user directives and returns copy-pasteable `pinback pin` suggestions.
 * NEVER mutates .pinback/decisions.md or auto-injects anything.
 */
export function auditTranscript(transcriptPath: string, activePins: PinDecision[]): AuditSuggestion[] {
  if (!fs.existsSync(transcriptPath)) {
    throw new Error("Transcript file not found: " + transcriptPath);
  }

  const raw = fs.readFileSync(transcriptPath, "utf8");
  const lines = raw.split(/\r?\n/);
  const suggestions: AuditSuggestion[] = [];
  const seenDirectives = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    let rec: RawTranscriptRecord;
    try {
      rec = JSON.parse(line) as RawTranscriptRecord;
    } catch {
      continue;
    }

    if (rec.isMeta || rec.isCompactSummary) continue;

    const role = rec.message?.role ?? rec.role ?? rec.type;
    if (role !== "user") continue;

    const text = extractTextContent(rec.message?.content ?? rec.content).trim();
    if (!text) continue;
    if (text.startsWith("This session is being continued from a previous conversation")) continue;
    if (text.startsWith("/pin") || text.startsWith("/unpin") || text.startsWith("/pins")) continue;

    for (const sentence of splitIntoCandidateSentences(text)) {
      const matched = DIRECTIVE_PATTERNS.find((p) => p.regex.test(sentence));
      if (!matched) continue;

      const normKey = sentence.toLowerCase().replace(/\s+/g, " ");
      if (seenDirectives.has(normKey)) continue;

      // Skip if an active pin already covers this directive
      const alreadyPinned = activePins.some((pin) => {
        const evalResult = evaluatePinAgainstSummary(pin, sentence);
        return evalResult.status === "PRESERVED" || evalResult.coverage >= 0.65;
      });
      if (alreadyPinned) continue;

      seenDirectives.add(normKey);
      suggestions.push({
        lineNumber: i + 1,
        directive: sentence,
        matchedPattern: matched.label,
        suggestedCommand: 'pinback pin "' + shellEscapeDoubleQuotes(sentence) + '"',
      });
    }
  }

  return suggestions;
}
