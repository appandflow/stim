import { homedir } from 'node:os';
import { StimError } from 'stim';
import { createLocalStim } from 'stim/internal/api-self';
import {
  formerSettingDefinition,
  isJsonObject,
  settingDefinition,
  settingsJsonSchema,
  type SettingDefinition,
} from '@stim-cli/core/state';
import { readFailure, send, auditSafely, type ConnectionContext } from './context.ts';
import type { RequestId, Methods, ErrorCode } from '../protocol.ts';
import type { PairedDevice } from '../registry.ts';

type WriteReply = { result: Methods['settings.write']['result'] } | { error: { code: ErrorCode; message: string } };

/** Why another machine may not write `setting` here, or null when it may. */
function remoteRefusal(setting: SettingDefinition | null): Methods['settings.write']['result'] | null {
  if (!setting) return null;
  const refuse = (why: string) => ({
    code: 'STIM_SETTING_NOT_REMOTE',
    message: `${setting.key} ${why}, so another machine cannot change it.`,
    remedy: `A person on that machine changes it there with \`stim settings set ${setting.key} <value> --scope ${setting.scopes.includes('machine') ? 'machine' : setting.scopes[0]}\`.`,
  });
  if (!setting.scopes.includes('machine')) return refuse('is not a machine setting');
  if (setting.gate) return refuse('is a gate setting');
  if (setting.sensitive) return refuse('is sensitive');
  return null;
}

/** The settings schema of this machine's Stim, so a paired machine edits the fields this version reads. */
export function readSettingsSchema(ctx: ConnectionContext, id: RequestId, params: unknown): void {
  if (params !== undefined && (!isJsonObject(params) || Object.keys(params).length))
    return ctx.error(id, 'bad-request', 'settings.schema takes no parameters.');
  send(ctx.socket, { id, result: settingsJsonSchema() });
}

/**
 * Writes one machine-layer setting for a machine this one approved for settings, or a paired device with control,
 * through the same registry path as `stim settings set --scope machine`, and records who asked in the action log.
 */
export function writeSetting(ctx: ConnectionContext, id: RequestId, params: unknown, session: PairedDevice): void {
  const startedAt = Date.now();
  const raw = isJsonObject(params) ? params : {};
  const key = typeof raw.key === 'string' ? raw.key : undefined;
  const action = raw.action === 'set' || raw.action === 'unset' ? raw.action : undefined;
  const value = typeof raw.value === 'string' ? raw.value : undefined;
  const setting = key === undefined ? null : (settingDefinition(key) ?? formerSettingDefinition(key));
  const audit = (ok: boolean, code?: string, message?: string) =>
    auditSafely({
      at: new Date(startedAt).toISOString(),
      device: { id: session.id, name: session.name },
      action: `settings.${action ?? 'write'}`,
      workspace: null,
      ...(setting ? { setting: setting.key } : {}),
      scope: 'machine',
      ok,
      durationMs: Date.now() - startedAt,
      ...(ok ? {} : { error: { code: 'action-failed' as const, message: (code ?? message ?? '').slice(0, 200) } }),
    });
  const refuse = (code: ErrorCode, message: string) => {
    audit(false, code);
    ctx.error(id, code, message);
  };
  const approved =
    (!ctx.local &&
      ctx.approved().settings.some((entry) => entry.id === session.id && entry.capabilities.includes('settings'))) ||
    ctx.canControl(session);
  if (!approved)
    return refuse(
      'forbidden',
      `settings.write needs this machine's settings approval of the requesting machine, or control access for a paired device. On this machine, run \`stim setup --settings\` with the requesting machine's setup ticket, or \`stim pairings grant ${session.id} --control\` for a paired device.`,
    );
  if (
    key === undefined ||
    key.length === 0 ||
    key.length > 256 ||
    action === undefined ||
    (action === 'set' ? value === undefined : 'value' in raw) ||
    Object.keys(raw).some((name) => name !== 'key' && name !== 'action' && name !== 'value')
  )
    return refuse('bad-request', 'Choose a setting key and the set or unset action; set requires a text value.');
  let finished = false;
  const finish = (reply: WriteReply) => {
    if (finished) return;
    finished = true;
    if ('error' in reply) audit(false, reply.error.code);
    else if ('code' in reply.result) audit(false, reply.result.code);
    else audit(true);
    send(ctx.socket, { id, ...reply });
  };
  const refusal = remoteRefusal(setting);
  if (refusal) return finish({ result: refusal });
  if (ctx.slotsFull()) return refuse('limit-exceeded', ctx.slotsMessage());
  const abort = new AbortController();
  const deadline = setTimeout(() => {
    finish({
      error: {
        code: 'action-failed',
        message: `Settings write did not finish within ${ctx.actionLimits.timeoutMs / 1000} s.`,
      },
    });
    abort.abort();
  }, ctx.actionLimits.timeoutMs);
  const client = createLocalStim({ projectRoot: homedir(), env: ctx.options.env, admission: 'none' });
  const options = { scope: 'machine' as const, signal: abort.signal, source: `remote ${session.name}` };
  const task = Promise.resolve()
    .then(async () => {
      const result =
        value !== undefined ? await client.setSetting(key, value, options) : await client.unsetSetting(key, options);
      if (Buffer.byteLength(JSON.stringify(result)) > ctx.actionLimits.maxOutputBytes)
        return finish({ error: { code: 'action-failed', message: 'Settings write exceeded its output limit.' } });
      if (session.capabilities.includes('read')) return finish({ result });
      const machine = result.setting.layers.machine;
      finish({
        result: {
          key: result.key,
          scope: result.scope,
          file: result.file,
          changed: result.changed,
          setting: {
            key: result.setting.key,
            value: machine ?? null,
            origin: machine === undefined ? null : 'machine',
            layers: machine === undefined ? {} : { machine },
          },
        },
      });
      return undefined;
    })
    .catch((cause: unknown) => {
      if (cause instanceof StimError)
        finish({ result: { code: cause.code, message: cause.message, remedy: cause.remedy } });
      else finish({ error: { code: 'action-failed', message: readFailure(cause) } });
    })
    .finally(() => {
      clearTimeout(deadline);
      ctx.releaseSlot(cancel);
      ctx.running.delete(cancel);
    });
  const cancel = async () => {
    abort.abort();
    await task;
  };
  ctx.holdSlot(cancel);
  ctx.running.add(cancel);
}
