import { t } from '@lingui/core/macro';
import { ActivityIndicator, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

import { Button } from '@/components/button';
import { Card } from '@/components/card';
import { Pill, StatusDot } from '@/components/pill';
import { Text } from '@/components/text';
import { toneColor, type Tone } from '@/design/tone';
import type { EnvironmentState } from '@/protocol/types';

export type WorkspaceService = NonNullable<EnvironmentState['services']>[number];
export type ServicesActionName = 'services-start' | 'services-stop';
/** A start or stop this phone asked for and is still waiting on. */
export type ServiceTransition = 'starting' | 'stopping';

/** The services a Start All or Stop All changes: the stopped ones the settings still declare, or the running ones. */
export function servicesChanged(action: ServicesActionName, services: readonly WorkspaceService[]): string[] {
  return services
    .filter((service) => (action === 'services-start' ? !service.running && !service.undeclared : service.running))
    .map((service) => service.name);
}

/** The bulk actions the Services header offers: Start All while one can start, Stop All while one runs. */
export function servicesBulkActions(services: readonly WorkspaceService[]): ServicesActionName[] {
  return (['services-start', 'services-stop'] as const).filter((action) => servicesChanged(action, services).length);
}

function statusLabel(service: WorkspaceService, transition: ServiceTransition | undefined): string {
  if (transition === 'starting') return t`Starting...`;
  if (transition === 'stopping') return t`Stopping...`;
  if (service.running) return t`Running`;
  return service.stoppedBy === 'idle' ? t`Stopped while idle` : t`Stopped`;
}

function statusTone(service: WorkspaceService, transition: ServiceTransition | undefined): Tone {
  if (transition) return 'brand';
  if (service.teardownFailure) return 'warning';
  return service.running ? 'success' : 'tertiary';
}

/** The workspace's declared services with their state and ports; `onRun` is null when this phone may not run them. */
export function ServicesCard({
  services,
  transitions,
  onRun,
}: {
  services: readonly WorkspaceService[];
  transitions: Readonly<Record<string, ServiceTransition>>;
  onRun: ((action: ServicesActionName, service: string) => void) | null;
}) {
  const busy = Object.keys(transitions).length > 0;
  return (
    <Card style={styles.card}>
      {services.map((service, index) => (
        <View key={service.name} style={index > 0 ? styles.divider : undefined}>
          <ServiceRow service={service} transition={transitions[service.name]} busy={busy} onRun={onRun} />
        </View>
      ))}
    </Card>
  );
}

function ServiceRow({
  service,
  transition,
  busy,
  onRun,
}: {
  service: WorkspaceService;
  transition: ServiceTransition | undefined;
  busy: boolean;
  onRun: ((action: ServicesActionName, service: string) => void) | null;
}) {
  const { theme } = useUnistyles();
  const status = statusLabel(service, transition);
  const tone = statusTone(service, transition);
  const ports = Object.entries(service.ports).sort(([a], [b]) => a.localeCompare(b));
  const after = service.dependsOn?.join(', ');
  const { name } = service;
  return (
    <View style={styles.row} accessibilityLabel={`${service.name}, ${status}`}>
      <View style={styles.header}>
        <View style={styles.title}>
          {transition ? (
            <ActivityIndicator size="small" color={theme.colors.primary} style={styles.spinner} />
          ) : (
            <StatusDot color={toneColor(theme, tone)} filled={service.running} />
          )}
          <Text variant="callout" weight="semibold" numberOfLines={1} style={styles.shrink}>
            {service.name}
          </Text>
          <Text variant="caption" weight="medium" tone={tone}>
            {status}
          </Text>
        </View>
        {onRun && (service.running || !service.undeclared) ? (
          <Button
            title={service.running ? t`Stop` : t`Start`}
            accessibilityLabel={service.running ? t`Stop ${name}` : t`Start ${name}`}
            variant={service.running ? 'plain' : 'secondary'}
            size="small"
            disabled={busy}
            onPress={() => onRun(service.running ? 'services-stop' : 'services-start', service.name)}
          />
        ) : null}
      </View>
      {ports.length ? (
        <View style={styles.ports}>
          {ports.map(([label, port]) => (
            <Pill key={label} tabular={`:${port}`}>
              {label}
            </Pill>
          ))}
        </View>
      ) : null}
      {after ? (
        <Text variant="caption" tone="tertiary">
          {t`Starts after ${after}`}
        </Text>
      ) : null}
      {service.teardownFailure ? (
        <Text variant="caption" tone="warning" selectable>
          {service.teardownFailure}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  card: { overflow: 'hidden' },
  divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.separator },
  row: { padding: theme.space.lg, gap: theme.space.sm },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: theme.space.sm },
  title: { flexDirection: 'row', alignItems: 'center', gap: theme.space.sm, flexShrink: 1 },
  shrink: { flexShrink: 1 },
  spinner: { transform: [{ scale: 0.7 }], width: 14, height: 14 },
  ports: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.space.xs },
}));
