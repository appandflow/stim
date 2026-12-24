import { closeSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { configDir } from '../index.ts';
import { ambientEnv } from '../context.ts';
import { agentDeviceStateDirsIn, userHome } from './paths.ts';

export function agentDeviceStateDirs(
  home: string = userHome(ambientEnv()),
  env: NodeJS.ProcessEnv = ambientEnv(),
): string[] {
  const override = env.AGENT_DEVICE_STATE_DIR?.trim();
  const dirs = new Set([override ? resolve(override) : join(home, '.agent-device')]);
  const workspaces = join(configDir(), 'workspaces');
  try {
    for (const name of readdirSync(workspaces))
      for (const dir of agentDeviceStateDirsIn(join(workspaces, name)))
        try {
          if (statSync(dir).isDirectory()) dirs.add(dir);
        } catch {}
  } catch {}
  return [...dirs];
}

export async function agentDeviceStateDirsAsync(
  home: string = userHome(ambientEnv()),
  env: NodeJS.ProcessEnv = ambientEnv(),
): Promise<string[]> {
  const override = env.AGENT_DEVICE_STATE_DIR?.trim();
  const dirs = new Set([override ? resolve(override) : join(home, '.agent-device')]);
  const workspaces = join(configDir(), 'workspaces');
  try {
    for (const name of await readdir(workspaces))
      for (const dir of agentDeviceStateDirsIn(join(workspaces, name)))
        try {
          if ((await stat(dir)).isDirectory()) dirs.add(dir);
        } catch {}
  } catch {}
  return [...dirs];
}

// https://github.com/callstack/agent-device/pull/4999
export function agentSessionDirs(stateDir: string): [sessions: string, journals: string] {
  return [join(stateDir, 'sessions'), join(stateDir, 'session-journals')];
}

export function agentEventFiles(stateDir: string): string[] {
  return agentSessionDirs(stateDir).flatMap((dir) => {
    try {
      return readdirSync(dir).map((name) => join(dir, name, 'events.ndjson'));
    } catch {
      return [];
    }
  });
}

function missingAt(error: unknown, path: string): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT' && 'path' in error && error.path === path;
}

function journalSession(path: string): string | null {
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(8192);
    const end = buffer.subarray(0, readSync(fd, buffer)).indexOf(10);
    if (end < 0) return null;
    const event = JSON.parse(buffer.toString('utf8', 0, end));
    return event?.version === 1 && typeof event.session === 'string' ? event.session : null;
  } finally {
    closeSync(fd);
  }
}

/** Latest event mtime for a claim. A null session selects all journals in a device-private state directory. */
export function agentSessionTime(stateDir: string, session: string | null, createdAtMs: number | null): number | null {
  const [sessions, journals] = agentSessionDirs(stateDir);
  let latest: number | null = null;
  try {
    for (const id of readdirSync(journals, { withFileTypes: true })) {
      if (!id.isDirectory()) continue;
      const path = join(journals, id.name, 'events.ndjson');
      const at = statSync(path).mtimeMs;
      if (createdAtMs !== null && at < createdAtMs) continue;
      if (session !== null) {
        const name = journalSession(path);
        if (!name) return null;
        if (name !== session) continue;
      }
      latest = Math.max(latest ?? at, at);
    }
  } catch (error) {
    if (!missingAt(error, journals)) return null;
  }
  if (!session) return latest;
  const legacy = join(sessions, session.replaceAll(/[^a-zA-Z0-9._-]/g, '_'), 'events.ndjson');
  try {
    const at = statSync(legacy).mtimeMs;
    if (createdAtMs === null || at >= createdAtMs) latest = Math.max(latest ?? at, at);
  } catch (error) {
    if (!missingAt(error, legacy)) return null;
  }
  return latest;
}
