// Spawns vitest via process.execPath to avoid bin-resolution failures when
// Node is invoked directly (e.g. `node scripts/run-vitest.mjs`) without pnpm.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const forwardedArgs = process.argv.slice(2);
const vitestArgs =
  forwardedArgs[0] === '--' ? forwardedArgs.slice(1) : forwardedArgs;

const vitestEntrypoint = fileURLToPath(
  new URL('../node_modules/vitest/vitest.mjs', import.meta.url)
);

const sensitiveEnvName = /TOKEN|KEY|SECRET|PASSWORD|AUTH|OPENAI|ANTHROPIC|CLAUDE/i;
// Git exports these to hooks so that git commands find the hook's repository.
// Tests run git in their own temporary repositories; inheriting them (the
// pre-push hook runs this script) sends those commands into the checkout being
// pushed. Names from `git rev-parse --local-env-vars`, plus GIT_QUARANTINE_PATH:
// receive hooks set it, and Git then refuses every ref update, including a test's
// own commit in its temporary repository.
const repositoryGitEnvNames = new Set([
  'GIT_QUARANTINE_PATH',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_OBJECT_DIRECTORY',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_GRAFT_FILE',
  'GIT_INDEX_FILE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_REPLACE_REF_BASE',
  'GIT_PREFIX',
  'GIT_SHALLOW_FILE',
  'GIT_COMMON_DIR'
]);
const isRepositoryGitEnvName = (name) =>
  repositoryGitEnvNames.has(name.toUpperCase()) || /^GIT_CONFIG_(KEY|VALUE)_\d+$/i.test(name);
const testEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !sensitiveEnvName.test(name) && !isRepositoryGitEnvName(name)
  )
);

const child = spawn(process.execPath, [vitestEntrypoint, 'run', ...vitestArgs], {
  stdio: 'inherit',
  env: testEnv
});

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }

  process.exit(code ?? 1);
});

child.on('error', (error) => {
  console.error('[test] Failed to start vitest:', error);
  process.exit(1);
});
