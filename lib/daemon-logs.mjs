export async function readDaemonLogs(args, { stdoutPath, stderrPath, readFile }) {
  const flags = args.filter(arg => arg === '--limit' || arg.startsWith('--limit='));
  if (flags.length > 1) throw new Error('Specify --limit at most once.');
  const [flag] = flags;
  const raw = flag === undefined ? '30' : flag === '--limit'
    ? args[args.indexOf(flag) + 1] : flag.slice('--limit='.length);
  const limit = Number(raw);
  if (!raw || /[^0-9]/.test(raw) || !Number.isSafeInteger(limit) || limit < 1) {
    throw new Error('--limit must be a positive integer.');
  }

  const tail = async (file, missing, unavailable) => {
    try {
      const lines = (await readFile(file, 'utf8')).split(/\r?\n/);
      if (lines.at(-1) === '') lines.pop();
      return lines.slice(-limit).join('\n');
    } catch (error) {
      return error?.code === 'ENOENT' ? missing : unavailable;
    }
  };

  return {
    stdout: await tail(stdoutPath, '(No stdout logs found)', '(Could not read stdout logs)'),
    stderr: await tail(stderrPath, '(No stderr logs found)', '(Could not read stderr logs)'),
  };
}
