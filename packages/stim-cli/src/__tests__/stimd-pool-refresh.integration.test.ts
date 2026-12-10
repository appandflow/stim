import { createHook } from 'node:async_hooks';
import { pbkdf2 } from 'node:crypto';
import type { DaemonLog } from '../daemon/step-timing.ts';
import { refreshPoolWaiters, threadpoolSize } from '../stimd/pool-refresh.ts';

interface Round {
  burstDone: number;
  doneBeforeProbe: number | null;
}

test('every pool worker is occupied during a burst', async () => {
  const threads = threadpoolSize();
  const target = 6;
  const burstToRound = new Map<number, Round>();
  const probeToRound = new Map<number, Round>();
  const rounds: Round[] = [];
  let pending: Round | null = null;
  let postingProbeFor: Round | null = null;
  let finished = 0;

  let resolveDone!: () => void;
  let rejectDone!: (error: unknown) => void;
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  const postProbe = (round: Round): void => {
    postingProbeFor = round;
    try {
      pbkdf2('p', 's', 1, 32, 'sha256', (error) => {
        if (error) rejectDone(error);
        else if (round.doneBeforeProbe === 0) resolveDone();
        else if (++finished >= target && burstToRound.size === 0) resolveDone();
      });
    } finally {
      postingProbeFor = null;
    }
  };

  let stop = () => {};
  const hook = createHook({
    init(id, type) {
      if (type !== 'PBKDF2REQUEST') return;
      if (postingProbeFor) {
        probeToRound.set(id, postingProbeFor);
        return;
      }
      if (!pending) {
        const round: Round = { burstDone: 0, doneBeforeProbe: null };
        pending = round;
        rounds.push(round);
        if (rounds.length >= target) stop();
        queueMicrotask(() => {
          pending = null;
          postProbe(round);
        });
      }
      burstToRound.set(id, pending);
    },
    before(id) {
      const burstRound = burstToRound.get(id);
      if (burstRound) {
        burstToRound.delete(id);
        burstRound.burstDone++;
        if (finished >= target && burstToRound.size === 0) resolveDone();
      }
      const probeRound = probeToRound.get(id);
      if (probeRound) {
        probeToRound.delete(id);
        probeRound.doneBeforeProbe = probeRound.burstDone;
      }
    },
  });

  hook.enable();
  try {
    stop = refreshPoolWaiters(vi.fn<DaemonLog>(), { platform: 'darwin', threads, intervalMs: 50 });
    await done;
  } finally {
    stop();
    hook.disable();
  }

  expect(rounds.length).toBeGreaterThan(0);
  for (const round of rounds) {
    expect(round.doneBeforeProbe).toBeGreaterThanOrEqual(1);
  }
  expect(rounds).toHaveLength(target);
  const overlapping = rounds.filter((round) => (round.doneBeforeProbe ?? 0) < threads).length;
  expect(overlapping).toBeGreaterThanOrEqual(threads > 1 ? Math.ceil(target / 2) : 0);
});
