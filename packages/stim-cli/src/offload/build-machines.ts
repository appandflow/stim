import { withDirLockAsync, type StimContext } from '@stim-cli/core';
import { reportSignal } from '../report-runtime.ts';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import type { HelloHost, RemoteDiagnosis } from '@stim-cli/core/protocol';
import {
  buildMachinesFile,
  buildMachinesLock,
  cannotHost,
  currentTailnet,
  isJsonObject,
  localEndpoint,
  MACHINE_CREDENTIALS_VERSION,
  placementWord,
  readBuildMachines,
  readDeviceHostMachines,
  type BuildMachineCredential,
  type MachineCredential,
  type TailnetIdentity,
  wrongTailnet,
} from '@stim-cli/core/state';
import type { Finding } from '../diagnostics/doctor.ts';
import type { OffloadProblem } from './toolchain.ts';
import { withDirLock } from '../dir-lock.ts';
import { getConfigDir, loadConfig } from '../workspace/config.ts';
import { configuredMachines, INVALID_MACHINES_REMEDY } from '../device-host/machines.ts';
import { readHostPermissions } from './access-ticket.ts';
import {
  diagnoseLocalUnreachable,
  localMachineName,
  diagnosisFinding,
  notOnTailnetDiagnosis,
  unconfirmedKeyFinding,
} from './diagnosis.ts';
import {
  diagnoseOutcome,
  diagnoseTailscale,
  endpoint,
  findPeer,
  outdatedServer,
  parseMachine,
  reachMachine,
  realIo,
  setupRemedy,
  type GeneratedTickets,
  type KeyConfirmer,
  type TailnetMachineIo,
} from './tailnet.ts';
export { resolveEndpoint, type Endpoint } from './tailnet.ts';
export type BuildMachineIo = TailnetMachineIo;

/** The `remote.machines` entries that approved this machine for builds, in that order. */
export function pairedMachines(entries: string[] = configuredMachines() ?? []): BuildMachineCredential[] {
  const credentials = readBuildMachines().filter((each) => each.state === 'approved');
  return entries.flatMap((entry) => credentials.filter((each) => each.machine === entry));
}

/** A test approval can use a key pinned by either pairing, even a pending build pairing. */
export function testCredentials(builds: MachineCredential[]): Array<MachineCredential & { serverKey: string }> {
  let hosting: MachineCredential[] = [];
  try {
    hosting = readDeviceHostMachines();
  } catch {}
  return [...builds, ...hosting]
    .flatMap((each) => (each.serverKey ? [{ ...each, serverKey: each.serverKey }] : []))
    .toSorted((a, b) => Number(b.state === 'approved') - Number(a.state === 'approved'));
}

async function updateCredentials(
  change: (credentials: BuildMachineCredential[]) => BuildMachineCredential[],
  operation?: StimContext,
): Promise<void> {
  reportSignal(operation)?.throwIfAborted();
  const dir = getConfigDir();
  const write = () => {
    reportSignal(operation)?.throwIfAborted();
    const file = buildMachinesFile();
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    writeFileSync(
      tmp,
      `${JSON.stringify({ version: MACHINE_CREDENTIALS_VERSION, machines: change(readBuildMachines()) }, null, 2)}\n`,
      {
        mode: 0o600,
      },
    );
    try {
      renameSync(tmp, file);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
  };
  const options = { ensureParent: () => mkdirSync(dir, { recursive: true }) };
  const signal = reportSignal(operation);
  if (signal) await withDirLockAsync(buildMachinesLock(), write, { ...options, signal });
  else withDirLock(buildMachinesLock(), write, options);
}

export async function forgetBuildMachine(machine: string): Promise<void> {
  if (readBuildMachines().some((each) => each.machine === machine))
    await updateCredentials((credentials) => credentials.filter((each) => each.machine !== machine));
}

/**
 * Where this machine stands with one `remote.machines` entry, as `stim doctor --json` reports it under
 * `remoteMachines`. `dnsName` is the peer's MagicDNS name when the name resolved; `deviceId` is the id the worker
 * lists this machine under once it asked.
 */
interface BuildMachineReport {
  machine: string;
  state:
    | 'invalid'
    | 'tailscale-off'
    | 'not-on-tailnet'
    | 'key-changed'
    | 'key-unconfirmed'
    | 'not-asked'
    | 'pending'
    | 'approved'
    | 'revoked'
    | 'lapsed'
    | 'outdated'
    | 'unreachable';
  diagnosis?: RemoteDiagnosis;
  dnsName?: string;
  /** For `key-unconfirmed`: the fingerprint of the key the machine answered with, for a person to compare. */
  fingerprint?: string;
  deviceId?: string;
  requestedAt?: string;
  /** The tailnet this machine was signed in to when it first reached the machine; absent for a pairing from before it was kept. */
  tailnet?: TailnetIdentity;
  expiresAt?: string;
  host?: NonNullable<HelloHost['app']>;
  /** For an approved machine: whether it would take this project's build now, and every reason it would not. */
  offloadable?: boolean;
  reasons?: string[];
  /** The same reasons with the code of each, in the same order. */
  problems?: OffloadProblem[];
  /** What a build there does beyond the match, such as downloading an SDK package; none of it stops the build. */
  notes?: OffloadProblem[];
  /** The machine's reported capacity, when it answered an offer. */
  capacity?: Record<string, unknown>;
}

/** Asks one approved machine for an offer the way placement does, and returns every reason it would not build. */
export type OffloadCheck = (
  credential: BuildMachineCredential,
) => Promise<{ capacity: Record<string, unknown> | null; problems: OffloadProblem[]; notes?: OffloadProblem[] }>;

export interface BuildMachinesInspection {
  findings: Finding[];
  machines: BuildMachineReport[];
}

function note(title: string, detail: string, fix: string | null = null): Finding {
  return { code: 'build-machine', level: 'note', title, detail, fix };
}

type Inspected = { report: BuildMachineReport; finding: Finding | null };

/** `tailscale status --json`, or why Tailscale cannot reach the tailnet entries; `local:` entries need neither. */
type TailnetView = { status: Record<string, unknown> } | { off: RemoteDiagnosis };

const PROBLEM_TITLES: Record<OffloadProblem['code'], string> = {
  unreachable: 'does not answer a build offer',
  checkout: 'cannot build an app outside a git checkout',
  arch: 'has another CPU architecture',
  xcode: 'has another Xcode',
  'macos-sdk': 'has another macOS SDK',
  'simulator-sdk': 'has another simulator SDK',
  cocoapods: 'has no CocoaPods, or another version',
  bundler: 'has no Bundler',
  runtime: "lacks this project's iOS simulator runtime",
  jdk: 'runs another JDK major version',
  'android-sdk': 'has no Android SDK',
  ndk: "lacks this project's NDK",
  'build-tools': "lacks this project's Android build-tools",
  'compile-sdk': "lacks this project's Android compile platform",
  disk: 'is low on disk',
  busy: 'is too busy to take builds',
  platform: 'cannot build this platform',
  exact: "lacks Exact's toolchain for this app",
  plugin: 'lacks the project plugin or its toolchain for this app',
};

const NOTE_TITLES: Partial<Record<OffloadProblem['code'], string>> = {
  jdk: 'builds Android with its own JDK',
  ndk: "downloads this project's NDK on its first Android build",
  'build-tools': "downloads this project's Android build-tools on its first Android build",
  'compile-sdk': "downloads this project's Android compile platform on its first Android build",
};

function commandFix(problem: OffloadProblem, entry: string): string | null {
  return problem.commands?.length && problem.lead
    ? [`On ${entry}, ${problem.lead}:`, ...problem.commands].join('\n')
    : null;
}

function problemFix(problem: OffloadProblem, entry: string): string {
  const { code } = problem;
  if (problem.followsFrom) return `Fix the ${problem.followsFrom} problem on ${entry} first; this follows from it.`;
  switch (code) {
    case 'unreachable':
      return `Check that stim-server runs on ${entry} and that its tailscale serve route answers, then run \`stim doctor\` again. To keep it running there, run \`stim service install --serve\` on ${entry}.`;
    case 'checkout':
      return 'Offload syncs the files git lists; run Stim from a git checkout of the app.';
    case 'arch':
      return 'Use a remote machine with the same CPU architecture as this machine.';
    case 'xcode':
    case 'simulator-sdk':
    case 'macos-sdk':
      return (
        commandFix(problem, entry) ??
        `Install and select the same Xcode on ${entry} and this Mac (\`xcode-select -p\` on each).`
      );
    case 'cocoapods':
      return (
        commandFix(problem, entry) ??
        `Install the same CocoaPods version on ${entry}, on the PATH its stim-server sets. A build sent there with --remote-build ${entry} still runs; a version that differs rewrites the COCOAPODS line of a committed Podfile.lock.`
      );
    case 'exact':
      return commandFix(problem, entry) ?? `Install Exact's toolchain on ${entry} with Exact's own setup.`;
    case 'plugin':
      return commandFix(problem, entry) ?? `Install the project plugin and its toolchain on ${entry}.`;
    case 'bundler':
      return `Install Bundler (\`gem install bundler\`) on ${entry}, on the PATH its stim-server's login shell sets.`;
    case 'runtime':
      return (
        commandFix(problem, entry) ??
        `Install that iOS simulator runtime on ${entry}, or set ios.runtime here to one ${entry} has.`
      );
    case 'jdk':
      return (
        commandFix(problem, entry) ??
        `Start stim serve on ${entry} with JAVA_HOME at a JDK of the same major version as this machine's.`
      );
    case 'android-sdk':
    case 'ndk':
    case 'build-tools':
    case 'compile-sdk':
      return (
        commandFix(problem, entry) ??
        `Install the missing package with sdkmanager in the Android SDK stim-server on ${entry} uses (its ANDROID_HOME, else ~/Library/Android/sdk on macOS or ~/Android/Sdk on Linux).`
      );
    case 'disk':
      return `Free space on ${entry}'s worker root (server.workerRoot there).`;
    case 'platform':
      return `iOS and macOS builds need a Mac; ${entry} can take Android builds only.`;
    case 'busy':
      return `Builds stay on this machine until ${entry} has capacity. On ${entry}, server.maxLoadPerCore sets the load it accepts and concurrency.maxBuilds how many of its own builds it runs, and server.maxOffloadedBuilds how many builds from other machines it runs at once.`;
  }
}

const TRANSIENT: ReadonlySet<OffloadProblem['code']> = new Set(['unreachable', 'busy']);

const UNPREDICTABLE: ReadonlySet<OffloadProblem['code']> = new Set([
  'unreachable',
  'busy',
  'disk',
  'checkout',
  'cocoapods',
]);

/** Why a build on the machine named for it cannot work, from the toolchain differences found before this machine changes the checkout. */
export function predictedRefusal(entry: string, problems: OffloadProblem[]): { reason: string; remedy: string } | null {
  const known = problems.filter((problem) => !UNPREDICTABLE.has(problem.code));
  if (known.length === 0) return null;
  return {
    reason: known.map((problem) => problem.reason).join('; '),
    remedy: known.map((problem) => problemFix(problem, entry)).join('\n'),
  };
}

function offloadFindings(
  entry: string,
  problems: OffloadProblem[],
  notes: OffloadProblem[],
  operation?: StimContext,
): Finding[] {
  const selected = operation?.env.STIM_REMOTE_BUILD?.trim() || loadConfig()?.remote?.build;
  const consequence =
    typeof selected === 'string' && placementWord(selected) === 'remote-only'
      ? 'remote.build is remote-only, so automatic builds skip this machine and refuse rather than build on this Mac:'
      : 'Builds fall back to this machine:';
  return [
    ...problems.map((problem) => ({
      code: `build-machine-${problem.code}`,
      level: TRANSIENT.has(problem.code) ? ('note' as const) : ('cost' as const),
      title: `Remote machine ${entry} ${PROBLEM_TITLES[problem.code]}`,
      detail: `${consequence} ${problem.reason}.${problem.code === 'cocoapods' ? ` A build sent there with --remote-build ${entry} still runs.` : ''}`,
      fix: problemFix(problem, entry),
    })),
    ...notes.map((each) => ({
      code: `build-machine-${each.code}`,
      level: 'note' as const,
      title: `Remote machine ${entry} ${NOTE_TITLES[each.code] ?? 'needs a first-build download'}`,
      detail: `The build goes there anyway: ${each.reason}.`,
      fix: commandFix(each, entry),
    })),
  ];
}

async function inspectMachine(
  entry: string,
  tailnet: TailnetView,
  deviceName: string,
  fix: boolean,
  version: string,
  tickets: GeneratedTickets,
  io: BuildMachineIo,
  check: OffloadCheck | null,
  operation?: StimContext,
  confirmKey?: KeyConfirmer,
): Promise<Inspected & { extra?: Finding[] }> {
  const parsed = parseMachine(entry);
  if (!parsed) {
    return {
      report: { machine: entry, state: 'invalid' },
      finding: note(
        `Remote machine ${entry} is not a tailnet name or local: address`,
        'Expected `name`, `name:port`, `local:<host>` or `local:<host>:port`.',
      ),
    };
  }
  const local = parsed.transport === 'local';
  if (!local && 'off' in tailnet)
    return { report: { machine: entry, state: 'tailscale-off', diagnosis: tailnet.off }, finding: null };
  const status = 'status' in tailnet ? tailnet.status : {};
  const localName = localMachineName(status);
  const peer = local ? null : findPeer(status, parsed.name);
  const credential = readBuildMachines().find((each) => each.machine === entry);
  const signedIn = local ? null : currentTailnet(status);
  if (peer === 'missing' || peer === 'ambiguous') {
    const diagnosis = notOnTailnetDiagnosis(
      entry,
      peer === 'ambiguous',
      credential ? wrongTailnet(credential, status) : null,
      localName,
    );
    return {
      report: {
        machine: entry,
        state: 'not-on-tailnet',
        ...(credential?.tailnet ? { tailnet: credential.tailnet } : {}),
        diagnosis,
      },
      finding: diagnosisFinding('build-machine', entry, diagnosis),
    };
  }
  const target = peer ? endpoint(peer, parsed.port) : localEndpoint(parsed.name, parsed.port);
  const address = peer?.dnsName ?? parsed.name;
  const other = () => {
    try {
      return readDeviceHostMachines().find((each) => each.machine === entry);
    } catch {
      return undefined;
    }
  };
  const persist = (next: BuildMachineCredential) =>
    updateCredentials((credentials) => [...credentials.filter((each) => each.machine !== entry), next], operation);
  reportSignal(operation)?.throwIfAborted();
  const outcome = await reachMachine({
    machine: entry,
    access: 'build',
    endpoint: target,
    address,
    ...(signedIn ? { tailnet: signedIn } : {}),
    credential,
    other,
    persist,
    fix,
    deviceName,
    setupFlags: cannotHost(status, entry) ? ['build'] : ['build', 'device-host'],
    serverVersion: version,
    io,
    tickets,
    ...(local ? { confirmKey: (serverKey: string) => confirmKey?.(entry, serverKey) ?? Promise.resolve(false) } : {}),
  });
  const known = { machine: entry, ...(peer ? { dnsName: peer.dnsName } : {}) };
  reportSignal(operation)?.throwIfAborted();
  if (outcome.state !== 'not-asked' && outcome.credential) {
    const next = outcome.credential;
    if (JSON.stringify(next) !== JSON.stringify(credential))
      await updateCredentials(
        (credentials) => [...credentials.filter((each) => each.machine !== entry), next],
        operation,
      );
  }
  const paired = {
    ...known,
    ...(outcome.state !== 'not-asked' && outcome.credential?.tailnet ? { tailnet: outcome.credential.tailnet } : {}),
    ...(outcome.state !== 'not-asked' && outcome.credential?.deviceId ? { deviceId: outcome.credential.deviceId } : {}),
    ...(outcome.state !== 'not-asked' && outcome.credential ? { requestedAt: outcome.credential.requestedAt } : {}),
  };
  switch (outcome.state) {
    case 'not-asked':
      return {
        report: { ...known, state: 'not-asked' },
        finding: note(
          `Remote machine ${entry} has not approved this machine for builds`,
          'This machine has not asked it for build access.',
          `Run \`stim remote add ${entry}\` to make a setup ticket and print the command to run there.`,
        ),
      };
    case 'key-changed':
      return {
        report: { ...paired, state: 'key-changed' },
        finding: note(
          `Remote machine ${entry} answered with a different server key`,
          `${address} did not prove it holds the stim-server key this machine pinned at approval. Stim does not connect to it.`,
          `If that machine or its Stim home was replaced, run \`stim remote remove ${entry}\` to forget the old pairing, then \`stim remote add ${entry}\`.`,
        ),
      };
    case 'unconfirmed':
      return {
        report: { ...paired, state: 'key-unconfirmed', fingerprint: outcome.fingerprint },
        finding: unconfirmedKeyFinding('build-machine', entry, outcome.fingerprint, localName),
      };
    case 'pending':
      return {
        report: {
          ...paired,
          state: 'pending',
          ...(outcome.credential.expiresAt ? { expiresAt: outcome.credential.expiresAt } : {}),
        },
        finding: note(
          `Remote machine ${entry} has not approved this machine for builds yet`,
          `It does not hold this machine's setup ticket yet${outcome.credential.expiresAt ? `; the ticket expires at ${outcome.credential.expiresAt}` : ''}.`,
          setupRemedy(entry, outcome.command),
        ),
      };
    case 'lapsed':
      return {
        report: { ...paired, state: 'lapsed' },
        finding: note(
          `Build request to ${entry} lapsed`,
          `${entry} did not approve this machine before its setup ticket expired at ${outcome.credential.expiresAt}.`,
          `Run \`stim remote add ${entry}\` to make a new ticket.`,
        ),
      };
    case 'revoked':
      return {
        report: { ...paired, state: 'revoked' },
        finding: note(
          `Remote machine ${entry} no longer accepts this machine for builds`,
          `${outcome.reason} It was revoked.`,
          `Run \`stim remote add ${entry}\` to ask again.`,
        ),
      };
    case 'outdated': {
      const outdated = outdatedServer(entry, outcome.command, version, localName, outcome.reason, outcome.engine);
      const diagnosis: RemoteDiagnosis = {
        layer: 'compat',
        code: 'server-outdated',
        title: 'Server is outdated',
        message: outdated.detail,
        remedy: outdated.fix,
      };
      return {
        report: { ...paired, state: 'outdated', diagnosis },
        finding: note(outdated.title, outdated.detail, outdated.fix),
      };
    }
    case 'unreachable': {
      const failure = {
        entry,
        port: parsed.port,
        target,
        reason: outcome.reason,
        transport: outcome.transport,
        code: outcome.code,
      };
      const startup =
        !peer && outcome.transport?.kind === 'http' && outcome.transport.status === 503
          ? await io.startup?.(target)
          : null;
      const diagnosis = peer
        ? await diagnoseOutcome(io, { ...failure, peer, host: localName })
        : diagnoseLocalUnreachable({ ...failure, startup, host: localName });
      return {
        report: { ...paired, state: 'unreachable', diagnosis },
        finding: diagnosisFinding('build-machine', entry, diagnosis),
      };
    }
  }
  const permissions = readHostPermissions(outcome.result.host?.app);
  const host = permissions ? { host: permissions } : {};
  if (!check) return { report: { ...paired, state: 'approved', ...host }, finding: null };
  const { capacity, problems, notes = [] } = await check(outcome.credential);
  return {
    report: {
      ...paired,
      state: 'approved',
      ...host,
      offloadable: problems.length === 0,
      reasons: problems.map((problem) => problem.reason),
      problems,
      ...(notes.length ? { notes } : {}),
      ...(capacity ? { capacity } : {}),
    },
    finding: null,
    extra: offloadFindings(entry, problems, notes, operation),
  };
}

/**
 * Doctor findings and a report for each `remote.machines` entry. The worker's stim-server key is pinned on first
 * contact; every later connection must prove it holds that key. With `fix`, makes a setup ticket for a named machine
 * this machine holds no pairing for, or that revoked it. With `forget`, which defaults to `fix`, forgets pairings of
 * machines not in `entries`. With
 * `check`, each approved machine is asked for one build offer and reports every reason it would not take this
 * project's build.
 */
export async function inspectBuildMachines(
  {
    fix,
    forget = fix,
    check = null,
    version = '<version>',
    tickets = new Map(),
    operation,
    confirmKey,
  }: {
    fix: boolean;
    forget?: boolean;
    check?: OffloadCheck | null;
    version?: string;
    tickets?: GeneratedTickets;
    operation?: StimContext;
    confirmKey?: KeyConfirmer;
  },
  io: BuildMachineIo = realIo,
  entries: string[] | null = configuredMachines(),
): Promise<BuildMachinesInspection> {
  if (entries === null) {
    return {
      findings: [
        note(
          'Invalid remote.machines setting',
          'Use a remote object with machines as an array of tailnet names. Existing credentials and pinned keys are preserved.',
          INVALID_MACHINES_REMEDY,
        ),
      ],
      machines: [],
    };
  }
  const unnamed = (each: BuildMachineCredential) => !entries.includes(each.machine);
  if (forget && readBuildMachines().some(unnamed)) {
    await updateCredentials((credentials) => credentials.filter((each) => !unnamed(each)), operation);
  }
  if (entries.length === 0) return { findings: [], machines: [] };
  const tailnet = entries.some((entry) => parseMachine(entry)?.transport !== 'local');
  const read = tailnet ? await io.status() : null;
  const view: TailnetView = isJsonObject(read)
    ? { status: read }
    : tailnet
      ? { off: await diagnoseTailscale(io) }
      : { status: {} };
  const inspection: BuildMachinesInspection = { findings: [], machines: [] };
  if ('off' in view)
    inspection.findings.push(
      note(
        'Remote machines are unreachable',
        `remote.machines names remote machines. ${view.off.message}`,
        view.off.remedy,
      ),
    );
  const self = 'status' in view && isJsonObject(view.status.Self) ? view.status.Self : {};
  const raw = typeof self.HostName === 'string' && self.HostName ? self.HostName : hostname();
  const deviceName =
    raw
      .replace(/[\p{Cc}\p{Cf}]/gu, '')
      .trim()
      .slice(0, 64) || 'Mac';
  const inspected = await Promise.all(
    entries.map((entry) =>
      inspectMachine(entry, view, deviceName, fix, version, tickets, io, check, operation, confirmKey),
    ),
  );
  for (const { report, finding, extra = [] } of inspected) {
    inspection.machines.push(report);
    if (finding) inspection.findings.push(finding);
    inspection.findings.push(...extra);
  }
  return inspection;
}
