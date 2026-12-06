import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import type { SettingsWriteParams } from '@stim-cli/core/protocol';
import {
  currentTailnet,
  isJsonObject,
  localEndpoint,
  MACHINE_CREDENTIALS_VERSION,
  readBuildMachines,
  readSettingsMachines,
  settingsMachinesFile,
  settingsMachinesLock,
  type MachineCredential,
  type SettingWriteResult,
} from '@stim-cli/core/state';
import { withDirLock } from '../dir-lock.ts';
import { configuredMachines, INVALID_MACHINES, INVALID_MACHINES_REMEDY } from '../device-host/machines.ts';
import {
  diagnoseTailscale,
  endpoint,
  findPeer,
  openAuthenticated,
  parseMachine,
  reachMachine,
  realIo,
  sayHello,
  sayRequest,
  setupRemedy,
  type Endpoint,
  type KeyConfirmer,
  type TailnetMachineIo,
} from '../offload/tailnet.ts';
import { PEER } from '@stim-cli/core/protocol';
import { isRpcResult } from '@stim-cli/core/receive-protocol';
import { getConfigDir } from './config.ts';
import { SettingsRefusal } from './settings-payload.ts';

const WRITE_TIMEOUT_MS = 90_000;

type Reply = { result: Record<string, unknown> } | { error: { code: string; message: string } };

export interface RemoteSettingsIo extends TailnetMachineIo {
  /** Sends `settings.write` as this machine's settings approval on the machine at `target`. */
  write: (target: Endpoint, serverKey: string, params: SettingsWriteParams) => Promise<Reply>;
}

async function write(target: Endpoint, serverKey: string, params: SettingsWriteParams): Promise<Reply> {
  const socket = await openAuthenticated(target, { access: 'settings', serverKey }, WRITE_TIMEOUT_MS);
  if (!('send' in socket)) return { error: { code: socket.code ?? 'unreachable', message: socket.failure } };
  try {
    const hello = await sayHello(
      socket,
      { client: { name: 'stim', version: '1', peer: PEER }, access: 'settings' },
      WRITE_TIMEOUT_MS,
    );
    if ('error' in hello) return hello;
    return await sayRequest(socket, 2, 'settings.write', params, WRITE_TIMEOUT_MS);
  } finally {
    socket.close(1000);
  }
}

export const remoteSettingsIo: RemoteSettingsIo = { ...realIo, write };

function refuse(message: string, remedy: string | null): SettingsRefusal {
  return new SettingsRefusal('STIM_SETTINGS_REFUSED', message, remedy);
}

function outdated(machine: string, version: string): SettingsRefusal {
  return refuse(
    `${machine} runs a Stim that does not take settings from another machine. Update Stim there first.`,
    `Run \`stim remote update ${machine} --to ${version}\`, or on ${machine} run: npm i -g stim@${version} && stim service install`,
  );
}

function store(change: (credentials: MachineCredential[]) => MachineCredential[]): void {
  withDirLock(
    settingsMachinesLock(),
    () => {
      const file = settingsMachinesFile();
      const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      try {
        const machines = change(readSettingsMachines());
        writeFileSync(tmp, `${JSON.stringify({ version: MACHINE_CREDENTIALS_VERSION, machines }, null, 2)}\n`, {
          mode: 0o600,
        });
        renameSync(tmp, file);
      } finally {
        rmSync(tmp, { force: true });
      }
    },
    { ensureParent: () => mkdirSync(getConfigDir(), { recursive: true }) },
  );
}

function save(credential: MachineCredential): void {
  store((credentials) => [...credentials.filter((each) => each.machine !== credential.machine), credential]);
}

/** Forgets this machine's settings credential for `machine`. */
export function forgetSettingsMachine(machine: string): void {
  if (readSettingsMachines().some((each) => each.machine === machine))
    store((credentials) => credentials.filter((each) => each.machine !== machine));
}

/**
 * Writes one machine-layer setting on `machine`, a `remote.machines` entry, under the settings approval that machine
 * recorded for this one. Without that approval it asks for it, and refuses with the `stim setup --settings` command a
 * person runs there.
 */
export async function writeRemoteSetting(
  machine: string,
  params: SettingsWriteParams,
  version: string,
  io: RemoteSettingsIo = remoteSettingsIo,
  confirmKey: KeyConfirmer = () => Promise.resolve(false),
): Promise<SettingWriteResult> {
  const configured = configuredMachines();
  if (configured === null) throw new SettingsRefusal('STIM_BAD_ARG', INVALID_MACHINES, INVALID_MACHINES_REMEDY);
  const parsed = parseMachine(machine);
  if (!parsed || !configured.includes(machine))
    throw new SettingsRefusal(
      'STIM_BAD_ARG',
      `${machine} is not in remote.machines.`,
      `Run \`stim remote add ${machine}\` to add it, then retry.`,
    );
  const local = parsed.transport === 'local';
  const status = local ? null : await io.status();
  if (!local && !isJsonObject(status)) {
    const diagnosis = await diagnoseTailscale(io);
    throw refuse(diagnosis.message, diagnosis.remedy);
  }
  const peer = local ? null : findPeer(status, parsed.name);
  if (peer === 'missing' || peer === 'ambiguous')
    throw refuse(
      `${machine} is ${peer === 'missing' ? 'not on' : 'more than one machine on'} the tailnet this machine is signed in to.`,
      'Run `stim remote list` to check the machine.',
    );
  const target = peer ? endpoint(peer, parsed.port) : localEndpoint(parsed.name, parsed.port);
  const signedIn = local ? null : currentTailnet(status);
  const credential = readSettingsMachines().find((each) => each.machine === machine);
  const outcome = await reachMachine({
    machine,
    access: 'settings',
    endpoint: target,
    address: peer?.dnsName ?? parsed.name,
    ...(signedIn ? { tailnet: signedIn } : {}),
    credential,
    other: () => readBuildMachines().find((each) => each.machine === machine && each.state === 'approved'),
    persist: save,
    fix: true,
    deviceName:
      hostname()
        .replace(/[\p{Cc}\p{Cf}]/gu, '')
        .trim()
        .slice(0, 64) || 'Mac',
    setupFlags: ['settings'],
    serverVersion: version,
    io,
    tickets: new Map(),
    ...(local ? { confirmKey: (serverKey: string) => confirmKey(machine, serverKey) } : {}),
  });
  if (
    outcome.state !== 'not-asked' &&
    outcome.credential &&
    JSON.stringify(outcome.credential) !== JSON.stringify(credential)
  )
    save(outcome.credential);
  switch (outcome.state) {
    case 'approved':
      if (outcome.credential.serverKey)
        return written(machine, version, await io.write(target, outcome.credential.serverKey, params));
      break;
    case 'pending':
      throw refuse(
        `${machine} has not approved this machine for settings yet.`,
        outcome.command
          ? `A person on ${machine} runs this there to approve this machine: ${outcome.command}\nThen run this command again.`
          : setupRemedy(machine, null),
      );
    case 'outdated':
      throw outdated(machine, version);
    case 'key-changed':
      throw refuse(
        `${machine} answered with another stim-server key than the one this machine pinned for it.`,
        `If ${machine} was reinstalled, run \`stim remote remove ${machine}\` and \`stim remote add ${machine}\`, then retry.`,
      );
    case 'unconfirmed':
      throw refuse(
        `This machine did not confirm the server key fingerprint ${outcome.fingerprint} of ${machine}.`,
        'Retry in a terminal and compare the fingerprint with the one `stim setup` printed there.',
      );
    default:
      break;
  }
  throw refuse(
    `Could not reach ${machine}${'reason' in outcome ? `: ${outcome.reason}` : '.'}`,
    'Run `stim remote list` to check the machine, then retry.',
  );
}

function written(machine: string, version: string, reply: Reply): SettingWriteResult {
  if ('error' in reply) {
    if (reply.error.code === 'unknown-method') throw outdated(machine, version);
    throw refuse(`${machine} refused the settings write: ${reply.error.message}`, null);
  }
  const { result } = reply;
  if (!isRpcResult('settings.write', result))
    throw refuse(`${machine} answered the settings write with a reply this Stim does not read.`, null);
  if ('code' in result) throw new SettingsRefusal(result.code, result.message, result.remedy);
  return result;
}
