/** Facts about the directory the guide runs in that change what a topic tells the agent. */
export interface GuideContext {
  /** Claude Code's WorktreeCreate hook made this worktree, so the agent leaves it with ExitWorktree. */
  claudeHookWorktree?: boolean;
}

export interface GuideSection {
  summary: string;
  aliases?: string[];
  separator?: string;
  context?: string;
  body: (context?: GuideContext) => string;
}

export interface GuideTopic {
  summary: string;
  sectionHint?: string;
  absentSection?: (section: string, known: string[]) => string | null;
  body?: (context?: GuideContext) => string;
  preamble?: () => string;
  sections?: Record<string, GuideSection>;
}
