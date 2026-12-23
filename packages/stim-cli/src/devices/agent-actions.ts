import { realpath } from 'node:fs/promises';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
  agentDeviceStateDirsAsync,
  agentSessionDirs,
  createAsyncAgentActionReader as createAsyncSessionActionReader,
  type AgentTarget,
  type AgentRecordSelection,
  type MacosAppRecord,
  type NdjsonRecord,
  type ProjectRecord,
} from '@stim-cli/core/state';
import type { LocalAgentActionReader, LocalAgentActionReaderFactory } from '@stim-cli/agent-driver';
import { inspectProcessStart, type ProcessStart } from '../process-identity.ts';
import { projectDeviceSlots } from './device-slots.ts';
import { agentDeviceLiveness, readAgentDeviceRecordsAsync } from './activity.ts';

export type { AgentTarget } from '@stim-cli/core/state';

const LOCAL_AGENT_ACTION_READERS: readonly (() => Promise<LocalAgentActionReaderFactory>)[] = [
  async () => (await import('@stim-cli/agent-driver-argent/actions')).createArgentActionReader,
];

export function workspaceAgentTargets(
  project: ProjectRecord | null | undefined,
  macos?: MacosAppRecord | null,
): AgentTarget[] {
  const targets: AgentTarget[] = [];
  if (project?.apksim?.owned)
    targets.push({
      platform: 'android',
      id: 'apksim:' + project.apksim.name,
      name: project.apksim.name,
      slot: 'default',
    });
  if (macos?.app && macos.bundleId)
    targets.push({
      platform: 'macos',
      id: macos.launchId,
      slot: 'default',
      bundleId: macos.bundleId,
      launchedAt: macos.app.startedAtMicros / 1000,
    });
  let slots: ReturnType<typeof projectDeviceSlots>;
  try {
    slots = projectDeviceSlots(project);
  } catch {
    return [];
  }
  for (const { slot, platforms } of slots) {
    const { ios, android } = platforms;
    if (ios?.owned && typeof ios.deviceUdid === 'string') targets.push({ platform: 'ios', id: ios.deviceUdid, slot });
    if (android?.owned && typeof android.consolePort === 'number' && typeof android.avdName === 'string')
      targets.push({ platform: 'android', id: `emulator-${android.consolePort}`, slot, name: android.avdName });
  }
  return targets;
}

export interface AgentActionReaderOptions {
  targets: AgentTarget[] | (() => AgentTarget[]);
  sinceTs?: number;
  home?: string;
  now?: () => number;
  startOf?: (pid: number) => ProcessStart;
  env?: NodeJS.ProcessEnv;
}

export function createAsyncAgentActionReader(
  { targets, sinceTs, home = homedir(), env, now, startOf = inspectProcessStart }: AgentActionReaderOptions,
  signal?: AbortSignal,
): (selection?: AgentRecordSelection) => Promise<NdjsonRecord[]> {
  let sessionsDirs: string[] = [];
  const apkSimJournals = new Map<string, string>();
  const claimed = new Map<string, { id: string; since: number } | null>();
  let canonical = new Map<string, string>();
  const read = createAsyncSessionActionReader(
    {
      sessionsDirs: () => sessionsDirs,
      targets,
      sinceTs,
      now,
      claimedDevice: (session, sessionsDir, ts) => {
        const instance = apkSimJournals.get(sessionsDir);
        if (instance) return instance;
        const key = `${canonical.get(dirname(sessionsDir))}\0${session}`;
        const claim = claimed.get(key);
        if (basename(sessionsDir) === 'session-journals') return claim && ts >= claim.since ? claim.id : null;
        return (claimed.has(key) ? claim : claimed.get(`\0${session}`))?.id ?? null;
      },
    },
    signal,
  );
  let driverReaders: Promise<LocalAgentActionReader[]> | undefined;
  return async (selection) => {
    signal?.throwIfAborted();
    const roots = await agentDeviceStateDirsAsync(home, env);
    canonical = new Map();
    const canonicalize = async (path: string) => {
      if (canonical.has(path)) return canonical.get(path)!;
      const value = await realpath(path).catch(() => resolve(path));
      canonical.set(path, value);
      return value;
    };
    for (const root of roots) await canonicalize(root);
    sessionsDirs = roots.flatMap(agentSessionDirs);
    claimed.clear();
    const byId = new Map((typeof targets === 'function' ? targets() : targets).map((target) => [target.id, target]));
    apkSimJournals.clear();
    for (const target of byId.values()) {
      if (
        target.platform !== 'android' ||
        !target.name ||
        !/^stim-[a-f0-9]{12}$/.test(target.name) ||
        target.id !== 'apksim:' + target.name
      )
        continue;
      const [, journals] = agentSessionDirs(join(home, '.apksim', 'run', target.name, 'agent-device'));
      apkSimJournals.set(journals, target.id);
      sessionsDirs.push(journals);
    }
    if ([...byId.values()].some((target) => target.platform !== 'macos')) {
      for (const record of await readAgentDeviceRecordsAsync(home, env)) {
        signal?.throwIfAborted();
        if (record.kind !== 'claim' || !record.session || !record.deviceId) continue;
        await nextTurn();
        if (agentDeviceLiveness(record, startOf) !== 'live') continue;
        const key = `${record.stateDir ? await canonicalize(record.stateDir) : ''}\0${record.session}`;
        const target = byId.get(record.deviceId);
        const previous = claimed.get(key);
        if (
          !target ||
          target.platform === 'macos' ||
          (target.name !== undefined && target.name !== record.deviceName) ||
          previous === null ||
          (previous && previous.id !== target.id)
        )
          claimed.set(key, null);
        else claimed.set(key, { id: target.id, since: record.createdAtMs ?? -Infinity });
      }
    }
    signal?.throwIfAborted();
    driverReaders ??= Promise.all(
      LOCAL_AGENT_ACTION_READERS.map(async (load) => (await load())({ targets, sinceTs, env, home })),
    );
    const logged: NdjsonRecord[] = [];
    for (const readDriver of await driverReaders) for (const record of await readDriver(selection)) logged.push(record);
    signal?.throwIfAborted();
    const records = await read(selection);
    return logged.length ? [...records, ...logged].toSorted((a, b) => Number(a.ts) - Number(b.ts)) : records;
  };
}
