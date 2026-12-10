/**
 * One command-line argument, classified once. An option keeps a `--name=value` value
 * attached, so that value can never be read as another option, a switch or a positional.
 */
export type CliToken =
  | { kind: 'option'; name: string; inlineValue?: string }
  | { kind: 'value'; text: string; afterTerminator: boolean };

/**
 * Classify arguments. In `--name=value` only the first `=` separates; the value keeps any
 * later `=` and may be empty or start with `--`. After a bare `--`, every argument is a plain
 * value, never an option.
 */
export function tokenizeCliArgs(args: readonly string[]): CliToken[] {
  const tokens: CliToken[] = [];
  let afterTerminator = false;
  for (const arg of args) {
    if (afterTerminator) {
      tokens.push({ kind: 'value', text: arg, afterTerminator });
    } else if (arg === '--') {
      afterTerminator = true;
    } else if (arg.startsWith('--')) {
      const separator = arg.indexOf('=');
      tokens.push(
        separator > 2
          ? { kind: 'option', name: arg.slice(2, separator), inlineValue: arg.slice(separator + 1) }
          : { kind: 'option', name: arg.slice(2) }
      );
    } else {
      tokens.push({ kind: 'value', text: arg, afterTerminator });
    }
  }
  return tokens;
}

/**
 * The value of the option at `tokens[index]`: its inline `=` value, else the next argument
 * when that is a plain value before any `--`. `consumedNext` says the next token was used.
 */
export function optionValue(
  tokens: readonly CliToken[],
  index: number
): { value: string | undefined; consumedNext: boolean } {
  const token = tokens[index];
  if (token?.kind === 'option' && token.inlineValue !== undefined) {
    return { value: token.inlineValue, consumedNext: false };
  }
  const next = tokens[index + 1];
  if (next?.kind === 'value' && !next.afterTerminator) {
    return { value: next.text, consumedNext: true };
  }
  return { value: undefined, consumedNext: false };
}

/**
 * Whether a presence-only switch such as `--json` or `--help` is given as an option of its
 * own. Throws when it carries an inline value: `--json=false` must not turn JSON on.
 */
export function hasSwitch(tokens: readonly CliToken[], name: string): boolean {
  let found = false;
  for (const token of tokens) {
    if (token.kind !== 'option' || token.name !== name) continue;
    if (token.inlineValue !== undefined) {
      throw new Error(`--${name} takes no value (got "--${name}=${token.inlineValue}").`);
    }
    found = true;
  }
  return found;
}

/**
 * Read the HTTP `--port` flag in either `--port N` or `--port=N` form.
 * Returns undefined when the flag is absent. When it is repeated, the last one wins.
 * Throws when any value is not a TCP port, so the server never silently listens
 * somewhere the user did not ask for.
 */
export function readPortFlag(argv: readonly string[]): number | undefined {
  const tokens = tokenizeCliArgs(argv);
  let port: number | undefined;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.kind !== 'option' || token.name !== 'port') continue;
    const { value, consumedNext } = optionValue(tokens, index);
    const parsed = value !== undefined && /^\d+$/.test(value) ? Number(value) : Number.NaN;
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      const received = value === undefined ? 'no value' : `"${value}"`;
      throw new Error(`--port must be a whole number from 1 to 65535 (got ${received}).`);
    }
    port = parsed;
    if (consumedNext) index++;
  }
  return port;
}
