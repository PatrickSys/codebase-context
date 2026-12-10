/**
 * Build a spawn-ready invocation for a package-manager style CLI.
 *
 * On Windows `pnpm`, `npm` and `npx` are `.cmd` shims. Node >= 18.20.2 refuses
 * to spawn a `.cmd` file without a shell (EINVAL), and older versions fail with
 * ENOENT, so the Windows branch has to go through the shell. Every argument
 * these callers pass is a constant literal, so nothing user-supplied reaches the
 * shell command line. Other platforms spawn the binary directly, which keeps
 * signals and exit codes intact.
 *
 * @param {NodeJS.Platform} platform
 * @param {string} command
 * @param {string[]} [args]
 * @returns {{ command: string, args: string[], shell: boolean }}
 */
export function packageManagerInvocation(platform, command, args = []) {
  return { command, args: [...args], shell: platform === 'win32' };
}
