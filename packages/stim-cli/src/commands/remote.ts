import chalk from 'chalk';
import { defineOp, type Op } from '../cli/define-op.ts';
import type { StimContext } from '@stim-cli/core';
import { keyFingerprint } from '@stim-cli/core/noise-session';
import {
  deviceHostMachinesFile,
  machineNameError,
  readBuildMachines,
  readDeviceHostMachines,
  readSettingsMachines,
  type MachineCredential,
} from '@stim-cli/core/state';
import type { Finding } from '../diagnostics/doctor.ts';
import { processContext } from '../cli-operation.ts';
import { phaseLine } from '../command-output.ts';
import {
  configuredMachineNames,
  configuredMachines,
  forgetDeviceHostMachine,
  INVALID_MACHINES,
  INVALID_MACHINES_REMEDY,
  inspectDeviceHostMachines,
} from '../device-host/machines.ts';
import { forgetBuildMachine, inspectBuildMachines } from '../offload/build-machines.ts';
import {
  doctorIo,
  keyConfirmer,
  parseMachine,
  type GeneratedTickets,
  type TailnetMachineIo,
} from '../offload/tailnet.ts';
import { updateRemoteMachineNameAsync, updateRemoteMachinesAsync } from '../workspace/config.ts';
import { withSettingSource } from '../workspace/settings-log.ts';
import { forgetSettingsMachine } from '../workspace/remote-settings.ts';
import { confirmInTerminal } from './device-provision.ts';

export type BuildReport = Awaited<ReturnType<typeof inspectBuildMachines>>['machines'][number];
export type HostReport = Awaited<ReturnType<typeof inspectDeviceHostMachines>>['machines'][number];

interface Refusal {
  code: string;
  message: string;
  remedy: string | null;
}

function refusal(code: string, message: string, remedy: string | null): Error & Refusal {
  return Object.assign(new Error(message), { code, message, remedy });
}

function invalidSetting(): Error & Refusal {
  return refusal('STIM_BAD_ARG', INVALID_MACHINES, INVALID_MACHINES_REMEDY);
}

function asRefusal(error: unknown): Refusal | null {
  if (!(error instanceof Error) || !('code' in error)) return null;
  if (typeof error.code !== 'string' || !error.code.startsWith('STIM_')) return null;
  const remedy = 'remedy' in error && typeof error.remedy === 'string' ? error.remedy : null;
  return { code: error.code, message: error.message, remedy };
}

async function run(json: boolean, action: () => Promise<void>): Promise<void> {
  try {
    await withSettingSource(process.env.STIM_DESKTOP_APP ? 'desktop' : 'cli', action);
  } catch (error) {
    const failure = asRefusal(error);
    if (!failure) throw error;
    console.error(chalk.red(phaseLine('error', `${failure.code}: ${failure.message}`)));
    if (failure.remedy) console.error(phaseLine('remedy', failure.remedy));
    if (json) console.log(JSON.stringify(failure));
    process.exitCode = 1;
  }
}

function requireMachine(machine: string): void {
  if (parseMachine(machine)) return;
  throw refusal(
    'STIM_BAD_ARG',
    `${JSON.stringify(machine)} is not a tailnet name or local: address.`,
    'Expected `name`, `name:port`, `local:<host>` or `local:<host>:port`.',
  );
}

function printFindings(findings: Finding[]): void {
  const seen = new Set<string>();
  for (const finding of findings) {
    if (seen.has(finding.title)) continue;
    seen.add(finding.title);
    console.log(`\n${chalk.bold(finding.title)}`);
    console.log(`  ${finding.detail}`);
    if (finding.fix) console.log(chalk.dim(`  -> ${finding.fix}`));
  }
}

function confirmer(json: boolean) {
  const interactive = !json && process.stdin.isTTY === true && process.stderr.isTTY === true;
  return keyConfirmer(interactive ? confirmInTerminal : null);
}

const ANSWERED = new Set(['approved', 'pending', 'revoked', 'outdated', 'key-unconfirmed']);
const UNREACHABLE = new Set(['unreachable', 'tailscale-off', 'not-on-tailnet']);

type Reachability = 'key-changed' | 'reachable' | 'unreachable' | 'unknown';

export interface RemoteListing {
  machines: {
    machine: string;
    name: string | null;
    priority: number;
    build: BuildReport | null;
    deviceHost: HostReport | null;
    serverKeyFingerprint: string | null;
    reachability: Reachability;
    revoke: string[];
  }[];
  findings: Finding[];
}

function reachability(states: string[]): Reachability {
  if (states.includes('key-changed')) return 'key-changed';
  if (states.some((state) => ANSWERED.has(state))) return 'reachable';
  if (states.some((state) => UNREACHABLE.has(state))) return 'unreachable';
  return 'unknown';
}

function readableCredentials(): MachineCredential[] {
  let hosting: MachineCredential[] = [];
  try {
    hosting = readDeviceHostMachines();
  } catch {}
  return [...readBuildMachines(), ...hosting, ...readSettingsMachines()];
}

function revokeCommands(credentials: MachineCredential[]): string[] {
  return [...new Set(credentials.flatMap((each) => (each.deviceId ? [each.deviceId] : [])))].map(
    (id) => `stim pairings revoke ${id}`,
  );
}

function stateLine(build: BuildReport | null, host: HostReport | null): string {
  return `build ${build?.state ?? 'unknown'}, device-host ${host?.state ?? 'unknown'}`;
}

/**
 * Contacts each machine in remote.machines, as `stim remote list --json` prints it: each machine's build and
 * device-host report in placement order, the fingerprint of the server key this machine pinned for it, how it
 * answered, and the commands that revoke this machine's records there.
 */
export async function readRemoteList(
  version: string,
  io: TailnetMachineIo,
  confirmKey: ReturnType<typeof keyConfirmer> = keyConfirmer(null),
  operation?: StimContext,
): Promise<RemoteListing> {
  const entries = configuredMachines();
  if (entries === null) throw invalidSetting();
  const options = { fix: false, version, confirmKey, operation };
  const build = await inspectBuildMachines(options, io, entries);
  const host = await inspectDeviceHostMachines(options, io, entries);
  const credentials = readableCredentials();
  const names = configuredMachineNames();
  const machines = entries.map((machine, at) => {
    const buildReport = build.machines.find((each) => each.machine === machine) ?? null;
    const hostReport = host.machines.find((each) => each.machine === machine) ?? null;
    const held = credentials.filter((each) => each.machine === machine);
    const pinned =
      held.find((each) => each.state === 'approved' && each.serverKey) ?? held.find((each) => each.serverKey);
    return {
      machine,
      name: names.get(machine) ?? null,
      priority: at + 1,
      build: buildReport,
      deviceHost: hostReport,
      serverKeyFingerprint: pinned?.serverKey ? keyFingerprint(Buffer.from(pinned.serverKey, 'base64url')) : null,
      reachability: reachability([buildReport?.state, hostReport?.state].flatMap((state) => state ?? [])),
      revoke: revokeCommands(held),
    };
  });
  return { machines, findings: [...build.findings, ...host.findings] };
}

async function rename(machine: string, given: string, updating: boolean): Promise<void> {
  if (updating)
    throw refusal(
      'STIM_BAD_ARG',
      '--name renames the machine, so --channel and --to cannot also update it.',
      `Run \`stim remote update ${machine} --name <name>\` and \`stim remote update ${machine}\` separately.`,
    );
  const name = given.trim() || null;
  const invalid = name === null ? null : machineNameError(name);
  if (invalid)
    throw refusal('STIM_BAD_ARG', `--name must be ${invalid}.`, 'Pass a shorter name without control characters.');
  const machines = await updateRemoteMachineNameAsync(machine, name);
  if (machines === null) throw invalidSetting();
  if (!machines.includes(machine))
    throw refusal(
      'STIM_BAD_ARG',
      `${machine} is not in remote.machines.`,
      `Run \`stim remote list\` for the entries, or \`stim remote add ${machine}\` first.`,
    );
  console.log(name === null ? `${machine} shows the name it reports again.` : `${machine} is now named ${name}.`);
}

export function remoteOp(io: TailnetMachineIo = doctorIo()): Op {
  const addCommand = defineOp({
    name: 'add',
    arguments: '<machine>',
    description:
      'Append a remote machine to remote.machines, keeping the existing entries, and ask it for build and device-host approval. Prints the stim setup command a person runs there to approve this machine.',
    options: {
      json: { flags: '--json', description: 'print the result as JSON' },
    },
    run: ({ args: [machine], options: opts, version }) =>
      run(Boolean(opts.json), async () => {
        requireMachine(machine);
        const { before, after } = await updateRemoteMachinesAsync(
          (machines) => (machines.includes(machine) ? machines : [...machines, machine]),
          await io.status(),
        );
        if (before === null) throw invalidSetting();
        const added = !before.includes(machine);
        const tickets: GeneratedTickets = new Map();
        const options = { fix: true, forget: false, version, tickets, confirmKey: confirmer(Boolean(opts.json)) };
        const build = await inspectBuildMachines(options, io, [machine]);
        const host = await inspectDeviceHostMachines(options, io, [machine]);
        const findings = [...build.findings, ...host.findings];
        const buildReport = build.machines[0] ?? null;
        const hostReport = host.machines[0] ?? null;
        if (opts.json) {
          console.log(
            JSON.stringify({ machine, added, machines: after, build: buildReport, deviceHost: hostReport, findings }),
          );
          return;
        }
        console.log(
          added
            ? `Added ${machine} to remote.machines (${after.length} machine${after.length === 1 ? '' : 's'}).`
            : `${machine} is already in remote.machines.`,
        );
        console.log(`${machine}: ${stateLine(buildReport, hostReport)}`);
        printFindings(findings);
      }),
  });

  const updateCommand = defineOp({
    name: 'update',
    arguments: '<machine>',
    description:
      'Update an approved remote machine to the newest compatible Stim release on its channel, or to the release --to names.',
    options: {
      channel: { flags: '--channel <channel>', description: 'select versions from latest or next for this update' },
      to: { flags: '--to <version>', description: 'update to exactly this published Stim release' },
      name: {
        flags: '--name <name>',
        description: 'only rename the machine here, without updating it; an empty name shows the name it reports',
      },
    },
    run: ({ args: [machine], options: opts, version }) =>
      run(false, async () => {
        requireMachine(machine);
        if (opts.name !== undefined) {
          await rename(machine, opts.name, opts.channel !== undefined || opts.to !== undefined);
          return;
        }
        const channel = opts.channel === 'latest' || opts.channel === 'next' ? opts.channel : undefined;
        if (opts.channel && !channel)
          throw refusal('STIM_BAD_ARG', `--channel ${opts.channel} is unknown.`, 'Use latest or next.');
        if (opts.to === '')
          throw refusal('STIM_BAD_ARG', '--to is empty.', 'Pass a published Stim version, such as --to 2.0.0.');
        if (opts.channel && opts.to !== undefined)
          throw refusal(
            'STIM_BAD_ARG',
            '--to names one release, so --channel cannot also choose one.',
            `Run \`stim remote update ${machine} --to ${opts.to}\` or \`stim remote update ${machine} --channel ${opts.channel}\`.`,
          );
        const { updateRemoteMachine } = await import('./remote-update.ts');
        try {
          console.log(
            await updateRemoteMachine(
              processContext(process.cwd()),
              machine,
              version,
              opts.to !== undefined ? { version: opts.to } : { channel },
              io,
            ),
          );
        } catch (error) {
          if (asRefusal(error)) throw error;
          throw refusal('STIM_ENGINE_REFUSED', error instanceof Error ? error.message : String(error), null);
        }
      }),
  });

  const listCommand = defineOp({
    name: 'list',
    description:
      'Contact each machine in remote.machines and report its build and device-host approval, in placement order. Completes the connection to a machine that approved since the last contact; asks nothing new.',
    options: {
      json: { flags: '--json', description: 'print the machines as JSON' },
    },
    run: ({ options: opts, version }) =>
      run(Boolean(opts.json), async () => {
        const { machines, findings } = await readRemoteList(version, io, confirmer(Boolean(opts.json)));
        if (opts.json) {
          console.log(JSON.stringify({ machines, findings }));
          return;
        }
        if (!machines.length) {
          console.log('No remote machines. Add one with `stim remote add <machine>`.');
          return;
        }
        for (const each of machines)
          console.log(
            `${each.priority} ${each.machine}${each.name === null ? '' : ` (${each.name})`}: ${stateLine(each.build, each.deviceHost)}`,
          );
        printFindings(findings);
      }),
  });

  const removeCommand = defineOp({
    name: 'remove',
    arguments: '<machine>',
    description:
      "Remove a machine from remote.machines and forget this machine's credentials for it. Approval on that machine stays until a person there revokes it; prints the command.",
    options: {
      json: { flags: '--json', description: 'print the result as JSON' },
    },
    run: ({ args: [machine], options: opts }) =>
      run(Boolean(opts.json), async () => {
        if (configuredMachines() === null) throw invalidSetting();
        let hosting: MachineCredential[];
        try {
          hosting = readDeviceHostMachines();
        } catch {
          throw refusal(
            'STIM_BAD_ARG',
            `Cannot read hosting credentials in ${deviceHostMachinesFile()}.`,
            'Use a Stim version that supports the file, restore read access, or restore the file from a trusted backup. Then retry `stim remote remove`.',
          );
        }
        const credentials = [...readBuildMachines(), ...hosting, ...readSettingsMachines()].filter(
          (each) => each.machine === machine,
        );
        const revoke = revokeCommands(credentials);
        const pending = credentials.some((each) => !each.deviceId);
        const { before, after } = await updateRemoteMachinesAsync(
          (machines) => machines.filter((each) => each !== machine),
          await io.status(),
        );
        if (before === null) throw invalidSetting();
        const removed = before.includes(machine);
        const busy = `another run holds the hosting credentials, so this machine's credentials for ${machine} were kept.`;
        if (!(await forgetDeviceHostMachine(machine)))
          throw refusal(
            'STIM_CLAIM_REFUSED',
            removed ? `Removed ${machine} from remote.machines, but ${busy}` : `Nothing changed: ${busy}`,
            `Run \`stim remote remove ${machine}\` again after it finishes.`,
          );
        await forgetBuildMachine(machine);
        forgetSettingsMachine(machine);
        if (opts.json) {
          console.log(
            JSON.stringify({ machine, removed, forgot: credentials.length > 0, machines: after, revoke, pending }),
          );
          return;
        }
        if (!removed && !credentials.length) {
          console.log(`${machine} is not in remote.machines.`);
          return;
        }
        console.log(
          removed
            ? `Removed ${machine} from remote.machines and forgot its credentials.`
            : `${machine} was not in remote.machines; forgot its credentials.`,
        );
        if (revoke.length)
          console.log(
            chalk.dim(`  -> ${machine} keeps this machine's approval until a person there runs: ${revoke.join('; ')}`),
          );
        if (pending)
          console.log(
            chalk.dim(
              `  -> A request to ${machine} was still pending here. If a person there approved it, find this machine in \`stim pairings\` there and revoke it.`,
            ),
          );
      }),
  });

  return defineOp({
    name: 'remote',
    description:
      'Manage remote.machines, the remote machines this machine builds on and hosts devices on. Works from any directory.',
    commands: [addCommand, updateCommand, listCommand, removeCommand],
  });
}

const remote: Op = remoteOp();

export default remote;
