import { loadKind, type PluginSource } from '@stim-cli/core/plugin-loader';

export type { HostedAgentGrant } from '@stim-cli/core/state';

export const AGENT_DRIVER_API_VERSION = 2 as const;

export const AGENT_DRIVER_LOAD_TIMEOUT_MS = 10_000;

export type HostedAgentPlatform = 'ios' | 'android' | 'macos';

/** One live hosted session target on the hosting Mac, verified against its ledger-owned device or app. */
export type HostedAgentTarget =
  | { platform: 'ios'; session: string; udid: string; bundleId?: string }
  | { platform: 'android'; session: string; serial: string; avdName: string; bundleId?: string }
  | { platform: 'macos'; session: string; bundleId: string; pid: number };

export interface HostedAgentRefusal {
  code: string;
  message: string;
  remedy: string;
}

export interface HostedAgentArtifact {
  base64: string;
  bytes: number;
  ext?: string;
}

export interface HostedAgentExecResult {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  artifact?: HostedAgentArtifact;
  refusal?: HostedAgentRefusal;
}

/** The error code of a driver that cannot run or cannot scope an app; the message is safe to show a client. */
export const AGENT_DRIVER_UNAVAILABLE = 'agent-driver-unavailable';

export type AgentDriverUnavailableError = Error & { code: typeof AGENT_DRIVER_UNAVAILABLE };

export function agentDriverUnavailable(message: string): AgentDriverUnavailableError {
  return Object.assign(new Error(message), { code: AGENT_DRIVER_UNAVAILABLE } as const);
}

export function isAgentDriverUnavailable(error: unknown): error is AgentDriverUnavailableError {
  return error instanceof Error && 'code' in error && error.code === AGENT_DRIVER_UNAVAILABLE;
}

/** The module shape a driver package exports. `stimPlugin.kinds` declares its supported contract. */
export interface AgentDriverModule {
  readonly id: string;
  readonly platforms: readonly HostedAgentPlatform[];
  /** Whether the driver binary is installed and usable in `env`. */
  available(env: NodeJS.ProcessEnv): boolean | Promise<boolean>;
}

export type LoadAgentDriverModuleResult = { module: AgentDriverModule } | { unavailable: string };

const PLATFORMS = new Set<string>(['ios', 'android', 'macos']);

function moduleError(candidate: Record<string, unknown>, id: string): string | null {
  if (candidate.id !== id) return `expected id ${JSON.stringify(id)}, found ${JSON.stringify(candidate.id)}`;
  if (
    !Array.isArray(candidate.platforms) ||
    candidate.platforms.length === 0 ||
    !candidate.platforms.every((entry) => typeof entry === 'string' && PLATFORMS.has(entry))
  )
    return 'the module must export a non-empty platforms array of ios, android, or macos';
  if (typeof candidate.available !== 'function') return 'the module does not export available()';
  return null;
}

/** Loads a driver module whose manifest and shape match. Failures resolve to `unavailable`. */
export async function loadAgentDriverModule(
  id: string,
  source: PluginSource,
  timeoutMs: number = AGENT_DRIVER_LOAD_TIMEOUT_MS,
): Promise<LoadAgentDriverModuleResult> {
  const loaded = await loadKind<AgentDriverModule>({
    reference: id,
    kind: 'agent-driver',
    version: AGENT_DRIVER_API_VERSION,
    source,
    factory: 'available',
    instantiate: false,
    accept: (module) => module as AgentDriverModule,
    validateModule: (module) => moduleError(module, id),
    timeoutMs,
  });
  return 'value' in loaded ? { module: loaded.value } : loaded;
}
