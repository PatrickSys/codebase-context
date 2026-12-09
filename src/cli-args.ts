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
