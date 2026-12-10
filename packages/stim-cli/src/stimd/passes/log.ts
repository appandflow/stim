import { existsSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ensurePrivateDir, LOG_ROTATE_BYTES, rotatedLogPath, withDirLock } from '@stim-cli/core';
import {
  MAINTENANCE_LOG_NAME,
  gcLogFile,
  workspaceLogsDir,
  workspaceMetadataFile,
  type GcLogEntry,
  type MaintenanceRecord,
} from '@stim-cli/core/state';
import { createNdjsonWriter, type NdjsonWriter } from '../../ndjson.ts';
import type { MaintenanceSettings } from './settings.ts';

interface MaintenanceLogger {
  write(
    event: MaintenanceRecord['event'],
    level: MaintenanceRecord['level'],
    msg: string,
    fields?: Record<string, unknown>,
    machine?: boolean,
  ): MaintenanceRecord | null;
  close(): ReturnType<NdjsonWriter['close']>;
}

export function openRetainedLog(
  file: string,
  settings: Pick<MaintenanceSettings, 'logMaxMb' | 'logRetentionDays'>,
): NdjsonWriter {
  ensurePrivateDir(dirname(file));
  const rotated = rotatedLogPath(file);
  withDirLock(`${file}.lock`, () => {
    try {
      if (Date.now() - statSync(rotated).mtimeMs > settings.logRetentionDays * 86_400_000) unlinkSync(rotated);
    } catch {}
  });
  return createNdjsonWriter(file, {
    maxBytes: settings.logMaxMb * 1024 ** 2,
  });
}

function machineRecord({ pass, trigger, ...rest }: MaintenanceRecord): GcLogEntry {
  return { ...rest, src: 'gc', runId: pass, trigger: 'maintenance', via: trigger };
}

export function maintenanceLogger(
  settings: MaintenanceSettings,
  pass: string,
  trigger: string,
  file: string = gcLogFile(),
): MaintenanceLogger {
  const writer = openRetainedLog(file, settings);
  return {
    write(
      event: MaintenanceRecord['event'],
      level: MaintenanceRecord['level'],
      msg: string,
      fields: Record<string, unknown> = {},
      machine = true,
    ): MaintenanceRecord | null {
      if (level === 'debug' && !settings.logChecks) return null;
      const record: MaintenanceRecord = {
        ...fields,
        ts: Date.now(),
        src: 'maintenance',
        level,
        msg,
        event,
        pass,
        trigger,
        mode: settings.mode === 'on' ? 'on' : 'report',
      };
      if (machine && !writer.write(machineRecord(record)))
        throw writer.lastError ?? new Error(`Could not append ${file}`);
      if (
        typeof fields.workspace === 'string' &&
        ['maintenance_action', 'maintenance_failure', 'maintenance_skip'].includes(event) &&
        existsSync(workspaceMetadataFile(fields.workspace))
      ) {
        const workspace = createNdjsonWriter(join(workspaceLogsDir(fields.workspace), MAINTENANCE_LOG_NAME), {
          maxBytes: LOG_ROTATE_BYTES,
        });
        try {
          if (!workspace.write(record))
            throw workspace.lastError ?? new Error('Could not append workspace maintenance log');
        } finally {
          workspace.close();
        }
      }
      return record;
    },
    close: () => writer.close(),
  };
}
