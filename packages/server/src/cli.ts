import { mkdirSync } from 'node:fs';
import { hostname, networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import { configDir } from '@stim-cli/core';
import { readHostedSessions, type HelperState } from '@stim-cli/core/state';
import { discoverToolchain } from '@stim-cli/core/toolchain';
import { bundledStim } from './environment.ts';
import { formatHostedSessions, readHostedSessionRows } from './hosted-sessions.ts';
import type { StatusWorkerRequest } from './status-feed.ts';
import { readAudit } from './actions.ts';
import { installService, listenerPids, serviceStatus, statusLines, uninstallService } from './service.ts';
import {
  applyServeEnvironment,
  DEFAULT_LABEL,
  DEFAULT_PORT,
  ServiceError,
  validateLabel,
  validatePort,
} from './service-plist.ts';
import { PROTOCOL_VERSION, type Capability } from './protocol.ts';
import { startServiceLogRotation } from './service-log.ts';
import { serviceManagerOrNull, type ServiceManager } from './service-manager.ts';
import {
  capabilitiesFor,
  createPairingToken,
  grantDevice,
  isDesktopClient,
  readBuildClients,
  readDeviceHostClients,
  readTestClients,
  readSettingsClients,
  readDevices,
  readUnreadable,
  watchClientRegistries,
  renameDevice,
  revokeDevice,
  serverDir,
  serverIdentity,
  type PairedDevice,
  type UnreadableRecord,
} from './registry.ts';
import { keyFingerprint } from '@stim-cli/core/noise-session';
import { hostFromExecutable, hostPermissionPanes } from './stim-host.ts';
export { installHostApp, olderHostApp, updateInstalledHostApp } from './stim-host.ts';
import { defaultSetupDeps, runSetup } from './setup.ts';
import { startServer, type RunningServer } from './server.ts';
import { DesktopBootstrap } from './desktop-bootstrap.ts';
import type { ServeRoute } from '@stim-cli/core/protocol';
import { localTransport, resolveLanAddresses } from '@stim-cli/transport-local';
import type { TailscaleState } from '@stim-cli/transport-tailscale';
import { readLanAddresses, watchServerSettings } from './lan.ts';
import { createTailnet, tailscalePackage, type Tailnet } from './tailnet-helper.ts';
import { hasTailnetMarker, markTailnet, tailnetMarkerFile } from './tailnet-marker.ts';

type TailscaleModule = Awaited<ReturnType<typeof tailscalePackage>>;

const pkg = { version: bundledStim().version };

function fail(message: string): never {
  console.error(`stim: ${message}`);
  process.exit(1);
}

function tailscaleNote(tailscale: TailscaleState): string | null {
  const remedy = `Remote clients cannot connect until Tailscale runs; stim checks again every few seconds and then prints the \`tailscale serve\` command to run once.`;
  if (tailscale.state === 'not-running') return `Tailscale is not running (${tailscale.backendState}). ${remedy}`;
  if (tailscale.state === 'unavailable') return `Tailscale is unavailable: ${tailscale.reason}. ${remedy}`;
  return null;
}

function routeNote({ serveCommand }: TailscaleModule, route: ServeRoute, port: number): string | null {
  if (route.state === 'missing') {
    return `No \`tailscale serve\` route reaches port ${port}, so clients connect to this machine's tailnet address directly. For a wss:// endpoint with a certificate, run this once to serve it on a tailnet-only port: \`${serveCommand(route.port, port)}\``;
  }
  if (route.state === 'unknown') {
    return `Could not read \`tailscale serve status --json\` (${route.reason}), so clients connect to this machine's tailnet address directly.`;
  }
  if (route.state === 'funneled') {
    const ports = route.ports.join(', ');
    return `Tailscale Funnel is on for port ${ports}, which proxies to stim-server, so the server is reachable from the public internet. Remove that handler (see \`tailscale serve status\`), then serve stim-server on a tailnet-only port: \`${serveCommand(route.port, port)}\``;
  }
  return null;
}

function pairingEndpoint(
  { tailnetEndpoint }: TailscaleModule,
  ips: string[],
  dnsName: string,
  route: ServeRoute,
  port: number,
) {
  const ip = ips.find((address) => !address.includes(':')) ?? ips[0];
  if ((route.state === 'missing' || route.state === 'unknown') && ip)
    return `ws://${ip.includes(':') ? `[${ip}]` : ip}:${port}`;
  return tailnetEndpoint(dnsName, route.port);
}

function macName(tailscale: TailscaleState): string {
  return (tailscale.state === 'running' && tailscale.hostName) || hostname();
}

/** What `stim serve`, a service unit or a request to stimd asks the net thread to serve. */
export interface NetOptions {
  port: number;
  extraEnv: string[];
  pathPrepend: string[];
  loopbackOnly: boolean;
  /** Serves web shares only, and ends once the last one has, unless `keep` runs first. */
  shareOnly: boolean;
  /** Whether the serving stimd is bound to a command. */
  attached?: boolean;
  /** The key in stimd's `run/desktop.key`. */
  desktopKey: string;
  owner?: 'desktop';
  /** The script stimd's process runs, which a service unit names. */
  script: string;
}

export interface NetThread {
  server: RunningServer;
  /** Stops a share-only server from ending with its last share. */
  keep: () => void;
  close: () => Promise<void>;
}

/** Thrown when the net thread cannot serve; its message is the whole refusal. */
export class NetRefusal extends Error {}

function startInstalledServiceLogRotation(manager: ServiceManager, label: string): () => void {
  let stop: (() => void) | null = null;
  let cancelled = false;
  void (async () => {
    const installed = await manager.read(label).catch(() => null);
    if (cancelled) return;
    const logFile = installed ? installed.logPath : manager.logPath(label);
    if (logFile) stop = startServiceLogRotation(logFile);
  })();
  return () => {
    cancelled = true;
    stop?.();
  };
}

/**
 * stim-server's listeners and handlers as stimd's net thread runs them. `idle` runs when a share-only server ends;
 * `requestUpdate` asks stimd to check for a newer engine. `spawnStatusWorker` asks stimd to start the status worker.
 */
export async function serve(
  options: NetOptions,
  idle: () => void,
  requestUpdate: (why: string) => void = () => {},
  spawnStatusWorker?: (request: StatusWorkerRequest) => void,
  busy?: (count: number) => void,
): Promise<NetThread> {
  const { port, extraEnv, pathPrepend, loopbackOnly, shareOnly } = options;
  delete process.env.NODE_COMPILE_CACHE;
  const captureHost = hostFromExecutable(process.env.STIM_HOST_EXECUTABLE);
  const inherited = { ...process.env };
  const serveEnvironment = (warn?: (line: string) => void) => {
    const found = applyServeEnvironment(discoverToolchain(inherited).env, extraEnv, pathPrepend, process.env, warn);
    delete found.CLAUDE_CODE_SESSION_ID;
    delete found.CODEX_THREAD_ID;
    return found;
  };
  const env = serveEnvironment();
  if (!process.env.STIM_HOME && env.STIM_HOME) process.env.STIM_HOME = env.STIM_HOME;
  if (process.env.STIM_HOME) env.STIM_HOME = process.env.STIM_HOME;
  Object.assign(process.env, env);
  const currentEnv = () => ({ ...serveEnvironment(() => {}), ...(env.STIM_HOME ? { STIM_HOME: env.STIM_HOME } : {}) });

  const serviceManager = serviceManagerOrNull();
  const serviceLabel = serviceManager?.runningLabel(process.env) ?? null;
  const tailnet = createTailnet(env);
  const stopTriggers = loopbackOnly ? () => {} : await watchTailnetTriggers(tailnet, serviceLabel);
  const lanSetting = watchServerSettings();
  await Promise.race([lanSetting.ready, new Promise((done) => setTimeout(done, 1000).unref())]);
  const lan = localTransport({ entries: lanSetting.current });
  const stim = bundledStim();
  if (process.platform === 'darwin' && port !== 0) await releaseLauncherPort(port);
  let kept = !shareOnly;
  let server: RunningServer;
  try {
    server = await startServer({
      desktopBootstrap: new DesktopBootstrap(options.desktopKey),
      attached: options.attached,
      requestUpdate,
      ...(options.owner ? { owner: options.owner } : {}),
      name: () => tailnet.hostName(),
      host: captureHost,
      hosts: ['127.0.0.1'],
      ...(loopbackOnly ? { loopbackOnly: true } : {}),
      ...(shareOnly ? { shareServer: { idle: () => (kept ? undefined : idle()) } } : {}),
      port,
      stimCli: join(dirname(stim.cli), '../dist/cli.mjs'),
      stimVersion: stim.version,
      serverVersion: pkg.version,
      env,
      currentEnv,
      transports: [lan],
      tailnet,
      keepAwake: { setting: lanSetting.keepAwake, onChange: lanSetting.onKeepAwakeChange },
      ...(spawnStatusWorker ? { spawnStatusWorker } : {}),
      ...(busy ? { busy } : {}),
      service: {
        label: serviceLabel,
        node: process.execPath,
        script: options.script,
      },
    });
  } catch (error) {
    stopTriggers();
    lanSetting.stop();
    lan.close?.();
    tailnet.close();
    // @ref LLP 0015#a-held-server-port-is-named-by-pid -- the refusal names the holder and its remedy
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      const [pid] = await listenerPids(port);
      throw new NetRefusal(
        pid
          ? `port ${port} is held by pid ${pid}; stop it (${process.platform === 'win32' ? `taskkill /PID ${pid} /F` : `kill ${pid}`}), or run stim serve --port <n>.`
          : `port ${port} is in use; another stim serve may already be running. Pass --port to use another port.`,
      );
    }
    throw error;
  }
  const stopServiceLogRotation =
    serviceManager && serviceLabel ? startInstalledServiceLogRotation(serviceManager, serviceLabel) : null;
  console.log(`stim-server ${pkg.version} (stim ${stim.version}, protocol ${PROTOCOL_VERSION})`);
  for (const { host, port: bound } of server.addresses) {
    console.log(`listening on ws://${host.includes(':') ? `[${host}]` : host}:${bound}`);
  }
  if (!loopbackOnly)
    tailnet.onLoad((transport) => {
      const announce = async (state: TailscaleState) => {
        const tailscale = await tailscalePackage();
        let note = tailscaleNote(state);
        if (state.state === 'running' && state.dnsName) {
          const route = await transport.serveRoute(port);
          if (route.state !== 'funneled')
            console.log(`tailnet endpoint: ${pairingEndpoint(tailscale, state.ips, state.dnsName, route, port)}`);
          note = routeNote(tailscale, route, port);
          if (route.state === 'funneled') note = `${note} Pairing is refused until then.`;
        }
        if (note) console.error(note);
      };
      transport.monitor?.onChange((snapshot, previous) => {
        const { state } = snapshot;
        if (state.state === 'running') console.log('Tailscale is running.');
        else if (previous.state.state === 'running') console.error('Tailscale stopped.');
        if (state.state === 'running' || previous.state.state === 'running') void announce(state);
      });
      void announce(transport.snapshot().state);
    });
  let lanProblems = '';
  const announceLan = () => {
    const { addresses, problems } = lan.lan();
    const next = problems.join('\n');
    if (next !== lanProblems && problems.length)
      for (const problem of problems) console.error(`stim: server.lanAddresses: ${problem}.`);
    lanProblems = next;
    if (addresses.length)
      console.log(`local network endpoints: ${addresses.map((host) => `ws://${host}:${port}`).join(', ')}`);
  };
  const stopLan = loopbackOnly ? () => {} : lan.watch(announceLan);
  if (!loopbackOnly) announceLan();
  let closed: Promise<void> | null = null;
  const close = () =>
    (closed ??= (async () => {
      stopServiceLogRotation?.();
      stopLan();
      stopTriggers();
      lanSetting.stop();
      lan.close?.();
      tailnet.close();
      await server.close().catch((error: unknown) => {
        reportShutdownFailure(error);
        process.exitCode = 1;
        throw error;
      });
    })());
  if (shareOnly) {
    const startup = await server.ready;
    if (startup.state !== 'ready') {
      await close();
      throw new NetRefusal(
        `not serving web shares, because ${startup.state === 'degraded' ? startup.reason : 'it did not start'}.`,
      );
    }
  }
  return {
    server,
    keep: () => {
      kept = true;
    },
    close,
  };
}

/**
 * Asks the service launcher of this Stim home, which answers the service port while macOS holds the service's reads
 * of an external volume, to leave `port` to this server, whose process can read the home.
 */
async function releaseLauncherPort(port: number): Promise<void> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/yield`, {
      method: 'POST',
      headers: { 'x-stim-home': configDir() },
      signal: AbortSignal.timeout(1000),
    });
    await response.body?.cancel();
  } catch {}
}

/**
 * `stim serve --tailnet`: records that this home's server listens on the tailnet from now on, and returns a line to
 * print when Tailscale cannot carry it yet.
 */
export async function rememberTailnet(): Promise<string | null> {
  markTailnet('stim serve --tailnet');
  const { findTailscale, readTailscaleStatus } = await tailscalePackage();
  return tailscaleNote(await readTailscaleStatus(findTailscale(process.env), process.env));
}

const RECONCILE_MS = 60_000;

/**
 * Loads the Tailscale transport once this machine uses the tailnet: while the tailnet marker exists, when the running
 * service recorded a `tailscale serve` route, and when a build, device-host, test or settings client is approved while the tailscale
 * command is installed. File events are hints; a check every minute repairs a missed one and retries a failed load.
 */
async function watchTailnetTriggers(tailnet: Tailnet, label: string | null): Promise<() => void> {
  let migrated = false;
  const servedRoute = async (): Promise<boolean | null> => {
    if (!label) return false;
    const unit = await serviceManagerOrNull()
      ?.read(label)
      .catch(() => undefined);
    return unit === undefined ? null : !!unit?.serve;
  };
  let served: boolean | null = null;
  let reported = '';
  const check = async () => {
    if (tailnet.current()) return;
    // compat C28 until 2.1.0
    if (!migrated && !hasTailnetMarker()) {
      const records = [readDevices, readBuildClients, readDeviceHostClients, readUnreadable];
      if (records.some((read) => read().length)) markTailnet('registry records at the first start');
      migrated = true;
    }
    // compat end
    if (hasTailnetMarker()) return void (await tailnet.load('tailnet marker'));
    if ((served ??= await servedRoute())) return void (await tailnet.load('service serve route'));
    if (
      readBuildClients().length +
        readDeviceHostClients().length +
        readTestClients().length +
        readSettingsClients().length &&
      (await tailnet.binary())
    )
      await tailnet.load('approved clients');
  };
  const checked = async () => {
    try {
      await check();
      reported = '';
    } catch (error) {
      const line = `stim: could not check whether this machine uses the tailnet: ${String(error)}`;
      if (line !== reported) console.error(line);
      reported = line;
    }
  };
  mkdirSync(serverDir(), { recursive: true, mode: 0o700 });
  const unwatch = watchClientRegistries(() => void checked(), [tailnetMarkerFile()]);
  const reconcile = setInterval(() => void checked(), RECONCILE_MS).unref();
  const stop = () => {
    unwatch();
    clearInterval(reconcile);
  };
  tailnet.onLoad(stop);
  await checked();
  return stop;
}

function reportShutdownFailure(failure: unknown): void {
  if (failure instanceof AggregateError) {
    for (const kept of failure.errors) reportShutdownFailure(kept);
  } else {
    process.stderr.write(`stim: ${failure instanceof Error ? failure.message : String(failure)}\n`);
  }
}

type Scope = Capability;

const SCOPE_TEXT: Record<Scope, string> = {
  read: 'only read',
  control: 'run actions',
  build: 'run its project code on this machine to build',
  'device-host': 'request session-owned device hosting on this machine',
  test: 'request managed engine updates',
  settings: 'write the machine settings of this machine, except gate and sensitive ones',
};

/**
 * Prints a pairing payload. `thisMachineOnly`, asked once before the token is made, says whether the listener serves
 * this machine only, in which case only the local endpoint pairs.
 */
export async function pair(
  port: number,
  json: boolean,
  control: boolean,
  thisMachineOnly: () => Promise<boolean> = async () => false,
): Promise<void> {
  const tailscaleModule = await tailscalePackage();
  const { findTailscale, readTailscaleStatus, serveRoute } = tailscaleModule;
  const binary = findTailscale(process.env);
  const tailscale = await readTailscaleStatus(binary, process.env);
  const [lan] = resolveLanAddresses(await readLanAddresses(), networkInterfaces()).addresses;
  const local = `ws://127.0.0.1:${port}`;
  let endpoint = lan ? `ws://${lan}:${port}` : local;
  let note = tailscaleNote(tailscale);
  if (note)
    note = `${note} The endpoint above only works ${lan ? 'on this local network, while stim-server listens there (server.lanAddresses)' : 'on this machine'}.`;
  let tailnet = false;
  if (tailscale.state === 'running' && tailscale.dnsName) {
    const route = await serveRoute(binary, process.env, port, tailscale.ips);
    if (route.state === 'funneled') fail(`refusing to pair. ${routeNote(tailscaleModule, route, port)}`);
    endpoint = pairingEndpoint(tailscaleModule, tailscale.ips, tailscale.dnsName, route, port);
    note = routeNote(tailscaleModule, route, port);
    tailnet = true;
  }
  if ((await thisMachineOnly()) && endpoint !== local)
    fail(
      `refusing to pair: this Stim home's server serves this machine only, so a device cannot reach ${endpoint}. Turn on Allow connections in Stim Desktop, or stop this home's stimd (the pid stim status shows, or the stim serve --loopback-only that runs it) and run stim serve as the next stim command, then pair again.`,
    );
  if (tailnet) markTailnet('pair');
  const { token, expiresAt } = createPairingToken(Date.now(), capabilitiesFor(control));
  const fingerprint = keyFingerprint(serverIdentity().publicKey);
  const payload = { v: 2, name: macName(tailscale), endpoint, pairingToken: token, fingerprint };
  console.log(JSON.stringify(json ? { qr: payload, expiresAt } : payload));
  console.error(
    `The pairing token is single use and expires at ${expiresAt}. The device it pairs can ${control ? 'run actions' : 'only read'}.`,
  );
  if (note) console.error(note);
}

function describe(device: PairedDevice): string {
  const from = `${device.from ?? 'unknown'}, key ${keyFingerprint(Buffer.from(device.publicKey, 'base64url')).slice(0, 12)}`;
  const scope = device.capabilities.includes('settings')
    ? 'settings'
    : device.capabilities.includes('test')
      ? 'test'
      : device.capabilities.includes('device-host')
        ? 'device-host'
        : device.capabilities.includes('build')
          ? 'build'
          : device.capabilities.includes('control')
            ? 'control'
            : 'read';
  return `${device.id}  ${device.name}  ${scope}  from ${from}  paired ${device.pairedAt}  last seen ${device.lastSeenAt ?? 'never'}`;
}

function describeUnreadable({ file, index, id, version }: UnreadableRecord): string {
  if (version !== undefined)
    return `unreadable  ${file} registry version ${version}, written by a newer Stim  left as it is`;
  return `unreadable  ${file} entry ${index}${id ? `  ${id}` : ''}  left as it is`;
}

const KINDS = {
  device: 'phone',
  build: 'build-client',
  'device-host': 'device-host-client',
  test: 'test-client',
  settings: 'settings-client',
} as const;

const ACCESS: Record<Capability, string> = {
  read: 'view',
  control: 'control',
  build: 'build',
  'device-host': 'run-devices',
  test: 'test',
  settings: 'settings',
};

function listed(device: PairedDevice, registry: keyof typeof KINDS) {
  const { id, name, from, publicKey, pairedAt, lastSeenAt, capabilities, clientApp, clientVersion } = device;
  return {
    id,
    name,
    ...(from ? { from } : {}),
    keyFingerprint: keyFingerprint(Buffer.from(publicKey, 'base64url')),
    pairedAt,
    lastSeenAt,
    capabilities,
    ...(clientApp ? { clientApp } : {}),
    ...(clientVersion ? { clientVersion } : {}),
    kind: registry === 'device' && isDesktopClient(device) ? 'desktop' : KINDS[registry],
    access: capabilities.map((capability) => ACCESS[capability]),
    owner: registry === 'device' ? 'this-machine' : 'theirs-running-here',
  };
}

function refuseUnreadable(id: string): void {
  const unreadable = readUnreadable();
  const entry = unreadable.find((each) => each.id === id);
  if (entry) {
    fail(
      `${id} is an entry of ${entry.file} that this stim-server cannot read, so it is left as it is. Edit that file to change or remove it.`,
    );
  }
  const whole = unreadable.filter((each) => each.version !== undefined);
  if (whole.length) {
    fail(
      `no paired device or approved client ${id} that this stim-server can read. ${whole.map((each) => `${each.file} is registry version ${each.version}, written by a newer Stim`).join('; ')}, and is left as it is.`,
    );
  }
}

export function rename(id: string, name: string): void {
  const outcome = renameDevice(id, name);
  if (outcome === 'unknown') {
    refuseUnreadable(id);
    fail(`no paired device or approved client ${id}. Run \`stim pairings\` to list them.`);
  }
  if (outcome === 'invalid-name') fail('the name must be 1 to 64 characters of printable text on one line.');
  console.log(`Renamed ${id}.`);
}

const HELPER_REMEDIES: Partial<Record<HelperState, string>> = {
  'requires approval': '; approve Stim Host in System Settings > General > Login Items & Extensions',
  'Stim Host too old': '; run `stim service install --helper` to update Stim Host and register the helper',
};

export async function runService(
  sub: string,
  values: {
    label?: string;
    helper?: import('@stim-cli/core/state').HelperState;
    serve?: boolean;
    json?: boolean;
    port?: string;
    env?: string[];
    'path-prepend'?: string[];
  },
  env: string[],
  pathPrepend: string[],
): Promise<void> {
  const label = values.label ?? DEFAULT_LABEL;
  const labelProblem = validateLabel(label);
  if (labelProblem) fail(labelProblem);
  try {
    if (sub === 'install') {
      const installPort = values.port === undefined ? DEFAULT_PORT : validatePort(values.port);
      if (typeof installPort === 'string') fail(installPort);
      const explicit =
        values.label !== undefined || values.port !== undefined || values.serve || env.length || pathPrepend.length;
      for (const line of await installService(
        explicit
          ? {
              label,
              port: installPort,
              env,
              pathPrepend,
              serve: values.serve === true,
            }
          : undefined,
      )) {
        console.log(line);
      }
    } else if (sub === 'status') {
      const status = await serviceStatus(label);
      const panes = status.manager === 'launchd' ? await hostPermissionPanes() : { screen: '', control: '' };
      console.log(
        values.json
          ? JSON.stringify({ ...status, helper: values.helper })
          : [
              ...statusLines(status, panes),
              ...(process.platform === 'darwin' && values.helper
                ? [`Runaway service helper: ${values.helper}${HELPER_REMEDIES[values.helper] ?? ''}`]
                : []),
            ].join('\n'),
      );
    } else {
      for (const line of await uninstallService(label)) console.log(line);
    }
  } catch (error) {
    if (error instanceof ServiceError) fail(error.message);
    throw error;
  }
}

export async function setup(args: string[]): Promise<void> {
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  const ticket = process.env.STIM_SETUP_TICKET;
  const fromDoctor = process.env.STIM_SETUP_ORIGIN === 'doctor';
  delete process.env.STIM_SETUP_TICKET;
  delete process.env.STIM_SETUP_ORIGIN;
  try {
    process.exitCode = await runSetup(args, pkg.version, {
      ...defaultSetupDeps(),
      ticket,
      fromDoctor,
      signal: controller.signal,
    });
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
  if (controller.signal.aborted) process.exit(1);
}

export function grant(id: string, values: { read?: boolean; control?: boolean }): void {
  if (Boolean(values.read) === Boolean(values.control))
    fail('pairings grant takes exactly one of --control or --read.');
  const scope = values.control ? 'control' : 'read';
  const capabilities = capabilitiesFor(scope === 'control');
  const outcome = grantDevice(id, [...capabilities]);
  if (outcome === 'unknown') {
    refuseUnreadable(id);
    fail(`no paired device or approved client ${id}. Run \`stim pairings\` to list them.`);
  }
  if (outcome !== 'granted') {
    const requested = outcome.slice(0, -'-mismatch'.length);
    fail(
      `${id} is a ${requested} client, approved by \`stim setup --${requested}\`; revoke it with \`stim pairings revoke ${id}\`.`,
    );
  }
  console.log(`${id} can now ${SCOPE_TEXT[scope]}.`);
}

export function logActions(json: boolean): void {
  const records = readAudit();
  if (json) return void console.log(JSON.stringify({ actions: records }));
  if (!records.length) console.log('No actions.');
  for (const record of records) {
    const outcome = record.ok
      ? `ok${record.reason ? ` (${record.reason})` : ''}`
      : `${record.error?.code ?? 'failed'}: ${record.error?.message ?? ''}`;
    const line = `${record.at}  ${record.device.id} (${record.device.name})  ${record.action}  ${record.workspace}  ${outcome}`;
    console.log(Array.from(line, (char) => (/\p{Cc}/u.test(char) ? '?' : char)).join(''));
  }
}

export function listPairings(json: boolean): void {
  const clients = readDeviceHostClients();
  const sources = [
    ...readDevices().map((device) => [device, 'device'] as const),
    ...readBuildClients().map((device) => [device, 'build'] as const),
    ...clients.map((device) => [device, 'device-host'] as const),
    ...readTestClients().map((device) => [device, 'test'] as const),
    ...readSettingsClients().map((device) => [device, 'settings'] as const),
  ];
  const devices = sources.map(([device]) => device);
  let hostedSessions: ReturnType<typeof readHostedSessionRows> = [];
  try {
    hostedSessions = readHostedSessionRows(readHostedSessions(), clients);
  } catch (error) {
    console.error(`Could not read hosted sessions: ${(error as Error).message}`);
  }
  const unreadable = readUnreadable();
  if (json) {
    const rows = sources.map(([device, registry]) => listed(device, registry));
    return void console.log(JSON.stringify({ devices: rows, hostedSessions, unreadable }));
  }
  if (!devices.length) console.log('No paired devices.');
  for (const device of devices) console.log(describe(device));
  for (const entry of unreadable) console.log(describeUnreadable(entry));
  for (const line of formatHostedSessions(hostedSessions)) console.log(line);
}

export function revoke(id: string): void {
  if (!revokeDevice(id)) {
    refuseUnreadable(id);
    fail(`no paired device ${id}. Run \`stim pairings\` to list them.`);
  }
  console.log(`Revoked ${id}.`);
}
