/**
 * Split `--name=value` tokens into `--name value` so every CLI parser sees one form.
 * Only the first `=` separates; the value keeps any later `=` characters.
 */
export function expandInlineFlagValues(args: readonly string[]): string[] {
  const expanded: string[] = [];
  for (const arg of args) {
    const separator = arg.startsWith('--') ? arg.indexOf('=') : -1;
    if (separator > 2) {
      expanded.push(arg.slice(0, separator), arg.slice(separator + 1));
    } else {
      expanded.push(arg);
    }
  }
  return expanded;
}

/**
 * Read the HTTP `--port` flag in either `--port N` or `--port=N` form.
 * Returns undefined when the flag is absent; throws when its value is not a TCP port,
 * so the server never silently listens somewhere the user did not ask for.
 */
export function readPortFlag(argv: readonly string[]): number | undefined {
  const args = expandInlineFlagValues(argv);
  const index = args.indexOf('--port');
  if (index === -1) return undefined;
  const value = args[index + 1];
  const port = value !== undefined && /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    const received = value === undefined ? 'no value' : `"${value}"`;
    throw new Error(`--port must be a whole number from 1 to 65535 (got ${received}).`);
  }
  return port;
}
