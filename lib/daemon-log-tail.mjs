export function parseDaemonLogLimit(args) {
  const flags = args.filter(arg => arg === '--limit' || arg.startsWith('--limit='));
  if (flags.length === 0) return 30;
  if (flags.length > 1) throw new Error('Specify --limit at most once.');

  const flag = flags[0];
  const raw = flag === '--limit' ? args[args.indexOf(flag) + 1] : flag.slice('--limit='.length);
  const limit = Number(raw);
  if (typeof raw !== 'string' || !/^\d+$/.test(raw) || !Number.isSafeInteger(limit) || limit < 1) {
    throw new Error('--limit must be a positive integer.');
  }
  return limit;
}

export function tailDaemonLog(raw, limit) {
  const lines = raw.split(/\r?\n/);
  // Remove the separator's empty segment, not real blank entries before it.
  if (raw.endsWith('\n')) lines.pop();
  return lines.slice(-limit).join('\n');
}
