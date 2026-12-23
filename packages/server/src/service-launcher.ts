import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * What a LaunchAgent runs before the engine's `bin/stimd` shim when the engine or the Stim home is on an external
 * volume. It exits 0 once a child process read both, and the `launch` script then execs the shim. Until then it answers
 * the service port as a degraded server. It imports nothing but Node and reads the volume only in child processes, so
 * `install` can copy this one file to the internal disk and a read that never returns cannot stop it.
 */
// @ref LLP 0009#a-service-whose-home-is-on-an-external-volume -- the port answers while macOS holds reads of the volume
const [probeMs = 0, retryMs = 0, restartMs = 0] = process.argv.slice(2, 5).map(Number);
const [shim = '', ...serverArgs] = process.argv.slice(5);
const port = Number(serverArgs[serverArgs.indexOf('--port') + 1]);
const home = process.env.STIM_HOME || join(homedir(), '.stim');
const app = /([^/]+)\.app\/Contents\/MacOS\/stim-host$/.exec(process.env.STIM_HOST_EXECUTABLE ?? '')?.[1] ?? 'node';

const LISTEN_AFTER_MS = 1000;
const KILL_WAIT_MS = 3000;
/** Any status of 128 or more makes `launch` end the job instead of starting the shim. */
const RESTART_STATUS = 129;

const READ_HOME_AND_ENGINE = `
const { readdirSync, readFileSync } = require('node:fs');
const [home, pointer] = process.argv.slice(1);
try {
  try { readdirSync(home); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  readFileSync(pointer);
} catch (error) {
  process.stderr.write(error.message);
  process.exitCode = 1;
}
`;

const ACCESS = `Answer any permission dialog open on this Mac's screen, or give ${app} Full Disk Access in System Settings > Privacy & Security > Full Disk Access, which skips that check.`;
const AGAIN = 'The service checks again by itself and starts once it can read them.';

let child: ChildProcess | null = null;

/** Runs `file` until `deadline`: null when it succeeded, else why its reads of `paths` did not. */
async function attempt(file: string, args: string[], paths: string, deadline: number): Promise<string | null> {
  const reader = spawn(file, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  child = reader;
  let errors = '';
  reader.stderr.setEncoding('utf8').on('data', (text: string) => (errors = (errors + text).slice(-1000)));
  const ended = new Promise<number | null>((resolve) => {
    reader.once('error', (error) => {
      errors = error.message;
      child = null;
      resolve(1);
    });
    reader.once('exit', () => (child = null));
    reader.once('close', resolve);
  });
  const code = await Promise.race([ended, sleep(Math.max(0, deadline - Date.now()), 'late' as const)]);
  if (code === 0) return null;
  if (code !== 'late')
    return `${app} cannot read ${paths}: ${errors.trim() || `the read ended with ${code}`}. Reconnect the volume if it is not mounted. If macOS denied access: ${ACCESS} ${AGAIN}`;
  reader.kill('SIGKILL');
  await Promise.race([ended, sleep(KILL_WAIT_MS)]);
  return `macOS has not let ${app} read ${paths} within ${probeMs / 1000} s. On an external volume it holds the read while a permission check waits, which can happen even when access was allowed before; a disk that does not respond looks the same. ${ACCESS} ${AGAIN}`;
}

let reason: string | null = null;

async function probe(): Promise<string | null> {
  if (child) return reason;
  const deadline = Date.now() + probeMs;
  const pointer = join(dirname(dirname(shim)), 'current.json');
  return (
    (await attempt('/bin/sh', ['-n', shim], shim, deadline)) ??
    (await attempt(process.execPath, ['-e', READ_HOME_AND_ENGINE, home, pointer], `${home} and ${pointer}`, deadline))
  );
}

const server = createServer((request, response) => {
  const { headers, method, url } = request;
  const web = headers.origin !== undefined || headers['sec-fetch-site'] !== undefined;
  const local =
    headers['x-forwarded-for'] === undefined && /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(headers.host ?? '');
  if (method === 'POST' && url === '/yield' && local && headers['x-stim-home'] === home) {
    server.close();
    response.writeHead(200, { connection: 'close' }).end();
    return;
  }
  if (method !== 'GET' || url !== '/health' || web) {
    response.writeHead(503, { 'content-type': 'text/plain' }).end('The Stim service is not ready.\n');
    return;
  }
  const startup = reason === null ? { state: 'pending' } : { state: 'degraded', cause: 'home-unreadable' };
  response.writeHead(503, { 'content-type': 'application/json' }).end(
    JSON.stringify(
      local
        ? {
            server: 'stim-server',
            version: 'not started',
            stim: 'not started',
            stimHome: home,
            startup: { ...startup, ...(reason === null ? {} : { reason }) },
          }
        : { startup },
    ),
  );
});
let portError = '';
server.on('error', (error) => {
  if (portError !== error.message) console.error(`stim service: ${error.message}; still checking the Stim home.`);
  portError = error.message;
});
const listen = () => {
  if (!server.listening) server.listen(port, '127.0.0.1');
};

const parent = process.ppid;
setInterval(() => {
  if (process.ppid !== parent) process.exit(RESTART_STATUS);
}, 1000);
process.on('exit', () => child?.kill('SIGKILL'));
setTimeout(listen, LISTEN_AFTER_MS);

for (;;) {
  const found = await probe();
  if (found === null) {
    if (reason !== null) console.error('stim service: the Stim home answers again; starting the engine.');
    process.exit(0);
  }
  if (found !== reason) console.error(`stim service: listening, but the engine has not started. ${found}`);
  reason = found;
  listen();
  // macOS decides access per responsible process, so only a new Stim Host is sure to see access granted since it started.
  if (process.uptime() * 1000 > restartMs) process.exit(RESTART_STATUS);
  await sleep(retryMs);
}
