import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const ROOT = process.cwd();

test("repository baseline and governance files exist", () => {
  for (const relPath of [
    "AGENTS.md",
    "docs/CURRENT.md",
    "LICENSE",
    "README.md",
    "README.zh-CN.md",
    ".env.example",
    "scripts/check-sanitization.mjs"
  ]) {
    assert.equal(fs.existsSync(path.join(ROOT, relPath)), true, `missing ${relPath}`);
  }
});
