import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { initProject, runDoctor, uninstallProject } from "../src/claude-setup.js";
import { addPin, getDecisionsPath, loadStore } from "../src/store.js";

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pinback-setup-"));
}

test("init safely merges into existing .claude/settings.json, backs up, is idempotent, and uninstall preserves user hooks & pins", () => {
  const dir = makeTempDir();
  try {
    const claudeDir = path.join(dir, ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    const settingsPath = path.join(claudeDir, "settings.json");

    const existingSettings = {
      permissions: { allow: ["Read"] },
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [{ type: "command", command: "echo user-pre-tool" }],
          },
        ],
        SessionStart: [
          {
            matcher: "startup",
            hooks: [{ type: "command", command: "echo user-startup" }],
          },
        ],
      },
    };
    fs.writeFileSync(settingsPath, JSON.stringify(existingSettings, null, 2) + "\n", "utf8");

    const init1 = initProject(dir, { commandPrefix: "pinback" });
    assert.equal(init1.decisionsCreated, true);
    assert.equal(init1.hooksUpdated, true);
    assert.ok(init1.settingsBackupPath && fs.existsSync(init1.settingsBackupPath));
    assert.equal(init1.slashCommandsWritten.length, 3);

    // Verify existing hooks and permissions preserved
    const after1 = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    assert.deepEqual(after1.permissions, { allow: ["Read"] });
    assert.equal(after1.hooks.PreToolUse.length, 1);
    assert.equal(after1.hooks.PreToolUse[0].hooks[0].command, "echo user-pre-tool");
    assert.equal(after1.hooks.SessionStart.length, 2);
    assert.equal(after1.hooks.PreCompact.length, 1);
    assert.equal(after1.hooks.PostCompact.length, 1);

    // Idempotency: running init twice does NOT duplicate hooks or overwrite decisions
    addPin(dir, "Always use Node built-in test runner.");
    const init2 = initProject(dir, { commandPrefix: "pinback" });
    assert.equal(init2.decisionsCreated, false);
    assert.equal(init2.hooksUpdated, false);
    assert.equal(init2.settingsBackupPath, undefined);
    const after2 = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    assert.equal(after2.hooks.SessionStart.length, 2);
    assert.equal(after2.hooks.PreCompact.length, 1);
    assert.equal(after2.hooks.PostCompact.length, 1);

    // Doctor checks PASS on store, budget, hooks, slash-commands (WARN on receipt since none yet)
    const checks = runDoctor(dir);
    assert.equal(checks.find((c) => c.name === "decisions-store")?.status, "PASS");
    assert.equal(checks.find((c) => c.name === "claude-hooks")?.status, "PASS");
    assert.equal(checks.find((c) => c.name === "slash-commands")?.status, "PASS");
    assert.equal(checks.find((c) => c.name === "latest-receipt")?.status, "WARN");

    // Uninstall removes only PinBack hooks, preserves user hooks AND .pinback/decisions.md
    const uninst = uninstallProject(dir);
    assert.equal(uninst.removedCount, 3);
    assert.ok(uninst.settingsBackupPath && fs.existsSync(uninst.settingsBackupPath));

    const afterUninst = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    assert.equal(afterUninst.hooks.PreToolUse.length, 1);
    assert.equal(afterUninst.hooks.SessionStart.length, 1);
    assert.equal(afterUninst.hooks.SessionStart[0].hooks[0].command, "echo user-startup");
    assert.equal(afterUninst.hooks.PreCompact, undefined);
    assert.equal(afterUninst.hooks.PostCompact, undefined);

    assert.ok(fs.existsSync(getDecisionsPath(dir)));
    assert.equal(loadStore(dir).decisions.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
