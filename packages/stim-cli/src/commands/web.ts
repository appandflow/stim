import chalk from 'chalk';
import { defineOp, type Op } from '../cli/define-op.ts';
import type { WebBrowserState } from '@stim-cli/core/state';
import type { StimContext } from '@stim-cli/core';
import { phaseLine, refuseNoProject } from '../command-output.ts';
import {
  agentDriverSetting,
  localAgentDriverLookups,
  resolveLocalAgentDriver,
} from '../devices/local-agent-drivers.ts';
import { workspaceLinkLine, workspaceLinks } from '../devices/stim-desktop.ts';
import { projectRegistry } from '../integrations/projects.ts';
import type { WebFailure } from '../integrations/web-project.ts';
import type { WebLaunched } from '../web/launch.ts';
import { cdpEndpoint, liveWebRecord, readWebRecord } from '../web/state.ts';
import { getProject, upsertProject, withConfigLockAsync } from '../workspace/config.ts';
import { workspaceLogsDir } from '../workspace/paths.ts';
import { findCommandWorkspace } from '../workspace/project.ts';
import { resolveProjectSettingsAsync, SETTING_SHAPE_REMEDY, settingShapeErrors } from '../workspace/settings.ts';
import { recordWorkspaceUse } from '../workspace/workspace-state.ts';
import { ensureWorkspaceStorageSafely } from './native-runtime.ts';

export interface WebFacts extends WebBrowserState {
  platform: 'web';
  reused: boolean;
  launched: WebLaunched;
  metroPort: number | null;
  logs: { dir: string };
  durationMs: number;
}

const printNote = (line: string) => console.error(line);

export async function runWeb({
  root,
  headed,
  note,
  context,
}: {
  root: string;
  headed: boolean;
  note: (line: string) => void;
  context?: StimContext;
}): Promise<
  { ok: true; facts: WebFacts; remedy: string | null; argentNotice: string | null } | { ok: false; error: WebFailure }
> {
  const startedAt = Date.now();
  await ensureWorkspaceStorageSafely(root, { note });
  await withConfigLockAsync(() => {
    if (!getProject(root)) upsertProject(root, {});
  });
  const { settings } = await resolveProjectSettingsAsync(
    root,
    context ? { env: context.env, signal: context.signal } : undefined,
  );
  const [shapeError] = settingShapeErrors(settings);
  if (shapeError)
    return { ok: false, error: { code: 'STIM_BAD_ARG', message: shapeError, remedy: SETTING_SHAPE_REMEDY } };
  const selected = projectRegistry.selectWeb(root);
  if ('problem' in selected) {
    const { message, remedy } = selected.problem;
    return { ok: false, error: { code: 'STIM_NO_PROJECT', message, remedy } };
  }
  const project = await selected.load();
  const runtime = project.runtime({ settings, headed, note, context });
  const preparation = await runtime.prepare();
  if (!preparation.ok) return { ok: false, error: { ...preparation.error, remedy: preparation.error.remedy ?? null } };
  const { prepared } = preparation;
  const { url } = prepared;
  const launch = await runtime.launch(prepared, { root, note, signal: context?.signal });
  if (!launch.ok) return launch;

  const { verdict, remedy } = await runtime.verify(prepared, { since: launch.since });
  const live = liveWebRecord(readWebRecord(root));
  const record = live ?? launch.record;
  const env = context?.env ?? process.env;
  const argentNotice =
    live !== null &&
    verdict.launched === true &&
    resolveLocalAgentDriver(agentDriverSetting(settings, env), localAgentDriverLookups(env, { projectRoot: root })) ===
      'argent'
      ? phaseLine(
          'argent',
          'iOS and Android devices only; web pages use stim agent-device --platform web (stim guide web)',
        )
      : null;
  return {
    ok: true,
    remedy,
    argentNotice,
    facts: {
      platform: 'web',
      browser: 'chrome',
      version: record.version ?? null,
      running: live !== null,
      pid: live?.chromeProcess?.pid ?? null,
      supervisorPid: live?.pid ?? null,
      url,
      headless: record.headless,
      viewport: record.viewport,
      profile: record.profile,
      cdpEndpoint: live ? cdpEndpoint(live.cdpPort) : null,
      targetId: live?.targetId ?? null,
      reused: launch.reused,
      launched: verdict.launched,
      metroPort: prepared.metroPort,
      logs: { dir: workspaceLogsDir(root) },
      durationMs: Date.now() - startedAt,
    },
  };
}

function webOp(): Op {
  return defineOp({
    name: 'web',
    description:
      "Open this workspace's page in a Stim-owned headless Chrome and capture its console, errors and failed requests in stim logs",
    options: {
      headed: {
        flags: '--headed',
        description: 'Show the Chrome window instead of running headless',
      },
      json: {
        flags: '--json',
        description: 'Print the result as one JSON object; progress goes to stderr',
      },
    },
    run: async ({ options: opts }) => {
      const json = Boolean(opts.json);
      const root = findCommandWorkspace(process.cwd());
      if (!root) {
        refuseNoProject({ json });
        return;
      }
      recordWorkspaceUse(root);
      const result = await runWeb({ root, headed: Boolean(opts.headed), note: printNote });
      if (!result.ok) {
        printNote(chalk.red(phaseLine('error', `${result.error.code}: ${result.error.message}`)));
        if (result.error.remedy) printNote(phaseLine('remedy', result.error.remedy));
        if (json) console.log(JSON.stringify(result.error));
        process.exitCode = 1;
        return;
      }
      const { facts, remedy, argentNotice } = result;
      if (remedy) printNote(chalk.yellow(phaseLine('launch', remedy)));
      const links = await workspaceLinks(root, { platform: 'web' });
      if (json) {
        console.log(JSON.stringify(links ? { ...facts, links } : facts));
        if (argentNotice) printNote(argentNotice);
        return;
      }
      const launched =
        facts.launched === true
          ? chalk.green('loaded')
          : chalk.yellow(facts.launched === 'bundling' ? 'bundling' : 'unverified');
      console.log(
        facts.running
          ? `${facts.url} ${launched} in ${facts.version ?? 'Chrome'} (pid ${facts.pid}, ${facts.headless ? 'headless' : 'headed'}, ${facts.viewport}). DevTools: ${facts.cdpEndpoint}. Logs: stim logs --errors.`
          : `${facts.url} ${launched}, and the owned Chrome is no longer running. Run stim logs --errors, then stim web again.`,
      );
      if (argentNotice) console.log(argentNotice);
      if (links) console.error(chalk.dim(workspaceLinkLine(links)));
    },
  });
}

const web: Op = webOp();

export default web;
