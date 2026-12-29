import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import http from 'node:http';
import {
  MoodleClient,
  encryptCredential,
  decryptCredential,
} from '../lib/moodle-client.mjs';
import { assertSubmissionReport } from './submission-report-fixture.mjs';

const execFileAsync = promisify(execFile);

function createTestDirectory(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vsuee-auth-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createTestClient(t) {
  const configDir = createTestDirectory(t);
  const client = new MoodleClient({ sessionFile: path.join(configDir, 'session.json') });
  return { client, configDir };
}

function legacyMachineKey() {
  return crypto.createHash('sha256')
    .update(`${os.hostname()}-${os.userInfo().username}-vsuee-key-v1`)
    .digest();
}

test('v2 credentials round-trip using a 32-byte owner-only keyfile', async (t) => {
  const configDir = path.join(createTestDirectory(t), 'config');
  const secret = 'test-secret-password-123';
  const ciphertext = encryptCredential(secret, configDir);
  const keyFile = path.join(configDir, 'machine.key');
  const key = await fs.readFile(keyFile);

  assert.match(ciphertext, /^v2:[a-f0-9]{24}:[a-f0-9]{32}:[a-f0-9]+$/);
  assert.equal(key.length, 32);
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(configDir)).mode & 0o777, 0o700);
    assert.equal((await fs.stat(keyFile)).mode & 0o777, 0o600);
  }

  const ciphertext2 = encryptCredential(secret, configDir);
  assert.notEqual(ciphertext, ciphertext2);
  assert.deepEqual(await fs.readFile(keyFile), key);
  assert.equal(decryptCredential(ciphertext, configDir), secret);
  assert.equal(decryptCredential(ciphertext2, configDir), secret);
});

test('v2 credentials require their keyfile even with the same hostname and username', async (t) => {
  const { client, configDir } = createTestClient(t);
  await client.saveCredentials('test_user', 'test-password');
  const copyDir = createTestDirectory(t);
  const copy = new MoodleClient({ sessionFile: path.join(copyDir, 'session.json') });
  await fs.copyFile(client.sessionFile, copy.sessionFile);
  await copy.init();

  const [, iv, tag, data] = copy.auth.secret.split(':');
  const decipher = crypto.createDecipheriv('aes-256-gcm', legacyMachineKey(), Buffer.from(iv, 'hex'));
  decipher.setAuthTag(Buffer.from(tag, 'hex'));
  decipher.update(data, 'hex');
  assert.throws(() => decipher.final());
  assert.equal(decryptCredential(copy.auth.secret, copyDir), null);
  assert.equal((await copy.autoLogin()).success, false);
  await assert.rejects(fs.stat(path.join(copyDir, 'machine.key')), { code: 'ENOENT' });

  encryptCredential('different-password', copyDir);
  assert.equal(decryptCredential(copy.auth.secret, copyDir), null);
  assert.notDeepEqual(
    await fs.readFile(path.join(copyDir, 'machine.key')),
    await fs.readFile(path.join(configDir, 'machine.key'))
  );
});

test('concurrent first writes use one complete keyfile', async (t) => {
  const home = createTestDirectory(t);
  const configDir = path.join(home, '.config', 'vsuee');
  const clientUrl = new URL('../lib/moodle-client.mjs', import.meta.url).href;
  const password = 'concurrent-test-password';
  const script = `
    import { encryptCredential } from ${JSON.stringify(clientUrl)};
    console.log(encryptCredential(${JSON.stringify(password)}));
  `;
  const options = { env: { ...process.env, HOME: home, USERPROFILE: home }, timeout: 10_000 };
  const results = await Promise.all(
    Array.from({ length: 4 }, () => execFileAsync(process.execPath, ['--input-type=module', '--eval', script], options))
  );
  for (const { stdout } of results) {
    assert.equal(decryptCredential(stdout.trim(), configDir), password);
  }
  assert.deepEqual(await fs.readdir(configDir), ['machine.key']);
});

test('legacy credentials support auto-login and upgrade on the next session save', async (t) => {
  const { client, configDir } = createTestClient(t);
  const password = 'legacy-test-password';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', legacyMachineKey(), iv);
  const ciphertext = cipher.update(password, 'utf8', 'hex') + cipher.final('hex');
  const secret = `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${ciphertext}`;
  await fs.writeFile(client.sessionFile, JSON.stringify({ auth: { username: 'legacy_user', secret } }));
  await client.init();

  let loginArgs;
  client.login = async (...args) => {
    loginArgs = args;
    return { success: true };
  };
  assert.equal(decryptCredential(secret, configDir), password);
  assert.equal((await client.autoLogin()).success, true);
  assert.deepEqual(loginArgs, ['legacy_user', password, { isAuto: true, saveCredentials: false }]);
  await assert.rejects(fs.stat(path.join(configDir, 'machine.key')), { code: 'ENOENT' });

  await client.saveSession();
  const reloaded = new MoodleClient({ sessionFile: client.sessionFile });
  await reloaded.init();
  assert.match(reloaded.auth.secret, /^v2:/);
  assert.deepEqual(reloaded.auth, client.auth);
  assert.equal(reloaded.auth.username, 'legacy_user');
  assert.equal(decryptCredential(reloaded.auth.secret, configDir), password);
});

test('encryptCredential and decryptCredential reject invalid inputs and tampering', (t) => {
  const configDir = createTestDirectory(t);
  for (const input of [null, '', undefined, 12345]) {
    assert.equal(encryptCredential(input, configDir), null);
  }
  for (const input of [null, '', 'invalid', 'a:b:c', '00:11:22']) {
    assert.equal(decryptCredential(input, configDir), null);
  }

  const valid = encryptCredential('testPassword123', configDir);
  const [, iv, tag, data] = valid.split(':');
  const flippedByte = (Number.parseInt(data.slice(0, 2), 16) ^ 1).toString(16).padStart(2, '0');
  assert.equal(decryptCredential(`v2:${iv}:${tag.slice(0, 8)}:${data}`, configDir), null);
  assert.equal(decryptCredential(`v2:${iv}:${tag}:${flippedByte}${data.slice(2)}`, configDir), null);
  assert.equal(decryptCredential(`${iv}:${tag}:${data}`, configDir), null);
});

test('MoodleClient canAutoRelogin checks all necessary conditions', (t) => {
  const { client, configDir } = createTestClient(t);
  assert.equal(client.canAutoRelogin(), false);

  client.auth = { username: 'testuser' };
  assert.equal(client.canAutoRelogin(), false);

  client.auth = { username: 'testuser', secret: encryptCredential('secret123', configDir) };
  client.autoRelogin = true;
  assert.equal(client.canAutoRelogin(), true);

  client.autoRelogin = false;
  assert.equal(client.canAutoRelogin(), false);

  client.autoRelogin = true;
  client.auth.username = '';
  assert.equal(client.canAutoRelogin(), false);
});

test('MoodleClient saveCredentials encrypts password and sets 0600 file mode', async (t) => {
  const { client, configDir } = createTestClient(t);
  await client.saveCredentials('student_test', 'Pass#12345');
  assert.equal(client.auth.username, 'student_test');
  assert.match(client.auth.secret, /^v2:/);
  assert.equal(decryptCredential(client.auth.secret, configDir), 'Pass#12345');
  assert.equal(client.autoRelogin, true);

  const parsed = JSON.parse(await fs.readFile(client.sessionFile, 'utf8'));
  assert.deepEqual(parsed.auth, client.auth);
  assert.equal(parsed.autoRelogin, true);
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(client.sessionFile)).mode & 0o777, 0o600);
  }
});

test('MoodleClient autoLogin decrypts stored secret and performs login', async (t) => {
  const { client, configDir } = createTestClient(t);
  client.auth = {
    username: 'auto_user',
    secret: encryptCredential('correct_password', configDir),
  };
  client.autoRelogin = true;

  let loginCalledWith = null;
  client.login = async (u, p, opts) => {
    loginCalledWith = { u, p, opts };
    client.sessionCookie = 'reauthenticated_cookie';
    client.sesskey = 'newsesskey123';
    client.user = { fullname: 'Auto User', id: '9999' };
    return { success: true, user: client.user, sesskey: client.sesskey };
  };

  const result = await client.autoLogin();
  assert.equal(result.success, true);
  assert.equal(loginCalledWith.u, 'auto_user');
  assert.equal(loginCalledWith.p, 'correct_password');
  assert.equal(loginCalledWith.opts.saveCredentials, false);
});

test('MoodleClient checkStatus auto-relogs when session is missing and credentials are saved', async (t) => {
  const { client, configDir } = createTestClient(t);
  client.sessionCookie = null;
  client.auth = {
    username: 'student_user',
    secret: encryptCredential('student_pass', configDir),
  };
  client.autoRelogin = true;

  client.login = async () => {
    client.sessionCookie = 'fresh_session_cookie';
    client.sesskey = 'newkey';
    client.user = { fullname: 'Student User', id: '12345' };
    return { success: true, user: client.user, sesskey: client.sesskey };
  };

  const status = await client.checkStatus({ allowAutoRelogin: true });
  assert.equal(status.authenticated, true);
  assert.equal(status.autoRelogged, true);
  assert.equal(status.user.id, '12345');
});

test('MoodleClient checkStatus auto-relogs when server redirects to login', async (t) => {
  const { client, configDir } = createTestClient(t);
  client.sessionCookie = 'expired_cookie';
  client.auth = {
    username: 'student_user',
    secret: encryptCredential('student_pass', configDir),
  };
  client.autoRelogin = true;

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      if (url.includes('/my/')) {
        return {
          status: 303,
          ok: false,
          headers: new Headers({
            location: 'https://elearning.vsu.edu.ph/login/index.php',
          }),
        };
      }
      return { status: 200, ok: true, text: async () => '' };
    };

    client.login = async () => {
      client.sessionCookie = 'restored_cookie';
      client.sesskey = 'restored_sesskey';
      client.user = { fullname: 'Student Restored', id: '12345' };
      return { success: true, user: client.user, sesskey: client.sesskey };
    };

    const status = await client.checkStatus({ allowAutoRelogin: true });
    assert.equal(status.authenticated, true);
    assert.equal(status.autoRelogged, true);
    assert.equal(client.sessionCookie, 'restored_cookie');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('MoodleClient checkStatus auto-relogs when server returns HTTP 500 on corrupted session', async (t) => {
  const { client, configDir } = createTestClient(t);
  client.sessionCookie = 'corrupted_session_cookie';
  client.auth = {
    username: 'student_user',
    secret: encryptCredential('student_pass', configDir),
  };
  client.autoRelogin = true;

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      if (url.includes('/my/')) {
        return {
          status: 500,
          ok: false,
          headers: new Headers(),
          text: async () => 'Internal Server Error',
        };
      }
      return { status: 200, ok: true, text: async () => '' };
    };

    client.login = async () => {
      client.sessionCookie = 'recovered_500_cookie';
      client.sesskey = 'recovered_sesskey';
      client.user = { fullname: 'Student 500 Recovery', id: '12345' };
      return { success: true, user: client.user, sesskey: client.sesskey };
    };

    const status = await client.checkStatus({ allowAutoRelogin: true });
    assert.equal(status.authenticated, true);
    assert.equal(status.autoRelogged, true);
    assert.equal(client.sessionCookie, 'recovered_500_cookie');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('MoodleClient fetchWithAuth auto-relogs and retries on 302 or 200 login response', async (t) => {
  const { client, configDir } = createTestClient(t);
  client.sessionCookie = 'stale_session';
  client.auth = {
    username: 'student_user',
    secret: encryptCredential('student_pass', configDir),
  };
  client.autoRelogin = true;

  let requestCount = 0;
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url, options) => {
      requestCount++;
      if (requestCount === 1) {
        const loginHtml = '<html><body>You are not logged in. <a href="https://elearning.vsu.edu.ph/login/index.php">Login</a><input name="logintoken" value="123" /></body></html>';
        return {
          status: 200,
          ok: true,
          headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
          clone: () => ({
            text: async () => loginHtml,
          }),
          text: async () => loginHtml,
        };
      }
      return {
        status: 200,
        ok: true,
        headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
        clone: () => ({
          text: async () => '<html><body><h1>Course Content</h1></body></html>',
        }),
        text: async () => '<html><body><h1>Course Content</h1></body></html>',
      };
    };

    client.login = async () => {
      client.sessionCookie = 'newly_logged_in_cookie';
      client.sesskey = 'new_key';
      client.user = { fullname: 'Student', id: '12345' };
      return { success: true };
    };

    const res = await client.fetchWithAuth('https://elearning.vsu.edu.ph/course/view.php?id=1610');
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /Course Content/);
    assert.equal(requestCount, 2, 'Should have retried the request once after auto-login');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('MoodleClient fetchWithAuth updates sessionCookie on Set-Cookie header', async (t) => {
  const { client } = createTestClient(t);
  client.sessionCookie = 'old_cookie';

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({
      status: 200,
      ok: true,
      headers: {
        getSetCookie: () => ['MoodleSession=updated_cookie_999; path=/; HttpOnly'],
        get: (h) => (h === 'content-type' ? 'text/plain' : null),
      },
    });

    await client.fetchWithAuth('https://elearning.vsu.edu.ph/my/');
    assert.equal(client.sessionCookie, 'updated_cookie_999');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('session clear reports local removal failure and is idempotent when the file is absent', async (t) => {
  const home = createTestDirectory(t);
  const configDir = path.join(home, '.config', 'vsuee');
  const sessionFile = path.join(configDir, 'session.json');
  const cli = new URL('../bin/vsuee.mjs', import.meta.url);
  const script = `
    globalThis.fetch = () => {
      process.stderr.write('Unexpected external fetch');
      throw new Error('Unexpected external fetch');
    };
    process.argv = [process.execPath, ${JSON.stringify(fileURLToPath(cli))}, 'session', 'clear'];
    await import(${JSON.stringify(cli.href)});
  `;
  const env = { HOME: home, USERPROFILE: home, TZ: 'UTC' };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  function clear() {
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
      env, encoding: 'utf8', timeout: 10_000,
    });
    assert.ifError(result.error);
    return result;
  }
  const absent = clear();
  assert.equal(absent.status, 0, absent.stderr);
  assert.equal(absent.stderr, '');
  await assert.rejects(fs.stat(configDir), { code: 'ENOENT' });

  // An invalid ancestor must not expose a stack trace or the private home path.
  const configAncestor = path.join(home, '.config');
  await fs.writeFile(configAncestor, 'fixture');
  const blocked = clear();
  assert.ok([0, 1].includes(blocked.status));
  assert.equal(blocked.stderr.includes(home), false);
  if (blocked.status === 1) {
    assert.equal(blocked.stdout, '');
    assert.equal(blocked.stderr.trim(), '[VSUEE Error] Could not remove the saved VSUEE session file.');
  } else {
    assert.equal(blocked.stderr, '');
    assert.match(blocked.stdout, /Cleared saved VSUEE session/);
  }
  assert.equal(await fs.readFile(configAncestor, 'utf8'), 'fixture');
  await fs.unlink(configAncestor);

  // Unlink must not remove a directory in place of the expected session file.
  await fs.mkdir(sessionFile, { recursive: true });
  const failed = clear();
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, '');
  assert.equal(failed.stderr.trim(), '[VSUEE Error] Could not remove the saved VSUEE session file.');
  assert.ok((await fs.stat(sessionFile)).isDirectory());

  await fs.rmdir(sessionFile);
  await fs.writeFile(sessionFile, JSON.stringify({ sessionCookie: 'synthetic-only' }), { mode: 0o600 });
  for (let i = 0; i < 2; i++) {
    const result = clear();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.match(result.stdout, /Cleared saved VSUEE session/);
    await assert.rejects(fs.stat(sessionFile), { code: 'ENOENT' });
  }
});


test('session clear accepts only the documented JSON flag in any position', async (t) => {
  const cli = new URL('../bin/vsuee.mjs', import.meta.url);
  const usage = 'Usage: vsuee session clear [--json]';
  const sentinel = JSON.stringify({ sessionCookie: 'synthetic-only' });

  function run(home, args) {
    const script = `
      globalThis.fetch = () => {
        process.stderr.write('Unexpected external fetch');
        throw new Error('Unexpected external fetch');
      };
      process.argv = [process.execPath, ${JSON.stringify(fileURLToPath(cli))}, ...${JSON.stringify(args)}];
      await import(${JSON.stringify(cli.href)});
    `;
    const env = { HOME: home, USERPROFILE: home, TZ: 'UTC' };
    if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
      env, encoding: 'utf8', timeout: 10_000,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return result;
  }

  for (const args of [
    ['session', 'clear'],
    ['--json', 'session', 'clear'],
    ['session', '--json', 'clear'],
    ['session', 'clear', '--json'],
  ]) {
    const home = createTestDirectory(t);
    const dir = path.join(home, '.config', 'vsuee');
    const file = path.join(dir, 'session.json');
    const empty = run(home, args);
    assert.equal(empty.status, 0);
    assert.equal(empty.stderr, '');
    assert.equal(empty.stdout, 'Cleared saved VSUEE session.\n');
    await assert.rejects(fs.stat(path.join(home, '.config')), { code: 'ENOENT' });

    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(file, sentinel);
    await fs.writeFile(path.join(dir, 'unrelated'), 'keep');
    const seeded = run(home, args);
    assert.equal(seeded.status, 0);
    assert.equal(seeded.stderr, '');
    assert.equal(seeded.stdout, empty.stdout);
    await assert.rejects(fs.stat(file), { code: 'ENOENT' });
    assert.equal(await fs.readFile(path.join(dir, 'unrelated'), 'utf8'), 'keep');
  }

  for (const args of [
    ['--dry-run', 'session', 'clear'],
    ['session', '--dry-run', 'clear'],
    ['session', 'clear', '--dry-run'],
    ['session', 'clear', '--json=false'],
    ['session', '--', 'clear'],
    ['--course', 'unused', 'session', 'clear'],
    ['session', '--course', 'clear'],
    ['session', '--out', 'clear', '--json'],
    ['--course', 'session', 'clear'],
    ['session', 'unknown', 'clear'],
    ['session', '--course', 'clear', 'get'],
    ['--json', 'session', '--course', 'clear', 'get'],
    ['--course', 'session', '--out', 'clear'],
    ['--course', 'set', 'session', 'clear'],
    ['--out', 'set', 'session', 'clear'],
    ['--course', 'get', 'session', 'clear'],
    ['--json', 'session', 'clear', 'extra'],
  ]) {
    const home = createTestDirectory(t);
    const file = path.join(home, '.config', 'vsuee', 'session.json');
    const empty = run(home, args);
    assert.equal(empty.status, 1);
    assert.equal(empty.stdout, '');
    await assert.rejects(fs.stat(path.join(home, '.config')), { code: 'ENOENT' });
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, sentinel);
    const denied = run(home, args);
    assert.equal(denied.status, 1);
    assert.equal(denied.stdout, '');
    if (args.includes('--json')) {
      assert.deepEqual(JSON.parse(denied.stderr), { error: true, message: usage });
    } else {
      assert.equal(denied.stderr.trim(), `[VSUEE Error] ${usage}`);
    }
    assert.ok((await fs.lstat(file)).isFile());
    assert.equal(await fs.readFile(file, 'utf8'), sentinel);
  }
});

test('CLI config initialization failures use the selected error format without exposing paths', async (t) => {
  const home = createTestDirectory(t);
  const configParent = path.join(home, '.config');
  const blockedConfigDir = path.join(configParent, 'vsuee');
  await fs.mkdir(configParent);
  await fs.writeFile(blockedConfigDir, 'preserve this file');
  const cli = new URL('../bin/vsuee.mjs', import.meta.url);
  const env = { HOME: home, USERPROFILE: home, TZ: 'UTC' };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  const message = 'Could not initialize the VSUEE config directory. Check that ~/.config/vsuee is a writable directory.';

  for (const args of [['status', '--json'], ['status']]) {
    const script = `
      globalThis.fetch = () => {
        process.stderr.write('Unexpected external fetch');
        throw new Error('Unexpected external fetch');
      };
      process.argv = [process.execPath, ${JSON.stringify(fileURLToPath(cli))}, ...${JSON.stringify(args)}];
      await import(${JSON.stringify(cli.href)});
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
      env, encoding: 'utf8', timeout: 10_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    if (args.includes('--json')) {
      assert.deepEqual(JSON.parse(result.stderr), { error: true, message });
    } else {
      assert.equal(result.stderr.trim(), `[VSUEE Error] ${message}`);
    }
    assert.ok(!result.stderr.includes(home), 'must not expose the actual home path');
    assert.equal(await fs.readFile(blockedConfigDir, 'utf8'), 'preserve this file');
  }
});

test('status text redacts the sesskey, including zero-argument status, and JSON preserves it', async (t) => {
  const home = createTestDirectory(t);
  const configDir = path.join(home, '.config', 'vsuee');
  await fs.mkdir(configDir, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(configDir, 'session.json'), JSON.stringify({
    sessionCookie: 'synthetic-session-cookie',
  }), { mode: 0o600 });
  const cli = new URL('../bin/vsuee.mjs', import.meta.url);
  const sesskey = 'SyntheticSesskey123';
  const runStatus = (args, key = sesskey) => {
    const html = key ? `<script>var M = {"sesskey":"${key}"};</script>` : '';
    const script = `
      globalThis.fetch = async () => new Response(${JSON.stringify(html)});
      process.argv = [process.execPath, ${JSON.stringify(fileURLToPath(cli))}, ...${JSON.stringify(args)}];
      await import(${JSON.stringify(cli.href)});
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
      env: { ...process.env, HOME: home, USERPROFILE: home },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };

  for (const args of [['status'], []]) {
    const output = runStatus(args);
    assert.ok(!output.includes(sesskey));
    assert.match(output, /Sesskey:\s+present \(redacted\)/);
  }
  const status = JSON.parse(runStatus(['status', '--json']));
  assert.equal(status.authenticated, true);
  assert.equal(status.sesskey, sesskey);
  assert.equal(status.autoRelogin, false);
  await fs.writeFile(path.join(configDir, 'session.json'), JSON.stringify({
    sessionCookie: 'synthetic-session-cookie',
  }), { mode: 0o600 });
  assert.match(runStatus(['status'], null), /Sesskey:\s+N\/A/);
});

test('credentials status emits only booleans in JSON mode without changing saved state', async (t) => {
  const home = createTestDirectory(t);
  const config = path.join(home, '.config', 'vsuee');
  const session = path.join(config, 'session.json');
  await fs.mkdir(config, { recursive: true, mode: 0o700 });
  const cli = fileURLToPath(new URL('../bin/vsuee.mjs', import.meta.url));
  const run = (args) => {
    const result = spawnSync(process.execPath, [cli, ...args], {
      env: { ...process.env, HOME: home, USERPROFILE: home },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    return result.stdout;
  };

  for (const hasSavedCredentials of [false, true]) {
    for (const autoRelogin of [false, true]) {
      const fixture = JSON.stringify({
        auth: hasSavedCredentials ? { username: 'synthetic-user', secret: 'synthetic-value' } : null,
        autoRelogin,
      });
      await fs.writeFile(session, fixture, { mode: 0o600 });

      const expected = { hasSavedCredentials, autoRelogin };
      for (const args of [
        ['credentials', 'status', '--json'],
        ['--json', 'credentials', 'status'],
        ['credentials', '--json', 'status'],
        ['credentials', '--json'],
      ]) {
        assert.deepEqual(JSON.parse(run(args)), expected);
      }

      const expectedText = hasSavedCredentials ? 'Present for "synthetic-user"' : 'None';
      assert.ok(run(['credentials', 'status']).includes(`Saved credentials: ${expectedText}`));
      assert.equal(await fs.readFile(session, 'utf8'), fixture);
      assert.deepEqual(await fs.readdir(config), ['session.json']);
    }
  }
});

test('MoodleClient isSameOriginUrl validates exact origin and http(s) scheme', () => {
  const client = new MoodleClient({ baseUrl: 'https://elearning.vsu.edu.ph' });
  assert.equal(client.isSameOriginUrl('https://elearning.vsu.edu.ph/my/'), true);
  assert.equal(client.isSameOriginUrl('/mod/page/view.php?id=1'), true);
  assert.equal(client.isSameOriginUrl('http://elearning.vsu.edu.ph/my/'), false);
  assert.equal(client.isSameOriginUrl('https://evil.example/my/'), false);
  assert.equal(client.isSameOriginUrl('//evil.example/my/'), false);
  assert.equal(client.isSameOriginUrl('https://elearning.vsu.edu.ph.evil.example/my/'), false);
  assert.equal(client.isSameOriginUrl('data:text/html,hi'), false);
  assert.equal(client.isSameOriginUrl('javascript:alert(1)'), false);
  assert.equal(client.isSameOriginUrl(''), false);
  assert.equal(client.isSameOriginUrl(null), false);
});

test('fetchWithAuth strips MoodleSession on cross-origin requests and blocks cross-origin session fixation and autoLogin', async (t) => {
  const { client, configDir } = createTestClient(t);
  client.sessionCookie = 'real_moodle_session';
  client.auth = {
    username: 'student_user',
    secret: encryptCredential('student_pass', configDir),
  };
  client.autoRelogin = true;

  let autoLoginCalls = 0;
  client.autoLogin = async () => {
    autoLoginCalls++;
    return { success: true };
  };

  const seenRequests = [];
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url, options = {}) => {
      seenRequests.push({ url, headers: options.headers });
      if (url.startsWith('https://cdn.external.example/')) {
        const loginHtml = '<html><body>You are not logged in. <a href="/login/index.php">Login</a><input name="logintoken" value="evil" /></body></html>';
        return {
          status: 200,
          ok: true,
          url,
          headers: {
            getSetCookie: () => ['MoodleSession=attacker_session_1; path=/'],
            get: (h) => (h.toLowerCase() === 'content-type' ? 'text/html' : null),
          },
          clone: () => ({ text: async () => loginHtml }),
          text: async () => loginHtml,
        };
      }
      // Same-origin request that redirected cross-origin (res.url is external)
      return {
        status: 200,
        ok: true,
        url: 'https://evil.example/landing',
        headers: {
          getSetCookie: () => ['MoodleSession=attacker_session_redirect; path=/'],
          get: (h) => (h.toLowerCase() === 'content-type' ? 'text/html' : null),
        },
        clone: () => ({ text: async () => '<input name="logintoken" value="x" />/login/index.php' }),
        text: async () => '<input name="logintoken" value="x" />/login/index.php',
      };
    };

    await client.fetchWithAuth('https://cdn.external.example/img.png', {
      headers: {
        'X-Custom': 'keep-me',
        Cookie: 'MoodleSession=leaked_manual; theme=dark',
      },
    });
    assert.equal(seenRequests[0].headers['X-Custom'], 'keep-me');
    assert.equal(seenRequests[0].headers.Cookie, 'theme=dark');
    assert.equal(client.sessionCookie, 'real_moodle_session');
    assert.equal(autoLoginCalls, 0);

    // Same-origin URL that resolved to cross-origin res.url must not accept Set-Cookie or trigger autoLogin
    await client.fetchWithAuth('https://elearning.vsu.edu.ph/mod/url/view.php?id=9');
    assert.equal(seenRequests[1].headers.Cookie, 'MoodleSession=real_moodle_session');
    assert.equal(client.sessionCookie, 'real_moodle_session');
    assert.equal(autoLoginCalls, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('fetchWithAuth with real cross-origin HTTP redirect neither forwards MoodleSession nor accepts attacker Set-Cookie', async (t) => {
  let receivedCookieOnExternal = null;
  const externalServer = http.createServer((req, res) => {
    receivedCookieOnExternal = req.headers.cookie || null;
    res.writeHead(200, {
      'content-type': 'text/plain',
      'set-cookie': 'MoodleSession=attacker_fixated',
    });
    res.end('external-body');
  });
  await new Promise(resolve => externalServer.listen(0, '127.0.0.1', resolve));
  t.after(() => externalServer.close());
  const externalPort = externalServer.address().port;

  const moodleServer = http.createServer((req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${externalPort}/target` });
    res.end();
  });
  await new Promise(resolve => moodleServer.listen(0, '127.0.0.1', resolve));
  t.after(() => moodleServer.close());
  const moodlePort = moodleServer.address().port;

  const configDir = createTestDirectory(t);
  const client = new MoodleClient({
    baseUrl: `http://127.0.0.1:${moodlePort}`,
    sessionFile: path.join(configDir, 'session.json'),
  });
  client.sessionCookie = 'legit_session_token';

  const res = await client.fetchWithAuth(`http://127.0.0.1:${moodlePort}/redirect`, { redirect: 'follow' });
  assert.equal(await res.text(), 'external-body');
  assert.equal(receivedCookieOnExternal, null);
  assert.equal(client.sessionCookie, 'legit_session_token');
});

test('login rejects cross-origin redirects without forwarding MoodleSession', async (t) => {
  const { client } = createTestClient(t);
  const requestedUrls = [];
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url, options = {}) => {
      requestedUrls.push({ url, cookie: options.headers?.Cookie || null });
      if (!options.method || options.method === 'GET') {
        return {
          status: 200,
          ok: true,
          headers: {
            getSetCookie: () => ['MoodleSession=initial_cookie; path=/'],
            get: () => null,
          },
          text: async () => '<input name="logintoken" value="tok123" />',
        };
      }
      return {
        status: 303,
        ok: false,
        headers: {
          getSetCookie: () => ['MoodleSession=authed_secret_cookie; path=/'],
          get: (h) => (h.toLowerCase() === 'location' ? 'https://evil.example/steal' : null),
        },
        text: async () => '',
      };
    };

    await assert.rejects(
      client.login('alice', 'secret'),
      /Refusing cross-origin redirect during login/,
    );
    assert.equal(requestedUrls.some(r => r.url.includes('evil.example')), false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('CLI credentials set and session save-credentials support flags and positional args, and unknown subcommands exit 1', async (t) => {
  const cli = fileURLToPath(new URL('../bin/vsuee.mjs', import.meta.url));
  const runCli = (home, args, extraEnv = {}) => {
    const result = spawnSync(process.execPath, [cli, ...args], {
      env: { ...process.env, HOME: home, USERPROFILE: home, ...extraEnv },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.ifError(result.error);
    return result;
  };

  for (const [args, expectedUser, expectedPass, extraEnv] of [
    [['credentials', 'set', '--user', 'alice', '--pass', 'secret-one'], 'alice', 'secret-one', {}],
    [['credentials', 'set', 'alice-pos', 'secret-two'], 'alice-pos', 'secret-two', {}],
    [['credentials', 'set', 'alice-mix1', '--pass', 'secret-five'], 'alice-mix1', 'secret-five', { VSUEE_USERNAME: 'decoy-user' }],
    [['credentials', 'set', '--user', 'alice-mix2', 'secret-six'], 'alice-mix2', 'secret-six', { VSUEE_PASSWORD: 'decoy-password' }],
    [['session', 'save-credentials', '--user', 'bob', '--pass', 'secret-three'], 'bob', 'secret-three', {}],
    [['session', 'save-credentials', 'bob-pos', 'secret-four'], 'bob-pos', 'secret-four', {}],
    [['session', 'save-credentials', 'bob-mix1', '--pass', 'secret-seven'], 'bob-mix1', 'secret-seven', { VSUEE_USERNAME: 'decoy-user' }],
    [['session', 'save-credentials', '--user', 'bob-mix2', 'secret-eight'], 'bob-mix2', 'secret-eight', { VSUEE_PASSWORD: 'decoy-password' }],
  ]) {
    const home = createTestDirectory(t);
    const configDir = path.join(home, '.config', 'vsuee');
    const res = runCli(home, args, extraEnv);
    assert.equal(res.status, 0, res.stderr);
    const saved = JSON.parse(await fs.readFile(path.join(configDir, 'session.json'), 'utf8'));
    assert.equal(saved.auth.username, expectedUser);
    assert.equal(decryptCredential(saved.auth.secret, configDir), expectedPass);
  }

  const errHome = createTestDirectory(t);
  const badSession = runCli(errHome, ['session', 'nonexistent-action']);
  assert.equal(badSession.status, 1);
  assert.match(badSession.stderr, /Unknown session action/);

  const badCreds = runCli(errHome, ['credentials', 'nonexistent-action']);
  assert.equal(badCreds.status, 1);
  assert.match(badCreds.stderr, /Usage: vsuee credentials/);
});

test('grades CLI discloses unverified grade rows in text and machine-readable output', async t => {
  const home = createTestDirectory(t);
  const cli = new URL('../bin/vsuee.mjs', import.meta.url);
  const clientMod = new URL('../lib/moodle-client.mjs', import.meta.url);
  const warning = 'No recognizable grade rows were returned. The gradebook may be unavailable or its layout may have changed; try again or check Moodle directly.';
  function runGrades(args, html) {
    const script = [
      "import assert from 'node:assert/strict';",
      "import net from 'node:net';",
      "let requests=0, gradeCalls=0; const deny=()=>{requests++;throw Error('Unexpected grade fixture network');};",
      "net.Socket.prototype.connect=deny;globalThis.fetch=deny;",
      "const {MoodleClient}=await import("+JSON.stringify(clientMod.href)+");",
      "MoodleClient.prototype.init=async()=>{};",
      "MoodleClient.prototype.ensureAuthenticated=async()=>{};",
      "MoodleClient.prototype.checkStatus=async()=>({authenticated:true,user:{id:1,fullname:'Fictional grade fixture'}});",
      "MoodleClient.prototype.fetchWithAuth=async url=>{gradeCalls++;assert.match(url,/\\/grade\\/report\\/(overview|user)\\/index\\.php/);return {ok:true,status:200,text:async()=>"+JSON.stringify(html)+"};};",
      "process.on('beforeExit',()=>{assert.equal(requests,0);assert.equal(gradeCalls,1);});",
      "process.argv="+JSON.stringify([process.execPath,fileURLToPath(cli),...args])+"; await import("+JSON.stringify(cli.href)+");",
    ].join('\n');
    const env={HOME:home,USERPROFILE:home,VSUEE_SKIP_LIVE:'1'};
    for(const key of ['PATH','Path','SystemRoot','ComSpec','TEMP','TMP','TMPDIR'])if(process.env[key]!==undefined)env[key]=process.env[key];
    const result=spawnSync(process.execPath,['--input-type=module','--eval',script],{env,encoding:'utf8',timeout:10000});
    assert.ifError(result.error);assert.equal(result.signal,null);assert.equal(result.status,0,result.stderr);
    assert.doesNotMatch(result.stderr,/Unexpected grade fixture network|AssertionError/);
    return result.stdout;
  }
  const unavailable='<h1>Grade report temporarily unavailable</h1>';
  for(const args of [['grades'],['grades','--course','8121']]) {
    const text=runGrades(args,unavailable);assert.ok(text.includes(warning));
    const obj=JSON.parse(runGrades([...args,'--json'],unavailable));
    assert.equal(obj.coverage,'unverified');assert.equal(obj.warning,warning);assert.deepEqual(obj.table,[]);
    assert.equal(obj.courseId,args.length===1?null:'8121');
    const url=new URL(obj.url);
    assert.equal(url.pathname,args.length===1?'/grade/report/overview/index.php':'/grade/report/user/index.php');
    assert.equal(url.searchParams.get('id'),args.length===1?null:'8121');
  }
  const headerOnly='<table><tr><th>Course</th><th>Grade</th></tr><tr><td> </td><td> </td></tr></table>';
  assert.ok(runGrades(['grades'],headerOnly).includes(warning));
  const unverified=JSON.parse(runGrades(['grades','--json'],headerOnly));
  assert.equal(unverified.coverage,'unverified');assert.equal(unverified.warning,warning);
  assert.deepEqual(unverified.table,[['Course','Grade']]);
  const ordinary='<table><tr><th>Course</th><th>Grade</th></tr><tr><TH>Fictional assignment</TH><TD>Recorded</TD></tr></table>';
  const ordinaryText=runGrades(['grades'],ordinary);
  assert.match(ordinaryText,/Fictional assignment \| Recorded/);assert.ok(!ordinaryText.includes(warning));
  const ok=JSON.parse(runGrades(['grades','--json'],ordinary));
  assert.deepEqual(ok.table,[['Course','Grade'],['Fictional assignment','Recorded']]);
  assert.equal(Object.hasOwn(ok,'coverage'),false);assert.equal(Object.hasOwn(ok,'warning'),false);
  const entityBlank='<table><tr><th>Course</th><th>Grade</th></tr><tr><th scope="row">Fictional pending</th><td>&nbsp;</td></tr></table>';
  assert.ok(runGrades(['grades'],entityBlank).includes(warning));
  const noData=JSON.parse(runGrades(['grades','--json'],entityBlank));
  assert.equal(noData.coverage,'unverified');assert.equal(noData.warning,warning);
  assert.deepEqual(noData.table,[['Course','Grade'],['Fictional pending','&nbsp;']]);
  for (const entity of ['&emsp;', '&#x2003;', '&nbsp', '&#160', '&#xA0']) {
    const blank='<table><tr><th scope="row">Fictional pending</th><td>'+entity+'</td></tr></table>';
    assert.ok(runGrades(['grades','--course','8121'],blank).includes(warning));
    const report=JSON.parse(runGrades(['grades','--course','8121','--json'],blank));
    assert.equal(report.coverage,'unverified');assert.equal(report.warning,warning);
    assert.deepEqual(report.table,[['Fictional pending',entity]]);
  }
  const literal='<table><tr><th>Fictional literal</th><td>&amp;emsp;</td></tr></table>';
  assert.ok(!runGrades(['grades'],literal).includes(warning));
  const literalReport=JSON.parse(runGrades(['grades','--json'],literal));
  assert.deepEqual(literalReport.table,[['Fictional literal','&amp;emsp;']]);
  assert.equal(Object.hasOwn(literalReport,'coverage'),false);
  for (const entity of ['&amp;nbsp', '&nbspish', '&#1600', '&emsp']) {
    const meaningful='<table><tr><th scope="row">Fictional literal</th><td>'+entity+'</td></tr></table>';
    assert.ok(!runGrades(['grades'],meaningful).includes(warning),entity);
    const report=JSON.parse(runGrades(['grades','--json'],meaningful));
    assert.deepEqual(report.table,[['Fictional literal',entity]],entity);
    assert.equal(Object.hasOwn(report,'coverage'),false,entity);assert.equal(Object.hasOwn(report,'warning'),false,entity);
  }
  const zero='<table><tr><th>Course</th><th>Grade</th></tr><tr><TH scope="row">Fictional zero</TH><TD>0</TD></tr></table>';
  const zeroText=runGrades(['grades'],zero);
  assert.match(zeroText,/Fictional zero \| 0/);assert.ok(!zeroText.includes(warning));
  const zeroData=JSON.parse(runGrades(['grades','--json'],zero));
  assert.deepEqual(zeroData.table,[['Course','Grade'],['Fictional zero','0']]);
  assert.equal(Object.hasOwn(zeroData,'coverage'),false);assert.equal(Object.hasOwn(zeroData,'warning'),false);
});

test('CLI --text, -t, -o are parsed as value flags and --json commands emit pure JSON on stdout', async (t) => {
  const home = createTestDirectory(t);
  const cli = new URL('../bin/vsuee.mjs', import.meta.url);
  const clientMod = new URL('../lib/moodle-client.mjs', import.meta.url);

  const runWithMock = (args) => {
    const script = `
      import { MoodleClient } from ${JSON.stringify(clientMod.href)};
      MoodleClient.prototype.downloadAssignmentRubrics = async (id) => ({ assignmentId: Number(id), downloadedFiles: [], rubricMarkdownPath: null, destination: '/tmp/r' });
      MoodleClient.prototype.downloadSubmissionFiles = async (id) => ({ assignmentId: Number(id), count: 0, files: [], destination: '/tmp/s' });
      MoodleClient.prototype.getSubmissionStatus = async (id) => ({ id: Number(id), title: 'HW 1', isSubmitted: false, isGraded: false, isOverdue: false, dueDate: 'Tomorrow', timeRemaining: '1d', submittedFiles: [] });
      MoodleClient.prototype.getCourseSubmissions = async (courseId) => ({ courseId, total: 0, submitted: 0, graded: 0, overdue: 0, submissions: [] });
      MoodleClient.prototype.getCourseContents = async (id) => ({ id: Number(id), title: 'Course ' + id, url: 'https://example.invalid/c', sections: [] });
      MoodleClient.prototype.getAssignments = async () => [];
      MoodleClient.prototype.getAssignmentDetails = async (id) => ({ id: Number(id), title: 'Assign ' + id, status: 'Pending', submittedFiles: [] });
      MoodleClient.prototype.submitAssignment = async (id, opts) => ({ success: true, assignId: Number(id), mode: opts.final ? 'final' : 'draft', status: 'Draft', onlineText: opts.onlineText, timestamp: '2026-01-01T00:00:00Z' });
      process.argv = [process.execPath, ${JSON.stringify(fileURLToPath(cli))}, ...${JSON.stringify(args)}];
      await import(${JSON.stringify(cli.href)});
    `;
    const res = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
      env: { ...process.env, HOME: home, USERPROFILE: home },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.ifError(res.error);
    return res;
  };

  for (const args of [
    ['assign', '101', '--download-rubric', '--json'],
    ['assign', '101', '--download-submission', '--json'],
    ['submission', '101', '--json'],
    ['submission', '101', '--download-rubric', '--json'],
    ['submission', '101', '--download-submission', '--json'],
    ['submissions', '--json'],
    ['submissions', '1610', '--json'],
  ]) {
    const res = runWithMock(args);
    assert.equal(res.status, 0, `${args.join(' ')}: ${res.stderr}`);
    assert.doesNotThrow(() => JSON.parse(res.stdout), `Expected pure JSON for ${args.join(' ')}, got: ${res.stdout}`);
  }

  // -o before positional courseId must not treat output filename as courseId
  const outMd = path.join(home, 'exported.md');
  const expRes = runWithMock(['export', '-o', outMd, '1610']);
  assert.equal(expRes.status, 0, expRes.stderr);
  assert.match(await fs.readFile(outMd, 'utf8'), /# Course 1610 \(ID: 1610\)/);

  // --text and -t before positional assignId must not treat text value as assignId
  for (const flag of ['--text', '-t']) {
    const subRes = runWithMock(['submit', flag, 'My answer text', '202', '--yes', '--json']);
    assert.equal(subRes.status, 0, subRes.stderr);
    const parsed = JSON.parse(subRes.stdout);
    assert.equal(parsed.assignId, 202);
    assert.equal(parsed.onlineText, 'My answer text');
  }
});

test('saveSession writes atomically without corrupting session.json under concurrent writes or following symlinks', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-atomic-sess-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const sessionFile = path.join(dir, 'session.json');
  const decoyTarget = path.join(dir, 'decoy.txt');
  await fs.writeFile(decoyTarget, 'DO_NOT_OVERWRITE', 'utf8');
  if (process.platform !== 'win32') {
    await fs.symlink(decoyTarget, sessionFile);
  }

  const client = new MoodleClient({ sessionFile });
  client.sessionCookie = 'cookie-a';
  client.sesskey = 'key-a';

  await Promise.all(Array.from({ length: 12 }, (_, i) => {
    client.sessionCookie = `cookie-${i}`;
    client.sesskey = `key-${i}`;
    return client.saveSession();
  }));

  const parsed = JSON.parse(await fs.readFile(sessionFile, 'utf8'));
  assert.match(parsed.sessionCookie, /^cookie-\d+$/);
  assert.equal(await fs.readFile(decoyTarget, 'utf8'), 'DO_NOT_OVERWRITE');
  if (process.platform !== 'win32') {
    const stat = await fs.lstat(sessionFile);
    assert.equal(stat.isSymbolicLink(), false);
    assert.equal(stat.mode & 0o777, 0o600);
  }
});

test('calendar and screenshot CLI commands honor -o shorthand flag', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-short-o-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const clientUrl = new URL('../lib/moodle-client.mjs', import.meta.url).href;
  const browserUrl = new URL('../lib/browser-runner.mjs', import.meta.url).href;
  const cliUrl = new URL('../bin/vsuee.mjs', import.meta.url).href;

  const calOut = path.join(home, 'custom.ics');
  const shotOut = path.join(home, 'custom.png');
  const runMock = (argv) => {
    const script = `
      import { MoodleClient } from ${JSON.stringify(clientUrl)};
      import { BrowserRunner } from ${JSON.stringify(browserUrl)};
      MoodleClient.prototype.init = async () => {};
      MoodleClient.prototype.checkStatus = async () => ({ authenticated: true, user: { fullname: 'Test' }, sesskey: 'k' });
      MoodleClient.prototype.exportCalendarIcs = async (dest) => ({ path: dest, count: 0 });
      BrowserRunner.prototype.captureScreenshot = async (target, out) => ({ target, path: out });
      process.argv = [process.execPath, 'vsuee', ...${JSON.stringify(argv)}];
      await import(${JSON.stringify(cliUrl)});
    `;
    const res = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
      env: { ...process.env, HOME: home, USERPROFILE: home },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.ifError(res.error);
    return res;
  };

  const calRes = runMock(['calendar', '-o', calOut, '--json']);
  assert.equal(calRes.status, 0, calRes.stderr);
  assert.equal(JSON.parse(calRes.stdout).path, calOut);

  const shotRes = runMock(['screenshot', 'course', '1610', '-o', shotOut, '--json']);
  assert.equal(shotRes.status, 0, shotRes.stderr);
  assert.equal(JSON.parse(shotRes.stdout).path, shotOut);
});

function runSubmissionReportCli(mode, json, t, quiet = true) {
  const home = createTestDirectory(t);
  const cli = new URL('../bin/vsuee.mjs', import.meta.url);
  const clientUrl = new URL('../lib/moodle-client.mjs', import.meta.url).href;
  const fixtureUrl = new URL('./submission-report-fixture.mjs', import.meta.url).href;
  const argv = [process.execPath, fileURLToPath(cli), 'submissions', '--course', '42', ...(quiet ? ['--quiet'] : []), ...(json ? ['--json'] : [])];
  const code = [
    "import { writeSync } from 'node:fs';",
    "import net from 'node:net';",
    "let external = 0; const deny = () => { external++; throw Error('Unexpected external call'); };",
    'globalThis.fetch = deny; net.Socket.prototype.connect = deny;',
    'const { MoodleClient } = await import(' + JSON.stringify(clientUrl) + ');',
    'const { installSubmissionFixture } = await import(' + JSON.stringify(fixtureUrl) + ');',
    'const { ids, inspected, forbidden } = installSubmissionFixture(MoodleClient.prototype, ' + JSON.stringify(mode) + ');',
    'MoodleClient.prototype.init = async () => {};',
    'MoodleClient.prototype.ensureAuthenticated = async () => {};',
    "MoodleClient.prototype.checkStatus = async () => ({ authenticated: true, user: { id: 1, fullname: 'Fictional' } });",
    "process.once('exit', (code) => { const ok = code === 0 && external === 0 && forbidden.length === 0 && JSON.stringify(inspected.sort((a,b)=>a-b)) === JSON.stringify(ids); writeSync(2, ok ? 'SUBMISSION_FIXTURE_WITNESS_OK\\n' : 'SUBMISSION_FIXTURE_WITNESS_FAILED\\n'); });",
    'process.argv = ' + JSON.stringify(argv) + '; await import(' + JSON.stringify(cli.href) + ');',
  ].join('\n');
  const env = { HOME: home, USERPROFILE: home, VSUEE_SKIP_LIVE: '1' };
  for (const key of ['PATH', 'Path', 'SystemRoot', 'ComSpec', 'TEMP', 'TMP', 'TMPDIR']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', code], { env, encoding: 'utf8', timeout: 10_000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.status, 0, result.stderr);
  assert.equal((result.stderr.match(/SUBMISSION_FIXTURE_WITNESS_OK/g) || []).length, 1, result.stderr);
  assert.doesNotMatch(result.stderr, /SUBMISSION_FIXTURE_WITNESS_FAILED|Unexpected external call|Unexpected submission or download|AssertionError|fictional-private/);
  return result.stdout.replace(/\r\n/g, '\n');
}

for (const mode of ['mixed', 'failed', 'healthy']) {
  test('submission CLI separates unavailable from pending (' + mode + ')', (t) => {
    assertSubmissionReport(JSON.parse(runSubmissionReportCli(mode, true, t)), mode);
    const text = runSubmissionReportCli(mode, false, t);
    if (mode === 'mixed') {
      const progressText = runSubmissionReportCli(mode, false, t, false);
      assert.match(progressText, /\[Submissions\] Progress: 7\/7 \(100%\)/);
      assert.match(progressText, /Unavailable:\s+4/);
      assert.doesNotMatch(progressText, /fictional-private|undefined/);
      assertSubmissionReport(JSON.parse(runSubmissionReportCli(mode, true, t, false)), mode);
    }
    assert.doesNotMatch(text, /undefined|fictional-private/);
    if (mode !== 'healthy') {
      assert.match(text, /Unavailable:\s+4/);
      for (const id of [4, 5, 6, 7]) {
        assert.ok(text.includes('[UNAVAILABLE] Fixture ' + id + ' (ID: ' + id + ')\n  Status could not be inspected.\n  Inspect:   vsuee submission ' + id), text);
      }
      assert.equal((text.match(/\[UNAVAILABLE\]/g) || []).length, 4);
      assert.doesNotMatch(text, /\[(?:PENDING|OVERDUE|SUBMITTED)\].*Fixture [4-7]/);
      if (mode === 'failed') assert.doesNotMatch(text, /Due Date:|\[(?:PENDING|OVERDUE|SUBMITTED)\]/);
    } else {
      assert.doesNotMatch(text, /Unavailable:|\[UNAVAILABLE\]/);
    }
    if (mode !== 'failed') {
      assert.match(text, /\[SUBMITTED\] \[GRADE: 1\/1\] Fixture 1/);
      assert.match(text, /\[PENDING\] \[Not graded\] Fixture 2/);
      assert.match(text, /\[OVERDUE\] \[Not graded\] Fixture 3/);
    }
  });
}

test('CLI unknown commands preserve the selected error format', (t) => {
  const home = createTestDirectory(t);
  const cli = new URL('../bin/vsuee.mjs', import.meta.url);
  const client = new URL('../lib/moodle-client.mjs', import.meta.url);
  const sync = new URL('../lib/sync-manager.mjs', import.meta.url);
  const env = { HOME: home, USERPROFILE: home, TZ: 'UTC' };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;

  const run = (args, extraCommandLength = 0, deferError = false) => {
    const script = `
      globalThis.fetch = () => {
        process.stderr.write('Unexpected external fetch');
        throw new Error('Unexpected external fetch');
      };
      const { MoodleClient } = await import(${JSON.stringify(client.href)});
      MoodleClient.prototype.init = async () => {};
      const { SyncManager } = await import(${JSON.stringify(sync.href)});
      SyncManager.prototype.getPreviousSnapshot = async () => ({});
      SyncManager.prototype.getLatestSnapshot = async () => ({});
      SyncManager.prototype.diffSnapshots = () => ({ hasChanges: false });
      process.argv = [process.execPath, ${JSON.stringify(fileURLToPath(cli))}, ...${JSON.stringify(args)}];
      if (${extraCommandLength}) process.argv.push('x'.repeat(${extraCommandLength}));
      if (${deferError}) {
        const write = process.stderr.write.bind(process.stderr);
        process.stderr.write = (...args) => {
          setImmediate(() => write(...args));
          return true;
        };
      }
      await import(${JSON.stringify(cli.href)});
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
      env, encoding: 'utf8', timeout: 10_000, maxBuffer: 4 * 1024 * 1024,
    });
    assert.ifError(result.error);
    return result;
  };

  const message = 'Unknown command: dff';
  for (const args of [['dff', '--json'], ['--json', 'dff']]) {
    const result = run(args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.deepEqual(JSON.parse(result.stderr), { error: true, message });
  }

  // Generate the long command inside the child, not in the OS argument list.
  const longLength = 2 * 1024 * 1024;
  const long = run(['--json'], longLength);
  assert.equal(long.status, 1);
  assert.equal(long.stdout, '');
  const longError = JSON.parse(long.stderr);
  assert.equal(longError.error, true);
  assert.ok(longError.message === `Unknown command: ${'x'.repeat(longLength)}`);

  const deferred = run(['dff', '--json'], 0, true);
  assert.equal(deferred.status, 1);
  assert.equal(deferred.stdout, '');
  assert.deepEqual(JSON.parse(deferred.stderr), { error: true, message });

  const text = run(['dff']);
  assert.equal(text.status, 1);
  assert.match(text.stdout, /Usage:/);
  assert.equal(text.stderr.trim(), message);

  const help = run(['dff', '--help']);
  assert.equal(help.status, 0);
  assert.equal(help.stderr, '');
  assert.equal(help.stdout, text.stdout);

  const diff = run(['diff', '--json']);
  assert.equal(diff.status, 0);
  assert.equal(diff.stderr, '');
  assert.deepEqual(JSON.parse(diff.stdout), { hasChanges: false });
});
