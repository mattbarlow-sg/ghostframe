/**
 * Records Pi Durable agents: a checkpoint when a tool call ends and when a
 * round of tool calls ends, never by the clock.
 *
 * Unlike the watcher's recorder this one takes no guess at who changed a
 * file. The agent whose tool call just ended is credited with what changed
 * since the last checkpoint of the checkout, and when another agent had a
 * tool running in the same checkout meanwhile, the event says the credit is
 * shared. Several agents can work in one checkout, and several checkouts can
 * be recorded at once.
 *
 * Every call here may be repeated after a crash: a tool call and a round are
 * each recorded once, by their ids.
 */
import { createHash } from 'node:crypto'
import path from 'node:path'
import type { Checkpoint, ConversationPoint, ForkResult, Run, RunEvent, TreeRef } from '../../shared/types.js'
import * as G from '../git/index.js'
import {
  appendEvent,
  ensureLayout,
  ghostHome,
  listCheckpoints,
  listRuns,
  loadCheckpoint,
  loadRun,
  newId,
  saveCheckpoint,
  saveRun,
} from '../storage/index.js'
import { TreeStore } from '../tree/index.js'
import { bus } from '../core/bus.js'
import { extractHosts, flagSensitive } from '../core/sensitive.js'

interface Inflight {
  agent: string
  /** Agents that had a call running in this checkout at some time during this one. */
  overlapped: Set<string>
}

interface Recording {
  run: Run
  /** The newest checkpoint of the checkout: what the next one is compared with. */
  last: TreeRef
  inflight: Map<string, Inflight>
  /** Ids of the checkpoints already written, so a repeat writes nothing. */
  written: Set<string>
}

export interface ToolStart {
  workspace: string
  agent: string
  callId: string
}

export interface ToolEnd {
  workspace: string
  /** The name the timeline shows for the agent. */
  agent: string
  conversationId: string
  callId: string
  toolName: string
  /** One line that says what the call was for. */
  summary?: string
  command?: string
  isError?: boolean
}

export interface RoundEnd {
  workspace: string
  agent: string
  conversationId: string
  assistantEntryId: string
  resultEntryIds: string[]
}

export function treeStoreDir(): string {
  return path.join(ghostHome(), 'trees.git')
}

/** The folder a fork's workspace is written to when none is given. */
export function workspacesDir(): string {
  return path.join(ghostHome(), 'workspaces')
}

function stableId(prefix: string, ...parts: string[]): string {
  return `${prefix}_${createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 16)}`
}

export class PiRecorder {
  private readonly recordings = new Map<string, Recording>()
  /** One thing at a time for a checkout, so "since the last checkpoint" means something. */
  private readonly lines = new Map<string, Promise<unknown>>()
  private store: TreeStore | undefined

  private trees(): TreeStore {
    // Made on first use, so GHOSTFRAME_HOME is read when recording begins.
    this.store ??= new TreeStore(treeStoreDir())
    return this.store
  }

  private inLine<T>(root: string, work: () => Promise<T>): Promise<T> {
    const before = this.lines.get(root) ?? Promise.resolve()
    const next = before.catch(() => undefined).then(work)
    this.lines.set(root, next)
    return next
  }

  private async emit(runId: string, event: RunEvent): Promise<void> {
    await appendEvent(runId, event)
    bus.publish({ type: 'event', runId, event })
  }

  /** The run that records a checkout, begun or picked up again. */
  async open(
    workspace: string,
    opts: { title?: string; parentRunId?: string; forkedFromCheckpointId?: string } = {},
  ): Promise<Run> {
    const root = await G.repoRoot(workspace)
    return (await this.inLine(root, () => this.recording(root, opts))).run
  }

  private async recording(
    root: string,
    opts: { title?: string; parentRunId?: string; forkedFromCheckpointId?: string } = {},
  ): Promise<Recording> {
    const known = this.recordings.get(root)
    if (known) return known
    await ensureLayout()

    // A run left open by a process that stopped is picked up where it was.
    const open = (await listRuns()).find(
      (run) => run.source === 'pi-durable' && run.status === 'recording' && run.repoPath === root,
    )
    if (open) {
      const checkpoints = (await listCheckpoints(open.id)).filter((cp) => cp.tree)
      const last = checkpoints[checkpoints.length - 1]?.tree
      if (last && (await this.trees().has(last.commit))) {
        const recording: Recording = {
          run: open,
          last,
          inflight: new Map(),
          written: new Set(checkpoints.map((cp) => cp.id)),
        }
        this.recordings.set(root, recording)
        return recording
      }
    }

    const [branch, head] = await Promise.all([G.currentBranch(root), G.headCommit(root)])
    const run: Run = {
      id: newId('run'),
      repoPath: root,
      repoName: path.basename(root),
      branch,
      headCommit: head,
      startedAt: Date.now(),
      status: 'recording',
      source: 'pi-durable',
      ...(opts.title ? { title: opts.title } : {}),
      ...(opts.parentRunId ? { parentRunId: opts.parentRunId } : {}),
      ...(opts.forkedFromCheckpointId ? { forkedFromCheckpointId: opts.forkedFromCheckpointId } : {}),
    }
    await saveRun(run)

    const eventId = newId('evt')
    const id = newId('cp')
    const tree = await this.trees().capture(root, { name: `${run.id}/${id}`, message: `ghostframe baseline ${run.id}` })
    const baseline: Checkpoint = {
      id,
      runId: run.id,
      eventId,
      timestamp: Date.now(),
      gitHead: tree.head,
      branch: tree.branch,
      trackedPatch: '',
      untrackedFiles: [],
      label: 'Baseline at recording start',
      tree,
      boundary: 'baseline',
    }
    await saveCheckpoint(baseline)
    await this.emit(run.id, {
      id: eventId,
      runId: run.id,
      type: 'run_start',
      timestamp: run.startedAt,
      label: 'Recording started',
      gitHead: head,
      branch,
      checkpointId: baseline.id,
    })

    const recording: Recording = { run, last: tree, inflight: new Map(), written: new Set([id]) }
    this.recordings.set(root, recording)
    bus.publish({ type: 'run', run })
    bus.publish({ type: 'runs-changed' })
    return recording
  }

  /**
   * A tool call is about to run. Notes which agents are at work in the
   * checkout together; writes nothing. Safe to call again for the same call.
   */
  async toolStarted(input: ToolStart): Promise<void> {
    const root = await G.repoRoot(input.workspace)
    const recording = await this.inLine(root, () => this.recording(root))
    if (recording.inflight.has(input.callId)) return
    const mine: Inflight = { agent: input.agent, overlapped: new Set() }
    for (const other of recording.inflight.values()) {
      if (other.agent === input.agent) continue
      other.overlapped.add(input.agent)
      mine.overlapped.add(other.agent)
    }
    recording.inflight.set(input.callId, mine)
  }

  /**
   * A tool call ended. Checkpoints the checkout and credits the agent with
   * what changed since the last checkpoint. Returns null when this call was
   * recorded before.
   */
  async toolDone(input: ToolEnd): Promise<RunEvent | null> {
    const root = await G.repoRoot(input.workspace)
    return this.inLine(root, async () => {
      const recording = await this.recording(root)
      const { run } = recording
      const mine = recording.inflight.get(input.callId)
      recording.inflight.delete(input.callId)
      // A call that began while this one ran overlapped it; one that ended
      // already told this one so in `toolStarted`.
      const overlapped = new Set(mine?.overlapped ?? [])
      for (const other of recording.inflight.values()) if (other.agent !== input.agent) overlapped.add(other.agent)

      const id = stableId('cp', run.id, input.conversationId, 'tool', input.callId)
      if (recording.written.has(id)) return null

      const before = recording.last
      const tree = await this.trees().capture(root, {
        name: `${run.id}/${id}`,
        message: `ghostframe tool ${input.toolName} ${input.callId}`,
        parent: before.commit,
      })
      const [changes, diff] = await Promise.all([
        this.trees().changes(before.tree, tree.tree),
        this.trees().diff(before.tree, tree.tree),
      ])

      const eventId = newId('evt')
      const timestamp = Date.now()
      const checkpoint: Checkpoint = {
        id,
        runId: run.id,
        eventId,
        timestamp,
        gitHead: tree.head,
        branch: tree.branch,
        trackedPatch: '',
        untrackedFiles: [],
        tree,
        boundary: 'tool',
        agent: input.agent,
      }
      await saveCheckpoint(checkpoint)
      recording.written.add(id)
      recording.last = tree

      const files = changes.map((change) => change.path)
      const sensitive = flagSensitive(files)
      const hosts = extractHosts(input.command)
      const shared = changes.length > 0 ? [...overlapped].sort() : []
      const event: RunEvent = {
        id: eventId,
        runId: run.id,
        type: 'agent_tool',
        timestamp,
        label: `${input.toolName}${input.summary ? `  ${oneLine(input.summary)}` : ''}`,
        toolName: input.toolName,
        ...(input.summary ? { toolSummary: input.summary } : {}),
        ...(files.length > 0 ? { files, changes, diff } : {}),
        checkpointId: id,
        gitHead: tree.head,
        branch: tree.branch,
        ...(input.command ? { command: input.command } : {}),
        ...(input.isError ? { exitCode: 1 } : {}),
        agent: input.agent,
        conversationId: input.conversationId,
        toolCallId: input.callId,
        ...(shared.length > 0 ? { sharedWith: shared } : {}),
        ...(sensitive.length > 0 ? { sensitivePaths: sensitive } : {}),
        ...(hosts.length > 0 ? { hosts } : {}),
      }
      await this.emit(run.id, event)
      return event
    })
  }

  /**
   * Every tool of a round ended, and its results are in the conversation.
   * Writes the checkpoint a conversation can be forked at: these files, and
   * the round's last result entry. A repeat returns the one already written.
   */
  async roundDone(input: RoundEnd): Promise<Checkpoint> {
    const root = await G.repoRoot(input.workspace)
    return this.inLine(root, async () => {
      const recording = await this.recording(root)
      const { run } = recording
      const id = stableId('cp', run.id, input.conversationId, 'round', input.assistantEntryId)
      if (recording.written.has(id)) {
        const kept = await loadCheckpoint(run.id, id)
        if (kept) return kept
      }

      const tree = await this.trees().capture(root, {
        name: `${run.id}/${id}`,
        message: `ghostframe round ${input.conversationId} ${input.assistantEntryId}`,
        parent: recording.last.commit,
      })
      const conversation: ConversationPoint = {
        conversationId: input.conversationId,
        assistantEntryId: input.assistantEntryId,
        resultEntryIds: [...input.resultEntryIds],
        forkEntryId: input.resultEntryIds[input.resultEntryIds.length - 1] ?? input.assistantEntryId,
      }
      const eventId = newId('evt')
      const checkpoint: Checkpoint = {
        id,
        runId: run.id,
        eventId,
        timestamp: Date.now(),
        gitHead: tree.head,
        branch: tree.branch,
        trackedPatch: '',
        untrackedFiles: [],
        tree,
        boundary: 'round',
        conversation,
        agent: input.agent,
        label: `Round of ${input.agent}`,
      }
      await saveCheckpoint(checkpoint)
      recording.written.add(id)
      recording.last = tree
      await this.emit(run.id, {
        id: eventId,
        runId: run.id,
        type: 'checkpoint',
        timestamp: checkpoint.timestamp,
        label: `Round checkpoint (${input.resultEntryIds.length} tool ${input.resultEntryIds.length === 1 ? 'call' : 'calls'})`,
        checkpointId: id,
        agent: input.agent,
        conversationId: input.conversationId,
      })
      return checkpoint
    })
  }

  /** Ends the recording of a checkout. Its checkpoints are kept. */
  async close(workspace: string): Promise<Run | null> {
    const root = await G.repoRoot(workspace)
    return this.inLine(root, async () => {
      const recording = this.recordings.get(root)
      if (!recording) return null
      this.recordings.delete(root)
      return endRun(recording.run)
    })
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.recordings.keys()].map((root) => this.close(root).catch(() => null)))
  }

  /**
   * Writes a tree checkpoint out as a new workspace and begins a run that
   * records it, tied to the run it came from. The checkout the checkpoint was
   * taken in is not touched, and its recording goes on.
   */
  async fork(runId: string, checkpointId: string, opts: { dest?: string; title?: string } = {}): Promise<ForkResult> {
    const [run, checkpoint] = await Promise.all([loadRun(runId), loadCheckpoint(runId, checkpointId)])
    if (!run || !checkpoint) throw new Error(`There is no checkpoint ${checkpointId} in run ${runId}.`)
    if (!checkpoint.tree) {
      throw new Error(`Checkpoint ${checkpointId} is a patch, not a tree, so it has no workspace of its own to fork into.`)
    }
    const name = newId('fork')
    const dest = path.resolve(opts.dest ?? path.join(workspacesDir(), name))
    const made = await this.trees().materialise(checkpoint.tree, dest, {
      source: run.repoPath,
      branch: `ghostframe/${name}`,
    })
    const forked = await this.open(made.path, {
      title: opts.title ?? `Fork of ${run.title ?? run.repoName} @ ${checkpoint.id}`,
      parentRunId: run.id,
      forkedFromCheckpointId: checkpoint.id,
    })
    return {
      run: forked,
      fromCheckpointId: checkpoint.id,
      workspacePath: forked.repoPath,
      ...(checkpoint.conversation ? { forkEntryId: checkpoint.conversation.forkEntryId } : {}),
    }
  }
}

async function endRun(run: Run): Promise<Run> {
  const ended: Run = { ...run, status: 'completed', endedAt: Date.now() }
  await saveRun(ended)
  const event: RunEvent = {
    id: newId('evt'),
    runId: run.id,
    type: 'run_end',
    timestamp: ended.endedAt!,
    label: 'Recording stopped',
  }
  await appendEvent(run.id, event)
  bus.publish({ type: 'event', runId: run.id, event })
  bus.publish({ type: 'run', run: ended })
  bus.publish({ type: 'runs-changed' })
  return ended
}

/** The recorder of this process, shared by the extension and the daemon's routes. */
export const piRecorder = new PiRecorder()

/**
 * Ends a Pi Durable run by its id, whichever process recorded it. An agent
 * that is still at work in the checkout begins a new run at its next tool.
 */
export async function stopPiRun(runId: string): Promise<Run | null> {
  const run = await loadRun(runId)
  if (!run || run.source !== 'pi-durable') return null
  const closed = await piRecorder.close(run.repoPath).catch(() => null)
  if (closed && closed.id === run.id) return closed
  if (run.status !== 'recording') return run
  return endRun(run)
}

function oneLine(text: string, max = 120): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max - 1)}…`
}

