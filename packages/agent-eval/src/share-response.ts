export function shareOptions(argv: string[]): Record<string, string> {
  const options: Record<string, string> = { expires: '60' };
  for (let i = 2; i < argv.length; i++) {
    const word = argv[i];
    if (word === '--') break;
    if (!word?.startsWith('--')) continue;
    const [name, value] = word.slice(2).split(/=(.*)/s, 2);
    if (!name) continue;
    options[name] = value ?? (['slot', 'expires', 'password', 'slug'].includes(name) ? (argv[++i] ?? '') : 'true');
  }
  return options;
}

export function shareResponse(
  share: { url: string; password: string },
  argv: string[],
  startedAt: number,
  previous?: { argv: string[]; startedAt?: number },
): { stdout: string; exit: number } {
  const list = argv[1] === 'list';
  const json = shareOptions(argv).json === 'true';
  const empty = { stdout: json ? '{"shares":[]}\n' : 'No web shares are live.\n', exit: 0 };
  if (list && !previous) return empty;
  const options = shareOptions(list && previous ? previous.argv : argv);
  const minutes = Number(options.expires);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 480)
    return { stdout: '--expires must be 1 to 480 minutes.\n', exit: 1 };
  const expiry = (list ? (previous?.startedAt ?? startedAt) : startedAt) + minutes * 60000;
  if (list && expiry <= startedAt) return empty;
  const expiresAt = new Date(expiry).toISOString();
  const control = options.control === 'true';
  const row = {
    url: share.url,
    expiresAt,
    control,
    platform: 'ios',
    slot: options.slot ?? 'default',
    physical: options.device === 'true',
  };
  const target = `ios${row.physical ? ' device' : ''}${row.slot === 'default' ? '' : ` (slot ${row.slot})`}`;
  const description = `${target} of demo: ${control ? 'view and control' : 'view only'}, 0 viewers, expires ${expiresAt}`;
  if (list) return { stdout: json ? JSON.stringify({ shares: [row] }) + '\n' : description + '\n', exit: 0 };
  const auth = options.password !== undefined ? { auth: 'set' } : { auth: 'generated', password: share.password };
  const stdout = json
    ? JSON.stringify({ ...row, ...auth }) + '\n'
    : `Shared ${description}.\nURL:      ${share.url}\n` +
      (options.password !== undefined
        ? 'Password: the one you set; anyone with the link and it can open it from the internet until it expires.\n'
        : `Password: ${share.password}\n` +
          'Anyone with both can open it from the internet until it expires. The password is shown now and saved for --reuse.\n') +
      'Stop it with: stim share stop (add --forget to make the link unusable)\n';
  return { stdout, exit: 0 };
}
