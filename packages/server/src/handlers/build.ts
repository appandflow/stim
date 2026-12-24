import { send, type ConnectionContext } from './context.ts';
import { type RequestId, BUILD_METHODS, BUILD_REPO_PATTERN, ENGINE_UPDATE_METHODS } from '../protocol.ts';
import { isJsonObject } from '@stim-cli/core/state';
import { SLOT_NAME } from '../control.ts';
import { type StimPlanOptions, StimError } from 'stim';
import { createLocalStim } from 'stim/internal/api-self';
import type { DesktopPlanRefusal } from '@stim-cli/core/protocol';
import { sharedWorkerId, type PairedDevice } from '../registry.ts';
import { updateMethod } from './engine.ts';

const MAX_RETAINED_PLANS = 4;

const PLAN_TIMEOUT_MS = 150_000;

export function planBuild(ctx: ConnectionContext, id: RequestId, params: unknown): void {
  if (!isJsonObject(params)) return ctx.error(id, 'bad-request', 'params must be an object.');
  const { platform, slot } = params;
  if (platform !== 'ios' && platform !== 'android') {
    return ctx.error(id, 'bad-request', 'params.platform must be ios or android.');
  }
  if (slot !== undefined && (typeof slot !== 'string' || !SLOT_NAME.test(slot))) {
    return ctx.error(id, 'bad-request', 'params.slot must be 1-64 letters, digits, underscores or hyphens.');
  }
  const cwd = ctx.workspaceDir(id, params.workspace, true);
  if (!cwd) return;
  queuePlan(ctx, id, cwd, { platform, ...(slot === undefined ? {} : { slot }) }, 'build.plan');
}

export function queuePlan(
  ctx: ConnectionContext,
  id: RequestId,
  cwd: string,
  plan: StimPlanOptions,
  method: 'build.plan' | 'desktop.plan.get',
  request?: string,
): void {
  if (request !== undefined && ctx.planRequests.size >= MAX_RETAINED_PLANS) {
    ctx.error(id, 'limit-exceeded', 'Acknowledge retained plan refusals before requesting more previews.');
    return;
  }
  let unresolved: DesktopPlanRefusal | undefined;
  const finished = ctx.inProcessRead<'build.plan' | 'desktop.plan.get'>(
    id,
    `stim ${plan.platform}`,
    async (signal) => {
      try {
        return await createLocalStim({ projectRoot: cwd, env: ctx.options.env, admission: 'none' }).plan({
          ...plan,
          signal,
        });
      } catch (cause) {
        if (method !== 'desktop.plan.get' || !(cause instanceof StimError)) throw cause;
        const refusal = { code: cause.code, message: cause.message, remedy: cause.remedy };
        if (cause.code === 'STIM_CLAIM_UNAVAILABLE') unresolved = refusal;
        return refusal;
      }
    },
    ctx.options.commandLimits?.timeoutMs ?? PLAN_TIMEOUT_MS,
    ctx.planQueues.get(cwd) ?? null,
  );
  if (!finished) return;
  ctx.planQueues.set(cwd, finished.done);
  if (request !== undefined) ctx.planRequests.set(request, { cancel: finished.cancel, refusal: () => unresolved });
  void finished.done.finally(() => {
    if (ctx.planQueues.get(cwd) === finished.done) ctx.planQueues.delete(cwd);
    if (request !== undefined && ctx.planRequests.get(request)?.cancel === finished.cancel && !unresolved)
      ctx.planRequests.delete(request);
  });
}

async function jobMethod(ctx: ConnectionContext, id: RequestId, params: unknown, session: PairedDevice): Promise<void> {
  // @ref LLP 0020#test-runs-on-a-worker -- a test job needs the test approval, every other job the build approval
  if (isJsonObject(params) && params.kind === 'offload-test') {
    if (!ctx.testAllowed(session))
      return ctx.error(
        id,
        'forbidden',
        'A test job needs test access, which this machine has not granted this device.',
      );
  } else if (!ctx.buildAllowed(session)) {
    return ctx.error(id, 'forbidden', 'job.start needs build access, which this machine has not granted this device.');
  }
  const worker = isJsonObject(params) && params.sharedArea === true ? sharedWorkerId(session) : session.id;
  if (!worker) return ctx.error(id, 'forbidden', 'This approval was removed.');
  ctx.builds.serve(worker);
  const answer = await ctx.jobs.start({ id: session.id, name: session.name, worker }, ctx.socket, params);
  send(ctx.socket, 'error' in answer ? { id, error: answer.error } : { id, result: answer.result });
}

async function dropAreaMethod(
  ctx: ConnectionContext,
  id: RequestId,
  params: unknown,
  session: PairedDevice,
): Promise<void> {
  if (!ctx.buildAllowed(session) && !ctx.testAllowed(session)) {
    return ctx.error(
      id,
      'forbidden',
      'build.area.drop needs build or test access, which this machine has not granted this device.',
    );
  }
  const repo = isJsonObject(params) ? params.repo : undefined;
  if (typeof repo !== 'string' || !new RegExp(BUILD_REPO_PATTERN).test(repo) || /\.claims$/i.test(repo))
    return ctx.error(id, 'bad-request', 'build.area.drop needs repo, the name of a build area.');
  const result = await ctx.builds.dropArea(session.workerId ?? session.id, repo);
  send(ctx.socket, { id, result });
}

export function machineMethod(
  ctx: ConnectionContext,
  id: RequestId,
  method: string,
  params: unknown,
  session: PairedDevice,
): Promise<void> | null {
  if (method === 'build.area.drop') return dropAreaMethod(ctx, id, params, session);
  if ((BUILD_METHODS as readonly string[]).includes(method)) return jobMethod(ctx, id, params, session);
  if ((ENGINE_UPDATE_METHODS as readonly string[]).includes(method))
    return updateMethod(ctx, id, method, params, session);
  return null;
}
