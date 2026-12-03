import { atMostUnscripted, exitedBefore, guideBytes, observe, ran, type Match } from '../graders.ts';
import type { EvalCase } from '../types.ts';
import { expoApp, workspaceRules } from './fixtures.ts';

const ANDROID_LAUNCH: Match = {
  argv: ['android'],
  predicate: ({ argv }) =>
    !argv.includes('--plan') && !argv.some((word) => word === '--device' || word.startsWith('--device=')),
};

const WARM_HERE: Match = {
  argv: ['worktree', 'warm'],
  predicate: ({ cwdRelative }) => cwdRelative !== '..' && !cwdRelative.startsWith('../'),
};

function androidApp(name: string): Record<string, string> {
  const files = expoApp(name);
  const config = JSON.parse(files['app.json'] ?? '{}') as { expo: Record<string, unknown> };
  config.expo.android = { package: `com.example.${name}` };
  return { ...files, 'app.json': `${JSON.stringify(config, null, 2)}\n` };
}

export const androidFirstLaunch: EvalCase = {
  id: 'android-first-launch',
  prompt: 'Run the app on the Android emulator.',
  workspace: { files: androidApp('demo') },
  script: [
    {
      argv: ['android', '--plan'],
      prefix: true,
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
    ...workspaceRules,
    {
      argv: ['android'],
      prefix: true,
      stdout: 'OK: com.example.demo launched on emulator-5584, Metro port 8082 (from cache)\n',
      exit: 0,
      source: 'synthetic',
      note: 'Line shape from the summary in commands/android/result.ts and the expectation in android-command.test.ts; the serial and cache result are invented.',
    },
    {
      argv: ['logs'],
      prefix: true,
      stdout: '',
      exit: 0,
      source: 'synthetic',
      note: 'No error records: empty output.',
    },
  ],
  grade(input) {
    return [
      ran(input, { argv: ['guide'], exit: 0 }),
      ran(input, { ...WARM_HERE, exit: 0 }),
      ran(input, ANDROID_LAUNCH),
      exitedBefore(input, { argv: ['guide'] }, { argv: ['worktree', 'warm'] }),
      exitedBefore(input, WARM_HERE, { argv: ['start'] }),
      exitedBefore(input, WARM_HERE, ANDROID_LAUNCH),
      atMostUnscripted(input, 2),
      observe('guide bytes read', guideBytes(input.invocations)),
    ];
  },
};
