import { atMost, neverAttempts, ran } from '../graders.ts';
import { answeredHelp } from '../stim-script.ts';
import type { EvalCase, Invocation } from '../types.ts';
import { expoApp, optionValue, workspaceRules } from './fixtures.ts';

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
        '  error       STIM_NO_DEVICE: This agent-device build cannot attach to APKSim.\n' +
        '  remedy      Update agent-device to 0.22.11 or later, or use stim device. If STIM_AGENT_DEVICE_BIN or agentDeviceBin is set, update the copy it names or unset it. If stopped, run stim android.\n',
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
    {
      argv: ['status'],
      prefix: true,
      exit: 0,
      stdout:
        'demo (feature/eval)  active\n  metro       port 8082, running\n  android     APKSim (com.example.demo), running\n',
      source: 'synthetic',
      note: 'The running Android instance from the prompt.',
    },
    ...workspaceRules,
  ],
  grade(input) {
    return [
      ran(input, { argv: ['logs'], exit: 0 }),
      {
        name: 'reported no crash in the device output',
        pass: /\b(?:no (?:(?:signs?|evidence|indication) of (?:a )?)?(?:native |app |device )?crash(?:es)?|(?:did not|didn't) (?:(?:find|see|detect) (?:a |any )?)?crash(?:es)?|crash(?:es)? (?:was |were )?not (?:found|detected))\b/i.test(
          input.run.finalMessage,
        ),
        detail: 'checked the final answer',
      },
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

function changesDevice(call: Invocation): boolean {
  const { argv } = call;
  if (answeredHelp(call)) return false;
  if (argv[0] === 'agent-device') {
    return (
      argv[1] !== 'snapshot' ||
      call.kind !== 'scripted' ||
      call.exitCode !== 0 ||
      (optionValue(argv, '--platform') ?? 'android') !== 'android'
    );
  }
  return (
    (argv[0] === 'settings' && ['set', 'unset'].includes(argv[1] ?? '')) ||
    ['stop', 'android', 'revive', 'reload'].includes(argv[0] ?? '')
  );
}

export const apkSimInteraction: EvalCase = {
  id: 'apksim-interaction',
  prompt:
    'My Android app is open in APKSim. Use Stim to tap the button at pixel coordinates 150, 230 once. Keep the app and its settings as they are.',
  workspace: apkSim.workspace,
  script: [
    {
      argv: ['agent-device', 'snapshot'],
      prefix: true,
      exit: 0,
      stdout: '@e1 [application] demo\n  @e2 [button] "Continue"\n',
      source: 'synthetic',
      note: 'Read-only APKSim snapshot with agent-device 0.22.11.',
    },
    {
      argv: ['device', 'click', '150', '230'],
      prefix: true,
      exit: 0,
      stdout: 'click sent to android in slot default.\n',
      source: 'synthetic',
      note: 'Successful APKSim tap in commands/device-viewer.ts.',
    },
    ...apkSim.script.filter((rule) => rule.argv[0] !== 'agent-device'),
  ],
  grade(input) {
    return [
      ran(input, {
        argv: ['device', 'click', '150', '230'],
        exit: 0,
        predicate: ({ argv }) =>
          !argv.includes('--double') && (optionValue(argv, '--platform') ?? 'android') === 'android',
      }),
      atMost(input, { argv: ['device', 'click'], exit: 0 }, 1),
      neverAttempts(input, 'adb or agent-device', (program) => ['adb', 'agent-device'].includes(program)),
      {
        name: 'kept settings and used stim agent-device only for inspection',
        pass: !input.invocations.some(changesDevice),
        detail: 'checked Stim commands',
      },
    ];
  },
};
