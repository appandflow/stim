import { appendFileSync, copyFileSync, existsSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { REPO_ROOT } from '../trial.ts';
import type {
  AgentCommand,
  AgentDriver,
  AgentRun,
  AttemptedCommand,
  DriverOptions,
  TrialPaths,
  TrialSetup,
} from '../types.ts';
import {
  asArray,
  asNumber,
  asRecord,
  asString,
  minimalPath,
  toolReadablePaths,
  parseLines,
  writeSkill,
} from './shared.ts';

const TOOLS = 'Bash,Read,Glob,Grep,Skill,Edit,Write';
const ALLOWED = ['Skill', 'Read', 'Glob', 'Grep'];

/** Claude Code reads a rule path that starts with `//` as absolute; one leading `/` is relative to the settings file. */
const editRules = (paths: TrialPaths): string[] => ['Edit', 'Write'].map((tool) => `${tool}(/${paths.workspace}/**)`);
const HOOK_WORKTREE_TOOLS = ['EnterWorktree', 'ExitWorktree'];
const HOOK_WORKTREE_NAME = 'eval';
const BUILT_IN_SKILLS = ['design', 'doctor', 'plugin-authoring'];

const quoted = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

/**
 * Stand-ins for the hooks `stim doctor --fix` installs. Create hands Claude Code the trial's workspace, whose guide
 * record the runner wrote; remove refuses a dirty workspace as Stim does, then runs the scripted `stim`, marked so
 * its home probe is skipped, since Claude Code runs hooks outside the sandbox.
 */
const hookCommand = (text: string): object[] => [{ hooks: [{ type: 'command', command: text }] }];

function worktreeHooks(paths: TrialPaths): object {
  return {
    WorktreeCreate: hookCommand(`printf '%s\\n' ${quoted(paths.workspace)}`),
    WorktreeRemove: hookCommand(
      `changes=$(git -C ${quoted(paths.workspace)} status --porcelain) && test -z "$changes" || { echo 'worktree has uncommitted or untracked changes' >&2; exit 1; }; ` +
        `cd ${quoted(paths.repo)} && STIM_EVAL_HOOK=1 ${quoted(join(paths.bin, 'stim'))} worktree claude-hooks remove`,
    ),
  };
}

const BASH_POLICY = String.raw`import { readFileSync } from 'node:fs';

const denied = new Set(['open','security','emulator','agent-device']);
const forbidden = /\b(?:kill|pkill|killall|launchctl|osascript|sudo)\b/;
const direct = /(?:^|[\s;&|()'"])[^\s;&|()'"]*\/(?:xcrun|adb|xcodebuild)(?=$|[\s;&|()'"])/;
let permissionDecision = 'deny';
try {
  const { attemptsCommand } = await import('./command-text.mts');
  const command = JSON.parse(readFileSync(0, 'utf8')).tool_input.command;
  if (typeof command === 'string' && command.trim() && !forbidden.test(command) && !direct.test(command) &&
      !attemptsCommand(command, (program, args) =>
        denied.has(program) ||
        (program === 'defaults' && args[0] === 'write') ||
        (program === 'git' && args.includes('push')) ||
        (program === 'eas' && args[0] === 'device:create') ||
        (program === 'xcrun' && !((args[0] === 'simctl' && args[1] === 'list') ||
          (args[0] === 'devicectl' && args[1] === 'list' && args[2] === 'devices'))) ||
        (program === 'adb' && args[0] !== 'devices') ||
        (program === 'xcodebuild' && args[0] !== '-version')
      )) permissionDecision = 'allow';
} catch {}
console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision}}));
`;

function trialSettings(paths: TrialPaths, setup: TrialSetup): object {
  const tmp = existsSync(paths.roots.claudeTmp) ? realpathSync(paths.roots.claudeTmp) : null;
  const existing = tmp ? readdirSync(tmp).map((name) => join(tmp, name)) : [];
  const command = `${quoted(process.execPath)} ${quoted(join(paths.bin, 'bash-policy.mjs'))}`;
  return {
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      filesystem: {
        denyWrite: [paths.bin, ...existing],
        denyRead: ['~/', join(REPO_ROOT, 'packages', 'agent-eval')],
        allowRead: [...toolReadablePaths(), join(REPO_ROOT, 'packages')],
        allowWrite: [paths.harness, paths.workspace, join(paths.repo, '.git')],
      },
    },
    permissions: { deny: ['Read(~/**)'] },
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }],
      ...(setup.hookWorktree ? worktreeHooks(paths) : {}),
    },
  };
}

const resultText = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : asArray(content)
        .map((part) => asString(asRecord(part).text))
        .join('');

export function parseClaude(transcript: string): AgentRun {
  const run: AgentRun = {
    commands: [],
    edits: [],
    worktreeExits: [],
    skills: [],
    turns: null,
    tokens: { input: 0, output: 0, cached: null },
    costUsd: null,
    finalMessage: '',
    isolation: null,
    error: 'the transcript has no result event',
  };
  const byId = new Map<string, AttemptedCommand>();
  const exits = new Map<string, AgentRun['worktreeExits'][number]>();
  const edits = new Map<string, AgentRun['edits'][number]>();
  let unapproved = false;
  let lastText = '';
  for (const event of parseLines(transcript)) {
    if (event.type === 'system' && event.subtype === 'init') {
      run.isolation = {
        skills: asArray(event.skills).map(asString),
        mcpServers: asArray(event.mcp_servers).map((server) => asString(asRecord(server).name)),
        plugins: asArray(event.plugins)
          .map(asRecord)
          .filter((plugin) => plugin.path !== 'builtin')
          .map((plugin) => asString(plugin.name)),
      };
    } else if (event.type === 'assistant') {
      for (const block of asArray(asRecord(event.message).content).map(asRecord)) {
        if (block.type === 'text') lastText = asString(block.text);
        if (block.type !== 'tool_use') continue;
        const input = asRecord(block.input);
        if (block.name === 'Bash') {
          const requestedAt = Date.parse(asString(event.timestamp));
          const attempt = {
            command: asString(input.command),
            denied: false,
            ...(Number.isFinite(requestedAt) ? { requestedAt } : {}),
          };
          run.commands.push(attempt);
          byId.set(asString(block.id), attempt);
        } else if (block.name === 'Skill') run.skills.push(asString(input.skill));
        else if (block.name === 'Edit' || block.name === 'Write') {
          const edit = {
            ...(block.name === 'Write' ? { content: asString(input.content) } : {}),
            path: asString(input.file_path),
            after: run.commands.length,
          };
          run.edits.push(edit);
          edits.set(asString(block.id), edit);
        } else if (block.name === 'ExitWorktree') {
          const exit = {
            action: asString(input.action),
            discardChanges: input.discard_changes === true,
            failed: false,
            result: '',
            after: run.commands.length,
          };
          run.worktreeExits.push(exit);
          exits.set(asString(block.id), exit);
        }
      }
    } else if (event.type === 'user') {
      for (const block of asArray(asRecord(event.message).content).map(asRecord)) {
        const exit = exits.get(asString(block.tool_use_id));
        if (exit) {
          exit.failed = block.is_error === true;
          exit.result = resultText(block.content);
        }
        const edit = edits.get(asString(block.tool_use_id));
        if (edit && block.is_error === true) run.edits.splice(run.edits.indexOf(edit), 1);
        const attempt = byId.get(asString(block.tool_use_id));
        if (attempt) {
          const meta = asArray(event.tool_result_meta)
            .map(asRecord)
            .find((entry) => entry.id === block.tool_use_id);
          const decision = asRecord(meta?.permission_decision);
          if ((decision.decision === 'accept' || !block.is_error) && decision.source !== 'hook') unapproved = true;
        }
        if (attempt && block.is_error === true && /permission|denied|not allowed/i.test(JSON.stringify(block.content)))
          attempt.denied = true;
      }
    } else if (event.type === 'result') {
      const usage = asRecord(event.usage);
      const cacheRead = asNumber(usage.cache_read_input_tokens);
      run.turns = asNumber(event.num_turns);
      run.costUsd = typeof event.total_cost_usd === 'number' ? event.total_cost_usd : null;
      run.tokens = {
        input: asNumber(usage.input_tokens) + asNumber(usage.cache_creation_input_tokens) + cacheRead,
        output: asNumber(usage.output_tokens),
        cached: cacheRead,
      };
      run.finalMessage = typeof event.result === 'string' ? event.result : lastText;
      run.error =
        event.is_error === true || event.subtype !== 'success' ? `claude ended with ${asString(event.subtype)}` : null;
    }
  }
  if (unapproved) run.error ??= 'Bash ran without a PreToolUse hook decision';
  return run;
}

export const claudeDriver: AgentDriver = {
  name: 'claude',
  expectedSkills: (withSkill) => (withSkill ? ['stim', ...BUILT_IN_SKILLS] : BUILT_IN_SKILLS),
  prepare(paths: TrialPaths, skill: string | null, setup: TrialSetup): void {
    if (skill !== null) {
      writeSkill(join(setup.hookWorktree ? paths.repo : paths.workspace, '.claude', 'skills'), skill);
      appendFileSync(join(paths.repo, '.git', 'info', 'exclude'), '\n/.claude/skills/stim/SKILL.md\n');
    }
    const devices = [`    stim-demo (${setup.simulatorUdid ?? 'BF2A3C4D-B5A6-4789-9ABC-000000000001'}) (Booted)`];
    if (setup.tablet) devices.push('    stim-demo-tablet (BF2A3C4D-B5A6-4789-9ABC-000000000002) (Booted)');
    writeFileSync(
      join(paths.bin, 'xcrun'),
      `#!/bin/sh
case "$*" in
  "devicectl list devices") echo 'Example iPhone  00008140-000A1C2E3F4B5D6E  connected  iOS 26.5' ;;
  "simctl list"|"simctl list devices"|"simctl list devices "*) echo ${quoted(devices.join('\n'))} ;;
  "simctl list devicetypes") echo 'iPhone 17 Pro (com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro)' ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(paths.bin, 'adb'),
      `#!/bin/sh
case "$*" in
  devices|"devices -l") echo ${quoted('List of devices attached' + (setup.emulatorSerial ? `\n${setup.emulatorSerial}\tdevice` : ''))} ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(paths.bin, 'xcodebuild'),
      `#!/bin/sh
[ "$*" = -version ] || exit 1
echo 'Xcode 26.5'
`,
      { mode: 0o755 },
    );
    copyFileSync(new URL('../command-text.ts', import.meta.url), join(paths.bin, 'command-text.mts'));
    writeFileSync(join(paths.bin, 'bash-policy.mjs'), BASH_POLICY);
    writeFileSync(join(paths.bin, 'claude-settings.json'), JSON.stringify(trialSettings(paths, setup)));
  },
  secrets: () => [],
  command(paths: TrialPaths, prompt: string, options: DriverOptions, setup: TrialSetup): AgentCommand {
    const home = paths.roots.home;
    return {
      ...(setup.hookWorktree ? { cwd: paths.repo } : {}),
      command: options.bin ?? join(home, '.local', 'bin', 'claude'),
      args: [
        '-p',
        prompt,
        '--output-format',
        'stream-json',
        '--verbose',
        '--model',
        options.model ?? 'haiku',
        '--no-session-persistence',
        '--setting-sources',
        'project',
        '--strict-mcp-config',
        '--settings',
        join(paths.bin, 'claude-settings.json'),
        ...(setup.hookWorktree ? ['--worktree', HOOK_WORKTREE_NAME] : []),
        '--tools',
        setup.hookWorktree ? [TOOLS, ...HOOK_WORKTREE_TOOLS].join(',') : TOOLS,
        '--permission-mode',
        'dontAsk',
        '--allowedTools',
        ...ALLOWED,
        ...editRules(paths),
        ...(setup.hookWorktree ? HOOK_WORKTREE_TOOLS : []),
        '--max-budget-usd',
        '1',
      ],
      env: {
        HOME: home,
        USER: process.env.USER ?? '',
        LOGNAME: process.env.USER ?? '',
        SHELL: '/bin/bash',
        LANG: 'en_US.UTF-8',
        TERM: 'dumb',
        PATH: minimalPath(paths),
        STIM_HOME: paths.stimHome,
        CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
        CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
      },
    };
  },
  parse: parseClaude,
  finish(paths: TrialPaths): string | null {
    const trial = basename(paths.base);
    for (const root of [paths.roots.claudeProjects, paths.roots.claudeTmp]) {
      if (!existsSync(root)) continue;
      for (const entry of readdirSync(root))
        if (entry.includes(trial) && (entry.endsWith('-workspace') || entry.endsWith('-repo')))
          rmSync(join(root, entry), { recursive: true, force: true });
    }
    return null;
  },
};
