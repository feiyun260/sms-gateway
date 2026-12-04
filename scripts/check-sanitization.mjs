import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const IGNORE_DIRS = new Set([".git", "node_modules", "coverage", "dist", "runtime"]);

// Keep open-source repository free from accidental real secrets, private keys, or real public IPs.
const FORBIDDEN_PATTERNS = [
  { name: "Private Key Block", regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { name: "GitHub PAT", regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { name: "Aliyun AccessKey ID", regex: /\bLTAI[A-Za-z0-9]{16,}\b/ },
  { name: "Tencent SecretId", regex: /\bAKID[A-Za-z0-9]{20,}\b/ },
  { name: "Hardcoded Real Mainland Mobile", regex: /(?<!\d)1[3-9]\d{9}(?!\d)/ }
];

// Allow safe documentation placeholder mobile numbers such as 13800138000 / 13900000000.
const ALLOWED_PLACEHOLDER_MOBILES = new Set([
  "13800138000",
  "13800000000",
  "13900000000",
  "18800000000"
]);

function walk(dir, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(fullPath, files);
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }
  return files;
}

const findings = [];

for (const filePath of walk(ROOT)) {
  const relPath = path.relative(ROOT, filePath);
  if (relPath === "scripts/check-sanitization.mjs") continue;

  const content = fs.readFileSync(filePath, "utf8");
  const lines = content.split(/\r?\n/);

  lines.forEach((line, index) => {
    for (const rule of FORBIDDEN_PATTERNS) {
      const match = line.match(rule.regex);
      if (!match) continue;
      if (rule.name === "Hardcoded Real Mainland Mobile" && ALLOWED_PLACEHOLDER_MOBILES.has(match[0])) {
        continue;
      }
      findings.push(`${relPath}:${index + 1} [${rule.name}]`);
    }
  });
}

if (findings.length > 0) {
  console.error("Sanitization check FAILED:\n" + findings.map((f) => `  - ${f}`).join("\n"));
  process.exit(1);
}

console.log("Sanitization check PASSED (0 sensitive findings).");
