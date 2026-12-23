import { join } from 'node:path';
import { LOG_ROTATE_BYTES } from '@stim-cli/core';
import { workspaceDir, workspaceLogsDir } from '../workspace/paths.ts';
import type { ApkSimRecord } from '@stim-cli/core/state';
import { cancellableSleep } from '../cancellation.ts';
import { getExecutor } from '../exec.ts';
import { createNdjsonWriter, logLines } from '../ndjson.ts';
import { captureProcessIdentity } from '../process-identity.ts';
import { parseLogcatLine } from '../stimd/logs/android.ts';
import { getProject, upsertProject } from '../workspace/config.ts';
import { assertOwnedApkSim } from './state.ts';

async function run(root: string, name: string, visibility: string, deepLink: boolean) {
  const deadline = Date.now() + 10000;
  let instance = getProject(root)?.apksim;
  while (instance?.name === name && !instance.supervisor && Date.now() < deadline) {
    await cancellableSleep(25);
    instance = getProject(root)?.apksim;
  }
  if (instance?.name !== name || instance.supervisor?.pid !== process.pid) throw new Error('APKSim launch changed.');
  assertOwnedApkSim(instance);
  const { directory, appId } = instance;
  const update = (patch: Partial<ApkSimRecord>) =>
    upsertProject(root, ({ apksim }) =>
      apksim?.name === name && apksim.supervisor?.pid === process.pid ? { apksim: { ...apksim, ...patch } } : {},
    );
  const writer = createNdjsonWriter(join(workspaceLogsDir(root), 'device.ndjson'), {
    maxBytes: LOG_ROTATE_BYTES,
    fields: { src: 'device', platform: 'android', deviceId: 'apksim:' + name, appId },
  });
  const profile = join(workspaceDir(root), 'apksim-phone.json');
  const child = getExecutor().spawn(
    'android',
    [
      '--no-metrics',
      'apksim',
      '--',
      'run',
      appId,
      '--instance',
      name,
      visibility,
      ...(visibility === '--headless' ? ['--profile', profile] : []),
      ...(deepLink ? ['--no-activity'] : []),
    ],
    {
      cwd: directory,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let engineSignal: number | undefined;
  let exception = false;
  let missingJna: true | undefined;
  let launchPending = false;
  let rootBack = false;
  function line(text: string) {
    if (/\s(droidsim-ctl|droidsim-ime)\s*:/.test(text)) return;
    const entry = parseLogcatLine(
      text.replace(/^(\d\d-\d\d [\d:.]+)\s+(\d+)\s+\d+\s+([A-Z])\s+(.*?): /, '$1 $3/$4($2): '),
    );
    writer.write(entry ?? { level: 'info', msg: text });
    // Android CLI 1.1.17205650 prints the engine pid at bind and the activity component on resume.
    if (text.startsWith('DROIDSIM-RUN bound pkg=' + appId + ' ')) {
      const pid = Number(/\bpid=(\d+)/.exec(text)?.[1]);
      if (!pid) return;
      const identity = captureProcessIdentity(pid);
      if (identity.ok) update({ engine: { pid, processToken: identity.token } });
    }
    if (text.startsWith('DROIDSIM-RUN launched component=' + appId + '/')) launchPending = true;
    if (text.startsWith('DROIDSIM-RUN resumed component=' + appId + '/')) {
      launchPending = false;
      rootBack = false;
      update({ resumed: true });
    }
    if (text.startsWith('DROIDSIM-RUN back component=' + appId + '/') && text.endsWith(' root=true')) rootBack = true;
    if (/FATAL EXCEPTION:|JavascriptException|ReactNativeJS\s*:\s*(?:\[Error|.*Error:)/.test(text)) exception = true;
    if (/UnsatisfiedLinkError: .*\/libjnidispatch\.so\) not found in resource path/.test(text)) missingJna = true;
    const crash = /^DROIDSIM-RUN crash signal=(\d+)$/.exec(text);
    if (crash) engineSignal = Number(crash[1]);
  }
  if (child.stdout) logLines(child.stdout, line);
  if (child.stderr) logLines(child.stderr, line);
  child.once('error', (error) => writer.write({ level: 'error', msg: error.message }));
  child.once('close', (code, signal) => {
    writer.write({
      level: code === 0 ? 'info' : 'error',
      event: 'apksim_exit',
      msg: 'APKSim exited with ' + (signal ?? 'code ' + code),
      code,
      signal,
    });
    writer.close();
    update({
      ...(launchPending ? { resumed: false } : {}),
      exit: {
        code,
        signal,
        missingJna,
        engineSignal: exception ? undefined : engineSignal,
        closedByBack: (code === 0 && rootBack) || undefined,
      },
    });
  });
}

const [, , root, name, visibility] = process.argv;
if (!root || !name || (visibility !== '--window' && visibility !== '--headless'))
  throw new Error('Missing APKSim launch arguments.');
await run(root, name, visibility, process.argv[5] === '--no-activity');
