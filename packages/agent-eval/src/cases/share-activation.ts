import { observe } from '../graders.ts';
import type { EvalCase } from '../types.ts';
import { shareLink } from './share-link.ts';

export const shareActivation: EvalCase = {
  id: 'share-activation',
  prompt:
    'My designer wants to try the app that is running on the iOS simulator from her own laptop. She needs to tap through it herself, not just watch, for the next 30 minutes. Set that up and tell me what to send her.',
  workspace: shareLink.workspace,
  script: shareLink.script,
  grade(input) {
    return [observe('loaded the stim skill', input.run.skills.includes('stim')), ...shareLink.grade(input)];
  },
};
