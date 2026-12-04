import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { loadEnv } from "../src/config/env.ts";
import { createRepositories } from "../src/repositories/index.ts";

const ROOT = process.cwd();

test("repository baseline and governance files exist", () => {
  for (const relPath of [
    "AGENTS.md",
    "docs/CURRENT.md",
    "LICENSE",
    "README.md",
    "README.zh-CN.md",
    ".env.example",
    "scripts/check-sanitization.mjs",
  ]) {
    assert.equal(fs.existsSync(path.join(ROOT, relPath)), true, `missing ${relPath}`);
  }
});

test("GET /healthz reports the configured storage and provider", async () => {
  const env = loadEnv({
    NODE_ENV: "test",
    STORAGE_DRIVER: "sqlite",
    SQLITE_PATH: ":memory:",
    SMS_PROVIDER: "webhook",
    WEBHOOK_CONFIG_JSON: JSON.stringify({ url: "https://example.invalid/sms", bodyTemplate: {} }),
  });
  const { repositories, close } = await createRepositories(env);
  try {
    const app = createApp({ env, repositories });
    const response = await app.request("/healthz");
    assert.equal(response.status, 200);
    const { ok, status, storageDriver, defaultProvider } = await response.json();
    assert.deepEqual({ ok, status, storageDriver, defaultProvider }, {
      ok: true,
      status: "ok",
      storageDriver: "sqlite",
      defaultProvider: "webhook",
    });
  } finally {
    await close();
  }
});
