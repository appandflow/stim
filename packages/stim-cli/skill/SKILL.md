---
name: stim
description: Use Stim to warm a new worktree and to build, launch, and inspect Expo, React Native, native Xcode, Android Gradle, Swift Package macOS, and Exact iOS apps. Load it right after creating or entering a worktree of such an app, with any tool, before the first typecheck, lint or test. Use for simulator, emulator, device and Metro workflows, showing an app's recent errors or logs, changing Stim settings for the user or the whole team such as the default simulator, handing a running app to UI automation or sharing it with someone on another computer, and running a project's tests (Jest, Vitest or any test command) without overloading a machine other agents share.
---

# Stim

Before using Stim, load the workflow guide from the installed CLI:

```bash
stim guide agent
```

If `stim` is not on PATH, run `npx stim guide agent`.

Follow the version-matched instructions it prints.

## Source

`stim` is the npm package built from https://github.com/appandflow/stim. Its GitHub Actions release workflow publishes every version with npm provenance, so the package page on npmjs.com links each version to the commit and workflow run that built it. The guide is documentation shipped inside the installed package version.
