import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

test('SIGTERM drains a real in-flight pull to local SQLite before clean exit', { timeout: 15000 }, async (t) => {
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const vendor = createServer(async (req, res) => {
    started.resolve();
    await release.promise;
    res.end(
      JSON.stringify({
        code: 0,
        data: [{ msgId: 'orphan', phone: '13800138000', status: 'DELIVRD' }],
      }),
    );
  });
  vendor.listen(0, '127.0.0.1');
  await once(vendor, 'listening');
  t.after(() => {
    release.resolve();
    vendor.closeAllConnections();
    vendor.close();
  });
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = (socket.address() as AddressInfo).port;
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  const dir = await mkdtemp(join(tmpdir(), 'gateway-drain-')),
    path = join(dir, 'fixture.db'),
    password = randomUUID();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const server = spawn(process.execPath, ['src/server.ts'], {
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: String(port),
      STORAGE_DRIVER: 'sqlite',
      SQLITE_PATH: path,
      IT1688_USERNAME: 'fixture-user',
      IT1688_PASSWORD: randomUUID(),
      IT1688_BASE_URL: `http://127.0.0.1:${(vendor.address() as AddressInfo).port}`,
      ADMIN_PASSWORD: password,
      ADMIN_SESSION_SECRET: randomUUID(),
    },
    stdio: 'ignore',
  });
  t.after(() => {
    if (server.exitCode === null) server.kill('SIGKILL');
  });
  const exit = once(server, 'exit');
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i++) {
    if ((await fetch(base + '/healthz').catch(() => undefined))?.ok) break;
    await delay(50);
  }
  let cookie = '';
  const post = (route: string, body: object) =>
    fetch(base + '/api/admin/' + route, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const login = await post('auth/login', { username: 'admin', password });
  assert.equal(login.status, 200);
  cookie = login.headers.get('set-cookie')!.split(';')[0];
  assert.equal((await post('providers/it1688/pull-control', { enabled: true })).status, 200);
  const request = post('providers/it1688/pull-reports', {});
  await started.promise;
  server.kill('SIGTERM');
  await delay(50);
  assert.equal(server.exitCode, null);
  release.resolve();
  assert.equal((await request).status, 200);
  assert.deepEqual(await exit, [0, null]);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(db.prepare('select match_status from delivery_report_inbox').get()?.match_status, 'unmatched');
  } finally {
    db.close();
  }
});
