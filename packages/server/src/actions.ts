import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isJsonObject } from '@stim-cli/core/state';
import {
  ACTIONS,
  RELOAD_PLATFORMS,
  type ActionName,
  type ActionParams,
  type ErrorCode,
  type ProtocolError,
  type ReloadPlatform,
} from './protocol.ts';
import { serverDir } from './registry.ts';
import type { CommandOutcome } from './stim-command.ts';

const SERVICE_NAME = /^[a-z][a-z0-9-]{0,31}$/;

export type ParsedAction =
  | { action: ActionParams }
  | { code: Extract<ErrorCode, 'unknown-action' | 'bad-request'>; message: string };

export function parseAction(params: unknown): ParsedAction {
  if (!isJsonObject(params)) return { code: 'bad-request', message: 'params must be an object.' };
  const { action, workspace, platform, service, ...rest } = params;
  if (typeof action !== 'string' || !ACTIONS.includes(action as ActionName)) {
    return {
      code: 'unknown-action',
      message: `Unknown action ${JSON.stringify(action)}. Actions: ${ACTIONS.join(', ')}.`,
    };
  }
  if (typeof workspace !== 'string') {
    return { code: 'bad-request', message: 'params.workspace must be an environment path from a status payload.' };
  }
  const services = action === 'services-start' || action === 'services-stop';
  const extra = Object.keys(rest);
  if (action !== 'reload' && platform !== undefined) extra.push('platform');
  if (!services && service !== undefined) extra.push('service');
  if (extra.length) return { code: 'bad-request', message: `${action} does not take ${extra.join(', ')}.` };
  if (action === 'stop') return { action: { action, workspace } };
  if (services) {
    if (service === undefined) return { action: { action, workspace } };
    if (typeof service !== 'string' || !SERVICE_NAME.test(service))
      return { code: 'bad-request', message: 'service must be a service name from the status payload.' };
    return { action: { action, workspace, service } };
  }
  if (platform !== undefined && !RELOAD_PLATFORMS.includes(platform as ReloadPlatform)) {
    return { code: 'bad-request', message: `platform must be one of ${RELOAD_PLATFORMS.join(', ')}.` };
  }
  return { action: { action: 'reload', workspace, ...(platform ? { platform: platform as ReloadPlatform } : {}) } };
}

/** The JSON object the command printed, and on failure the message and remedy it printed, if any. */
export function actionOutcome(
  outcome: CommandOutcome,
): { ok: true; output: Record<string, unknown> } | { ok: false; error: ProtocolError } {
  let printed: unknown = null;
  try {
    printed = JSON.parse(outcome.stdout?.trim() ?? '');
  } catch {
    printed = null;
  }
  if (outcome.ok) {
    return isJsonObject(printed)
      ? { ok: true, output: printed }
      : {
          ok: false,
          error: { code: 'action-failed', message: 'The command printed output that is not a JSON object.' },
        };
  }
  if (isJsonObject(printed) && typeof printed.message === 'string') {
    const code = typeof printed.code === 'string' ? `${printed.code}: ` : '';
    const remedy = typeof printed.remedy === 'string' ? ` ${printed.remedy}` : '';
    return { ok: false, error: { code: 'action-failed', message: `${code}${printed.message}${remedy}` } };
  }
  return { ok: false, error: { code: 'action-failed', message: outcome.message } };
}

export interface AuditRecord {
  at: string;
  device: { id: string; name: string };
  /** The new name a device.rename gave the device. */
  name?: string;
  action: string | null;
  workspace: string | null;
  platform?: string;
  slot?: string;
  /** The service a services action named. */
  service?: string;
  setting?: string;
  scope?: string;
  ok: boolean;
  error?: ProtocolError;
  durationMs?: number;
  /** Why a control session ended, when the server ended it. */
  reason?: string;
}

function auditFile(): string {
  return join(serverDir(), 'actions.ndjson');
}

export function appendAudit(record: AuditRecord): void {
  mkdirSync(serverDir(), { recursive: true, mode: 0o700 });
  appendFileSync(auditFile(), `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

export function readAudit(): AuditRecord[] {
  let text: string;
  try {
    text = readFileSync(auditFile(), 'utf8');
  } catch {
    return [];
  }
  return parseAudit(text);
}

/** `readAudit` without blocking the event loop on the read. */
export async function loadAudit(): Promise<AuditRecord[]> {
  try {
    return parseAudit(await readFile(auditFile(), 'utf8'));
  } catch {
    return [];
  }
}

function parseAudit(text: string): AuditRecord[] {
  return text.split('\n').flatMap((line) => {
    try {
      const value: unknown = JSON.parse(line);
      return isJsonObject(value) ? [value as unknown as AuditRecord] : [];
    } catch {
      return [];
    }
  });
}
