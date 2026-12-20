import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { constants } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const testDir = path.join(root, 'test');

try {
  const tests = readdirSync(testDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && !entry.name.startsWith('.') && entry.name.endsWith('.test.mjs'))
    .map(entry => path.join(testDir, entry.name))
    .sort();
  if (tests.length === 0) throw new Error('No test/*.test.mjs files were found.');

  // Explicit paths work on Node 18 and do not require a shell to expand a glob.
  // Keep the existing integration suite's opt-in environment unchanged.
  const result = spawnSync(process.execPath, ['--test', ...tests], {
    cwd: root, stdio: 'inherit', shell: false,
  });
  if (result.error) throw result.error;
  const signal = constants.signals[result.signal];
  process.exitCode = result.status ?? (signal ? 128 + signal : 1);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
