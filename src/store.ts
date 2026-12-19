import * as fs from "node:fs";
import * as path from "node:path";
import type { BudgetUsage, PinDecision, PinStatus, PinStoreData } from "./types.js";

export const PINBACK_DIR = ".pinback";
export const DECISIONS_FILENAME = "decisions.md";
export const DEFAULT_MAX_CONTEXT_CHARS = 8500;
export const CLAUDE_HARD_CAP_CHARS = 10000;

export function getPinbackDir(cwd: string): string {
  return path.join(cwd, PINBACK_DIR);
}

export function getDecisionsPath(cwd: string): string {
  return path.join(getPinbackDir(cwd), DECISIONS_FILENAME);
}

export function createEmptyStore(maxContextChars = DEFAULT_MAX_CONTEXT_CHARS): PinStoreData {
  return {
    version: 1,
    maxContextChars,
    decisions: [],
  };
}

function escapeBlockquote(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => (line.length === 0 ? ">" : "> " + line))
    .join("\n");
}

function unescapeBlockquote(lines: string[]): string {
  return lines
    .map((line) => {
      if (line.startsWith("> ")) return line.slice(2);
      if (line === ">") return "";
      if (line.startsWith(">")) return line.slice(1);
      return line;
    })
    .join("\n")
    .trim();
}

export function serializeDecisionsMarkdown(store: PinStoreData): string {
  const out: string[] = [];
  out.push("# PinBack Decisions");
  out.push("");
  out.push("<!-- pinback:version=" + store.version + " max_context_chars=" + store.maxContextChars + " -->");
  out.push("<!-- Managed by PinBack (https://github.com/VW602/pinback). Explicit pinned decisions only. -->");
  out.push("");

  if (store.decisions.length === 0) {
    out.push('_No decisions pinned yet. Run `pinback pin "<decision>"` or use `/pin` in Claude Code._');
    out.push("");
    return out.join("\n");
  }

  for (const d of store.decisions) {
    out.push("## " + d.id + " [" + d.status + "]");
    out.push("- created_at: " + d.createdAt);
    if (d.updatedAt) out.push("- updated_at: " + d.updatedAt);
    if (d.tags.length > 0) out.push("- tags: " + d.tags.join(", "));
    if (d.supersedes) out.push("- supersedes: " + d.supersedes);
    if (d.supersededBy) out.push("- superseded_by: " + d.supersededBy);
    out.push("");
    out.push(escapeBlockquote(d.text));
    out.push("");
  }

  return out.join("\n");
}

export function parseDecisionsMarkdown(raw: string): PinStoreData {
  const store = createEmptyStore();
  const metaMatch = raw.match(/<!--\s*pinback:version=(\d+)(?:\s+max_context_chars=(\d+))?\s*-->/);
  if (metaMatch) {
    store.version = Number(metaMatch[1]) || 1;
    if (metaMatch[2]) {
      const parsedMax = Number(metaMatch[2]);
      if (Number.isFinite(parsedMax) && parsedMax >= 500 && parsedMax <= CLAUDE_HARD_CAP_CHARS) {
        store.maxContextChars = parsedMax;
      }
    }
  }

  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  let current: PinDecision | null = null;
  let quoteLines: string[] = [];

  const flush = () => {
    if (!current) return;
    current.text = unescapeBlockquote(quoteLines);
    if (current.text.length > 0) {
      store.decisions.push(current);
    }
    current = null;
    quoteLines = [];
  };

  for (const line of lines) {
    const headerMatch = line.match(/^##\s+(D-\d+)\s+\[(active|superseded|unpinned)\]\s*$/);
    if (headerMatch) {
      flush();
      current = {
        id: headerMatch[1],
        status: headerMatch[2] as PinStatus,
        text: "",
        createdAt: new Date(0).toISOString(),
        tags: [],
      };
      continue;
    }

    if (!current) continue;

    if (line.startsWith(">")) {
      quoteLines.push(line);
      continue;
    }

    const fieldMatch = line.match(/^-\s+([a-z_]+):\s*(.*)$/);
    if (fieldMatch && quoteLines.length === 0) {
      const key = fieldMatch[1];
      const val = fieldMatch[2].trim();
      if (key === "created_at") current.createdAt = val;
      else if (key === "updated_at") current.updatedAt = val;
      else if (key === "tags") {
        current.tags = val
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean);
      } else if (key === "supersedes") current.supersedes = val;
      else if (key === "superseded_by") current.supersededBy = val;
    }
  }

  flush();
  return store;
}

export function loadStore(cwd: string): PinStoreData {
  const filePath = getDecisionsPath(cwd);
  if (!fs.existsSync(filePath)) {
    return createEmptyStore();
  }
  const raw = fs.readFileSync(filePath, "utf8");
  return parseDecisionsMarkdown(raw);
}

export function saveStore(cwd: string, store: PinStoreData): string {
  const dir = getPinbackDir(cwd);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = getDecisionsPath(cwd);
  const content = serializeDecisionsMarkdown(store);
  fs.writeFileSync(filePath, content, "utf8");
  return filePath;
}

export function nextDecisionId(decisions: PinDecision[]): string {
  let maxNum = 0;
  for (const d of decisions) {
    const m = d.id.match(/^D-(\d+)$/);
    if (m) {
      const n = Number(m[1]);
      if (n > maxNum) maxNum = n;
    }
  }
  return "D-" + String(maxNum + 1).padStart(3, "0");
}

export function normalizeId(rawId: string): string {
  const trimmed = rawId.trim().toUpperCase();
  if (/^D-\d+$/.test(trimmed)) {
    const num = Number(trimmed.slice(2));
    return "D-" + String(num).padStart(3, "0");
  }
  if (/^\d+$/.test(trimmed)) {
    return "D-" + String(Number(trimmed)).padStart(3, "0");
  }
  return trimmed;
}

export function addPin(
  cwd: string,
  text: string,
  options: { tags?: string[]; supersedes?: string; now?: Date } = {}
): { decision: PinDecision; store: PinStoreData } {
  const cleanText = text.trim();
  if (!cleanText) {
    throw new Error("Decision text cannot be empty.");
  }

  const store = loadStore(cwd);
  const nowIso = (options.now ?? new Date()).toISOString();
  const id = nextDecisionId(store.decisions);

  let supersedesId: string | undefined;
  if (options.supersedes) {
    supersedesId = normalizeId(options.supersedes);
    const prev = store.decisions.find((d) => d.id === supersedesId);
    if (!prev) {
      throw new Error("Cannot supersede unknown decision ID: " + supersedesId);
    }
    prev.status = "superseded";
    prev.supersededBy = id;
    prev.updatedAt = nowIso;
  }

  const tags = (options.tags ?? [])
    .flatMap((t) => t.split(","))
    .map((t) => t.trim())
    .filter(Boolean);

  const decision: PinDecision = {
    id,
    status: "active",
    text: cleanText,
    createdAt: nowIso,
    tags: Array.from(new Set(tags)),
    ...(supersedesId ? { supersedes: supersedesId } : {}),
  };

  store.decisions.push(decision);
  saveStore(cwd, store);
  return { decision, store };
}

export function unpinDecision(
  cwd: string,
  rawId: string,
  now: Date = new Date()
): { decision: PinDecision; store: PinStoreData } {
  const id = normalizeId(rawId);
  const store = loadStore(cwd);
  const found = store.decisions.find((d) => d.id === id);
  if (!found) {
    throw new Error("Decision not found: " + id);
  }
  if (found.status === "unpinned") {
    return { decision: found, store };
  }
  found.status = "unpinned";
  found.updatedAt = now.toISOString();
  saveStore(cwd, store);
  return { decision: found, store };
}

export function supersedeDecision(
  cwd: string,
  oldRawId: string,
  newText: string,
  options: { tags?: string[]; now?: Date } = {}
): { oldDecision: PinDecision; newDecision: PinDecision; store: PinStoreData } {
  const oldId = normalizeId(oldRawId);
  const existing = loadStore(cwd).decisions.find((d) => d.id === oldId);
  if (!existing) {
    throw new Error("Decision not found: " + oldId);
  }
  const mergedTags = options.tags && options.tags.length > 0 ? options.tags : existing.tags;
  const { decision: newDecision, store } = addPin(cwd, newText, {
    tags: mergedTags,
    supersedes: oldId,
    now: options.now,
  });
  const oldDecision = store.decisions.find((d) => d.id === oldId)!;
  return { oldDecision, newDecision, store };
}

export function getActiveDecisions(store: PinStoreData): PinDecision[] {
  return store.decisions.filter((d) => d.status === "active");
}

export function formatPinLine(d: PinDecision): string {
  const tagSuffix = d.tags.length > 0 ? " [" + d.tags.join(", ") + "]" : "";
  return "- **" + d.id + "**" + tagSuffix + ": " + d.text.replace(/\n+/g, " ");
}

export function calculateBudget(store: PinStoreData): BudgetUsage {
  const active = getActiveDecisions(store);
  const overhead = 380;
  const bodyChars = active.reduce((sum, d) => sum + formatPinLine(d).length + 1, 0);
  const usedChars = active.length === 0 ? 0 : overhead + bodyChars;
  const maxChars = Math.min(store.maxContextChars, CLAUDE_HARD_CAP_CHARS);
  return {
    usedChars,
    maxChars,
    hardCapChars: CLAUDE_HARD_CAP_CHARS,
    activeCount: active.length,
    exceeded: usedChars > maxChars,
    percent: maxChars > 0 ? Math.min(999, Math.round((usedChars / maxChars) * 100)) : 0,
  };
}
