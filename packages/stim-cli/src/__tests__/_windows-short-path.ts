import { execSync } from 'node:child_process';

export function windowsShortPath(path: string): string {
  return execSync('for %I in ("%STIM_TEST_PATH%") do @echo %~sI', {
    encoding: 'utf8',
    shell: 'cmd.exe',
    env: { ...process.env, STIM_TEST_PATH: path },
  }).trim();
}
