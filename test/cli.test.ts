import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const CLI_PATH = path.resolve(process.cwd(), "dist/src/cli.js");

function runCli(args: string[], cwd: string, stdin?: string) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    input: stdin,
    encoding: "utf8",
  });
}

test("CLI end-to-end smoke test: init -> pin -> supersede -> hook -> receipt -> audit -> doctor -> uninstall", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pinback-cli-"));
  try {
    // init
    let r = runCli(["init", "--bin", "pinback"], dir);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes("PinBack initialized"));

    // pin
    r = runCli(["pin", "Never modify migrations under db/migrations/.", "--tag", "db"], dir);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes("Pinned D-001"));

    r = runCli(["pin", "Use PostgreSQL advisory locks for worker deduplication."], dir);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes("Pinned D-002"));

    // list
    r = runCli(["list"], dir);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes("D-001 [db]"));
    assert.ok(r.stdout.includes("D-002"));

    // hook pre-compact -> post-compact -> session-start(compact)
    r = runCli(
      ["hook", "pre-compact"],
      dir,
      JSON.stringify({ session_id: "cli-sess-1", cwd: dir, trigger: "auto" })
    );
    assert.equal(r.status, 0, r.stderr);

    r = runCli(
      ["hook", "post-compact"],
      dir,
      JSON.stringify({
        session_id: "cli-sess-1",
        cwd: dir,
        trigger: "auto",
        compact_summary: "We decided to use PostgreSQL advisory locks for worker deduplication.",
      })
    );
    assert.equal(r.status, 0, r.stderr);

    r = runCli(
      ["hook", "session-start"],
      dir,
      JSON.stringify({ session_id: "cli-sess-1", cwd: dir, source: "compact" })
    );
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.hookSpecificOutput.hookEventName, "SessionStart");
    assert.ok(out.hookSpecificOutput.additionalContext.includes("Never modify migrations under db/migrations/."));
    assert.ok(out.systemMessage.includes("1 dropped"));

    // receipt
    r = runCli(["receipt", "--no-color"], dir);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes("[DROPPED]"));
    assert.ok(r.stdout.includes("[PRESERVED]"));

    // audit (read-only)
    const transcriptPath = path.join(dir, "sample.jsonl");
    fs.writeFileSync(
      transcriptPath,
      JSON.stringify({
        type: "user",
        message: { role: "user", content: "Do not touch the legacy billing adapter under any circumstances." },
      }) + "\n",
      "utf8"
    );
    r = runCli(["audit", transcriptPath], dir);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes('pinback pin "Do not touch the legacy billing adapter under any circumstances."'));

    // doctor (all 5 checks PASS now that receipt exists)
    r = runCli(["doctor"], dir);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!r.stdout.includes("[FAIL]"));
    assert.ok(!r.stdout.includes("[WARN]"));

    // malformed stdin to hook must still exit 0 (never block Claude Code)
    r = runCli(["hook", "session-start"], dir, "{not-valid-json");
    assert.equal(r.status, 0);

    // uninstall
    r = runCli(["uninstall"], dir);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes("Removed 3 PinBack hook(s)"));
    assert.ok(fs.existsSync(path.join(dir, ".pinback", "decisions.md")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
