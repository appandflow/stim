import { runAgentDriverContract } from 'stim/plugin';

export const id = 'imports-stim';

export const platforms = ['ios'];

export function available() {
  return Boolean(runAgentDriverContract);
}
