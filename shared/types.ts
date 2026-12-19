/**
 * Shared contract between the GhostFrame local daemon and the web UI.
 * Everything here is serialised as JSON, both over HTTP and on disk.
 */

export const TRACE_FORMAT = 'ghostframe'
export const TRACE_VERSION = 1

export type RunStatus = 'recording' | 'completed' | 'failed'

export interface Run {
  id: string
  /** Absolute path of the repository this run was recorded against. */
  repoPath: string
  repoName: string
  branch: string
  headCommit: string
  startedAt: number
  endedAt?: number
  status: RunStatus
  /** Optional human label. Falls back to a timestamp in the UI. */
  title?: string
  parentRunId?: string
  forkedFromCheckpointId?: string
  /** True when the run came from an imported .ghost archive. */
  imported?: boolean
  /** Imported runs whose repoPath no longer resolves are read-only. */
  readOnly?: boolean
  /**
   * What records the run. Absent: the file watcher. `pi-durable`: the Pi
   * Durable extension, which checkpoints at tool and round boundaries and
   * lets several agents work in the one checkout.
   */
  source?: 'pi-durable'
  /**
   * Where the checkout lives when it is not on this machine, for example a
   * container's name. `repoPath` is then a path in that place, and only the
   * process that records the run can reach it.
   */
  place?: string
}

/** A checkpoint's files as one git tree in GhostFrame's own store. */
export interface TreeRef {
  commit: string
  tree: string
  /** The workspace's HEAD at capture; empty before a first commit. */
  head: string
  branch: string
  /** The ref in the store that keeps the commit. */
  ref: string
  /** Untracked files left out because of their size. */
  skipped?: string[]
}

/** Where in a Pi Durable conversation a checkpoint was taken. */
export interface ConversationPoint {
  conversationId: string
  /** The model response that made the round's tool calls. */
  assistantEntryId: string
  /** The round's tool results, in call order. */
  resultEntryIds: string[]
  /**
   * The entry to fork the conversation at: the round's last result, so the
   * fork has seen exactly what the files of this checkpoint hold.
   */
  forkEntryId: string
}

export type EventType =
  | 'run_start'
  /** A human instruction handed to a coding agent. Anchors a turn. */
  | 'prompt'
  /** A tool the coding agent invoked (Edit, Read, Bash, …). */
  | 'agent_tool'
  | 'file_change'
  | 'checkpoint'
  | 'shell'
  | 'test'
  | 'error'
  | 'restore'
  | 'run_end'

export interface FileChange {
  path: string
  kind: 'add' | 'change' | 'unlink'
}

export interface RunEvent {
  id: string
  runId: string
  type: EventType
  timestamp: number
  /** Short one-line label rendered in the timeline. */
  label: string
  /** Paths touched by this event, repo-relative. */
  files?: string[]
  changes?: FileChange[]
  /** Unified git diff captured at the moment of the event. */
  diff?: string
  checkpointId?: string
  gitHead?: string
  branch?: string
  /** shell / test events */
  command?: string
  stdout?: string
  stderr?: string
  exitCode?: number
  durationMs?: number
  /** error / restore events */
  message?: string
  /** restore events: the checkpoint the workspace was rolled back to. */
  restoredFromCheckpointId?: string
  /** restore events: the safety backup taken before the rollback. */
  safetyCheckpointId?: string

  // --- coding-agent attribution ------------------------------------------
  /** prompt events: what the human actually asked for. */
  prompt?: string
  /** agent_tool events: the tool name as the agent reported it. */
  toolName?: string
  /** agent_tool events: a one-line rendering of the tool's target. */
  toolSummary?: string
  /**
   * Groups every event caused by one instruction. Set on the prompt event and
   * on everything that follows it until the next prompt.
   */
  turnId?: string
  /** Which agent produced this, e.g. `claude-code`. */
  agent?: string
  agentSessionId?: string
  /** Pi Durable: the conversation the event belongs to. */
  conversationId?: string
  /** Pi Durable: the id of the tool call. */
  toolCallId?: string
  /**
   * Other agents that had a tool running in the same checkout while this one
   * ran. The files of this event may hold their work too: the credit is
   * shared, and the timeline must not say otherwise.
   */
  sharedWith?: string[]
  /** Touched paths that look like credentials. */
  sensitivePaths?: string[]
  /** Remote hosts that appeared in a command the agent ran. */
  hosts?: string[]
}

export interface UntrackedEntry {
  /** Repo-relative path of the file. */
  path: string
  /** Path of the stored copy, relative to the checkpoint directory. */
  contentPath: string
  mode?: number
  /** sha256 of the content. Lets identical bodies be stored once per run. */
  sha256?: string
}

export interface Checkpoint {
  id: string
  runId: string
  eventId: string
  timestamp: number
  gitHead: string
  branch: string
  /** `git diff <head> --binary` of tracked files at capture time. */
  trackedPatch: string
  untrackedFiles: UntrackedEntry[]
  /** Set on checkpoints created automatically right before a restore. */
  safety?: boolean
  label?: string
  /**
   * Set on a tree checkpoint, whose files are a git tree in the store.
   * `trackedPatch` and `untrackedFiles` are empty then.
   */
  tree?: TreeRef
  /** `tool`: after one tool call. `round`: after every tool of a round. */
  boundary?: 'baseline' | 'tool' | 'round'
  /** Set on a round checkpoint: the point a conversation can be forked at. */
  conversation?: ConversationPoint
  /** The agent whose tool call or round this checkpoint closes. */
  agent?: string
}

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

export interface ForkResult {
  run: Run
  /** Absent for a tree checkpoint: nothing was overwritten, so nothing was backed up. */
  safetyCheckpointId?: string
  fromCheckpointId: string
  /** Set for a tree checkpoint: the new, independent workspace. */
  workspacePath?: string
  /** Set when the checkpoint closes a round: the entry to fork the conversation at. */
  forkEntryId?: string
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
