import assert from 'node:assert/strict';
import { test } from 'node:test';

async function scan(text: string, path = 'fixture.txt'): Promise<string[]> {
  // @ts-expect-error The dependency-free CLI is JavaScript and has no declarations.
  const { scanTextForSensitiveFindings } = await import('../../scripts/check-sanitization.mjs');
  return scanTextForSensitiveFindings(text, path);
}

const samples = [
  ...['', 'RSA ', 'EC ', 'OPENSSH ', 'ENCRYPTED ', 'DSA '].map((type) =>
    ['Private Key Block', '-----BEGIN ' + type + 'PRIVATE KEY-----']),
  ...['ghp', 'gho', 'ghu', 'ghs', 'ghr'].map((prefix) =>
    ['GitHub PAT', prefix + '_' + 'a1'.repeat(18)]),
  ['Aliyun AccessKey ID', 'LTAI' + 'a1'.repeat(10)],
  ['Tencent SecretId', 'AKID' + 'a1'.repeat(16)],
  ['AWS Access Key ID', 'AKIA' + 'A1'.repeat(8)],
  ...['AC', 'SK'].map((prefix) => ['Twilio Live Account SID / API Key', prefix + 'af01'.repeat(8)]),
  ['Hardcoded Real Mainland Mobile', '136' + '48725391'],
  ['Hardcoded Non-Private Public IPv4', [93, 184, 215, 10].join('.')],
] as const;

test('finds every supported rule without exposing the matched value', async () => {
  for (const [rule, value] of samples) {
    assert.deepEqual(await scan(`line one\r\n"${value}"\r\n`, 'sample.md'), [`sample.md:2 [${rule}]`]);
  }
});

test('allows exact mobile placeholders and still catches other numbers on the same line', async () => {
  const examples = ['13800138000', '13800000000', '13900000000', '18800188000', '18800000000', '13911112222'];
  assert.deepEqual(await scan(examples.flatMap((number) => [number, '+86' + number, '86' + number]).join(' ')), []);
  const realShape = '136' + '48725391';
  for (const prefix of ['', '+86', '86']) {
    assert.deepEqual(await scan(`13800138000 ${prefix}${realShape}`), ['fixture.txt:1 [Hardcoded Real Mainland Mobile]']);
  }
});

test('limits the wrong-recipient webhook fixture exception to its source file', async () => {
  const phone = '+86' + '1380013800' + '1';
  assert.deepEqual(await scan(phone, 'tests/integration/provider-factory-and-webhooks.test.ts'), []);
  assert.deepEqual(await scan(phone), ['fixture.txt:1 [Hardcoded Real Mainland Mobile]']);
});

test('allows non-public IPv4 and marked versions, not public hosts in URLs', async () => {
  const safe = ['127.22.33.44', '10.1.2.3', '172.16.0.1', '172.31.0.1', '192.168.0.1', '0.0.0.0',
    '192.0.2.100', '198.51.100.80', '203.0.113.30', '169.254.1.2', '255.255.255.255', 'v1.2.3.4',
    '256.1.2.3', '12.12.12.12.12'];
  assert.deepEqual(await scan(safe.join(' ')), []);
  for (const secondOctet of [15, 32]) {
    const ip = [172, secondOctet, 0, 1].join('.');
    assert.deepEqual(await scan(`127.0.0.1 https://${ip}:8080/`), ['fixture.txt:1 [Hardcoded Non-Private Public IPv4]']);
  }
});

test('ignores version-like IPv4 only in recognized lockfiles; still scans their credentials', async () => {
  const ip = [93, 184, 215, 10].join('.');
  for (const path of ['nested/package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']) {
    assert.deepEqual(await scan(`"version": "${ip}"`, path), []);
  }
  const pat = 'ghp_' + 'a1'.repeat(18);
  assert.deepEqual(await scan(`${ip} ${pat}`, 'package-lock.json'), ['package-lock.json:1 [GitHub PAT]']);
  assert.deepEqual(await scan(ip, 'arbitrary.lock'), ['arbitrary.lock:1 [Hardcoded Non-Private Public IPv4]']);
});
