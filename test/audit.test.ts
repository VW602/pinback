import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { addPin, getActiveDecisions, getDecisionsPath, loadStore } from "../src/store.js";
import { auditTranscript } from "../src/transcript.js";

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pinback-audit-"));
}

test("audit suggests unpinned directives, skips already-pinned ones, and NEVER mutates decisions.md", () => {
  const dir = makeTempDir();
  try {
    addPin(dir, "Never modify database migration files under db/migrations/.");
    const beforeContent = fs.readFileSync(getDecisionsPath(dir), "utf8");

    const transcriptPath = path.join(dir, "session.jsonl");
    const lines = [
      JSON.stringify({
        type: "user",
        message: { role: "user", content: "Never modify database migration files under db/migrations/." },
      }),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: "Please do not touch the legacy billing adapter. Always return ISO-8601 UTC timestamps.",
        },
      }),
      JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: "Sure, I will never use eval() either." },
      }),
      JSON.stringify({
        type: "user",
        isCompactSummary: true,
        message: { role: "user", content: "Never include compact summary lines in audit suggestions." },
      }),
      JSON.stringify({
        type: "user",
        message: { role: "user", content: "/pin Always keep tests deterministic." },
      }),
    ];
    fs.writeFileSync(transcriptPath, lines.join("\n") + "\n", "utf8");

    const activePins = getActiveDecisions(loadStore(dir));
    const suggestions = auditTranscript(transcriptPath, activePins);

    assert.equal(suggestions.length, 2);
    assert.ok(suggestions.some((s) => s.directive.includes("do not touch the legacy billing adapter")));
    assert.ok(suggestions.some((s) => s.directive.includes("Always return ISO-8601 UTC timestamps")));
    assert.ok(suggestions.every((s) => s.suggestedCommand.startsWith('pinback pin "')));

    // Confirm strictly read-only
    const afterContent = fs.readFileSync(getDecisionsPath(dir), "utf8");
    assert.equal(afterContent, beforeContent);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
