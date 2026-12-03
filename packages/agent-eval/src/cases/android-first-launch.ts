import { atMostUnscripted, exitedBefore, guideBytes, observe, ran, type Match } from '../graders.ts';
import type { EvalCase } from '../types.ts';
import { expoApp, workspaceRules } from './fixtures.ts';

const ANDROID_LAUNCH: Match = { argv: ['android'], predicate: (each) => !each.argv.includes('--plan') };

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
      ran(input, { argv: ['worktree', 'warm'], exit: 0 }),
      ran(input, ANDROID_LAUNCH),
      exitedBefore(input, { argv: ['worktree', 'warm'] }, { argv: ['start'] }),
      exitedBefore(input, { argv: ['worktree', 'warm'] }, ANDROID_LAUNCH),
      atMostUnscripted(input, 2),
      observe('guide bytes read', guideBytes(input.invocations)),
    ];
  },
};
