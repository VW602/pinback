#!/usr/bin/env node
import * as path from "node:path";
import {
  addPin,
  calculateBudget,
  getActiveDecisions,
  loadStore,
  supersedeDecision,
  unpinDecision,
} from "./store.js";
import { initProject, runDoctor, uninstallProject } from "./claude-setup.js";
import { handlePostCompact, handlePreCompact, handleSessionStart } from "./hooks.js";
import { formatReceiptTerminal, loadLatestReceipt } from "./receipt.js";
import { auditTranscript } from "./transcript.js";

const VERSION = "1.0.0";

function printHelp(): void {
  console.log(`PinBack v${VERSION} — Explicit decision pinning & Compaction Drop Receipts for Claude Code

Usage:
  pinback init [--bin <cmd>] [--cwd <dir>]
      Initialize .pinback/decisions.md, install /pin, /unpin, /pins slash commands,
      and safely merge compaction hooks into .claude/settings.json.

  pinback pin "<decision>" [--tag <tag>] [--supersedes <ID>]
      Pin an explicit decision verbatim to .pinback/decisions.md.

  pinback unpin <ID>
      Mark a pinned decision inactive (keeps history, stops re-injection).

  pinback supersede <OLD_ID> "<new decision>" [--tag <tag>]
      Atomically mark <OLD_ID> superseded and pin the replacement decision.

  pinback list [--all] [--json]
      List active (or all) pinned decisions and character budget usage.

  pinback receipt [--latest] [--json] [--no-color]
      Show the latest verifiable Compaction Drop Receipt.

  pinback audit <transcript.jsonl> [--json]
      Read-only, opt-in scan of a Claude Code transcript for unpinned directives.
      Never modifies .pinback/decisions.md or auto-injects anything.

  pinback doctor [--json]
      Verify store, hooks, slash commands, character budget, and receipt state.

  pinback uninstall [--purge]
      Remove PinBack hooks from .claude/settings.json and PinBack's generated
      /pin, /unpin, /pins slash commands. Keeps .pinback/ (decisions.md, receipts)
      unless --purge is passed.

  pinback hook <pre-compact|post-compact|session-start>
      Internal hook entrypoints invoked by Claude Code via stdin JSON.

Options:
  --cwd <dir>     Run against a specific project directory (default: process.cwd())
  -h, --help      Show this help message
  -v, --version   Show version
`);
}

function readAllStdin(): Promise<string> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve("");
      return;
    }
    const chunks: Buffer[] = [];
    process.stdin.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", () => resolve(""));
  });
}

function parseFlags(args: string[]): { positional: string[]; flags: Map<string, string[]> } {
  const positional: string[] = [];
  const flags = new Map<string, string[]>();
  const booleanFlags = new Set(["all", "json", "latest", "no-color", "help", "version", "h", "v", "purge"]);

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx !== -1) {
        const key = arg.slice(2, eqIdx);
        const val = arg.slice(eqIdx + 1);
        flags.set(key, [...(flags.get(key) ?? []), val]);
      } else {
        const key = arg.slice(2);
        if (booleanFlags.has(key) || i + 1 >= args.length || args[i + 1].startsWith("-")) {
          flags.set(key, [...(flags.get(key) ?? []), "true"]);
        } else {
          flags.set(key, [...(flags.get(key) ?? []), args[++i]]);
        }
      }
    } else if (arg === "-h") {
      flags.set("help", ["true"]);
    } else if (arg === "-v") {
      flags.set("version", ["true"]);
    } else {
      positional.push(arg);
    }
  }

  return { positional, flags };
}

function getFlag(flags: Map<string, string[]>, key: string): string | undefined {
  const vals = flags.get(key);
  return vals && vals.length > 0 ? vals[vals.length - 1] : undefined;
}

function hasFlag(flags: Map<string, string[]>, key: string): boolean {
  return flags.has(key);
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  const { positional, flags } = parseFlags(rawArgs);

  if (hasFlag(flags, "version")) {
    console.log(VERSION);
    return;
  }
  if (hasFlag(flags, "help") || positional.length === 0) {
    printHelp();
    return;
  }

  const cwd = path.resolve(getFlag(flags, "cwd") ?? process.cwd());
  const command = positional[0];

  switch (command) {
    case "init": {
      const commandPrefix = getFlag(flags, "bin") ?? "npx -y pinback";
      const res = initProject(cwd, { commandPrefix });
      console.log("PinBack initialized in " + cwd);
      console.log("  Decisions store: " + res.decisionsPath + (res.decisionsCreated ? " (created)" : " (preserved)"));
      console.log("  Claude hooks:    " + res.settingsPath + (res.hooksUpdated ? " (updated)" : " (already configured)"));
      if (res.settingsBackupPath) {
        console.log("  Settings backup: " + res.settingsBackupPath);
      }
      console.log("  Slash commands:  /pin, /unpin, /pins in .claude/commands/ (use: " + commandPrefix + ")");
      if (res.slashCommandsSkipped.length > 0) {
        console.log(
          "  Skipped (existing file not generated by PinBack, left untouched): " +
            res.slashCommandsSkipped.map((p) => path.basename(p)).join(", ")
        );
      }
      return;
    }

    case "pin": {
      const text = positional.slice(1).join(" ").trim();
      if (!text) {
        console.error('Error: Provide a decision string. Example: pinback pin "Never use ORM; write raw SQL."');
        process.exitCode = 1;
        return;
      }
      const tags = flags.get("tag") ?? [];
      const supersedes = getFlag(flags, "supersedes");
      const { decision, store } = addPin(cwd, text, { tags, supersedes });
      const budget = calculateBudget(store);
      console.log("Pinned " + decision.id + (decision.supersedes ? " (supersedes " + decision.supersedes + ")" : "") + ":");
      console.log("  " + decision.text);
      console.log("Budget: " + budget.usedChars + " / " + budget.maxChars + " chars (" + budget.activeCount + " active)");
      if (budget.exceeded) {
        console.warn("WARNING: Active pins exceed character budget. Some pins will be truncated on re-injection.");
      }
      return;
    }

    case "unpin": {
      const id = positional[1];
      if (!id) {
        console.error("Error: Provide a decision ID. Example: pinback unpin D-001");
        process.exitCode = 1;
        return;
      }
      const { decision, store } = unpinDecision(cwd, id);
      const budget = calculateBudget(store);
      console.log("Unpinned " + decision.id + " (history preserved in .pinback/decisions.md).");
      console.log("Budget: " + budget.usedChars + " / " + budget.maxChars + " chars (" + budget.activeCount + " active)");
      return;
    }

    case "supersede": {
      const oldId = positional[1];
      const newText = positional.slice(2).join(" ").trim();
      if (!oldId || !newText) {
        console.error('Error: Usage: pinback supersede <OLD_ID> "<new decision>"');
        process.exitCode = 1;
        return;
      }
      const tags = flags.get("tag") ?? [];
      const { oldDecision, newDecision, store } = supersedeDecision(cwd, oldId, newText, { tags });
      const budget = calculateBudget(store);
      console.log("Superseded " + oldDecision.id + " -> " + newDecision.id + ":");
      console.log("  " + newDecision.text);
      console.log("Budget: " + budget.usedChars + " / " + budget.maxChars + " chars (" + budget.activeCount + " active)");
      return;
    }

    case "list": {
      const store = loadStore(cwd);
      const showAll = hasFlag(flags, "all");
      const items = showAll ? store.decisions : getActiveDecisions(store);
      const budget = calculateBudget(store);

      if (hasFlag(flags, "json")) {
        console.log(JSON.stringify({ budget, decisions: items }, null, 2));
        return;
      }

      if (items.length === 0) {
        console.log(
          showAll
            ? 'No pinned decisions yet. Run `pinback pin "<decision>"`.'
            : 'No active pinned decisions. Run `pinback pin "<decision>"` or `pinback list --all`.'
        );
        return;
      }

      for (const d of items) {
        const tagStr = d.tags.length > 0 ? " [" + d.tags.join(", ") + "]" : "";
        const statusStr = showAll ? " (" + d.status + ")" : "";
        const supStr = d.supersededBy ? " -> " + d.supersededBy : "";
        console.log(d.id + statusStr + tagStr + supStr + ": " + d.text.replace(/\n+/g, " "));
      }
      console.log("");
      console.log(
        "Budget: " +
          budget.usedChars +
          " / " +
          budget.maxChars +
          " chars (" +
          budget.percent +
          "%, " +
          budget.activeCount +
          " active; Claude Code hard cap " +
          budget.hardCapChars +
          ")"
      );
      return;
    }

    case "receipt": {
      const receipt = loadLatestReceipt(cwd);
      if (!receipt) {
        console.log("No compaction receipt found yet in " + path.join(cwd, ".pinback"));
        return;
      }
      if (hasFlag(flags, "json")) {
        console.log(JSON.stringify(receipt, null, 2));
        return;
      }
      const useColor =
        !hasFlag(flags, "no-color") && process.stdout.isTTY === true && !process.env.NO_COLOR;
      console.log(formatReceiptTerminal(receipt, useColor));
      return;
    }

    case "audit": {
      const transcriptArg = positional[1];
      if (!transcriptArg) {
        console.error("Error: Provide a Claude Code .jsonl transcript path. Example: pinback audit session.jsonl");
        process.exitCode = 1;
        return;
      }
      const transcriptPath = path.resolve(cwd, transcriptArg);
      const store = loadStore(cwd);
      const activePins = getActiveDecisions(store);
      const suggestions = auditTranscript(transcriptPath, activePins);

      if (hasFlag(flags, "json")) {
        console.log(JSON.stringify({ transcriptPath, suggestionCount: suggestions.length, suggestions }, null, 2));
        return;
      }

      if (suggestions.length === 0) {
        console.log("Audit complete (read-only): no unpinned directives found in " + path.basename(transcriptPath) + ".");
        return;
      }

      console.log(
        "Audit complete (read-only — nothing was pinned or injected). Found " +
          suggestions.length +
          " unpinned directive candidate(s):"
      );
      console.log("");
      for (const s of suggestions) {
        console.log("  Line " + s.lineNumber + " [" + s.matchedPattern + "]: " + s.directive);
        console.log("    -> " + s.suggestedCommand);
      }
      return;
    }

    case "doctor": {
      const checks = runDoctor(cwd);
      if (hasFlag(flags, "json")) {
        console.log(JSON.stringify({ cwd, checks }, null, 2));
      } else {
        console.log("PinBack Doctor (" + cwd + ")");
        for (const ch of checks) {
          console.log("  [" + ch.status.padEnd(4, " ") + "] " + ch.name + " — " + ch.detail);
        }
      }
      if (checks.some((c) => c.status === "FAIL")) {
        process.exitCode = 1;
      }
      return;
    }

    case "uninstall": {
      const purge = hasFlag(flags, "purge");
      const res = uninstallProject(cwd, { purge });
      if (res.removedCount === 0) {
        console.log("No PinBack hooks found in " + res.settingsPath);
      } else {
        console.log("Removed " + res.removedCount + " PinBack hook(s) from " + res.settingsPath);
        if (res.settingsBackupPath) {
          console.log("  Backup saved: " + res.settingsBackupPath);
        }
      }
      if (res.slashCommandsRemoved.length > 0) {
        console.log("  Removed PinBack slash command(s): " + res.slashCommandsRemoved.map((p) => path.basename(p)).join(", "));
      }
      if (res.slashCommandsKept.length > 0) {
        console.log("  Kept user-modified slash command(s): " + res.slashCommandsKept.map((p) => path.basename(p)).join(", "));
      }
      if (purge) {
        console.log(
          res.purgedPaths.length > 0
            ? "  Purged .pinback/ (decisions and receipts deleted)."
            : "  Nothing to purge: .pinback/ not found."
        );
      } else {
        console.log("  Preserved .pinback/ (including decisions.md and receipts). Use --purge to delete it.");
      }
      console.log("  All non-PinBack hooks were left untouched.");
      return;
    }

    case "hook": {
      const sub = positional[1];
      const stdin = await readAllStdin();
      try {
        if (sub === "pre-compact") {
          const res = handlePreCompact(stdin, cwd);
          if (res.warning) console.error(res.warning);
          return;
        }
        if (sub === "post-compact") {
          const res = handlePostCompact(stdin, cwd);
          if (res.warning) console.error(res.warning);
          return;
        }
        if (sub === "session-start") {
          const res = handleSessionStart(stdin, cwd);
          if (res.warning) console.error(res.warning);
          if (res.output) {
            process.stdout.write(JSON.stringify(res.output) + "\n");
          }
          return;
        }
        console.error("PinBack hook: unknown subcommand '" + (sub ?? "") + "' (expected pre-compact, post-compact, or session-start).");
      } catch (err) {
        // Never crash or block Claude Code on hook errors — exit 0 with stderr warning
        console.error("PinBack hook soft error: " + (err instanceof Error ? err.message : String(err)));
      }
      return;
    }

    default: {
      console.error("Unknown command: " + command);
      console.error("Run `pinback --help` for usage.");
      process.exitCode = 1;
    }
  }
}

main().catch((err) => {
  console.error("Error: " + (err instanceof Error ? err.message : String(err)));
  process.exitCode = 1;
});
