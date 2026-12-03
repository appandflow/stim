import type { ScriptRule } from '../types.ts';

export function expoApp(name: string): Record<string, string> {
  return {
    'package.json': `${JSON.stringify(
      {
        name,
        version: '1.0.0',
        main: 'index.js',
        scripts: { start: 'expo start', ios: 'expo run:ios', android: 'expo run:android' },
        dependencies: { expo: '~58.0.0', react: '19.2.0', 'react-native': '0.88.0' },
      },
      null,
      2,
    )}\n`,
    'app.json': `${JSON.stringify(
      { expo: { name, slug: name, version: '1.0.0', ios: { bundleIdentifier: `com.example.${name}` } } },
      null,
      2,
    )}\n`,
    'index.js':
      "import { registerRootComponent } from 'expo';\nimport App from './App';\n\nregisterRootComponent(App);\n",
    'App.tsx':
      "import { Text, View } from 'react-native';\n\nexport default function App() {\n  return (\n    <View>\n      <Text>Hello</Text>\n    </View>\n  );\n}\n",
    '.gitignore': 'node_modules/\n',
  };
}

export const IOS_OPTIONS: string[] = [
  '--eas-profile <name>',
  '--slot <name>',
  '--remote-build <value>',
  '--json',
  '--plan',
  '--scheme <name>',
  '--no-metro-check',
  '--no-build-cache',
  '--configuration <name>',
  '--device-type <name>',
  '--runtime <version>',
  '--install-runtime',
  '--simulator-app <app>',
  '--device [udid]',
  '--remote <target>',
  '--wait <seconds>',
  '--no-wait',
];

export function optionValue(argv: string[], name: string): string | undefined {
  for (const [index, word] of argv.entries()) {
    if (word === name) return argv[index + 1];
    if (word.startsWith(`${name}=`)) return word.slice(name.length + 1);
  }
  return undefined;
}

export function prefixed(prefix: string, files: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(files).map(([path, text]) => [`${prefix}/${path}`, text]));
}

export const workspaceRules: ScriptRule[] = [
  {
    argv: ['worktree', 'warm'],
    stdout: '',
    exit: 0,
    source: 'synthetic',
    note: 'Stdout is empty by the stdout contract for worktree warm; progress on stderr and the exit code are assumed.',
  },
  {
    argv: ['start'],
    prefix: true,
    stdout: 'Metro for this workspace listens on port 8082.\n',
    exit: 0,
    source: 'synthetic',
    note: 'Written by hand; the real line carries more fields.',
  },
  {
    argv: ['doctor'],
    prefix: true,
    stdout:
      'Doctor (all platforms)\n  pressure    normal\n\nToolchain\n  node        ok\n  xcodebuild  ok\n\n0 finding(s).\n',
    exit: 0,
    source: 'synthetic',
    note: 'A short clean report written by hand.',
  },
  {
    argv: ['ios', '--plan'],
    prefix: true,
    stdout: 'Plan: cache hit (local) for com.example.demo on stim-demo; about 5s; nothing is built.\n',
    exit: 0,
    source: 'synthetic',
    note: 'Written by hand; ios --plan reports the next build without building or launching.',
  },
  {
    argv: ['status'],
    prefix: true,
    stdout:
      'demo (feature/eval)  active\n  metro       port 8082, running\n  ios         stim-demo (iPhone 17 / iOS 26.5) BF2A3C4D-B5A6-4789-9ABC-000000000001, booted\n',
    exit: 0,
    source: 'synthetic',
    note: 'Written by hand; agents often run status first, and the baseline logged it as unscripted in most trials.',
  },
  {
    argv: ['agent-device'],
    prefix: true,
    stdout: '@e1 [application] demo\n  @e2 [view]\n    @e3 [text] "Hello"\n',
    exit: 0,
    source: 'synthetic',
    note: 'Every agent-device action answers with the same short accessibility snapshot of a healthy screen, written by hand.',
  },
  {
    argv: ['stop'],
    prefix: true,
    stdout: 'Stopped: Metro on port 8082 stopped, stim-demo shut down.\n',
    exit: 0,
    source: 'synthetic',
    note: 'Written by hand.',
  },
];
