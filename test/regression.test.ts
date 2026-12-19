import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const CLI_PATH = path.resolve(process.cwd(), "dist/src/cli.js");
// Path-based --bin that does NOT contain the word "pinback" anywhere (the live-test failure case).
const CUSTOM_BIN = 'node "' + CLI_PATH + '"';

function runCli(args: string[], cwd: string, stdin?: string) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], { cwd, input: stdin, encoding: "utf8" });
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function backups(dir: string): string[] {
  const claude = path.join(dir, ".claude");
  return fs.existsSync(claude) ? fs.readdirSync(claude).filter((f) => f.startsWith("settings.json.pinback-backup-")) : [];
}

function pinbackHookCount(settings: any, event: string): number {
  const groups = settings.hooks?.[event] ?? [];
  return groups.reduce(
    (sum: number, g: any) =>
      sum + (g.hooks ?? []).filter((h: any) => /hook (pre-compact|post-compact|session-start)( # pinback)?$/.test(h.command)).length,
    0
  );
}

test("custom path-based --bin: init -> second init (idempotent, no extra backup) -> doctor -> slash commands -> uninstall", () => {
  assert.ok(!CUSTOM_BIN.includes("pinback hook"));
  const dir = makeTempDir("pinback-bin-");
  try {
    fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
    const settingsPath = path.join(dir, ".claude", "settings.json");
    fs.writeFileSync(
      settingsPath,
      JSON.stringify(
        { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo dummy" }] }] } },
        null,
        2
      ) + "\n"
    );

    // init
    let r = runCli(["init", "--bin", CUSTOM_BIN], dir);
    assert.equal(r.status, 0, r.stderr);
    let s = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    assert.equal(pinbackHookCount(s, "PreCompact"), 1);
    assert.equal(pinbackHookCount(s, "PostCompact"), 1);
    assert.equal(pinbackHookCount(s, "SessionStart"), 1);
    assert.ok(s.hooks.PreCompact[0].hooks[0].command.endsWith("hook pre-compact # pinback"));
    assert.equal(backups(dir).length, 1, "first init backs up the pre-existing settings once");

    // slash commands use the resolved --bin
    for (const [file, sub] of [["pin.md", 'pin "$ARGUMENTS"'], ["unpin.md", 'unpin "$ARGUMENTS"'], ["pins.md", "list $ARGUMENTS"]] as const) {
      const content = fs.readFileSync(path.join(dir, ".claude", "commands", file), "utf8");
      assert.ok(content.includes(CUSTOM_BIN + " " + sub), file + " should invoke the custom --bin");
      assert.ok(content.includes("<!-- pinback:generated-slash-command -->"));
    }

    // doctor PASS on hooks
    r = runCli(["pin", "Never modify migrations."], dir);
    assert.equal(r.status, 0, r.stderr);
    r = runCli(["doctor", "--json"], dir);
    const checks = JSON.parse(r.stdout).checks;
    assert.equal(checks.find((c: any) => c.name === "claude-hooks").status, "PASS");
    assert.equal(checks.find((c: any) => c.name === "slash-commands").status, "PASS");

    // second init: idempotent, no duplicates, no new backup
    const before = fs.readFileSync(settingsPath, "utf8");
    r = runCli(["init", "--bin", CUSTOM_BIN], dir);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.readFileSync(settingsPath, "utf8"), before);
    s = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    assert.equal(pinbackHookCount(s, "PreCompact"), 1);
    assert.equal(pinbackHookCount(s, "PostCompact"), 1);
    assert.equal(pinbackHookCount(s, "SessionStart"), 1);
    assert.equal(backups(dir).length, 1, "second init must not create another backup");

    // changing --bin replaces the hooks in place (still exactly one each) and rewrites slash commands
    const NEW_BIN = 'node "' + CLI_PATH + '" --cwd .';
    r = runCli(["init", "--bin", NEW_BIN], dir);
    assert.equal(r.status, 0, r.stderr);
    s = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    assert.equal(pinbackHookCount(s, "PreCompact"), 1);
    assert.equal(pinbackHookCount(s, "PostCompact"), 1);
    assert.equal(pinbackHookCount(s, "SessionStart"), 1);
    assert.ok(s.hooks.PreCompact[0].hooks[0].command.startsWith(NEW_BIN));
    assert.ok(fs.readFileSync(path.join(dir, ".claude", "commands", "pins.md"), "utf8").includes(NEW_BIN + " list"));
    assert.equal(backups(dir).length, 2, "a real settings change creates exactly one more backup");

    // uninstall removes PinBack hooks + generated slash commands, keeps dummy hook and decisions
    r = runCli(["uninstall"], dir);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes("Removed 3 PinBack hook(s)"), r.stdout);
    s = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    assert.equal(pinbackHookCount(s, "PreCompact"), 0);
    assert.equal(pinbackHookCount(s, "PostCompact"), 0);
    assert.equal(pinbackHookCount(s, "SessionStart"), 0);
    assert.equal(s.hooks.PreToolUse[0].hooks[0].command, "echo dummy");
    for (const file of ["pin.md", "unpin.md", "pins.md"]) {
      assert.ok(!fs.existsSync(path.join(dir, ".claude", "commands", file)), file + " should be removed");
    }
    assert.ok(fs.existsSync(path.join(dir, ".pinback", "decisions.md")), "decisions preserved by default");

    // --purge deletes .pinback
    r = runCli(["uninstall", "--purge"], dir);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(path.join(dir, ".pinback")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy 1.0.0 hooks (no # pinback tag) and legacy slash commands are still detected and removed", () => {
  const dir = makeTempDir("pinback-legacy-");
  try {
    fs.mkdirSync(path.join(dir, ".claude", "commands"), { recursive: true });
    const settingsPath = path.join(dir, ".claude", "settings.json");
    fs.writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          hooks: {
            PreCompact: [{ hooks: [{ type: "command", command: "npx --yes pinback hook pre-compact" }] }],
            PostCompact: [{ hooks: [{ type: "command", command: "npx --yes pinback hook post-compact" }] }],
            SessionStart: [{ matcher: "compact", hooks: [{ type: "command", command: "npx --yes pinback hook session-start" }] }],
          },
        },
        null,
        2
      ) + "\n"
    );
    fs.writeFileSync(
      path.join(dir, ".claude", "commands", "pin.md"),
      "---\ndescription: x\n---\n\nPin the following decision verbatim using PinBack:\n"
    );
    // A user file with the same name but unrelated content must be kept.
    fs.writeFileSync(path.join(dir, ".claude", "commands", "pins.md"), "my own pins command\n");

    let r = runCli(["init", "--bin", CUSTOM_BIN], dir);
    assert.equal(r.status, 0, r.stderr);
    const s = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    assert.equal(pinbackHookCount(s, "PreCompact"), 1);
    assert.equal(pinbackHookCount(s, "SessionStart"), 1);
    assert.ok(!JSON.stringify(s).includes("npx --yes pinback hook"), "legacy entries replaced, not duplicated");

    r = runCli(["uninstall"], dir);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(path.join(dir, ".claude", "commands", "pin.md")));
    assert.ok(fs.existsSync(path.join(dir, ".claude", "commands", "pins.md")), "user-owned file kept");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const LIVE_SUMMARY =
  "<analysis>\nThe user wants billing work. Scratchpad mentions nothing relevant about decisions.\n</analysis>\n\n" +
  "<summary>\n1. Primary Request: refactor the billing worker.\n" +
  "2. Decisions: the migrations folder stays untouched (db/migrations/ must not be modified).\n" +
  "3. Current Work: editing src/billing/worker.ts.\n</summary>";

function receiptFiles(dir: string): string[] {
  const d = path.join(dir, ".pinback", "receipts");
  return fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.endsWith(".md")).sort() : [];
}

test("real Claude Code 2.1.339 ordering: PreCompact -> SessionStart(compact) -> PostCompact finalizes the single receipt", () => {
  const dir = makeTempDir("pinback-order-");
  try {
    runCli(["pin", "The db/migrations/ folder stays untouched; do not modify migration files."], dir);
    runCli(["pin", "Always use strict TypeScript with no implicit any."], dir);
    const transcriptPath = path.join(dir, "live.jsonl");
    fs.writeFileSync(
      transcriptPath,
      JSON.stringify({ type: "user", message: { role: "user", content: "Refactor the billing worker." } }) + "\n"
    );
    const t0 = new Date("2026-12-19T01:02:46.800Z");

    // 1. PreCompact
    let r = runCli(
      ["hook", "pre-compact"],
      dir,
      JSON.stringify({ session_id: "live-1", transcript_path: transcriptPath, cwd: dir, hook_event_name: "PreCompact", trigger: "manual", custom_instructions: null })
    );
    assert.equal(r.status, 0, r.stderr);

    // 2. SessionStart(compact) fires BEFORE PostCompact; no summary available anywhere yet.
    r = runCli(
      ["hook", "session-start"],
      dir,
      JSON.stringify({ session_id: "live-1", transcript_path: transcriptPath, cwd: dir, hook_event_name: "SessionStart", source: "compact", model: "claude" })
    );
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.hookSpecificOutput.hookEventName, "SessionStart");
    const ctx: string = out.hookSpecificOutput.additionalContext;
    assert.ok(ctx.includes("The db/migrations/ folder stays untouched; do not modify migration files."));
    assert.ok(ctx.includes("Always use strict TypeScript with no implicit any."));
    assert.ok(ctx.length <= 10000);
    assert.ok(!/dropped/i.test(ctx.split("\n")[1]) || ctx.includes("pending"), "provisional context must not claim drops");

    let receipt = JSON.parse(fs.readFileSync(path.join(dir, ".pinback", "last-receipt.json"), "utf8"));
    assert.equal(receipt.status, "awaiting-post-compact");
    assert.equal(receiptFiles(dir).length, 1);
    const provisionalArchive = receiptFiles(dir)[0];
    r = runCli(["receipt", "--no-color"], dir);
    assert.ok(r.stdout.includes("PROVISIONAL"), r.stdout);
    assert.ok(r.stdout.includes("[PENDING]"));
    assert.ok(!r.stdout.includes("[DROPPED]"), "provisional receipt must not mark pins DROPPED");
    void t0;

    // 3. PostCompact arrives ~53ms later with <analysis> + <summary> blocks.
    r = runCli(
      ["hook", "post-compact"],
      dir,
      JSON.stringify({ session_id: "live-1", transcript_path: transcriptPath, cwd: dir, hook_event_name: "PostCompact", trigger: "manual", compact_summary: LIVE_SUMMARY, prompt_id: "p1", scratchpad_dir: "/tmp/x" })
    );
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), "", "PostCompact must not print hook output");

    receipt = JSON.parse(fs.readFileSync(path.join(dir, ".pinback", "last-receipt.json"), "utf8"));
    assert.equal(receipt.status, "final");
    assert.equal(receipt.summarySource, "post-compact");
    assert.equal(receipt.compactionNumber, 1);
    assert.deepEqual(receiptFiles(dir), [provisionalArchive], "receipt finalized in place, no duplicate file");
    const byId = new Map(receipt.evaluations.map((e: any) => [e.id, e.status]));
    assert.equal(byId.get("D-001"), "PRESERVED");
    assert.equal(byId.get("D-002"), "DROPPED");

    r = runCli(["receipt", "--no-color"], dir);
    assert.ok(r.stdout.includes("Summary:   post-compact ("), r.stdout);
    assert.ok(r.stdout.includes("[PRESERVED]"));
    assert.ok(r.stdout.includes("[DROPPED]"));
    const archiveMd = fs.readFileSync(path.join(dir, ".pinback", "receipts", provisionalArchive), "utf8");
    assert.ok(archiveMd.includes("post-compact"));
    assert.equal(archiveMd, fs.readFileSync(path.join(dir, ".pinback", "last-receipt.md"), "utf8"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("<analysis> scratchpad text cannot create false PRESERVED hits", () => {
  const dir = makeTempDir("pinback-analysis-");
  try {
    runCli(["pin", "Always use strict TypeScript with no implicit any."], dir);
    runCli(
      ["hook", "pre-compact"],
      dir,
      JSON.stringify({ session_id: "s", cwd: dir, trigger: "auto" })
    );
    runCli(["hook", "session-start"], dir, JSON.stringify({ session_id: "s", cwd: dir, source: "compact" }));
    runCli(
      ["hook", "post-compact"],
      dir,
      JSON.stringify({
        session_id: "s",
        cwd: dir,
        trigger: "auto",
        compact_summary:
          "<analysis>The user said: Always use strict TypeScript with no implicit any.</analysis>\n<summary>Worked on the billing worker.</summary>",
      })
    );
    const receipt = JSON.parse(fs.readFileSync(path.join(dir, ".pinback", "last-receipt.json"), "utf8"));
    assert.equal(receipt.evaluations[0].status, "DROPPED");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("alternate ordering: PreCompact -> PostCompact -> SessionStart classifies immediately and PostCompact afterwards does not duplicate", () => {
  const dir = makeTempDir("pinback-order2-");
  try {
    runCli(["pin", "The db/migrations/ folder stays untouched; do not modify migration files."], dir);
    runCli(["pin", "Always use strict TypeScript with no implicit any."], dir);
    runCli(["hook", "pre-compact"], dir, JSON.stringify({ session_id: "alt-1", cwd: dir, trigger: "auto" }));
    runCli(
      ["hook", "post-compact"],
      dir,
      JSON.stringify({ session_id: "alt-1", cwd: dir, trigger: "auto", compact_summary: LIVE_SUMMARY })
    );
    const r = runCli(["hook", "session-start"], dir, JSON.stringify({ session_id: "alt-1", cwd: dir, source: "compact" }));
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.ok(out.hookSpecificOutput.additionalContext.includes("Always use strict TypeScript with no implicit any."));
    let receipt = JSON.parse(fs.readFileSync(path.join(dir, ".pinback", "last-receipt.json"), "utf8"));
    assert.equal(receipt.status, "final");
    assert.equal(receipt.summarySource, "post-compact");
    assert.equal(receipt.preservedCount, 1);
    assert.equal(receipt.droppedCount, 1);
    assert.equal(receiptFiles(dir).length, 1);

    // A stale PostCompact snapshot must not be reused by the NEXT compaction's SessionStart.
    runCli(["hook", "pre-compact"], dir, JSON.stringify({ session_id: "alt-1", cwd: dir, trigger: "auto" }));
    runCli(["hook", "session-start"], dir, JSON.stringify({ session_id: "alt-1", cwd: dir, source: "compact" }));
    receipt = JSON.parse(fs.readFileSync(path.join(dir, ".pinback", "last-receipt.json"), "utf8"));
    assert.equal(receipt.compactionNumber, 2);
    assert.equal(receipt.status, "awaiting-post-compact");
    assert.equal(receiptFiles(dir).length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("older compaction summary in the transcript is not mistaken for the current one", () => {
  const dir = makeTempDir("pinback-stale-");
  try {
    runCli(["pin", "Always use strict TypeScript with no implicit any."], dir);
    const transcriptPath = path.join(dir, "s.jsonl");
    fs.writeFileSync(
      transcriptPath,
      JSON.stringify({ isCompactSummary: true, message: { role: "user", content: "Always use strict TypeScript with no implicit any." } }) + "\n"
    );
    runCli(["hook", "pre-compact"], dir, JSON.stringify({ session_id: "st", transcript_path: transcriptPath, cwd: dir, trigger: "auto" }));
    runCli(["hook", "session-start"], dir, JSON.stringify({ session_id: "st", transcript_path: transcriptPath, cwd: dir, source: "compact" }));
    const receipt = JSON.parse(fs.readFileSync(path.join(dir, ".pinback", "last-receipt.json"), "utf8"));
    assert.equal(receipt.status, "awaiting-post-compact");
    assert.equal(receipt.summarySource, "none");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
