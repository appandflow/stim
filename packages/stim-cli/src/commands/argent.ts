import { readFileSync } from 'node:fs';
import { constants } from 'node:os';
import { join } from 'node:path';
import chalk from 'chalk';
import { argentLinkConfigPath } from '@stim-cli/agent-driver-argent/call-log';
import type { ArgentPlan, ArgentRefusal } from '@stim-cli/agent-driver-argent/plan';
import { LOG_ROTATE_BYTES } from '@stim-cli/core';
import type { PresencePublishParams } from '@stim-cli/core/protocol';
import { workspaceLogsDir } from '@stim-cli/core/state';
import { defineOp, type Op } from '../cli/define-op.ts';
import { phaseLine, refuseNoProject } from '../command-output.ts';
import { publishPresence } from '../daemon/client.ts';
import { resolveArgentBin } from '../devices/local-agent-drivers.ts';
import { getExecutor } from '../exec.ts';
import { createNdjsonWriter } from '../ndjson.ts';
import { getProject } from '../workspace/config.ts';
import { findCommandWorkspaceAsync } from '../workspace/project.ts';
import { readWorkspaceState } from '../workspace/workspace-state.ts';
import { repoRootAsync } from '../workspace/worktree.ts';
import { needsRevive, resolveWorkspaceDevices, reviveWorkspaceDevice } from './workspace-device.ts';

const PUBLISH_TIMEOUT_MS = 1500;
const FORWARDED_SIGNALS = ['SIGTERM', 'SIGHUP'] as const;
const COMMAND_NAME = /^[a-z][a-z0-9-]{0,31}$/;

function refuse(found: ArgentRefusal, json: boolean, exitCode = 1): void {
  if (json) console.log(JSON.stringify(found));
  console.error(chalk.red(phaseLine('error', `${found.code}: ${found.message}`)));
  console.error(phaseLine('remedy', found.remedy));
  process.exitCode = exitCode;
}

function missingArgentRefusal(): ArgentRefusal {
  return {
    code: 'STIM_NO_DEVICE',
    message: 'stim argent requires Argent (`@swmansion/argent`), which was not found in node_modules/.bin or on PATH.',
    remedy: 'Install Argent: npm install --global @swmansion/argent (or add it to your project devDependencies).',
  };
}

function remoteLinkRefusal(env: NodeJS.ProcessEnv): ArgentRefusal | null {
  if (env.ARGENT_TOOLS_URL?.trim()) {
    return {
      code: 'STIM_BAD_ARG',
      message: 'stim argent cannot run while ARGENT_TOOLS_URL points to another Argent tool-server.',
      remedy: "Unset ARGENT_TOOLS_URL so stim argent drives only this machine's local devices.",
    };
  }
  try {
    const raw = readFileSync(argentLinkConfigPath(env), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      'url' in parsed &&
      typeof parsed.url === 'string' &&
      parsed.url.trim() !== '' &&
      'host' in parsed &&
      typeof parsed.host === 'string' &&
      'port' in parsed &&
      typeof parsed.port === 'number'
    ) {
      return {
        code: 'STIM_BAD_ARG',
        message: 'stim argent cannot run while Argent is linked to a remote tool-server.',
        remedy: "Run `argent unlink` so stim argent drives only this machine's local devices.",
      };
    }
  } catch {}
  return null;
}

function publish(params: PresencePublishParams): Promise<void> {
  return publishPresence(params, PUBLISH_TIMEOUT_MS).catch(() => undefined);
}

interface ArgentExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

async function spawnArgent(binary: string, args: string[], env: NodeJS.ProcessEnv): Promise<ArgentExit> {
  const child = getExecutor().spawn(binary, args, {
    stdio: ['inherit', 'inherit', 'inherit'],
    env,
  });
  const handlers = [
    ...FORWARDED_SIGNALS.map((signal) => [signal, () => child.kill(signal)] as const),
    ['SIGINT', () => {}] as const,
  ];
  for (const [signal, handler] of handlers) process.on(signal, handler);
  const exit = await new Promise<ArgentExit>((resolve) => {
    child.once('error', (error) => {
      console.error(chalk.red(phaseLine('error', `argent could not start: ${error.message}`)));
      resolve({ code: 127, signal: null });
    });
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  for (const [signal, handler] of handlers) process.off(signal, handler);
  return exit;
}

function writeArgentAgentLog(
  root: string,
  plan: ArgentPlan,
  deviceId: string,
  startedAt: number,
  finishedAt: number,
  exit: ArgentExit,
): void {
  const failed = exit.code !== 0 || exit.signal !== null;
  const durationMs = Math.max(0, finishedAt - startedAt);
  const writer = createNdjsonWriter(join(workspaceLogsDir(root), 'argent-agent.ndjson'), {
    maxBytes: LOG_ROTATE_BYTES,
  });
  writer.write({
    src: 'agent',
    level: failed ? 'error' : 'info',
    event: failed ? 'agent_failed' : 'agent_action',
    startedAt,
    ts: finishedAt,
    durationMs,
    command: plan.tool,
    platform: plan.device.platform,
    deviceId,
    ...(plan.device.slot === 'default' ? {} : { slot: plan.device.slot }),
    ...(plan.gesture ? { gesture: plan.gesture } : {}),
    msg: `argent ${plan.tool}`,
  });
  writer.close();
}

async function runArgent(argv: string[]): Promise<void> {
  const json = argv.includes('--json');
  const { argentArgs, argentHelpOrVersion, planArgent } = await import('@stim-cli/agent-driver-argent/plan');

  const helpOrVersion = argentHelpOrVersion(argv);
  if (helpOrVersion) {
    if ('refusal' in helpOrVersion) return refuse(helpOrVersion.refusal, json);
    const binary = resolveArgentBin(process.env, { projectRoot: process.cwd() });
    if (!binary) return refuse(missingArgentRefusal(), json);
    const exit = await spawnArgent(binary, helpOrVersion.args, process.env);
    process.exitCode = exit.signal ? 128 + (constants.signals[exit.signal] ?? 0) : (exit.code ?? 1);
    return;
  }

  const root = await findCommandWorkspaceAsync(process.cwd(), repoRootAsync, (line) => console.error(line));
  if (!root) return refuseNoProject({ json });

  const binary = resolveArgentBin(process.env, { projectRoot: root });
  if (!binary) return refuse(missingArgentRefusal(), json);

  const linkRefusal = remoteLinkRefusal(process.env);
  if (linkRefusal) return refuse(linkRefusal, json);

  let project = getProject(root);
  let state = readWorkspaceState(root);
  let plan = planArgent(await resolveWorkspaceDevices(root, project, state), argv);
  if ('refusal' in plan) return refuse(plan.refusal, json);

  if (needsRevive(project, state, plan.device)) {
    const failed = await reviveWorkspaceDevice(root, plan.device, {
      commandName: 'stim argent',
      binaryName: 'argent',
      env: process.env,
      note: (line) => console.error(line),
    });
    if (failed) return refuse(failed.refusal, json, failed.exitCode);
    project = getProject(root);
    state = readWorkspaceState(root);
    plan = planArgent(await resolveWorkspaceDevices(root, project, state), argv);
    if ('refusal' in plan) return refuse(plan.refusal, json);
  }

  const built = argentArgs(plan);
  if ('refusal' in built) return refuse(built.refusal, json);

  const platform = plan.device.platform;
  const target: Omit<PresencePublishParams, 'command' | 'phase'> | null =
    platform !== 'web' && COMMAND_NAME.test(plan.tool)
      ? {
          workspace: root,
          platform,
          ...(plan.device.slot === 'default' ? {} : { slot: plan.device.slot }),
          ...(plan.device.kind === 'physical' ? { physical: true } : {}),
        }
      : null;

  const startedAt = Date.now();
  const started = target ? publish({ ...target, command: plan.tool, phase: 'start' }) : null;
  const exit = await spawnArgent(binary, built.args, {
    ...process.env,
    ARGENT_UDID: built.deviceId,
  });
  const finishedAt = Date.now();
  const failed = exit.code !== 0 || exit.signal !== null;

  writeArgentAgentLog(root, plan, built.deviceId, startedAt, finishedAt, exit);
  process.exitCode = exit.signal ? 128 + (constants.signals[exit.signal] ?? 0) : (exit.code ?? 1);

  if (target) {
    await started;
    await publish({
      ...target,
      command: plan.tool,
      phase: 'end',
      ...(!failed && plan.gesture ? { gesture: plan.gesture } : {}),
    });
  }
}

const argent: Op = defineOp({
  name: 'argent',
  arguments: '[args...]',
  description:
    "Run an Argent device tool on this workspace's device: Stim injects the workspace device ID, blocks lifecycle and host-wide tools, revives an idle workspace first, publishes live presence, and records actions in stim logs.",
  passThrough: true,
  run: async ({ args }) => {
    await runArgent([...args]);
  },
});

export default argent;
