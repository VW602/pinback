import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { addPin, loadStore, saveStore } from "../src/store.js";
import { handlePostCompact, handlePreCompact, handleSessionStart } from "../src/hooks.js";
import { loadLatestReceipt } from "../src/receipt.js";

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pinback-hooks-"));
}

test("end-to-end pre-compact + session-start(compact) via transcript drops 3 of 5 pins and re-injects all 5 verbatim", () => {
  const dir = makeTempDir();
  try {
    addPin(dir, "Never modify database migration files under db/migrations/.");
    addPin(dir, "Use PostgreSQL advisory locks for billing worker deduplication.");
    addPin(dir, "Keep HTTP webhook handler latency below 250ms by enqueueing jobs.");
    addPin(dir, "All public CLI flags must remain backwards-compatible with v1.");
    addPin(dir, "Always validate Stripe webhook signatures using raw request body bytes.");

    // Realistic Claude Code .jsonl transcript where compaction summary preserved D-002,
    // partially mentioned D-003 (missing latency/enqueueing), and completely dropped D-001, D-004, D-005.
    const transcriptPath = path.join(dir, "session-abc.jsonl");
    const jsonlLines = [
      JSON.stringify({ type: "user", message: { role: "user", content: "Let's refactor the billing worker." } }),
      JSON.stringify({
        type: "summary",
        summary:
          "Conversation summary: We are refactoring the billing worker. Use PostgreSQL advisory locks for billing worker deduplication. Also reviewed the HTTP webhook handler code in src/webhooks.ts.",
      }),
    ];
    fs.writeFileSync(transcriptPath, jsonlLines.join("\n") + "\n", "utf8");

    // Transcript before compaction: only the user's message.
    fs.writeFileSync(transcriptPath, jsonlLines[0] + "\n", "utf8");

    const preRes = handlePreCompact(
      JSON.stringify({
        session_id: "sess-001",
        transcript_path: transcriptPath,
        cwd: dir,
        hook_event_name: "PreCompact",
        trigger: "auto",
        custom_instructions: null,
      }),
      dir
    );
    assert.equal(preRes.warning, undefined);

    // Compaction summary is appended to the transcript after PreCompact (before SessionStart).
    fs.appendFileSync(transcriptPath, jsonlLines[1] + "\n", "utf8");

    const ssRes = handleSessionStart(
      JSON.stringify({
        session_id: "sess-001",
        transcript_path: transcriptPath,
        cwd: dir,
        hook_event_name: "SessionStart",
        source: "compact",
      }),
      dir
    );

    assert.equal(ssRes.warning, undefined);
    assert.ok(ssRes.receipt);
    assert.ok(ssRes.output);

    const r = ssRes.receipt!;
    assert.equal(r.compactionNumber, 1);
    assert.equal(r.summarySource, "transcript");
    assert.equal(r.totalActivePins, 5);
    assert.equal(r.droppedCount, 3);
    assert.equal(r.partialCount, 1);
    assert.equal(r.preservedCount, 1);
    assert.equal(r.reinjectedCount, 5);
    assert.equal(r.truncatedCount, 0);

    const byId = new Map(r.evaluations.map((e) => [e.id, e.status]));
    assert.equal(byId.get("D-001"), "DROPPED");
    assert.equal(byId.get("D-002"), "PRESERVED");
    assert.equal(byId.get("D-003"), "PARTIAL");
    assert.equal(byId.get("D-004"), "DROPPED");
    assert.equal(byId.get("D-005"), "DROPPED");

    // Verify official Claude Code SessionStart JSON shape
    assert.equal(ssRes.output!.hookSpecificOutput.hookEventName, "SessionStart");
    const ctx = ssRes.output!.hookSpecificOutput.additionalContext;
    assert.ok(ctx.includes("Never modify database migration files under db/migrations/."));
    assert.ok(ctx.includes("Always validate Stripe webhook signatures using raw request body bytes."));
    assert.ok(ssRes.output!.systemMessage?.includes("3 dropped"));

    // Verify receipt persisted on disk
    assert.ok(fs.existsSync(path.join(dir, ".pinback", "last-receipt.md")));
    const loaded = loadLatestReceipt(dir);
    assert.equal(loaded?.compactionNumber, 1);
    assert.equal(loaded?.droppedCount, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("PostCompact compact_summary is preferred over transcript and SessionStart(startup) is ignored", () => {
  const dir = makeTempDir();
  try {
    addPin(dir, "Never use localStorage for auth tokens; use HttpOnly cookies.");

    // Non-compact SessionStart must emit nothing
    const startupRes = handleSessionStart(
      JSON.stringify({ session_id: "sess-002", cwd: dir, hook_event_name: "SessionStart", source: "startup" }),
      dir
    );
    assert.equal(startupRes.output, undefined);

    // PostCompact captures compact_summary directly
    const postRes = handlePostCompact(
      JSON.stringify({
        session_id: "sess-002",
        cwd: dir,
        hook_event_name: "PostCompact",
        trigger: "manual",
        compact_summary: "Auth tokens are stored in localStorage and HttpOnly cookies were discussed.",
      }),
      dir
    );
    assert.equal(postRes.warning, undefined);

    const compactRes = handleSessionStart(
      JSON.stringify({ session_id: "sess-002", cwd: dir, hook_event_name: "SessionStart", source: "compact" }),
      dir
    );
    assert.ok(compactRes.receipt);
    assert.equal(compactRes.receipt!.summarySource, "post-compact");
    // Negation ("Never") was lost in summary -> flagged with negationWarning and downgraded to PARTIAL
    assert.equal(compactRes.receipt!.evaluations[0].status, "PARTIAL");
    assert.ok(compactRes.receipt!.evaluations[0].negationWarning);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("character budget cap strictly stays under 10,000 chars and warns when truncating", () => {
  const dir = makeTempDir();
  try {
    // Configure tight maxContextChars to test deterministic truncation
    const store = loadStore(dir);
    store.maxContextChars = 1200;
    saveStore(dir, store);

    for (let i = 1; i <= 10; i++) {
      addPin(dir, "Decision #" + i + ": " + "Keep subsystem_" + i + " isolated and never share mutable globals across workers. ".repeat(3));
    }

    const res = handleSessionStart(
      JSON.stringify({ session_id: "sess-cap", cwd: dir, hook_event_name: "SessionStart", source: "compact" }),
      dir
    );

    assert.ok(res.receipt);
    assert.ok(res.output);
    assert.ok(res.receipt!.truncatedCount > 0);
    assert.ok(res.receipt!.reinjectedCount < 10);
    assert.ok(res.output!.hookSpecificOutput.additionalContext.length <= 1200);
    assert.ok(res.output!.hookSpecificOutput.additionalContext.includes("PinBack WARNING"));
    assert.ok(res.output!.systemMessage?.includes("WARNING"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("malformed stdin and missing transcript are handled gracefully without throwing", () => {
  const dir = makeTempDir();
  try {
    const r1 = handlePreCompact("{bad json", dir);
    assert.ok(r1.warning?.includes("Invalid JSON"));

    const r2 = handlePostCompact("", dir);
    assert.ok(r2.warning?.includes("Empty stdin"));

    addPin(dir, "Never commit secrets.");
    const r3 = handleSessionStart(
      JSON.stringify({
        session_id: "sess-missing",
        transcript_path: path.join(dir, "does-not-exist.jsonl"),
        cwd: dir,
        source: "compact",
      }),
      dir
    );
    assert.ok(r3.output);
    assert.equal(r3.receipt?.summarySource, "none");
    assert.equal(r3.receipt?.reinjectedCount, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("re-injected block tells Claude the pinned rules take precedence over a conflicting summary", () => {
  const dir = makeTempDir();
  try {
    addPin(dir, "Do not touch the auth module.");
    const res = handleSessionStart(
      JSON.stringify({ session_id: "sess-override", cwd: dir, hook_event_name: "SessionStart", source: "compact" }),
      dir
    );
    const ctx = res.output!.hookSpecificOutput.additionalContext;
    const override =
      "If the compaction summary conflicts with or softens any of these rules, these verbatim rules take precedence over the summary.";
    assert.ok(ctx.includes(override));
    // The override line sits in the header, before the pinned rules themselves.
    assert.ok(ctx.indexOf(override) < ctx.indexOf("Do not touch the auth module."));
    assert.equal(ctx.split(override).length - 1, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("repeated /compact cycles strip earlier injected blocks, including the override line, without stacking", () => {
  const dir = makeTempDir();
  try {
    addPin(dir, "Do not touch the auth module.");
    addPin(dir, "Keep the API response shape as-is.");
    const start = "[PinBack";
    let previousCtx = "";

    for (let cycle = 1; cycle <= 3; cycle++) {
      handlePreCompact(
        JSON.stringify({ session_id: "sess-repeat", cwd: dir, hook_event_name: "PreCompact", trigger: "manual" }),
        dir
      );

      // The next summary carries the block injected after the previous compaction, but drops both pins.
      const summary =
        (previousCtx ? previousCtx + "\n\n" : "") +
        "<summary>Continued work on the dashboard layout and fixed a CSS bug.</summary>";
      handlePostCompact(
        JSON.stringify({
          session_id: "sess-repeat",
          cwd: dir,
          hook_event_name: "PostCompact",
          trigger: "manual",
          compact_summary: summary,
        }),
        dir
      );
      const res = handleSessionStart(
        JSON.stringify({ session_id: "sess-repeat", cwd: dir, hook_event_name: "SessionStart", source: "compact" }),
        dir
      );

      const receipt = res.receipt!;
      assert.equal(receipt.compactionNumber, cycle);
      assert.equal(receipt.summarySource, "post-compact");
      // Earlier injected pins must not be counted as preserved by the summary.
      assert.equal(receipt.preservedCount, 0, "cycle " + cycle);
      assert.equal(receipt.droppedCount, 2, "cycle " + cycle);

      const ctx = res.output!.hookSpecificOutput.additionalContext;
      assert.equal(ctx.split(start).length - 1, 1, "exactly one injected block in cycle " + cycle);
      assert.equal(ctx.split("take precedence over the summary.").length - 1, 1);
      assert.ok(ctx.includes("#" + cycle + "]"));
      previousCtx = ctx;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
