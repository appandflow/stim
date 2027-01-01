import { isJsonObject } from '@stim-cli/core/state';
import { getExecutor, isTimeoutError } from './exec.ts';

const MAC_APP_TAILSCALE = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
const STATUS_TIMEOUT_MS = 5000;

export type CliTailscaleStatusProbe =
  | { kind: 'running'; status: Record<string, unknown> }
  | { kind: 'not-running'; raw: Record<string, unknown> | null }
  | { kind: 'unavailable'; reason: string };

export function parseJson(output: string): unknown {
  try {
    return JSON.parse(output) as unknown;
  } catch {
    return null;
  }
}

function runningTailscaleStatus(status: unknown): unknown {
  return isJsonObject(status) && status.BackendState === 'Running' ? status : null;
}

function isNotFoundError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return true;
  return /ENOENT|not found/i.test(String(error));
}

function statusFromOutput(output: string): CliTailscaleStatusProbe {
  const parsed = parseJson(output);
  if (!isJsonObject(parsed)) {
    return { kind: 'unavailable', reason: '`tailscale status --json` printed output that is not JSON' };
  }
  if (typeof parsed.BackendState !== 'string') {
    return { kind: 'unavailable', reason: '`tailscale status --json` printed no BackendState' };
  }
  if (parsed.BackendState !== 'Running') return { kind: 'not-running', raw: parsed };
  return { kind: 'running', status: parsed };
}

function failureReason(error: unknown): string {
  if (isTimeoutError(error)) return '`tailscale status --json` failed: it timed out';
  const stderr =
    typeof error === 'object' && error !== null && 'stderr' in error && typeof error.stderr === 'string'
      ? error.stderr.trim().split('\n')[0]
      : '';
  const detail = stderr || (error instanceof Error ? error.message : String(error)).split('\n')[0] || 'unknown error';
  return `\`tailscale status --json\` failed: ${detail}`;
}

async function probeBinaryAsync(binary: string, signal?: AbortSignal): Promise<CliTailscaleStatusProbe | 'not-found'> {
  signal?.throwIfAborted();
  let output: string;
  try {
    output = await getExecutor().runFileAsync(binary, ['status', '--json'], { timeoutMs: STATUS_TIMEOUT_MS, signal });
  } catch (error) {
    signal?.throwIfAborted();
    if (isNotFoundError(error)) return 'not-found';
    if (
      !isTimeoutError(error) &&
      typeof error === 'object' &&
      error !== null &&
      'stdout' in error &&
      typeof error.stdout === 'string' &&
      error.stdout.trim()
    ) {
      const parsed = parseJson(error.stdout);
      if (isJsonObject(parsed) && typeof parsed.BackendState === 'string') {
        return parsed.BackendState === 'Running'
          ? { kind: 'running', status: parsed }
          : { kind: 'not-running', raw: parsed };
      }
    }
    return { kind: 'unavailable', reason: failureReason(error) };
  }
  signal?.throwIfAborted();
  return statusFromOutput(output);
}

export async function probeTailscaleStatusAsync(signal?: AbortSignal): Promise<CliTailscaleStatusProbe> {
  for (const binary of ['tailscale', MAC_APP_TAILSCALE]) {
    const first = await probeBinaryAsync(binary, signal);
    if (first === 'not-found') continue;
    if (first.kind !== 'unavailable') return first;
    const retried = await probeBinaryAsync(binary, signal);
    return retried === 'not-found' ? first : retried;
  }
  return { kind: 'not-running', raw: null };
}

export function rawTailscaleStatus(): unknown {
  for (const binary of ['tailscale', MAC_APP_TAILSCALE]) {
    const output = getExecutor().runFileQuiet(binary, ['status', '--json'], { timeoutMs: STATUS_TIMEOUT_MS });
    if (output !== null) return parseJson(output);
  }
  return null;
}

export function tailscaleStatus(): unknown {
  return runningTailscaleStatus(rawTailscaleStatus());
}

export async function tailscaleStatusAsync(signal?: AbortSignal): Promise<unknown> {
  const probe = await probeTailscaleStatusAsync(signal);
  return probe.kind === 'running' ? probe.status : null;
}

export async function pingPeer(address: string, signal?: AbortSignal): Promise<boolean> {
  for (const binary of ['tailscale', MAC_APP_TAILSCALE]) {
    signal?.throwIfAborted();
    try {
      await getExecutor().runFileAsync(
        binary,
        ['ping', '--c', '1', '--until-direct=false', '--timeout', '4s', address],
        { timeoutMs: 6000, signal },
      );
      return true;
    } catch (error) {
      signal?.throwIfAborted();
      if (!/ENOENT|not found/i.test(String(error))) return false;
    }
  }
  return false;
}

export async function rawTailscaleStatusAsync(signal?: AbortSignal): Promise<unknown> {
  const probe = await probeTailscaleStatusAsync(signal);
  if (probe.kind === 'running') return probe.status;
  if (probe.kind === 'not-running') return probe.raw;
  return null;
}
