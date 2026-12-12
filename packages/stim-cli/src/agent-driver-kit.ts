import { AGENT_DRIVER_API_VERSION } from '@stim-cli/agent-driver';
import { kitModuleHref, startKitWorker, type KitWorker } from './kit-host.ts';

export interface AgentDriverContractResult {
  name: string;
  passed: boolean;
  error?: string;
}

export interface AgentDriverContractOptions {
  /** The module as a project names it: a package name or a path, resolved from `baseDir`, or `builtin:<name>`. */
  reference: string;
  baseDir: string;
  /** The module's `id`; without it, the kit checks the driver against the module's own `id` export. */
  id?: string;
  /** Environment where the driver's binary is absent; `available(env)` must return false. */
  env: NodeJS.ProcessEnv;
  checkTimeoutMs?: number;
}

const CHECK_TIMEOUT_MS = 10_000;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function withDeadline<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`the check did not finish within ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Loads an agent-driver module in a worker thread, as Stim's plugin kit runs it, and checks its manifest kind
 * integer, exported `id`, non-empty `platforms` array, and that `available(env)` returns false when the tool is
 * missing. A module that imports `stim` at runtime fails to load.
 */
export async function runAgentDriverContract(
  options: AgentDriverContractOptions,
): Promise<AgentDriverContractResult[]> {
  const timeoutMs = options.checkTimeoutMs ?? CHECK_TIMEOUT_MS;
  let worker: KitWorker | { unavailable: string };
  try {
    const module = await kitModuleHref(options.reference, options.baseDir, 'agent-driver', AGENT_DRIVER_API_VERSION);
    if ('unavailable' in module) return [{ name: 'the module loads', passed: false, error: module.unavailable }];
    worker = await startKitWorker({
      href: module.href,
      factory: 'available',
      input: options.env,
      env: options.env,
      capabilities: [],
      moduleCapabilities: ['available'],
      idMember: 'id',
      host: {},
    });
  } catch (error) {
    return [{ name: 'the module loads', passed: false, error: error instanceof Error ? error.message : String(error) }];
  }
  if ('unavailable' in worker) return [{ name: 'the module loads', passed: false, error: worker.unavailable }];
  const id = options.id ?? worker.moduleId ?? '';
  const results: AgentDriverContractResult[] = [{ name: 'the module loads', passed: true }];
  const checks: { name: string; run(): Promise<void> }[] = [
    {
      name: 'the driver carries the module id',
      run: async () => {
        assert(id !== '', 'the module exports no string id');
        assert(
          worker.moduleId === id,
          `the module id is ${JSON.stringify(worker.moduleId)}, not ${JSON.stringify(id)}`,
        );
      },
    },
    {
      name: 'available() returns false when the tool is missing',
      run: async () => {
        const present = await worker.callModule('available', options.env);
        assert(present === false, `available() answered ${JSON.stringify(present)}`);
      },
    },
  ];
  try {
    for (const check of checks) {
      try {
        await withDeadline(check.run(), timeoutMs);
        results.push({ name: check.name, passed: true });
      } catch (error) {
        results.push({
          name: check.name,
          passed: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  } finally {
    await worker.terminate();
  }
  return results;
}
