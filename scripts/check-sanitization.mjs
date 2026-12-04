import fs from 'node:fs';
import path from 'node:path';

const IGNORE_DIRS = new Set(['.git', 'node_modules', 'coverage', 'dist', 'runtime']);
// Version strings in lockfiles look like IPs. Credential rules still apply there.
const LOCKFILES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock']);

const CREDENTIAL_RULES = [
  { name: 'Private Key Block', regex: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/ },
  { name: 'GitHub PAT', regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { name: 'Aliyun AccessKey ID', regex: /\bLTAI[A-Za-z0-9]{16,}\b/ },
  { name: 'Tencent SecretId', regex: /\bAKID[A-Za-z0-9]{20,}\b/ },
  { name: 'AWS Access Key ID', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'Twilio Live Account SID / API Key', regex: /\b(?:AC|SK)[0-9a-f]{32}\b/ },
];

const ALLOWED_PLACEHOLDER_MOBILES = new Set([
  '13800138000',
  '13800000000',
  '13900000000',
  '18800188000',
  '18800000000',
  '13911112222',
]);
// The wrong-recipient webhook fixture is not a general-purpose placeholder.
const WEBHOOK_FIXTURE = 'tests/integration/provider-factory-and-webhooks.test.ts';
const WEBHOOK_FIXTURE_MOBILE = '13800138000'.slice(0, -1) + '1';
const MOBILE = /(?<!\d)(?:86)?(1[3-9]\d{9})(?!\d)/g;
const IPV4 = /(?<![\d.])(?:\bv)?\d{1,3}(?:\.\d{1,3}){3}(?!\d|\.\d)/g;

function isPublicIpv4(candidate) {
  if (candidate.startsWith('v')) return false;
  const octets = candidate.split('.').map(Number);
  if (octets.some((octet) => octet > 255)) return false;
  const [a, b, c] = octets;
  return !(a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && b === 0 && c === 2)
    || (a === 198 && b === 51 && c === 100)
    || (a === 203 && b === 0 && c === 113));
}

/** @param {string} content @param {string} relPath */
export function scanTextForSensitiveFindings(content, relPath) {
  const findings = [];
  const scanIp = !LOCKFILES.has(path.basename(relPath));
  const isWebhookFixture = relPath.split(path.sep).join('/') === WEBHOOK_FIXTURE;

  content.split(/\r?\n/).forEach((line, index) => {
    // Only report rule and location; never repeat the sensitive value in CI logs.
    const report = (name) => findings.push(`${relPath}:${index + 1} [${name}]`);
    for (const { name, regex } of CREDENTIAL_RULES) {
      if (regex.test(line)) report(name);
    }
    if ([...line.matchAll(MOBILE)].some(([, mobile]) => !ALLOWED_PLACEHOLDER_MOBILES.has(mobile)
      && !(isWebhookFixture && mobile === WEBHOOK_FIXTURE_MOBILE))) {
      report('Hardcoded Real Mainland Mobile');
    }
    if (scanIp && [...line.matchAll(IPV4)].some(([ip]) => isPublicIpv4(ip))) {
      report('Hardcoded Non-Private Public IPv4');
    }
  });
  return findings;
}

function* walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory() && !IGNORE_DIRS.has(entry.name)) {
      yield* walk(fullPath);
    } else if (entry.isFile()) {
      yield fullPath;
    }
  }
}

if (import.meta.main) {
  const root = process.cwd();
  const findings = [];
  for (const file of walk(root)) {
    const relPath = path.relative(root, file);
    findings.push(...scanTextForSensitiveFindings(fs.readFileSync(file, 'utf8'), relPath));
  }
  if (findings.length) {
    console.error('Sanitization check FAILED:\n' + findings.map((finding) => `  - ${finding}`).join('\n'));
    process.exitCode = 1;
  } else {
    console.log('Sanitization check PASSED (0 sensitive findings).');
  }
}
