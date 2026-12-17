import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const testDir = path.join(root, 'test');
const files = readdirSync(testDir, { withFileTypes: true })
  .filter((entry) => entry.isFile() && !entry.name.startsWith('.') && entry.name.endsWith('.test.mjs'))
  .map((entry) => entry.name)
  .sort()
  // Node can interpret bracketed absolute paths as glob patterns.
  .map((name) => `test/${name}`);

if (files.length === 0) {
  console.error('No test/*.test.mjs files found.');
  process.exitCode = 1;
} else {
  const result = spawnSync(process.execPath, ['--test', ...files], {
    cwd: root,
    stdio: 'inherit',
    shell: false,
  });
  if (result.error) console.error('Could not start the Node test runner.');
  process.exitCode = result.status ?? 1;
}
