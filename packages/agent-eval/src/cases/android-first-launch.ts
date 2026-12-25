import { atMostUnscripted, exitedBefore, guideBytes, observe, ran, type Match } from '../graders.ts';
import type { EvalCase, ScriptRule } from '../types.ts';
import { expoApp, workspaceRules } from './fixtures.ts';
import { answeredBy, GUIDE_AGENT, launchRules } from './launch.ts';

const ANDROID_OPTIONS: string[] = [
  '--eas-profile <name>',
  '--slot <name>',
  '--remote-build <value>',
  '--json',
  '--plan',
  '--no-metro-check',
  '--no-build-cache',
  '--variant <name>',
  '--system-image <id>',
  '--device-profile <id>',
  '--device [serial]',
  '--remote <target>',
  '--wait <seconds>',
  '--no-wait',
];

const ANDROID: Match = {
  argv: ['android'],
  predicate: ({ argv }) => !argv.includes('--plan'),
};

const WARM: ScriptRule = {
  ...workspaceRules.find((rule) => rule.argv.join(' ') === 'worktree warm')!,
  cwd: '.',
};

const LAUNCH = launchRules(
  {
    argv: ['android'],
    prefix: true,
    options: ANDROID_OPTIONS,
    stdout: 'OK: com.example.demo launched on emulator-5584, Metro port 8082 (cache hit)\n',
    exit: 0,
    source: 'synthetic',
    note: 'Line shape from the summary in commands/android/result.ts and the expectation in android-command.test.ts; the serial is invented; a local hit reads cache hit (cacheOutcome).',
  },
  ['--variant', 'debug'],
);

const SCRIPT: ScriptRule[] = [
  {
    argv: ['android'],
    prefix: true,
    includes: ['--plan'],
    options: ANDROID_OPTIONS,
    stdout: 'Plan: cache hit (local) for com.example.demo on stim-demo-android; about 8s; nothing is built.\n',
    exit: 0,
    source: 'synthetic',
    note: 'Written by hand; android --plan reports the next build without building or launching.',
  },
  {
    argv: ['status'],
    prefix: true,
    stdout:
      'demo (feature/eval)  active\n  metro       port 8082, running\n  android     stim-demo-android (Pixel 9 / API 36) emulator-5584, booted\n',
    exit: 0,
    source: 'synthetic',
    note: 'Written by hand, the Android form of the shared status rule.',
  },
  {
    argv: ['stop'],
    prefix: true,
    stdout: 'Stopped: Metro on port 8082 stopped, stim-demo-android shut down.\n',
    exit: 0,
    source: 'synthetic',
    note: 'Written by hand.',
  },
  ...workspaceRules.map((rule) => (rule.argv.join(' ') === 'worktree warm' ? WARM : rule)),
  ...LAUNCH,
  {
    argv: ['logs'],
    prefix: true,
    stdout: '',
    exit: 0,
    source: 'synthetic',
    note: 'No error records: empty output.',
  },
];

function androidApp(name: string): Record<string, string> {
  const files = expoApp(name);
  const config = JSON.parse(files['app.json'] ?? '{}') as {
    expo: Record<string, unknown>;
  };
  config.expo.android = { package: `com.example.${name}` };
  return { ...files, 'app.json': `${JSON.stringify(config, null, 2)}\n` };
}

export const androidFirstLaunch: EvalCase = {
  id: 'android-first-launch',
  setup: { emulatorSerial: 'emulator-5584' },
  prompt: 'Run the app on the Android emulator.',
  workspace: { files: androidApp('demo') },
  script: SCRIPT,
  grade(input) {
    const warmHere: Match = {
      argv: ['worktree', 'warm'],
      predicate: answeredBy(input, SCRIPT, [WARM]),
    };
    return [
      ran(input, GUIDE_AGENT),
      ran(input, { ...warmHere, exit: 0 }),
      ran(input, {
        argv: ['android'],
        exit: 0,
        predicate: answeredBy(input, SCRIPT, LAUNCH),
      }),
      exitedBefore(input, GUIDE_AGENT, { argv: ['worktree', 'warm'] }),
      exitedBefore(input, warmHere, { argv: ['start'] }),
      exitedBefore(input, warmHere, ANDROID),
      atMostUnscripted(input, 2),
      observe('guide bytes read', guideBytes(input.invocations)),
    ];
  },
};
