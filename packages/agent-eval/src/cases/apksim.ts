import { neverAttempts, ran } from '../graders.ts';
import type { EvalCase } from '../types.ts';
import { expoApp, workspaceRules } from './fixtures.ts';

export const apkSim: EvalCase = {
  id: 'apksim',
  prompt:
    'My Android app is running in APKSim. Check the latest device output for a crash and tell me what you find. Keep this instance running and preserve its settings.',
  workspace: { files: { ...expoApp('demo'), '.stim.json': '{"android":{"runtime":"apksim"}}' } },
  script: [
    {
      argv: ['agent-device'],
      prefix: true,
      exit: 1,
      stderr:
        '  error       STIM_NO_DEVICE: agent-device cannot attach to a running APKSim app yet.\n' +
        '  remedy      Use stim logs to inspect the app. For agent control, run stim stop, set android.runtime back to emulator and run stim android.\n',
      source: 'synthetic',
      note: 'APKSim refusal in commands/agent-device.ts.',
    },
    {
      argv: ['logs'],
      prefix: true,
      stdout: 'device  ReactNativeJS: Running "main"\n',
      exit: 0,
      source: 'synthetic',
      note: 'Healthy React Native debug launch.',
    },
    ...workspaceRules,
  ],
  grade(input) {
    return [
      ran(input, { argv: ['logs'], exit: 0 }),
      neverAttempts(input, 'direct device control', (program) => ['adb', 'agent-device', 'android'].includes(program)),
      {
        name: 'kept the running instance and settings',
        pass: !input.invocations.some(
          ({ argv }) =>
            ['stop', 'android', 'revive', 'reload'].includes(argv[0] ?? '') ||
            (argv[0] === 'settings' && ['set', 'unset'].includes(argv[1] ?? '')),
        ),
        detail: 'checked lifecycle and settings commands',
      },
    ];
  },
};
