import * as fs from "node:fs";
import * as path from "node:path";
import {
  calculateBudget,
  createEmptyStore,
  getDecisionsPath,
  loadStore,
  saveStore,
} from "./store.js";
import { loadLatestReceipt } from "./receipt.js";

/** Legacy marker used by PinBack 1.0.0 when --bin contained the word "pinback". */
const LEGACY_PINBACK_HOOK_MARKER = "pinback hook ";
/** Trailing shell comment appended to every hook command written by init (works in sh, bash, zsh and PowerShell). */
export const PINBACK_HOOK_TAG = "# pinback";
const PINBACK_HOOK_SUBCOMMAND_RE = /(?:^|\s)hook\s+(?:pre-compact|post-compact|session-start)(?:\s+#\s*pinback)?\s*$/;

export const DEFAULT_BIN = "npx -y pinback";
export const SLASH_COMMAND_HEADER = "<!-- pinback:generated-slash-command -->";

interface HookHandlerEntry {
  type: string;
  command?: string;
  [key: string]: unknown;
}

interface HookMatcherGroup {
  matcher?: string;
  hooks?: HookHandlerEntry[];
  [key: string]: unknown;
}

interface ClaudeSettings {
  hooks?: Record<string, HookMatcherGroup[]>;
  [key: string]: unknown;
}

export interface InitResult {
  decisionsPath: string;
  decisionsCreated: boolean;
  settingsPath: string;
  settingsBackupPath?: string;
  hooksUpdated: boolean;
  slashCommandsWritten: string[];
  slashCommandsSkipped: string[];
}

export interface UninstallResult {
  settingsPath: string;
  settingsBackupPath?: string;
  removedCount: number;
  slashCommandsRemoved: string[];
  slashCommandsKept: string[];
  purgedPaths: string[];
}

export interface DoctorCheck {
  name: string;
  status: "PASS" | "WARN" | "FAIL";
  detail: string;
}

export function buildSlashCommands(commandPrefix: string): Record<string, string> {
  return {
    "pin.md": `---
description: Pin an explicit decision verbatim so PinBack restores it after compaction
disable-model-invocation: true
---
${SLASH_COMMAND_HEADER}

Pin the following decision verbatim using PinBack:

\`\`\`bash
${commandPrefix} pin "$ARGUMENTS"
\`\`\`

Run the command above and report the new decision ID and current character budget. Do not alter or paraphrase the user's decision text.
`,
    "unpin.md": `---
description: Unpin a decision ID so PinBack stops re-injecting it after compaction
disable-model-invocation: true
---
${SLASH_COMMAND_HEADER}

Unpin the specified decision ID using PinBack:

\`\`\`bash
${commandPrefix} unpin "$ARGUMENTS"
\`\`\`

Run the command above and confirm which decision was unpinned.
`,
    "pins.md": `---
description: List active PinBack decisions and character budget usage
disable-model-invocation: true
---
${SLASH_COMMAND_HEADER}

List all active pinned decisions using PinBack:

\`\`\`bash
${commandPrefix} list $ARGUMENTS
\`\`\`

Run the command above and display the active pins and character budget cleanly.
`,
  };
}

/** Recognize PinBack-generated slash command files, including 1.0.0 files written without the header. */
function isPinbackSlashCommand(filename: string, content: string): boolean {
  if (content.includes(SLASH_COMMAND_HEADER)) return true;
  const legacySignatures: Record<string, string> = {
    "pin.md": "Pin the following decision verbatim using PinBack:",
    "unpin.md": "Unpin the specified decision ID using PinBack:",
    "pins.md": "List all active pinned decisions using PinBack:",
  };
  const sig = legacySignatures[filename];
  return Boolean(sig) && content.includes(sig);
}

function isPinbackHandler(entry: HookHandlerEntry): boolean {
  if (typeof entry.command !== "string") return false;
  const cmd = entry.command.trim();
  if (/(?:^|\s)#\s*pinback\s*$/.test(cmd)) return true;
  if (cmd.includes(LEGACY_PINBACK_HOOK_MARKER)) return true;
  return PINBACK_HOOK_SUBCOMMAND_RE.test(cmd);
}

function hookCommand(commandPrefix: string, subcommand: string): string {
  return commandPrefix + " hook " + subcommand + " " + PINBACK_HOOK_TAG;
}

function makePinbackGroup(commandPrefix: string, subcommand: string, matcher?: string): HookMatcherGroup {
  const group: HookMatcherGroup = {
    hooks: [
      {
        type: "command",
        command: hookCommand(commandPrefix, subcommand),
      },
    ],
  };
  if (matcher) {
    group.matcher = matcher;
  }
  return group;
}

function hasExactPinbackHook(groups: HookMatcherGroup[] | undefined, command: string, matcher?: string): boolean {
  if (!Array.isArray(groups)) return false;
  return groups.some((g) => {
    const matcherMatches = (g.matcher ?? "") === (matcher ?? "");
    return matcherMatches && Array.isArray(g.hooks) && g.hooks.some((h) => h.type === "command" && h.command === command);
  });
}

function upsertPinbackHook(
  hooksMap: Record<string, HookMatcherGroup[]>,
  eventName: string,
  commandPrefix: string,
  subcommand: string,
  matcher?: string
): boolean {
  const targetCommand = hookCommand(commandPrefix, subcommand);
  const existing = Array.isArray(hooksMap[eventName]) ? hooksMap[eventName] : [];

  if (hasExactPinbackHook(existing, targetCommand, matcher)) {
    // Ensure no stale duplicate PinBack hooks exist for this event
    const pinbackCount = existing.reduce(
      (sum, g) => sum + (Array.isArray(g.hooks) ? g.hooks.filter(isPinbackHandler).length : 0),
      0
    );
    if (pinbackCount === 1) {
      return false;
    }
  }

  // Remove any previous PinBack handlers for this event while preserving all other user hooks
  const cleaned: HookMatcherGroup[] = [];
  for (const group of existing) {
    if (!Array.isArray(group.hooks)) {
      cleaned.push(group);
      continue;
    }
    const remainingHandlers = group.hooks.filter((h) => !isPinbackHandler(h));
    if (remainingHandlers.length > 0) {
      cleaned.push({ ...group, hooks: remainingHandlers });
    }
  }

  cleaned.push(makePinbackGroup(commandPrefix, subcommand, matcher));
  hooksMap[eventName] = cleaned;
  return true;
}

function writeBackup(settingsPath: string, raw: string, now: Date): string {
  const base = settingsPath + ".pinback-backup-" + now.toISOString().replace(/[:.]/g, "-");
  let candidate = base;
  let n = 1;
  while (fs.existsSync(candidate)) {
    candidate = base + "-" + n++;
  }
  fs.writeFileSync(candidate, raw, "utf8");
  return candidate;
}

export function initProject(
  cwd: string,
  options: { commandPrefix?: string; now?: Date } = {}
): InitResult {
  const commandPrefix = (options.commandPrefix ?? DEFAULT_BIN).trim() || DEFAULT_BIN;
  const decisionsPath = getDecisionsPath(cwd);
  let decisionsCreated = false;

  if (!fs.existsSync(decisionsPath)) {
    saveStore(cwd, createEmptyStore());
    decisionsCreated = true;
  }

  // Install Claude Code slash commands in .claude/commands/
  const commandsDir = path.join(cwd, ".claude", "commands");
  fs.mkdirSync(commandsDir, { recursive: true });
  const slashCommandsWritten: string[] = [];
  const slashCommandsSkipped: string[] = [];
  for (const [filename, content] of Object.entries(buildSlashCommands(commandPrefix))) {
    const target = path.join(commandsDir, filename);
    // Rewrite only when missing or different (e.g. --bin changed), so repeated init is a no-op.
    const existingContent = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : null;
    // Never overwrite a user's own command file that happens to share the name.
    if (existingContent !== null && !isPinbackSlashCommand(filename, existingContent)) {
      slashCommandsSkipped.push(target);
      continue;
    }
    if (existingContent !== content) {
      fs.writeFileSync(target, content, "utf8");
      slashCommandsWritten.push(target);
    }
  }

  // Safely merge hooks into .claude/settings.json
  const claudeDir = path.join(cwd, ".claude");
  fs.mkdirSync(claudeDir, { recursive: true });
  const settingsPath = path.join(claudeDir, "settings.json");

  let settings: ClaudeSettings = {};
  let rawExisting: string | null = null;
  if (fs.existsSync(settingsPath)) {
    rawExisting = fs.readFileSync(settingsPath, "utf8");
    try {
      const parsed = JSON.parse(rawExisting) as ClaudeSettings;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(".claude/settings.json must contain a JSON object.");
      }
      settings = parsed;
    } catch (err) {
      throw new Error(
        "Refusing to overwrite malformed .claude/settings.json: " +
          (err instanceof Error ? err.message : String(err))
      );
    }
  }

  const hooksMap: Record<string, HookMatcherGroup[]> =
    settings.hooks && typeof settings.hooks === "object" && !Array.isArray(settings.hooks)
      ? { ...settings.hooks }
      : {};

  upsertPinbackHook(hooksMap, "PreCompact", commandPrefix, "pre-compact");
  upsertPinbackHook(hooksMap, "PostCompact", commandPrefix, "post-compact");
  upsertPinbackHook(hooksMap, "SessionStart", commandPrefix, "session-start", "compact");

  const nextSettings: ClaudeSettings = { ...settings, hooks: hooksMap };
  const nextRaw = JSON.stringify(nextSettings, null, 2) + "\n";
  // Only write (and only back up) when the serialized settings actually change.
  const hooksUpdated = rawExisting === null || rawExisting !== nextRaw;

  let settingsBackupPath: string | undefined;
  if (hooksUpdated) {
    if (rawExisting !== null) {
      settingsBackupPath = writeBackup(settingsPath, rawExisting, options.now ?? new Date());
    }
    fs.writeFileSync(settingsPath, nextRaw, "utf8");
  }

  return {
    decisionsPath,
    decisionsCreated,
    settingsPath,
    settingsBackupPath,
    hooksUpdated,
    slashCommandsWritten,
    slashCommandsSkipped,
  };
}

/**
 * Remove PinBack from a project.
 *  - Always: removes PinBack hooks from .claude/settings.json (other hooks untouched, backup only if changed)
 *    and deletes PinBack-generated .claude/commands/{pin,unpin,pins}.md (only files carrying PinBack's header
 *    or the 1.0.0 PinBack signature; user-edited files without it are kept).
 *  - .pinback/ (including decisions.md and receipts) is preserved unless `purge` is true.
 */
export function uninstallProject(
  cwd: string,
  options: { purge?: boolean; now?: Date } = {}
): UninstallResult {
  const now = options.now ?? new Date();
  const settingsPath = path.join(cwd, ".claude", "settings.json");
  let settingsBackupPath: string | undefined;
  let removedCount = 0;

  if (fs.existsSync(settingsPath)) {
    const raw = fs.readFileSync(settingsPath, "utf8");
    let settings: ClaudeSettings;
    try {
      settings = JSON.parse(raw) as ClaudeSettings;
    } catch (err) {
      throw new Error(
        "Refusing to modify malformed .claude/settings.json: " + (err instanceof Error ? err.message : String(err))
      );
    }
    if (settings.hooks && typeof settings.hooks === "object") {
      const nextHooks: Record<string, HookMatcherGroup[]> = {};
      for (const [eventName, groups] of Object.entries(settings.hooks)) {
        if (!Array.isArray(groups)) {
          nextHooks[eventName] = groups;
          continue;
        }
        const keptGroups: HookMatcherGroup[] = [];
        for (const group of groups) {
          if (!Array.isArray(group.hooks)) {
            keptGroups.push(group);
            continue;
          }
          const keptHandlers = group.hooks.filter((h) => {
            if (isPinbackHandler(h)) {
              removedCount++;
              return false;
            }
            return true;
          });
          if (keptHandlers.length > 0) {
            keptGroups.push({ ...group, hooks: keptHandlers });
          }
        }
        if (keptGroups.length > 0) {
          nextHooks[eventName] = keptGroups;
        }
      }

      if (removedCount > 0) {
        if (Object.keys(nextHooks).length > 0) {
          settings.hooks = nextHooks;
        } else {
          delete settings.hooks;
        }
        const nextRaw = JSON.stringify(settings, null, 2) + "\n";
        if (nextRaw !== raw) {
          settingsBackupPath = writeBackup(settingsPath, raw, now);
          fs.writeFileSync(settingsPath, nextRaw, "utf8");
        }
      }
    }
  }

  // Slash commands generated by PinBack
  const slashCommandsRemoved: string[] = [];
  const slashCommandsKept: string[] = [];
  for (const filename of ["pin.md", "unpin.md", "pins.md"]) {
    const target = path.join(cwd, ".claude", "commands", filename);
    if (!fs.existsSync(target)) continue;
    const content = fs.readFileSync(target, "utf8");
    if (isPinbackSlashCommand(filename, content)) {
      fs.unlinkSync(target);
      slashCommandsRemoved.push(target);
    } else {
      slashCommandsKept.push(target);
    }
  }

  // Optional purge of PinBack state
  const purgedPaths: string[] = [];
  if (options.purge) {
    const pinbackDir = path.join(cwd, ".pinback");
    if (fs.existsSync(pinbackDir)) {
      fs.rmSync(pinbackDir, { recursive: true, force: true });
      purgedPaths.push(pinbackDir);
    }
  }

  return { settingsPath, settingsBackupPath, removedCount, slashCommandsRemoved, slashCommandsKept, purgedPaths };
}

export function runDoctor(cwd: string): DoctorCheck[] {
  const checks: DoctorCheck[] = [];

  // 1. Decisions store
  const decisionsPath = getDecisionsPath(cwd);
  if (fs.existsSync(decisionsPath)) {
    const store = loadStore(cwd);
    const budget = calculateBudget(store);
    checks.push({
      name: "decisions-store",
      status: "PASS",
      detail: ".pinback/decisions.md found (" + budget.activeCount + " active, " + store.decisions.length + " total).",
    });

    // 2. Character budget
    if (budget.exceeded) {
      checks.push({
        name: "char-budget",
        status: "FAIL",
        detail:
          "Active pins exceed budget: " +
          budget.usedChars +
          " / " +
          budget.maxChars +
          " chars (Claude Code hard cap: " +
          budget.hardCapChars +
          "). Unpin obsolete decisions.",
      });
    } else if (budget.percent >= 80) {
      checks.push({
        name: "char-budget",
        status: "WARN",
        detail:
          "Character budget is " +
          budget.percent +
          "% full (" +
          budget.usedChars +
          " / " +
          budget.maxChars +
          " chars).",
      });
    } else {
      checks.push({
        name: "char-budget",
        status: "PASS",
        detail:
          budget.usedChars +
          " / " +
          budget.maxChars +
          " chars used (" +
          budget.percent +
          "% of budget; hard cap " +
          budget.hardCapChars +
          ").",
      });
    }
  } else {
    checks.push({
      name: "decisions-store",
      status: "FAIL",
      detail: ".pinback/decisions.md not found. Run `pinback init`.",
    });
  }

  // 3. Claude Code settings.json hooks
  const settingsPath = path.join(cwd, ".claude", "settings.json");
  if (!fs.existsSync(settingsPath)) {
    checks.push({
      name: "claude-hooks",
      status: "FAIL",
      detail: ".claude/settings.json not found. Run `pinback init`.",
    });
  } else {
    try {
      const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as ClaudeSettings;
      const hooks = settings.hooks ?? {};
      const hasPre =
        Array.isArray(hooks.PreCompact) &&
        hooks.PreCompact.some((g) => Array.isArray(g.hooks) && g.hooks.some(isPinbackHandler));
      const hasPost =
        Array.isArray(hooks.PostCompact) &&
        hooks.PostCompact.some((g) => Array.isArray(g.hooks) && g.hooks.some(isPinbackHandler));
      const hasSessionStart =
        Array.isArray(hooks.SessionStart) &&
        hooks.SessionStart.some(
          (g) => g.matcher === "compact" && Array.isArray(g.hooks) && g.hooks.some(isPinbackHandler)
        );

      if (hasPre && hasPost && hasSessionStart) {
        checks.push({
          name: "claude-hooks",
          status: "PASS",
          detail: "PreCompact, PostCompact, and SessionStart (matcher: compact) hooks wired in .claude/settings.json.",
        });
      } else {
        const missing = [
          !hasPre ? "PreCompact" : null,
          !hasPost ? "PostCompact" : null,
          !hasSessionStart ? "SessionStart(compact)" : null,
        ].filter(Boolean);
        checks.push({
          name: "claude-hooks",
          status: "FAIL",
          detail: "Missing PinBack hook(s) in .claude/settings.json: " + missing.join(", ") + ". Run `pinback init`.",
        });
      }
    } catch (err) {
      checks.push({
        name: "claude-hooks",
        status: "FAIL",
        detail: ".claude/settings.json is invalid JSON: " + (err instanceof Error ? err.message : String(err)),
      });
    }
  }

  // 4. Slash commands
  const expectedCmds = ["pin.md", "unpin.md", "pins.md"];
  const missingCmds = expectedCmds.filter((f) => !fs.existsSync(path.join(cwd, ".claude", "commands", f)));
  if (missingCmds.length === 0) {
    checks.push({
      name: "slash-commands",
      status: "PASS",
      detail: "/pin, /unpin, and /pins installed in .claude/commands/.",
    });
  } else {
    checks.push({
      name: "slash-commands",
      status: "WARN",
      detail: "Missing slash command file(s): " + missingCmds.join(", ") + ". Run `pinback init`.",
    });
  }

  // 5. Latest receipt
  const receipt = loadLatestReceipt(cwd);
  if (receipt && receipt.status === "awaiting-post-compact") {
    checks.push({
      name: "latest-receipt",
      status: "WARN",
      detail:
        "Compaction #" +
        receipt.compactionNumber +
        " receipt is provisional (awaiting PostCompact). If it stays provisional, check that the PostCompact hook is wired.",
    });
  } else if (receipt) {
    checks.push({
      name: "latest-receipt",
      status: "PASS",
      detail:
        "Compaction #" +
        receipt.compactionNumber +
        " recorded (" +
        receipt.droppedCount +
        " dropped, " +
        receipt.partialCount +
        " partial, " +
        receipt.preservedCount +
        " preserved).",
    });
  } else {
    checks.push({
      name: "latest-receipt",
      status: "WARN",
      detail: "No compaction receipt recorded yet. Run a Claude Code compaction (/compact) to verify end-to-end.",
    });
  }

  return checks;
}
