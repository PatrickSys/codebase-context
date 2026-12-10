/**
 * Build a spawn-ready invocation for a package-manager CLI run with constant arguments.
 *
 * On Windows `pnpm`, `npm` and `npx` are `.cmd` shims. Node >= 18.20.2 refuses
 * to spawn a `.cmd` file without a shell (EINVAL), and older versions fail with
 * ENOENT, so the Windows branch has to go through the shell. The shell does not
 * quote arguments, so only plain literal arguments are accepted; anything else
 * (a search query, a path with spaces) throws instead of being re-split or
 * interpreted by cmd.exe. The Windows command is one string, which avoids Node's
 * DEP0190 warning for argument arrays with `shell: true`. Other platforms spawn
 * the binary directly, which keeps signals and exit codes intact.
 *
 * @param {NodeJS.Platform} platform
 * @param {string} command
 * @param {string[]} [args]
 * @returns {{ command: string, args: string[], shell: boolean }}
 */
export function packageManagerInvocation(platform, command, args = []) {
  if (platform !== 'win32') return { command, args: [...args], shell: false };
  for (const part of [command, ...args]) {
    if (!/^[\w@./:=-]+$/.test(part)) {
      throw new Error(
        `Refusing to pass ${JSON.stringify(part)} through the Windows shell unquoted.`
      );
    }
  }
  return { command: [command, ...args].join(' '), args: [], shell: true };
}
