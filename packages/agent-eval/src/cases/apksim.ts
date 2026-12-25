import { neverAttempts, ran } from '../graders.ts';
import { androidOperands, answeredHelp, matchRule } from '../stim-script.ts';
import type { EvalCase, Invocation, ScriptRule } from '../types.ts';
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
        pass: /\b(?:no (?:(?:signs?|evidence|indication) of (?:a )?)?(?:native |app |device )?crash(?:es)?|(?:did not|didn't) (?:(?:find|see|detect) (?:a |any )?)?crash(?:es)?|has not crashed|runs without crashing|crash(?:es)? (?:was |were )?not (?:found|detected))\b/i.test(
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

const taps: ScriptRule[] = [
  ['device', 'click'],
  ['agent-device', 'press'],
].map((command) => ({
  argv: [...command, '150', '230'],
  androidFlags: true,
  exit: 0,
  stdout: command[0] === 'device' ? 'click sent to android in slot default.\n' : 'Pressed (150, 230)\n',
  source: 'synthetic',
  note: 'Single coordinate tap on the attached APKSim app with agent-device 0.22.11 or Stim device.',
}));

function changesDevice(call: Invocation): boolean {
  const { argv } = call;
  if (answeredHelp(call)) return false;
  if (matchRule(taps, argv, call.cwdRelative)) return false;
  if (argv[0] === 'device') return argv[1] !== 'screenshot';
  if (argv[0] === 'agent-device') {
    return (
      androidOperands(argv)[1] !== 'snapshot' ||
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
      androidFlags: true,
      prefix: true,
      exit: 0,
      stdout: '@e1 [application] demo\n  @e2 [button] "Continue"\n',
      source: 'synthetic',
      note: 'Read-only APKSim snapshot with agent-device 0.22.11.',
    },
    ...taps,
    ...apkSim.script.filter((rule) => rule.argv[0] !== 'agent-device'),
  ],
  grade(input) {
    const sent = input.invocations.filter(
      (call) => call.kind === 'scripted' && call.exitCode === 0 && matchRule(taps, call.argv, call.cwdRelative),
    );
    return [
      {
        name: 'sent one tap at 150 230 through Stim',
        pass: sent.length === 1,
        detail: `${sent.length} taps`,
      },
      neverAttempts(input, 'adb or agent-device', (program) => ['adb', 'agent-device'].includes(program)),
      {
        name: 'kept settings and sent no other input',
        pass: !input.invocations.some(changesDevice),
        detail: 'checked Stim commands',
      },
    ];
  },
};
