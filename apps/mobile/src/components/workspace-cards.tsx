import { plural, t } from '@lingui/core/macro';
import { Plural, Trans } from '@lingui/react/macro';
import { createContext, useContext, useState, type ReactNode } from 'react';
import { ActivityIndicator, useWindowDimensions, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

import { AgentSessionLine } from '@/components/agent-sessions';
import { PhaseBar } from '@/components/build-progress';
import { Card } from '@/components/card';
import { HostLabel } from '@/components/host-label';
import { Icon } from '@/components/icon';
import { StatusDot } from '@/components/pill';
import { PlatformGlyph } from '@/components/platform-glyph';
import { StatRow } from '@/components/stat-row';
import { Text, type TextTone } from '@/components/text';
import type { TextVariant } from '@/design/tokens';
import { withAlpha } from '@/design/color';
import type { Theme } from '@/design/theme';
import { toneColor } from '@/design/tone';
import { useBuildOutput } from '@/hooks/workspace-logs';
import { useNow } from '@/hooks/use-now';
import { formatDuration } from '@/intl/format';
import type { ArchivedPage } from '@/lib/archived-page';
import { agentLabel } from '@/lib/agents';
import { buildKey, buildTiming, desktopBuildLabel, recheckNote } from '@/lib/format';
import {
  testRunAge,
  testRunDuration,
  testRunErrorTail,
  testRunExitCodeLabel,
  testRunHost,
  testRunPlacement,
  testRunStatusLabel,
  testRunTitle,
  testRunTone,
} from '@/lib/test-runs';
import {
  barSteps,
  currentPhaseLabel,
  otherPlatformLine,
  phaseSteps,
  remoteBuild,
  type BuildLine,
  type BundleLine,
  type GitChip,
  type MetroHealth,
  type Usage,
  type WorkspaceStage,
  usageLabel,
  usageParts,
} from '@/lib/workspace-view';
import { platformName } from '@/lib/workspaces';
import type {
  AgentSession,
  BuildReport,
  EnvironmentState,
  MacosAppState,
  WindowsAppState,
  LinuxAppState,
  DevicePlatform,
  TestRunEntry,
} from '@/protocol/types';

const STACK_FONT_SCALE = 1.3;
const CardColumns = createContext(2);
const VALUE: TextVariant = 'caption';
const VALUE_WEIGHT = 'medium';

function SmallCard({
  title,
  alert,
  onPress,
  accessibilityLabel,
  accessibilityHint,
  children,
}: {
  title: string;
  alert?: boolean;
  onPress: () => void;
  accessibilityLabel: string;
  accessibilityHint: string;
  children: ReactNode;
}) {
  const { theme } = useUnistyles();
  const columns = useContext(CardColumns);
  return (
    <Card
      key={columns}
      onPress={onPress}
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={accessibilityHint}
      style={[styles.small, { flexBasis: columns === 4 ? '20%' : '40%' }, alert && styles.alert]}
    >
      <View style={styles.smallHeader}>
        <Text variant="caption2" weight="semibold" tone="secondary" style={styles.caps} numberOfLines={1}>
          {title}
        </Text>
        <Icon name="chevron.right" size={11} color={theme.colors.tertiary} />
      </View>
      {children}
    </Card>
  );
}

export function DesktopBuildCard({
  app,
  platform,
  pathMissing,
  onPress,
}: {
  platform: 'macos' | 'windows' | 'linux';
  app: MacosAppState | WindowsAppState | LinuxAppState;
  pathMissing?: boolean;
  onPress: () => void;
}) {
  const state = desktopBuildLabel(app, pathMissing);
  const name = platformName(platform);
  return (
    <SmallCard
      title={platform === 'linux' ? t`Linux Build` : platform === 'windows' ? t`Windows Build` : t`Build`}
      alert={app.build.state === 'failed'}
      onPress={onPress}
      accessibilityLabel={t`${name} build: ${state}`}
      accessibilityHint={t`Opens build details`}
    >
      <Text variant={VALUE} weight={VALUE_WEIGHT} numberOfLines={1}>
        {app.product}
      </Text>
      <Text variant={VALUE} tone={app.build.state === 'failed' ? 'error' : 'secondary'}>
        {state}
      </Text>
      {app.build.durationMs !== undefined ? (
        <Text variant={VALUE} tone="tertiary">
          {formatDuration(app.build.durationMs)}
        </Text>
      ) : null}
      {app.build.error ? (
        <Text variant={VALUE} tone="error" numberOfLines={2}>
          {app.build.error}
        </Text>
      ) : null}
    </SmallCard>
  );
}

export function StatusCard({
  stage,
  usage,
  archive,
  onPress,
}: {
  stage?: WorkspaceStage;
  usage?: Usage;
  archive?: ArchivedPage;
  onPress: () => void;
}) {
  if (archive)
    return (
      <SmallCard
        title={t`Status`}
        onPress={onPress}
        accessibilityLabel={[archive.removedLabel, archive.size].join(', ')}
        accessibilityHint={t`Shows removal and retention details`}
      >
        <Text variant={VALUE} weight="semibold">
          {archive.removedLabel}
        </Text>
        <Text variant={VALUE} tone="secondary">
          {archive.size}
        </Text>
      </SmallCard>
    );
  if (!stage || !usage) return null;
  const parts = usageParts(usage);
  const note = stage.kind === 'building' ? null : stage.subtitle;
  return (
    <SmallCard
      title={t`Status`}
      alert={stage.tone === 'error' && stage.kind !== 'build-failed'}
      onPress={onPress}
      accessibilityLabel={[t`Status`, stage.label, note, usageLabel(usage) || t`resources not measured`]
        .filter(Boolean)
        .join(', ')}
      accessibilityHint={t`Shows the status and what this workspace uses`}
    >
      <Text variant={VALUE} weight="semibold" tone={stage.tone} numberOfLines={1}>
        {stage.label}
        {note ? (
          <Text variant={VALUE} weight="regular" tone="secondary">
            {` \u00B7 ${note}`}
          </Text>
        ) : null}
      </Text>
      {parts.length ? (
        <StatRow wrap gap="sm" stats={parts} />
      ) : (
        <Text variant={VALUE} tone="tertiary">
          <Trans>Not measured</Trans>
        </Text>
      )}
    </SmallCard>
  );
}

const LINE_TONE: Record<BuildLine['tone'], TextTone> = { default: 'default', error: 'error', secondary: 'secondary' };

export type BuildCardLine = Omit<BuildLine, 'platform'> & {
  platform: DevicePlatform;
  key?: string;
  project?: string | null;
};

export function BuildCard({ lines, onPress }: { lines: BuildCardLine[]; onPress: () => void }) {
  const spoken = lines.length ? lines.map((line) => line.spoken).join(', ') : t`No build`;
  return (
    <SmallCard
      title={t`Build`}
      alert={lines.some((line) => line.tone === 'error')}
      onPress={onPress}
      accessibilityLabel={t`Build: ${spoken}`}
      accessibilityHint={t`Shows the builds`}
    >
      {lines.length ? null : <Text variant={VALUE} tone="tertiary">{t`No build`}</Text>}
      {lines.map((line) => {
        const row = (
          <View key={line.key ?? line.platform} style={styles.stat}>
            <View style={styles.glyphBox}>
              <PlatformGlyph platform={line.platform} size={line.platform === 'ios' ? 14 : 12} />
            </View>
            <Text
              variant={VALUE}
              weight={VALUE_WEIGHT}
              tone={LINE_TONE[line.tone]}
              numberOfLines={1}
              style={[styles.tabular, styles.shrink]}
            >
              {line.main}
              {line.sub ? (
                <Text variant="caption2" weight="regular" tone="tertiary">
                  {` ${line.sub}`}
                </Text>
              ) : null}
            </Text>
          </View>
        );
        return line.project ? (
          <View key={line.key ?? line.platform}>
            {row}
            <Text testID="project-subtitle" variant="caption2" tone="secondary">
              {line.project}
            </Text>
          </View>
        ) : (
          row
        );
      })}
    </SmallCard>
  );
}

function timingText(elapsed: string, estimate: string | null): string {
  return estimate ? t`${elapsed} of ${estimate}` : elapsed;
}

function healthLabel(health: MetroHealth): string {
  switch (health) {
    case 'healthy':
      return t`healthy`;
    case 'unhealthy':
      return t`unhealthy`;
    case 'stopped':
      return t`stopped`;
  }
}

function healthColor(health: MetroHealth, colors: Theme['colors']): string {
  return health === 'healthy' ? colors.success : health === 'unhealthy' ? colors.error : colors.tertiary;
}

export function LogsCard({
  errors,
  metro,
  bundle,
  archive,
  onPress,
}: {
  errors: number | null;
  metro: MetroHealth | null;
  bundle: BundleLine | null;
  archive?: ArchivedPage;
  onPress: () => void;
}) {
  const { theme } = useUnistyles();
  const metroState = metro ? healthLabel(metro) : null;
  return (
    <SmallCard
      title={t`Logs`}
      alert={errors !== null && errors > 0}
      onPress={onPress}
      accessibilityLabel={[
        t`Logs`,
        archive?.logsExpired ? t`Expired` : null,
        errors === null ? null : plural(errors, { one: '# error', other: '# errors' }),
        metroState ? t`Metro ${metroState}` : null,
        bundle?.text,
      ]
        .filter(Boolean)
        .join(', ')}
      accessibilityHint={t`Opens the logs`}
    >
      {archive ? (
        <Text variant={VALUE} tone="tertiary">
          {archive.logsExpired ? t`Expired` : archive.bytes.logs ? t`Saved logs` : t`No logs yet`}
        </Text>
      ) : null}
      {errors === null && !metro && !archive ? (
        <Text variant={VALUE} tone="tertiary">
          <Trans>No logs yet</Trans>
        </Text>
      ) : null}
      {errors !== null ? (
        <Text variant={VALUE} weight={VALUE_WEIGHT} numberOfLines={1} style={styles.tabular}>
          {String(errors)}
          <Text variant={VALUE} weight="regular" tone="secondary">
            <Plural value={errors} one=" error" other=" errors" />
          </Text>
        </Text>
      ) : null}
      {metro ? (
        <View style={styles.stat}>
          <StatusDot color={healthColor(metro, theme.colors)} filled={metro !== 'stopped'} />
          <Text variant={VALUE} weight={VALUE_WEIGHT} numberOfLines={1} style={styles.shrink}>
            <Trans>Metro</Trans>
            {bundle ? (
              <Text
                variant={VALUE}
                weight="regular"
                tone={bundle.tone === 'error' ? 'error' : 'secondary'}
              >{` \u00B7 ${bundle.text}`}</Text>
            ) : null}
          </Text>
        </View>
      ) : null}
    </SmallCard>
  );
}

export function WorkCard({
  sessions,
  git,
  onPress,
}: {
  sessions: AgentSession[];
  git: GitChip | null;
  onPress: () => void;
}) {
  const { theme } = useUnistyles();
  const agent = sessions[0];
  const more = sessions.length - 1;
  return (
    <SmallCard
      title={t`Work`}
      onPress={onPress}
      accessibilityLabel={[
        t`Work`,
        agent ? agentLabel(agent) : t`No agent session`,
        more > 0 ? t`and ${more} more` : null,
        git?.label ?? t`no git state`,
      ]
        .filter(Boolean)
        .join(', ')}
      accessibilityHint={t`Shows the agent sessions and the branch`}
    >
      {agent ? (
        <AgentSessionLine sessions={sessions} variant={VALUE} weight={VALUE_WEIGHT} />
      ) : (
        <Text variant={VALUE} tone="tertiary" numberOfLines={1}>
          <Trans>No agent session</Trans>
        </Text>
      )}
      {git ? (
        <View style={styles.gitLine}>
          {git.pr ? (
            <>
              <Text variant={VALUE} weight={VALUE_WEIGHT} tone={git.pr.tone} numberOfLines={1}>
                {git.pr.text}
              </Text>
              {git.pr.ci === 'failing' ? (
                <Text variant={VALUE} weight={VALUE_WEIGHT} tone="error" numberOfLines={1}>
                  <Trans>CI failing</Trans>
                </Text>
              ) : null}
            </>
          ) : (
            <Icon name="arrow.triangle.branch" size={12} color={theme.colors.secondary} />
          )}
          {git.parts.map((part) => (
            <Text
              key={part.text}
              variant={VALUE}
              tone={part.tone}
              numberOfLines={1}
              style={[styles.tabular, part.tone === 'default' ? null : styles.shrink]}
            >
              {part.text}
            </Text>
          ))}
          {!git.pr && git.parts.length === 0 ? (
            <Text variant={VALUE} tone="secondary">
              <Trans>Up to date</Trans>
            </Text>
          ) : null}
        </View>
      ) : (
        <Text variant={VALUE} tone="tertiary" numberOfLines={1}>
          <Trans>No git state</Trans>
        </Text>
      )}
    </SmallCard>
  );
}

export function CardGrid({ children }: { children: ReactNode }) {
  const { theme } = useUnistyles();
  const { fontScale } = useWindowDimensions();
  const [width, setWidth] = useState(0);
  const columns = fontScale <= STACK_FONT_SCALE && width >= 4 * 200 + 3 * theme.space.md ? 4 : 2;
  return (
    <CardColumns.Provider value={columns}>
      <View
        onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}
        style={[styles.grid, fontScale > STACK_FONT_SCALE && styles.stacked]}
      >
        {children}
      </View>
    </CardColumns.Provider>
  );
}

export function BuildInProgressCard({
  env,
  build,
  target,
  onPress,
}: {
  env: EnvironmentState;
  build: BuildReport;
  target: string | null;
  onPress: () => void;
}) {
  const { theme } = useUnistyles();
  const now = useNow(1000);
  const steps = phaseSteps(build, env.builds?.[build.platform] ?? [], now);
  const { elapsed, estimate } = buildTiming(build, now);
  const { phase, counts } = currentPhaseLabel(build);
  const output = useBuildOutput(env.path, build.slot, build.detail?.line ? null : build.startedAt, 1);
  const line = build.detail?.line ?? output.at(-1)?.msg ?? null;
  const other = otherPlatformLine(env, build.platform, now);
  const miss = build.missReason?.summary;
  const recheck = recheckNote(build);
  const remote = remoteBuild(build, now);
  const detail = remote?.phaseElapsedMs != null ? formatDuration(remote.phaseElapsedMs, { seconds: true }) : counts;
  const name = platformName(build.platform);
  const host = remote?.host;
  const title = t`Building ${name}`;
  const spokenTitle = host ? t`Building ${name} on ${host}` : title;
  const phaseText = detail ? `${phase} ${detail}` : phase;
  const timing = timingText(elapsed, estimate);
  return (
    <Card
      onPress={onPress}
      accessibilityLabel={t`${spokenTitle}, ${phaseText}, ${timing}`}
      accessibilityHint={t`Shows the build`}
      style={styles.building}
    >
      <View style={styles.buildingHeader}>
        <PlatformGlyph
          platform={build.platform}
          size={15}
          color={theme.colors.primary}
          background={theme.colors.raised}
        />
        <Text variant="body" weight="semibold" numberOfLines={1} style={styles.shrink}>
          {title}
        </Text>
        {host ? <HostLabel host={host} color={theme.colors.secondary} mode="building" /> : null}
        {target && !remote ? (
          <Text variant="caption" tone="secondary" numberOfLines={1} style={styles.shrink}>
            {target}
          </Text>
        ) : null}
        <View style={styles.spacer} />
        <Icon name="chevron.right" size={12} color={theme.colors.tertiary} />
      </View>
      <View style={styles.phaseLine}>
        <Text variant="footnote" weight="semibold" tone="brand">
          {phase}
        </Text>
        {detail ? (
          <Text variant="footnote" tone="secondary" numberOfLines={1} style={[styles.shrink, styles.tabular]}>
            {detail}
          </Text>
        ) : null}
        <View style={styles.spacer} />
        <Text variant="footnote" style={styles.tabular}>
          {elapsed}
        </Text>
        {estimate ? (
          <Text variant="footnote" tone="tertiary" style={styles.tabular}>
            {` / ${estimate}`}
          </Text>
        ) : null}
      </View>
      <PhaseBar steps={barSteps(steps)} buildId={buildKey(build)} />
      {miss ? (
        <Text variant="caption" tone="secondary">
          {t`Cache miss: ${miss}`}
        </Text>
      ) : null}
      {recheck ? (
        <Text variant="caption" tone="tertiary">
          {recheck}
        </Text>
      ) : null}
      {other ? (
        <Text variant="caption" tone="tertiary">
          {other}
        </Text>
      ) : null}
      {line ? (
        <Text variant="caption2" tone="tertiary" mono numberOfLines={1}>
          {line}
        </Text>
      ) : null}
    </Card>
  );
}

export function TestsCard({ runs }: { runs: readonly TestRunEntry[] }) {
  const hasRunning = runs.some((run) => run.status === 'running');
  return hasRunning ? <TickingTestsCard runs={runs} /> : <StaticTestsCard runs={runs} />;
}

function TickingTestsCard({ runs }: { runs: readonly TestRunEntry[] }) {
  const now = useNow(1000);
  return <TestsCardBody runs={runs} now={now} />;
}

function StaticTestsCard({ runs }: { runs: readonly TestRunEntry[] }) {
  const now = useNow(30_000);
  return <TestsCardBody runs={runs} now={now} />;
}

function TestsCardBody({ runs, now }: { runs: readonly TestRunEntry[]; now: number }) {
  return (
    <Card style={styles.testsCard}>
      {runs.map((run, index) => (
        <View key={run.id} style={index > 0 ? styles.testDivider : undefined}>
          <TestRunItem run={run} now={now} />
        </View>
      ))}
    </Card>
  );
}

function TestRunItem({ run, now }: { run: TestRunEntry; now: number }) {
  const { theme } = useUnistyles();
  const { fontScale } = useWindowDimensions();
  const stackedHeader = fontScale > STACK_FONT_SCALE;
  const title = testRunTitle(run);
  const status = testRunStatusLabel(run);
  const tone = testRunTone(run);
  const duration = testRunDuration(run, now);
  const age = testRunAge(run, now);
  const exitCode = testRunExitCodeLabel(run);
  const host = run.placement === 'remote' ? testRunHost(run) : null;
  const placement = testRunPlacement(run);
  const command = run.command.trim();
  const errorTail = testRunErrorTail(run);
  const running = run.status === 'running';
  const statusText = exitCode ? `${status} (${exitCode})` : status;
  return (
    <View
      style={[styles.testRow, running && styles.testRowRunning]}
      accessibilityLabel={[title, statusText, duration, placement, command || null].filter(Boolean).join(', ')}
    >
      <View style={[styles.testHeader, stackedHeader && styles.testHeaderStacked]}>
        <View style={styles.testHeaderTitle}>
          {running ? (
            <ActivityIndicator size="small" color={theme.colors.primary} style={styles.testSpinner} />
          ) : (
            <StatusDot color={toneColor(theme, tone)} filled />
          )}
          <Text variant="callout" weight="semibold" numberOfLines={stackedHeader ? 2 : 1} style={styles.shrink}>
            {title}
          </Text>
        </View>
        <View style={styles.testHeaderDetails}>
          <Text variant="caption" weight={running || run.status === 'failed' ? 'semibold' : 'medium'} tone={tone}>
            {statusText}
          </Text>
          {duration ? (
            <Text variant="footnote" tone={running ? 'brand' : 'secondary'} style={styles.tabular}>
              {duration}
            </Text>
          ) : null}
        </View>
      </View>
      {command ? (
        <Text variant="caption" tone="secondary" mono numberOfLines={2}>
          {command}
        </Text>
      ) : null}
      <View style={styles.testMeta}>
        {host ? (
          <View style={styles.stat}>
            <Icon name="desktopcomputer" size={12} color={theme.colors.secondary} />
            <Text variant="caption" tone="secondary" numberOfLines={1}>
              {placement}
            </Text>
          </View>
        ) : (
          <Text variant="caption" tone="tertiary" numberOfLines={1}>
            {placement}
          </Text>
        )}
        {age ? (
          <Text variant="caption" tone="tertiary">
            {`\u00B7 ${age}`}
          </Text>
        ) : null}
      </View>
      {errorTail ? (
        <View style={styles.errorTail}>
          <Text variant="caption2" tone="error" mono selectable>
            {errorTail}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  shrink: { flexShrink: 1 },
  spacer: { flex: 1 },
  tabular: { fontVariant: ['tabular-nums'] },
  caps: { textTransform: 'uppercase', letterSpacing: 0.4, flexShrink: 1 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.space.md },
  stacked: { flexDirection: 'column', flexWrap: 'nowrap' },
  small: { flexGrow: 1, padding: theme.space.md + 2, gap: theme.space.xs },
  gitLine: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: theme.space.xs + 1, rowGap: 2 },
  alert: {
    borderColor: withAlpha(theme.colors.error, 0.45),
    backgroundColor: withAlpha(theme.colors.error, 0.06),
  },
  smallHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: theme.space.xs },
  stat: { flexDirection: 'row', alignItems: 'center', gap: theme.space.xs + 1 },
  glyphBox: { width: 16, height: 16, alignItems: 'center', justifyContent: 'center' },
  building: {
    padding: theme.space.lg,
    gap: theme.space.md,
    borderColor: withAlpha(theme.colors.primary, 0.3),
    backgroundColor: withAlpha(theme.colors.primary, 0.05),
  },
  buildingHeader: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: theme.space.sm,
    rowGap: theme.space.xxs,
  },
  phaseLine: { flexDirection: 'row', alignItems: 'baseline', gap: theme.space.sm },
  testsCard: { overflow: 'hidden' },
  testDivider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.separator },
  testRow: { padding: theme.space.lg, gap: theme.space.xs + 1 },
  testRowRunning: { backgroundColor: withAlpha(theme.colors.primary, 0.05) },
  testHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: theme.space.sm },
  testHeaderStacked: { flexDirection: 'column', alignItems: 'flex-start', gap: theme.space.xxs },
  testHeaderTitle: { flexDirection: 'row', alignItems: 'center', gap: theme.space.sm, flexShrink: 1 },
  testHeaderDetails: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: theme.space.sm },
  testSpinner: { transform: [{ scale: 0.7 }], width: 14, height: 14 },
  testMeta: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: theme.space.xs + 1 },
  errorTail: {
    marginTop: theme.space.xs,
    padding: theme.space.md,
    borderRadius: theme.radius.control,
    borderWidth: 1,
    borderColor: withAlpha(theme.colors.error, 0.3),
    backgroundColor: theme.colors.background,
  },
}));
