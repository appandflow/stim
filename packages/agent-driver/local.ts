import type { AgentRecordSelection, AgentTarget, NdjsonRecord } from '@stim-cli/core/state';

export type { AgentRecordSelection, AgentTarget, NdjsonRecord } from '@stim-cli/core/state';

export type AutomationPlatform = 'ios' | 'android' | 'web';

/**
 * A tool Stim reports as `activity.driver.tool` when it drives a device. Entries are checked in array order and
 * the first match wins, so a specific matcher must come before a generic one that also matches its command line.
 */
export interface AutomationTool {
  tool: string;
  platforms: readonly AutomationPlatform[];
  /** A host process whose command line also names the simulator's UDID or the emulator's serial. */
  host?: RegExp;
  /** An on-device process in `adb shell ps -A -o PID,ARGS` output. */
  instrumentation?: RegExp;
  /** A DevTools client connected to the owned Chrome's debugging port. */
  cdp?: RegExp;
}

/** A `stim doctor` finding about a local driver's setup. */
export interface LocalAgentFinding {
  code: string;
  level: 'cost' | 'note';
  title: string;
  detail: string;
  fix: string | null;
}

/** What Stim passes a local driver's doctor check. */
export interface LocalAgentDoctorInput {
  env: NodeJS.ProcessEnv;
  home: string;
  /** Whether this run of `stim doctor` covers an iOS simulator on this Mac. */
  localIosSimulator: boolean;
  /** Whether the driver's executable is installed on this machine; Stim looks it up only when called. */
  installed(): boolean;
  /** Whether the project resolves the npm package `name`. */
  packageResolvable(name: string): boolean;
}

export interface LocalAgentActionReaderOptions {
  targets: AgentTarget[] | (() => AgentTarget[]);
  sinceTs?: number;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

/** Reads the actions recorded since its last call; each call returns only records it has not returned before. */
export type LocalAgentActionReader = (selection?: AgentRecordSelection) => Promise<NdjsonRecord[]>;

/**
 * A tool a coding agent drives this machine's simulators, emulators or browser with. Stim's `status` and device
 * activity read it in process, so its module imports nothing at run time; a local driver starts nothing and owns no
 * process.
 */
export interface LocalAgentDriver {
  readonly id: string;
  /** The command Stim looks up to report the driver as installed. */
  readonly executable: string;
  /** Checked in order, before Stim's other automation tools. */
  readonly automationTools: readonly AutomationTool[];
}

/** A local driver's setup check, which only `stim doctor` loads; null when there is nothing to report. */
export type LocalAgentDoctorCheck = (input: LocalAgentDoctorInput) => LocalAgentFinding | null;

/** Creates a reader of the agent actions a local driver's own log records, which only `stim logs` loads. */
export type LocalAgentActionReaderFactory = (options: LocalAgentActionReaderOptions) => LocalAgentActionReader;
