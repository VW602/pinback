import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  addPin,
  calculateBudget,
  getActiveDecisions,
  getDecisionsPath,
  loadStore,
  parseDecisionsMarkdown,
  serializeDecisionsMarkdown,
  supersedeDecision,
  unpinDecision,
} from "../src/store.js";

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pinback-store-"));
}

test("store CRUD: pin, list, unpin, supersede with Markdown round-trip", () => {
  const dir = makeTempDir();
  try {
    const p1 = addPin(dir, "Never use Prisma ORM; write parameterized raw SQL.", {
      tags: ["db", "architecture"],
    });
    assert.equal(p1.decision.id, "D-001");
    assert.equal(p1.decision.status, "active");
    assert.deepEqual(p1.decision.tags, ["db", "architecture"]);

    const p2 = addPin(dir, "Keep all API responses strictly backwards-compatible with v1 clients.");
    assert.equal(p2.decision.id, "D-002");

    const sup = supersedeDecision(dir, "D-001", "Use Drizzle ORM with explicit SQL migrations only.");
    assert.equal(sup.oldDecision.status, "superseded");
    assert.equal(sup.oldDecision.supersededBy, "D-003");
    assert.equal(sup.newDecision.id, "D-003");
    assert.equal(sup.newDecision.supersedes, "D-001");
    assert.deepEqual(sup.newDecision.tags, ["db", "architecture"]);

    const unp = unpinDecision(dir, "2");
    assert.equal(unp.decision.id, "D-002");
    assert.equal(unp.decision.status, "unpinned");

    const reloaded = loadStore(dir);
    assert.equal(reloaded.decisions.length, 3);
    const active = getActiveDecisions(reloaded);
    assert.equal(active.length, 1);
    assert.equal(active[0].id, "D-003");
    assert.equal(active[0].text, "Use Drizzle ORM with explicit SQL migrations only.");

    const budget = calculateBudget(reloaded);
    assert.equal(budget.activeCount, 1);
    assert.ok(budget.usedChars > 0 && budget.usedChars < budget.maxChars);
    assert.equal(budget.exceeded, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("store Markdown round-trip preserves multi-line text, pipes, headings, and quotes", () => {
  const dir = makeTempDir();
  try {
    const trickyText = [
      "Do not modify `migrations/001_init.sql` | keep checksums identical.",
      "## Not a heading when inside a pin",
      "> Keep quoted text intact",
      'Use "strict" mode everywhere.',
    ].join("\n");

    const { decision } = addPin(dir, trickyText, { tags: ["edge-case"] });
    const raw = fs.readFileSync(getDecisionsPath(dir), "utf8");
    const parsed = parseDecisionsMarkdown(raw);

    assert.equal(parsed.decisions.length, 1);
    assert.equal(parsed.decisions[0].id, decision.id);
    assert.equal(parsed.decisions[0].text, trickyText);

    // Re-serialize and re-parse to verify exact idempotence
    const reparsed = parseDecisionsMarkdown(serializeDecisionsMarkdown(parsed));
    assert.deepEqual(reparsed, parsed);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
