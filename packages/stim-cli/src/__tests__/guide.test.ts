import { REFUSED_DEVICE_COMMANDS } from '@stim-cli/agent-driver-agent-device';
import deviceCommand from '../commands/device.ts';
import iosCommand from '../commands/ios.ts';
import androidCommand from '../commands/android.ts';
import { runCli } from '../cli/define-op.ts';
import {
  AGENT_TOOLS,
  APP_PROCESS_STATES,
  PHYSICAL_DEVICE_CONNECTIONS,
  WEB_PAGE_STATES,
  BUILD_HISTORY_LIMIT,
  BUILD_RESULTS,
  SETTINGS,
  STATUS_ISSUE_CODES,
  WORKSPACE_PHASES,
  WORKSPACE_STAGE_KINDS,
  MACHINE_OWNER_KINDS,
  MEMORY_SOURCES,
  NATIVE_BUILD_STEPS,
  TUTORIAL_VERSION,
  CAPACITY_REFUSAL_LIMIT,
  CAPACITY_REFUSAL_MAX_AGE_MS,
  PLACEMENT_DECISIONS,
  PLACEMENT_WORDS,
  REMOVED_SETTINGS,
  MAX_REVERSE_PORTS,
} from '@stim-cli/core/state';
import assert from 'node:assert';
import { readdirSync, readFileSync } from 'fs';
import { fileURLToPath } from 'node:url';
import { WATCHMAN_NESTED_WORKTREES } from '../diagnostics/doctor-watchman.ts';
import { SERVER_FINDING_CODES } from '../diagnostics/server-setup.ts';
import { CLAIM_REFUSED } from '../ownership-claim.ts';
import { AUTOMATION_TOOLS } from '../devices/automation-tools.ts';
import { STIM_DESKTOP_INSTALLED, workspaceLinkLine } from '../devices/stim-desktop.ts';
import TOPICS from '../guide/index.ts';
import { TUTORIAL_STEPS } from '../guide/tutorial-data.ts';
import { detectTutorial } from '../workspace/project.ts';
import { settingsGuide } from '../workspace/settings.ts';
import webCommand from '../commands/web.ts';
import macosCommand from '../commands/macos.ts';
import { buildReport } from '../engine/build-progress.ts';
import { PLACEMENT_LIMIT, PLACEMENT_MAX_AGE_MS } from '../engine/stats.ts';
import {
  guideOp,
  topicNames,
  renderTopic,
  renderIndex,
  renderSection,
  renderSectionIndex,
  sectionLookup,
  sectionNames,
} from '../commands/guide.ts';

function allBodies(): string[] {
  const bodies: string[] = [];
  for (const name of topicNames()) {
    const topic = renderTopic(name);
    assert(topic);
    bodies.push(topic);
    for (const section of sectionNames(name)) {
      const body = renderSection(name, section);
      assert(body);
      bodies.push(body);
    }
  }
  return bodies;
}

function renderSettings(): string {
  return [
    renderTopic('settings'),
    ...sectionNames('settings').map((section) => renderSection('settings', section)),
  ].join('\n\n');
}

test('every advertised topic renders non-empty content', () => {
  for (const name of topicNames()) {
    const body = renderTopic(name);
    const topic = TOPICS[name];
    assert(topic);
    const content = topic.body?.() ?? topic.preamble?.();
    assert(content?.trim());
    expect(body).toContain(content);
  }
});

test('every section of every sectioned topic renders its own content', () => {
  const sectioned = topicNames().filter((name) => sectionNames(name).length > 0);
  expect(sectioned.length).toBeGreaterThan(0);
  for (const name of sectioned) {
    for (const section of sectionNames(name)) {
      const body = renderSection(name, section);
      const content = TOPICS[name]?.sections?.[section]?.body();
      assert(content?.trim());
      expect(body).toContain(content);
    }
  }
});

test('an alias resolves to the same body as the section it spells', () => {
  for (const name of topicNames()) {
    const lookup = sectionLookup(name);
    for (const section of sectionNames(name)) {
      for (const alias of lookup[section]?.aliases ?? []) {
        expect(renderSection(name, alias)).toBe(renderSection(name, section));
      }
    }
  }
});

test('section and alias names are unique within a topic', () => {
  for (const name of topicNames()) {
    const spellings: string[] = [];
    for (const section of sectionNames(name)) {
      spellings.push(section);
      for (const alias of sectionLookup(name)[section]?.aliases ?? []) spellings.push(alias);
    }
    expect(new Set(spellings).size).toBe(spellings.length);
    expect(Object.keys(sectionLookup(name)).toSorted()).toEqual(spellings.toSorted());
  }
});

test('a section name that no topic declares renders nothing', () => {
  expect(renderSection('errors', 'stim_no_metro')).toBe(null);
  expect(renderSection('errors', 'nope')).toBe(null);
  expect(renderSection('logs', 'phone')).toBe(null);
});

function sourceTexts(root: URL, extension = '.ts'): string[] {
  return readdirSync(root, { recursive: true, encoding: 'utf-8' })
    .filter((file) => file.endsWith(extension) && !/__tests__|\.test\.|node_modules/.test(file))
    .map((file) => readFileSync(new URL(file, root), 'utf-8'));
}

test('every stim guide errors reference in a remedy, a guide or the router names a section that renders', () => {
  const texts = [
    ...['..', '../../../ci/src', '../../../server/src'].flatMap((dir) =>
      sourceTexts(new URL(`${dir}/`, import.meta.url)),
    ),
    ...readdirSync(new URL('../../../../website/docs/', import.meta.url), { recursive: true, encoding: 'utf-8' })
      .filter((file) => file.endsWith('.md') && !/^(changelog\.md|troubleshooting\.md|_generated\/)/.test(file))
      .map((file) => readFileSync(new URL(`../../../../website/docs/${file}`, import.meta.url), 'utf-8')),
    readFileSync(new URL('../../README.md', import.meta.url), 'utf-8'),
    ...allBodies(),
  ];
  const named = new Set(
    texts.flatMap((text) => [...text.matchAll(/guide\s+errors\s+([A-Za-z][\w-]*)/g)].map((m) => m[1])),
  );
  expect(named.size).toBeGreaterThan(0);
  expect([...named].filter((name) => !renderSection('errors', name ?? ''))).toEqual([]);
});

test('an errors code without a section prints one line that sends the reader to the printed remedy', async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg) => logs.push(String(msg));
  try {
    expect(
      await runCli(
        guideOp(async () => null),
        ['errors', 'STIM_NO_METRO'],
        { version: '9.9.9' },
      ),
    ).toBe(0);
  } finally {
    console.log = originalLog;
  }
  expect(logs).toHaveLength(1);
  expect(logs[0]).toMatch(/^STIM_NO_METRO .*remedy/);
  expect(logs[0]).not.toContain('Did you mean');
});

test('a mistyped errors code names the sections it is close to', async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg) => logs.push(String(msg));
  try {
    await runCli(
      guideOp(async () => null),
      ['errors', 'STIM_CLAIM_REFUSE'],
      { version: '9.9.9' },
    );
  } finally {
    console.log = originalLog;
  }
  expect(logs[0]).toMatch(/^STIM_CLAIM_REFUSE has no guide section\./);
  expect(logs[0]).toContain('Did you mean STIM_CLAIM_REFUSED?');
});

test('a sectioned topic prints its preamble and an index of every section', () => {
  for (const name of topicNames().filter((topic) => sectionNames(topic).length > 0)) {
    const body = renderSectionIndex(name);
    assert(body);
    expect(body).toContain('SECTIONS');
    for (const section of sectionNames(name)) {
      expect(body).toContain(section);
      for (const alias of sectionLookup(name)[section]?.aliases ?? []) expect(body).toContain(alias);
    }
    expect(body).toMatch(new RegExp(`Read one with: {2}stim guide ${name} `));
  }
});

test('the errors index keeps the configured group separators and preambles', () => {
  const index = renderTopic('errors');
  const groups = Object.values(TOPICS.errors?.sections ?? {}).filter((section) => section.separator);
  expect(groups.length).toBeGreaterThan(0);
  for (const group of groups) {
    assert(group.separator);
    expect(index).toContain(group.separator);
  }
  for (const group of groups.filter((section) => section.context)) {
    assert(group.context);
    expect(index).toContain(group.context);
  }
});

test('a section renders its group preamble before its body', () => {
  const sections = Object.entries(TOPICS.errors?.sections ?? {}).filter(([, section]) => section.context);
  expect(sections.length).toBeGreaterThan(0);
  for (const [name, section] of sections) {
    const rendered = renderSection('errors', name);
    assert(rendered);
    assert(section.context);
    expect(rendered).toContain(`${section.context}\n\n${section.body()}`);
  }
});

test('an unknown topic renders nothing rather than throwing', () => {
  expect(renderTopic('nope')).toBe(null);
  expect(renderSection('nope', 'anything')).toBe(null);
  expect(renderSectionIndex('nope')).toBe(null);
});

test('an inherited property name is an unknown topic, not a prototype member', () => {
  for (const name of ['constructor', 'toString', '__proto__']) {
    expect(renderTopic(name)).toBe(null);
    expect(renderSection(name, 'anything')).toBe(null);
    expect(renderSectionIndex(name)).toBe(null);
  }
});

test('a whole topic offers no section index and no section body', () => {
  const whole = topicNames().filter((name) => sectionNames(name).length === 0);
  expect(whole.length).toBeGreaterThan(0);
  for (const name of whole) {
    expect(renderSectionIndex(name)).toBe(null);
    expect(renderSection(name, 'phone')).toBe(null);
    expect(Object.keys(sectionLookup(name))).toHaveLength(0);
  }
});

test('the index lists every topic and the running version', () => {
  const idx = renderIndex('9.9.9');
  expect(idx).toMatch(/stim 9\.9\.9/);
  for (const name of topicNames()) expect(idx).toMatch(new RegExp(name));
});

test('a worktree from the Claude Code hook is left with ExitWorktree remove; others with stim worktree remove', () => {
  const hook = { claudeHookWorktree: true };
  const exit = /ExitWorktree, action "remove" and\s+discard_changes: true/;
  const pages = (context?: typeof hook) => [
    renderTopic('agent', context) ?? '',
    renderSection('agent', 'ownership', context) ?? '',
    renderSection('agent', 'react-native', context) ?? '',
  ];
  for (const page of pages(hook)) {
    expect(page).toContain('ExitWorktree');
    expect(page).not.toMatch(/^\s*stim worktree remove$/m);
  }
  expect(renderTopic('agent', hook)).toMatch(exit);
  expect(renderSection('agent', 'react-native', hook)).toMatch(exit);
  expect(renderTopic('agent', hook)).toMatch(/Do not run\s+stim worktree remove\s+first/);
  expect(renderSection('agent', 'ownership', hook)).toMatch(/never run\s+stim worktree remove\s+first/);
  for (const page of [renderTopic('agent'), renderTopic('agent', hook)])
    expect(page).toMatch(/Never pass --delete-branch\s+to\s+gh pr merge/);
  for (const page of [
    renderTopic('agent', hook),
    renderSection('agent', 'react-native', hook),
    renderSection('agent', 'phone', hook),
  ])
    expect(page).not.toMatch(/run stim worktree warm|^\s*stim worktree warm|Wait for warm/m);
  for (const page of [renderTopic('agent', hook), renderSection('agent', 'react-native', hook)])
    expect(page).toMatch(/so it is already warm/);
  expect(renderTopic('agent')).toMatch(/run stim worktree warm once/);
  expect(renderSection('agent', 'react-native')).toMatch(/^\s*stim worktree warm/m);
  expect(renderSection('agent', 'phone')).toMatch(/^\s*stim worktree warm/m);
  for (const page of pages()) {
    expect(page).not.toContain('ExitWorktree');
    expect(page).toMatch(/stim\s+worktree\s+remove/);
  }
});

test('the rendered worktree guides carry the warm safety instructions', () => {
  for (const guide of [renderTopic('agent'), renderSection('lifecycle', 'worktrees')]) {
    expect(guide).toContain('Wait for warm to exit successfully (exit code 0)');
    expect(guide).toMatch(/Concurrent\s+writes to the destination are unsafe/);
  }
  expect(renderSection('lifecycle', 'worktrees')).toMatch(/--refresh.*WRITES TO THE SOURCE CHECKOUT/s);
});

test('AVD claim recovery requires checking native processes and keeping incomplete ownership', () => {
  const body = renderSection('errors', 'STIM_CLAIM_REFUSED');
  expect(body).toContain('~/.stim/avd-locks');
  expect(body).toMatch(/confirm that neither Stim nor its\s+avdmanager or adb child is still using the AVD/);
  expect(body).toContain('Keep the AVD and its incomplete workspace record');
});

test('short lock recovery leaves a dead owner to the claim and names no directory to remove', () => {
  const body = renderSection('errors', 'STIM_LOCK_TIMEOUT');
  expect(body).toMatch(/never expire based on age/);
  expect(body).toMatch(/proven-dead owner\s+is recovered automatically/);
  expect(body).toContain('STIM_CLAIM_UNAVAILABLE');
  expect(body).toContain('<path>.claims');
  expect(body).not.toContain('rm -rf');
  expect(body).not.toMatch(/marker/);
});

test('the facts topic documents every reload strategy the command can report', () => {
  const body = renderSection('facts', 'payloads');
  assert(body);
  const src = readFileSync(new URL('../commands/reload.ts', import.meta.url), 'utf-8');
  const union = src.slice(src.indexOf('strategy:'), src.indexOf(';', src.indexOf('strategy:')));
  const values = [...union.matchAll(/'([a-z-]+)'/g)].map((m) => m[1] as string);
  expect(values.length).toBeGreaterThan(0);
  for (const value of values) expect(body).toContain(`"${value}"`);
});

test('the facts topic documents every physical device connection state', () => {
  const body = renderTopic('facts');
  expect(body).toContain('physicalDevices');
  for (const state of PHYSICAL_DEVICE_CONNECTIONS)
    expect(body).toMatch(new RegExp(`^ +(connection +)?"${state}" `, 'm'));
});

test('the facts topic documents every gc verdict reason code and inventory owner', () => {
  const body = renderSection('facts', 'gc');
  assert(body);
  for (const [file, type] of [
    ['../commands/gc/worktrees.ts', 'WorktreeSkipCode'],
    ['../commands/gc/workspaces.ts', 'WorkspaceKeptCode'],
    ['../commands/gc/logs.ts', 'WorkspaceLogsKeptCode'],
    ['../commands/gc/recordings.ts', 'RecordingKeptCode'],
    ['../commands/gc/inventory.ts', 'InventoryOwner'],
  ] as const) {
    const src = readFileSync(new URL(file, import.meta.url), 'utf-8');
    const start = src.indexOf(`type ${type} =`);
    const union = src.slice(start, src.indexOf(';', start));
    const codes = [...union.matchAll(/['"]([a-zA-Z-]+)['"]/g)].map((m) => m[1] as string);
    expect(codes.length).toBeGreaterThan(0);
    for (const code of codes) expect(body).toMatch(new RegExp(`(^|[\\s|])${code}(?=[\\s|]|$)`, 'm'));
  }
});

test('pool recovery guidance routes claim refusals to the error remedy and back', () => {
  expect(renderSection('lifecycle', 'pool')).toContain(`stim guide errors ${CLAIM_REFUSED}`);
  expect(renderSection('errors', CLAIM_REFUSED)).toContain('stim guide lifecycle pool');
});

test('native Gradle build-worker references route to the rendered native-android section', () => {
  expect(renderSection('lifecycle', 'native-android')).toContain('android.offloadInputs');
  expect(renderSection('settings', 'android-build')).toContain('stim guide lifecycle native-android');
  expect(renderSection('lifecycle', 'hosted-android')).toContain('stim guide lifecycle native-android');
});

test('the settings topic names the reason stim settings prints for a Stim Desktop default', () => {
  expect(renderSection('settings', 'viewers')).toContain(`(default: ${STIM_DESKTOP_INSTALLED})`);
});

test('the settings topic documents every stim setup finding code doctor reports', () => {
  const body = renderSection('settings', 'server-checks');
  for (const code of SERVER_FINDING_CODES) expect(body).toContain(code);
});

test('the settings topic and its sections document every registered setting and its environment override', () => {
  const body = renderSettings();
  const names = SETTINGS.flatMap((setting) => (setting.env ? [setting.key, setting.env] : [setting.key]));
  expect(names.filter((name) => !body.includes(name))).toEqual([]);
});

test('the settings section a remedy names for each setting documents that setting', () => {
  const missing = SETTINGS.filter((setting) => {
    const section = settingsGuide(setting.key).split(' ')[3];
    return !section || !renderSection('settings', section)?.includes(setting.key);
  });
  expect(missing.map((setting) => setting.key)).toEqual([]);
  expect(settingsGuide('remote.build')).toBe('stim guide settings builds');
});

test('the share topic documents every share setting and the default proxy port', () => {
  const body = renderTopic('share');
  assert(body);
  const keys = SETTINGS.filter((setting) => setting.key.startsWith('share.'));
  expect(keys.map((setting) => setting.key).filter((key) => !body.includes(key))).toEqual([]);
  expect(body).toContain(`127.0.0.1:${keys.find((setting) => setting.key === 'share.port')?.default}`);
});

test('the placement words are documented for every workload, and a removed setting only in the settings topic', () => {
  for (const body of [renderSettings(), renderTopic('macos'), renderSection('lifecycle', 'hosted-ios')]) {
    assert(body);
    expect(PLACEMENT_WORDS.filter((word) => !body.includes(word))).toEqual([]);
  }
  for (const body of [renderTopic('macos'), renderSection('lifecycle', 'hosted-ios')]) {
    for (const key of [...REMOVED_SETTINGS].filter(([, entry]) => !entry.kept).map(([name]) => name))
      expect(body).not.toContain(key);
  }
  expect(renderSection('settings', 'remote')).toContain(
    `stim settings set remote.machines '["fast-mini","slow-mini"]'`,
  );
  const settings = renderSection('settings', 'removed');
  assert(settings);
  for (const [key, replaced] of [...REMOVED_SETTINGS].filter(([, entry]) => !entry.kept)) {
    for (const name of [`\`${key}\``, replaced.env ?? key, `stim settings unset ${key}`])
      expect(settings).toContain(name);
  }
});

test('only the settings topic names a removed setting, and every section of every other topic leaves them out', () => {
  const removed = [...REMOVED_SETTINGS].filter(([, entry]) => !entry.kept).map(([key]) => key);
  for (const [name, topic] of Object.entries(TOPICS)) {
    if (name === 'settings') continue;
    const bodies = [
      renderTopic(name),
      ...Object.keys(topic.sections ?? {}).map((section) => renderSection(name, section)),
    ];
    for (const body of bodies) {
      assert(body);
      expect(removed.filter((key) => new RegExp(`\\b${key.replaceAll('.', '\\.')}\\b`).test(body))).toEqual([]);
    }
  }
});

test('the static skill is only the agent guide router', () => {
  const dir = fileURLToPath(new URL('../../skill/', import.meta.url));
  expect(readdirSync(dir).toSorted()).toEqual(['SKILL.md']);
  const skill = readFileSync(new URL('../../skill/SKILL.md', import.meta.url), 'utf-8');
  expect(skill.match(/(?<!npx )stim guide agent/g)).toHaveLength(1);
  expect(skill.match(/npx stim guide agent/g)).toHaveLength(1);

  for (const mutableDetail of [
    'stim doctor',
    'worktree create',
    'STIM_NO_METRO',
    'gc --delete',
    '--force',
    'registry.npmjs.org',
    '22.12.0',
    'sandbox',
  ]) {
    expect(skill).not.toContain(mutableDetail);
  }
});

test('every guide topic explains the npx fallback for short stim commands', () => {
  for (const body of allBodies()) {
    expect(body).toMatch(/not installed globally[^.]*npx stim`/i);
  }
  expect(renderIndex('9.9.9')).toContain('stim guide <topic>');
  expect(renderIndex('9.9.9')).toMatch(/not installed globally[^.]*npx stim`/i);
});

test('the agent asks before gc deletes', () => {
  const agent = renderSection('agent', 'ownership');
  assert(agent);
  const askBefore = agent.match(/Ask the user before these actions:([\s\S]*?)\n\n[A-Z]/)?.[1];
  assert(askBefore);
  const actions = [...askBefore.matchAll(/^- ([^,]+),/gm)].map((m) => m[1]);
  expect(actions).toContain('gc');
});

test('the agent guide routes each situation to a topic or section that renders', () => {
  const agent = renderTopic('agent');
  assert(agent);
  const rows = agent
    .split('\n')
    .filter((line) => line.startsWith('| '))
    .slice(2);
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) {
    const route = /^stim guide ([a-z]+)(?: ([\w<>-]+))?$/.exec(row.split('|')[2]?.trim() ?? '');
    assert(route, row);
    const [, topic, section] = route;
    assert(topic);
    expect(section ? renderSection(topic, section) : renderTopic(topic)).toBeTruthy();
  }
  expect(agent).toContain('stim guide errors <CODE>');
  expect(agent).toContain('stim guide agent react-native');
  expect(agent).toContain('stim guide lifecycle exact-ios');
  expect(agent).toContain('stim guide lifecycle nitro-ui');
  expect(agent).toContain('stim guide lifecycle godot');
  const macosRoute = rows.find((row) => row.split('|')[2]?.trim() === 'stim guide macos');
  expect(macosRoute?.split('|')[1]).toMatch(/macOS/i);
  expect(macosRoute?.split('|')[1]).toMatch(/plugin/i);
  expect(agent).toContain('stim guide lifecycle hosted-ios');
  expect(agent).toContain('stim guide lifecycle hosted-android');
  expect(agent).not.toContain('stim start');
  expect(renderSection('agent', 'react-native')).toContain('stim start');
});

test('tutorial prompts route to rendered sections', () => {
  for (const step of TUTORIAL_STEPS) {
    if (!step.section) continue;
    expect(renderSection('tutorial', step.section)).toBeTruthy();
  }
});

const flat = (topicSection: string) => renderSection('tutorial', topicSection)?.replace(/\s+/g, ' ') ?? '';

test('the run section names the marker version the status payload reports and only clones', () => {
  const run = flat('run');
  expect(run).toContain(`expo.extra.stimTutorial equal to ${TUTORIAL_VERSION}`);
  expect(run).toMatch(/Do not run the app/);
  expect(run).toMatch(/do not act on them/);
  expect(run).toMatch(/stim doctor --platform ios there: it registers the clone/);
  expect(detectTutorial({ expo: { extra: { stimTutorial: TUTORIAL_VERSION } } })).toEqual({
    version: TUTORIAL_VERSION,
  });
});

test('tutorial setup protects existing folders and the user repository', () => {
  const run = flat('run');
  expect(run).toMatch(/stop and ask the user for another folder; never overwrite or delete it/i);
  expect(run).toMatch(/inside another repository: stop and ask the user for another folder/i);
  expect(run).toMatch(/Never git add in the user's repo/i);
});

test('the cloning tutorial step checks the repository before cloning', () => {
  const run = renderSection('tutorial', 'run')!;
  expect(run.indexOf('--is-inside-work-tree')).toBeLessThan(run.indexOf('git clone'));
});

test('tutorial finish names the two tracked worktrees as the only --force targets', () => {
  const finish = flat('finish');
  expect(finish).toContain('stim worktree remove "{tour}" stim worktree remove "{second}"');
  expect(finish).toMatch(
    /consent stim guide agent asks for before worktree remove --force, for exactly those two paths/i,
  );
  expect(finish).toMatch(/Never use --force on the clone or on any other worktree/i);
  expect(finish).toMatch(/Use a plain remove first/i);
  expect(finish).not.toMatch(/stim worktree remove "[^"]*" --force/);
  const ask = TUTORIAL_STEPS.find((step) => step.id === 'finish')!.ask!;
  expect(ask).toContain('{worktrees}');
});

test('tutorial delete tears down the worktrees and the clone through Stim before deleting only the clone', () => {
  const remove = flat('delete');
  expect(remove).toMatch(
    /expo\.extra\.stimTutorial\. If it does not, \{base\} is not the tutorial clone: report it and stop/,
  );
  expect(remove.indexOf('stim worktree remove "<path>"')).toBeLessThan(remove.indexOf('stim worktree remove "{base}"'));
  expect(remove.indexOf('stim worktree remove "{base}"')).toBeLessThan(remove.indexOf('rm -rf "{base}"'));
  expect(remove).toMatch(/Never use --force in this step, and never delete any path other than \{base\}/);
  expect(remove).not.toMatch(/remove it with --force/);
  expect(flat('finish')).not.toContain('rm -rf');
});

test('tutorial restart removes nothing, so it cannot contradict the finish force rule', () => {
  expect(flat('restart')).toMatch(/remove nothing/i);
});

test('the agent guide shares the Stim Desktop link the commands print, once', () => {
  const agent = renderTopic('agent');
  const printed = workspaceLinkLine({ desktop: '<link>' });
  expect(agent).toContain(`"${printed}"`);
});

test('the agent guide tells agents to report Stim problems under the issue template headings', () => {
  const template = readFileSync(new URL('../../../../.github/ISSUE_TEMPLATE/report.md', import.meta.url), 'utf-8');
  const headings = [...template.matchAll(/^## (.+)$/gm)].map((match) => match[1]);
  expect(headings.length).toBeGreaterThan(0);
  const agent = renderSection('agent', 'report')?.replaceAll(/\s+/g, ' ');
  assert(agent);
  for (const heading of headings) expect(agent).toContain(`${heading} (`);
});

test('the agent guide protects other workspaces device lease files', () => {
  const agent = renderSection('agent', 'ownership');
  expect(agent).toMatch(/Never delete another\s+workspace's lease file/);
  expect(agent).toMatch(/gc removes expired\s+ones/);
});

test('the agent guide limits memory-pressure recovery to owned workspaces', () => {
  expect(renderTopic('agent')).toMatch(
    /stop only devices\s+in workspaces you own[.;] ask before closing\s+other apps or other workspaces' devices/i,
  );
});

test('the agent and cleanup guides shut down owned simulators without an occupancy check', () => {
  const agent = renderSection('agent', 'ownership');
  const cleanup = renderSection('cleanup', 'gc');
  assert(agent);
  assert(cleanup);

  expect(agent).toMatch(/explicit stop shuts down a Stim-owned simulator even when\s+another process uses it/i);
  expect(agent).toMatch(/never shuts down an unowned simulator/i);
  expect(cleanup).toMatch(/do not check simulator occupancy/i);
  expect(cleanup).toMatch(/never shuts down an unowned simulator/i);
  expect(agent).not.toContain('agent-device close --shutdown');
  expect(renderTopic('cleanup')).toMatch(/exact iOS UDID or live Android\nserial/);
  expect(renderTopic('cleanup')).toContain('Physical devices are outside');
  expect(renderTopic('cleanup')).toMatch(
    /claimed from the workspace's git root\s+itself[^.]*only after it has shut that\s+device down/,
  );
});

test('EAS guidance requires profile clarification when needed and authorization for paid builds', () => {
  const agent = renderTopic('agent');
  expect(agent).toContain('stim guide lifecycle eas');
  const eas = renderSection('lifecycle', 'eas');
  expect(eas).toContain('--eas-profile');
  expect(eas).toMatch(/no\s+compatible profile or the choice is ambiguous, ask the user/);
  expect(eas).toContain('fingerprint:generate uploads fingerprint metadata');
  expect(eas).toMatch(/session authorizes the potentially billable/);
  expect(eas).toContain('STIM_EAS_BUILD_MISSING');
  expect(eas).toContain('STIM_EAS_UNAVAILABLE');
  expect(eas).toContain('npx eas-cli device:create');
  expect(eas).toMatch(/Registration, signing changes and cloud builds need session authorization/);
});

test('ports guidance documents reverse and its cap', () => {
  const guide = renderTopic('ports');
  expect(guide).toContain('stim ports reverse --remove');
  expect(guide).toContain(`at most ${MAX_REVERSE_PORTS}`);
  expect(guide).toContain('android-reverse-missing');
  expect(guide).toContain('hosted-reverse-ports');
});

test('guide prints the status block before the index and the agent topic, and never before a section', async () => {
  const status = async () => 'STATUS\n  Doctor is due for ios (never run).';
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg) => logs.push(String(msg));
  try {
    for (const args of [[], ['agent'], ['errors', 'teardown']]) {
      await runCli(guideOp(status), args, { version: '9.9.9' });
    }
  } finally {
    console.log = originalLog;
  }
  expect(logs[0]).toMatch(/^STATUS\n  Doctor is due for ios \(never run\)\.\n\n/);
  expect(logs[0]).toContain('stim 9.9.9 -- reference');
  expect(logs[1]).toMatch(/^STATUS\n/);
  expect(logs[1]).toContain('AGENT WORKFLOW');
  expect(logs[2]).not.toContain('STATUS');
});

test('the facts topic documents every status issue code', () => {
  const body = renderSection('facts', 'status');
  assert(body);
  for (const code of STATUS_ISSUE_CODES) expect(body).toMatch(new RegExp(`^ +(code +)?${code} `, 'm'));
});

test('the facts topic documents every workspace phase', () => {
  const body = renderSection('facts', 'status');
  assert(body);
  for (const phase of WORKSPACE_PHASES) expect(body).toMatch(new RegExp(`^ +(phase +)?"${phase}" `, 'm'));
});

test('the facts topic documents every workspace stage kind', () => {
  const body = renderSection('facts', 'status');
  assert(body);
  for (const kind of WORKSPACE_STAGE_KINDS) expect(body).toMatch(new RegExp(`^ +(kind +)?"${kind}" `, 'm'));
});

test('the facts topic documents every machine owner kind', () => {
  const body = renderSection('facts', 'status');
  assert(body);
  for (const kind of MACHINE_OWNER_KINDS) expect(body).toMatch(new RegExp(`^ +(kind +)?${kind} `, 'm'));
});

test('the facts topic documents every agent tool status can attribute', () => {
  const body = renderSection('facts', 'status');
  assert(body);
  expect(body).toMatch(new RegExp(`^ +tool +${AGENT_TOOLS.join(' \\| ')}$`, 'm'));
});

test('the cleanup guide names the nested-worktree watchman finding and that doctor never drops a root', () => {
  const body = renderSection('cleanup', 'memory');
  assert(body);
  expect(body).toContain(WATCHMAN_NESTED_WORKTREES);
  expect(body).toMatch(/Doctor never runs watch-del or shutdown-server/);
});

test('the facts topic documents every memory source', () => {
  const body = renderSection('facts', 'status');
  assert(body);
  for (const source of MEMORY_SOURCES) expect(body).toMatch(new RegExp(`^ +${source} `, 'm'));
});

test('the facts topic documents every app process state', () => {
  const body = renderSection('facts', 'status');
  assert(body);
  for (const state of APP_PROCESS_STATES) expect(body).toMatch(new RegExp(`^ +(state +)?"${state}" `, 'm'));
});

test('the facts topic names every detected automation tool', () => {
  const body = renderSection('facts', 'status');
  assert(body);
  for (const { tool } of AUTOMATION_TOOLS) expect(body).toMatch(new RegExp(`(^|[\\s(,])${tool}[\\s,;)]`));
});

test('the facts topic documents every web page state', () => {
  const body = renderSection('facts', 'status');
  assert(body);
  for (const state of WEB_PAGE_STATES) expect(body).toMatch(new RegExp(`^ +"${state}" `, 'm'));
});

test('the facts topic documents every build result and the history length status can report', () => {
  const body = renderSection('facts', 'status');
  assert(body);
  for (const result of BUILD_RESULTS) expect(body).toContain(`"${result}"`);
  expect(body).toContain(`last ${BUILD_HISTORY_LIMIT} runs`);
});

test('the stats facts document every placement decision and the placement retention', () => {
  const body = renderSection('facts', 'stats');
  assert(body);
  for (const decision of PLACEMENT_DECISIONS) expect(body).toContain(`"${decision}"`);
  expect(body).toContain(`the last ${PLACEMENT_LIMIT} from the last ${PLACEMENT_MAX_AGE_MS / 86_400_000} days`);
  expect(body).toContain('capacityRefusals?:');
  expect(body).toContain('capacityWaits?:');
  expect(body).not.toContain('reclaimed?');
  expect(body).toContain('deviceSlotWaitMs?');
  expect(body).toContain(
    `the last ${CAPACITY_REFUSAL_LIMIT} from the last ${CAPACITY_REFUSAL_MAX_AGE_MS / 86_400_000} days`,
  );
});

test('the facts topic documents every native build step a running build can report', () => {
  const body = renderSection('facts', 'status');
  assert(body);
  for (const step of NATIVE_BUILD_STEPS) expect(body).toMatch(new RegExp(`[\\s,]${step}[\\s,;]`));
});

test('the facts topic documents every build phase and state status can report', () => {
  const body = renderSection('facts', 'status');
  assert(body);
  const src = readFileSync(new URL('../../../core/state/status.ts', import.meta.url), 'utf-8');
  const phases = src.slice(src.indexOf('BUILD_PHASES = ['), src.indexOf('] as const'));
  const states = src.slice(src.indexOf('ActiveBuildState ='), src.indexOf(';', src.indexOf('ActiveBuildState =')));
  const values = [...`${phases}${states}`.matchAll(/'([a-z-]+)'/g)].map((m) => m[1] as string);
  expect(values.length).toBeGreaterThan(8);
  for (const value of values) expect(body).toMatch(new RegExp(`(^|[\\s|"])${value}(?=[\\s|".,]|$)`, 'm'));
});

test('the facts topic lists every field of a running build', () => {
  const body = renderSection('facts', 'status');
  assert(body);
  const at = '2026-09-30T10:00:00.000Z';
  const report = buildReport(
    {
      platform: 'ios',
      slot: 'default',
      startedAt: at,
      phase: 'compile',
      phaseStartedAt: at,
      phases: [
        { phase: 'cache-lookup', startedAt: at },
        { phase: 'compile', startedAt: at },
      ],
      outcome: 'cold',
      claim: { root: '/r', path: '', claimId: 'c', pid: 1 },
    },
    { state: 'running', history: undefined },
  );
  const listed = /^ {2}build {3}\{([^}]+)\}/m.exec(body)?.[1];
  assert(listed);
  const fields = listed.split(/[\s,]+/).map((field) => field.replace(/\?$/, ''));
  expect(Object.keys(report).filter((key) => !fields.includes(key))).toEqual([]);
});

test('the web topic names every web setting and every stim web flag, and the agent guide routes to it', () => {
  const body = renderTopic('web');
  assert(body);
  const flags = Object.values(webCommand.options).map((option) => option.flags.split(' ')[0]);
  assert(flags.length);
  const keys = SETTINGS.filter((setting) => setting.key.startsWith('web.')).map((setting) => setting.key);
  expect([...keys, ...flags].filter((name) => !body.includes(name!))).toEqual([]);
  expect(renderTopic('agent')).toContain('stim guide web');
});

test('access ticket guidance routes agents to settings and reserves setup for a person', () => {
  const source = readFileSync(new URL('../offload/access-ticket.ts', import.meta.url), 'utf8');
  const env = /(?:process\.env|ambientEnv\(\))\.(STIM_[A-Z_]+)/.exec(source)?.[1];
  assert(env);
  for (const topic of ['agent', 'settings']) {
    const body = renderTopic(topic);
    expect(body).toContain(env);
    expect(body).toMatch(/Agents never set/i);
    expect(body).toContain('stim setup');
    expect(body).toMatch(/never\s+approve (?:access )?requests/);
  }
  expect(renderTopic('agent')).toContain('stim guide settings');
});

test('the macos guide covers the declared command flags and project settings', () => {
  const body = renderTopic('macos');
  assert(body);
  const flags = Object.values(macosCommand.options).map((option) => option.flags.split(' ')[0]);
  assert(flags.length);
  const keys = SETTINGS.filter((setting) => setting.key.startsWith('macos.')).map((setting) => setting.key);
  expect([...keys, ...flags].filter((name) => !body.includes(name!))).toEqual([]);
  const agentActions = body.slice(body.indexOf('AGENT ACTIONS'), body.indexOf('ON ANOTHER MAC\n'));
  const localCommands = agentActions.split('\n').filter((line) => line.startsWith('  stim agent-device '));
  expect(localCommands).toEqual(expect.arrayContaining([expect.stringContaining('stim agent-device open')]));
  expect(agentActions).toContain('AGENT_DEVICE_MACOS_APP_BACKEND=native');
  expect(agentActions).toContain('AGENT_DEVICE_STATE_DIR');
  expect(agentActions).not.toContain('lsappinfo find');
  expect(body).toContain('device-host.agent.exec');
  expect(body).toContain('hosting.agentDriver');
});

test.each([iosCommand, androidCommand, macosCommand])(
  'build command $name parses placement and rejects empty names',
  async (op) => {
    let parsed: Record<string, unknown> = {};
    await runCli({ ...op, run: ({ options }) => void (parsed = options) }, ['--remote-build', 'mini'], {
      version: '0.0.0',
    });
    expect(parsed.remoteBuild).toBe('mini');
    await expect(runCli(op, ['--remote-build', ''], { version: '0.0.0' })).rejects.toMatchObject({
      code: 'STIM_BAD_ARG',
    });
    expect(renderSection('lifecycle', 'options')).toContain('--remote-build');
  },
);

test('the hosted device sections name every public command the agent-device driver refuses', () => {
  const clientSide = REFUSED_DEVICE_COMMANDS.auth;
  const named = Object.keys(REFUSED_DEVICE_COMMANDS).filter(
    (name) => REFUSED_DEVICE_COMMANDS[name] !== clientSide && !name.includes('_') && name !== 'runtime',
  );
  for (const section of ['hosted-ios', 'hosted-android']) {
    const words = new Set(renderSection('lifecycle', section)?.split(/[^a-z-]+/));
    expect(named.filter((name) => !words.has(name))).toEqual([]);
  }
});

test('native Xcode and Gradle apps route to their lifecycle sections', () => {
  expect(sectionNames('lifecycle')).toEqual(expect.arrayContaining(['native-ios', 'native-android']));
  for (const guide of [renderTopic('agent'), renderTopic('lifecycle')]) {
    expect(guide).toContain('lifecycle native-ios');
    expect(guide).toContain('lifecycle native-android');
  }
});

test('the cleanup guide tells the agent to ask the user before adopting a discovered folder', () => {
  expect(renderSection('cleanup', 'gc')).toMatch(/Adopting applies the full rules[^]*ask the user/);
});

test('the device tools guide lists the viewer commands and their selectors', () => {
  const tools = renderSection('lifecycle', 'tools');
  expect(tools).toMatch(/APKSim[^]*PNG/);
  for (const command of deviceCommand.commands.filter((item) => 'platform' in item.options)) {
    expect(tools).toContain(`stim device ${command.name}`);
    for (const option of Object.values(command.options)) expect(tools).toContain(option.flags.split(' ')[0]);
  }
});

test('the agent device guide documents stim argent and its refused lifecycle and host-wide tools', () => {
  const device = renderSection('agent', 'device') ?? '';
  expect(device).toContain('stim argent');
  for (const refused of ['boot-device', 'stop-all-simulator-servers', 'stop-metro', 'update-argent', 'list-devices']) {
    expect(device).toContain(refused);
  }
});
