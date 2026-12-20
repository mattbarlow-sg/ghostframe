/**
 * Shared contract between the GhostFrame local daemon and the web UI.
 * Everything here is serialised as JSON, both over HTTP and on disk.
 */

export const TRACE_FORMAT = 'ghostframe'
export const TRACE_VERSION = 1

export type {
  Checkpoint,
  ConversationPoint,
  EventType,
  FileChange,
  ForkResult,
  RewindResult,
  Run,
  RunEvent,
  RunStatus,
  TreeRef,
  UntrackedEntry,
} from '../core/src/types.js'
import type { Checkpoint, Run, RunEvent } from '../core/src/types.js'

export interface RepoInfo {
  path: string
  name: string
  isGitRepo: boolean
  branch: string
  headCommit: string
  headCommitShort: string
  /** `clean` when the working tree has no modifications. */
  status: 'clean' | 'dirty'
  dirtyFileCount: number
  /** Present when the repository has no commits yet. */
  warning?: string
}

export interface RestoreResult {
  ok: boolean
  checkpointId: string
  safetyCheckpointId?: string
  restoredTracked: string[]
  restoredUntracked: string[]
  removedUntracked: string[]
  message: string
}

export interface RegressionAnalysis {
  /** Last checkpoint observed in a passing state. */
  lastGoodCheckpointId?: string
  /** First checkpoint observed in a failing state. */
  firstBadCheckpointId?: string
  /** Candidate checkpoints between the two, inclusive of the first bad one. */
  suspects: string[]
  summary: string
}

export interface TraceManifest {
  format: typeof TRACE_FORMAT
  version: number
  runId: string
  repoName: string
  repoPath: string
  branch: string
  headCommit: string
  createdAt: number
}

export interface RunDetail {
  run: Run
  events: RunEvent[]
  checkpoints: Checkpoint[]
}

/** Server-sent event payloads pushed to the UI. */
export type StreamMessage =
  | { type: 'event'; runId: string; event: RunEvent }
  | { type: 'run'; run: Run }
  | { type: 'runs-changed' }
  | { type: 'hello'; serverStartedAt: number }
