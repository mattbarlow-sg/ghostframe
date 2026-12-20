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
import { randomUUID } from 'node:crypto'
import type { Checkpoint, ConversationPoint, ForkResult, RewindResult, Run, RunEvent, TreeRef } from './types.js'
import { TreeStore } from './tree.js'
import { LOCAL, type Place } from './place.js'
import { extractHosts, flagSensitive } from './sensitive.js'

/**
 * Where a host keeps what is recorded. GhostFrame's daemon keeps JSON files
 * under its home; a host with a storage of its own gives a ledger over that.
 * Every call may be repeated after a crash, so a save of the same id replaces.
 */
export interface Ledger {
  /** The run still recording this checkout, with its checkpoints, oldest first. */
  findOpen(root: string, placeId: string): Promise<{ run: Run; checkpoints: Checkpoint[] } | null>
  loadRun(runId: string): Promise<Run | null>
  loadCheckpoint(runId: string, checkpointId: string): Promise<Checkpoint | null>
  saveRun(run: Run): Promise<void>
  saveCheckpoint(checkpoint: Checkpoint): Promise<void>
  appendEvent(runId: string, event: RunEvent): Promise<void>
}

export interface PiRecorderOptions {
  ledger: Ledger
  /**
   * This machine as a place: where its tree store and its forks' workspaces
   * go. Left out by a host that records no checkout on its own machine: a
   * checkout given with no place is then refused.
   */
  local?: Place
  /**
   * Whether an event keeps the text of its diff. Default true. A host that
   * keeps events somewhere small says false and reads a diff from the trees
   * when it is asked for (`diff`).
   */
  keepDiffs?: boolean
}

export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`
}

interface Inflight {
  agent: string
  /** Agents that had a call running in this checkout at some time during this one. */
  overlapped: Set<string>
}

interface Recording {
  place: Place
  trees: TreeStore
  root: string
  run: Run
  /** The newest checkpoint of the checkout: what the next one is compared with. */
  last: TreeRef
  inflight: Map<string, Inflight>
  /** Ids of the checkpoints already written, so a repeat writes nothing. */
  written: Set<string>
}

/** Where a checkout is: its path, and the place it lives in when that is not this machine. */
export interface Where {
  workspace: string
  /** Default: this machine. */
  place?: Place
}

export interface ToolStart extends Where {
  agent: string
  callId: string
}

export interface ToolEnd extends Where {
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

export interface RoundEnd extends Where {
  agent: string
  conversationId: string
  assistantEntryId: string
  resultEntryIds: string[]
}

function stableId(prefix: string, ...parts: string[]): string {
  return `${prefix}_${createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 16)}`
}

export class PiRecorder {
  private readonly recordings = new Map<string, Recording>()
  /** One thing at a time for a checkout, so "since the last checkpoint" means something. */
  private readonly lines = new Map<string, Promise<unknown>>()
  private readonly stores = new Map<string, TreeStore>()
  /** The places this process was shown, so a run can be forked or closed by its id. */
  private readonly places = new Map<string, Place>()
  private readonly roots = new Map<string, string>()
  readonly ledger: Ledger
  readonly local: Place | undefined
  private readonly keepDiffs: boolean

  constructor(options: PiRecorderOptions) {
    this.ledger = options.ledger
    this.local = options.local
    this.keepDiffs = options.keepDiffs ?? true
    if (options.local) this.places.set(LOCAL, options.local)
  }

  private trees(place: Place): TreeStore {
    this.places.set(place.id, place)
    // Keyed by the store too: the local one moves with GHOSTFRAME_HOME.
    const key = `${place.id}\0${place.store}`
    let store = this.stores.get(key)
    if (!store) this.stores.set(key, (store = new TreeStore(place.store, place)))
    return store
  }

  private async rootOf(where: Where): Promise<{ place: Place; root: string; key: string }> {
    const place = where.place ?? this.local
    if (!place) throw new Error(`No place was given for ${where.workspace}, and this recorder records nothing on its own machine.`)
    // A checkout's top does not move: asked once for each folder, not at every tool call.
    const asked = `${place.id}\0${where.workspace}`
    let root = this.roots.get(asked)
    if (!root) {
      root = (await place.git(['rev-parse', '--show-toplevel'], { cwd: where.workspace })).stdout.trim()
      this.roots.set(asked, root)
    }
    return { place, root, key: `${place.id}\0${root}` }
  }

  private inLine<T>(key: string, work: () => Promise<T>): Promise<T> {
    const before = this.lines.get(key) ?? Promise.resolve()
    const next = before.catch(() => undefined).then(work)
    this.lines.set(key, next)
    return next
  }

  private async emit(runId: string, event: RunEvent): Promise<void> {
    await this.ledger.appendEvent(runId, event)
  }

  /** The run that records a checkout, begun or picked up again. */
  async open(
    workspace: string | Where,
    opts: { title?: string; parentRunId?: string; forkedFromCheckpointId?: string } = {},
  ): Promise<Run> {
    const at = await this.rootOf(typeof workspace === 'string' ? { workspace } : workspace)
    return (await this.inLine(at.key, () => this.recording(at, opts))).run
  }

  private async recording(
    at: { place: Place; root: string; key: string },
    opts: { title?: string; parentRunId?: string; forkedFromCheckpointId?: string } = {},
  ): Promise<Recording> {
    const { place, root } = at
    const known = this.recordings.get(at.key)
    if (known) return known
    const trees = this.trees(place)

    // A run left open by a process that stopped is picked up where it was.
    const found = await this.ledger.findOpen(root, place.id)
    const open = found?.run
    if (found && open) {
      const checkpoints = found.checkpoints.filter((cp) => cp.tree)
      const last = checkpoints[checkpoints.length - 1]?.tree
      if (last && (await trees.has(last.commit))) {
        const recording: Recording = {
          place,
          trees,
          root,
          run: open,
          last,
          inflight: new Map(),
          written: new Set(checkpoints.map((cp) => cp.id)),
        }
        this.recordings.set(at.key, recording)
        return recording
      }
    }

    const [branchOut, headOut] = await Promise.all([
      place.git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root, allowFailure: true }),
      place.git(['rev-parse', '--verify', '-q', 'HEAD'], { cwd: root, allowFailure: true }),
    ])
    const branch = (branchOut.exitCode === 0 && branchOut.stdout.trim()) || 'HEAD'
    const head = headOut.exitCode === 0 ? headOut.stdout.trim() : ''
    const run: Run = {
      id: newId('run'),
      repoPath: root,
      repoName: root.split(/[\\/]/).filter(Boolean).pop() ?? root,
      branch,
      headCommit: head,
      startedAt: Date.now(),
      status: 'recording',
      source: 'pi-durable',
      ...(place.id === LOCAL ? {} : { place: place.id }),
      ...(opts.title ? { title: opts.title } : {}),
      ...(opts.parentRunId ? { parentRunId: opts.parentRunId } : {}),
      ...(opts.forkedFromCheckpointId ? { forkedFromCheckpointId: opts.forkedFromCheckpointId } : {}),
    }
    await this.ledger.saveRun(run)

    const eventId = newId('evt')
    const id = newId('cp')
    const tree = await trees.capture(root, { name: `${run.id}/${id}`, message: `ghostframe baseline ${run.id}` })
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
    await this.ledger.saveCheckpoint(baseline)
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

    const recording: Recording = { place, trees, root, run, last: tree, inflight: new Map(), written: new Set([id]) }
    this.recordings.set(at.key, recording)
    return recording
  }

  /**
   * A tool call is about to run. Notes which agents are at work in the
   * checkout together; writes nothing. Safe to call again for the same call.
   */
  async toolStarted(input: ToolStart): Promise<void> {
    const at = await this.rootOf(input)
    const recording = await this.inLine(at.key, () => this.recording(at))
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
    const at = await this.rootOf(input)
    return this.inLine(at.key, async () => {
      const recording = await this.recording(at)
      const { run, trees, root } = recording
      const mine = recording.inflight.get(input.callId)
      recording.inflight.delete(input.callId)
      // A call that began while this one ran overlapped it; one that ended
      // already told this one so in `toolStarted`.
      const overlapped = new Set(mine?.overlapped ?? [])
      for (const other of recording.inflight.values()) if (other.agent !== input.agent) overlapped.add(other.agent)

      const id = stableId('cp', run.id, input.conversationId, 'tool', input.callId)
      if (recording.written.has(id)) return null

      const before = recording.last
      const tree = await trees.capture(root, {
        name: `${run.id}/${id}`,
        message: `ghostframe tool ${input.toolName} ${input.callId}`,
        parent: before.commit,
      })
      const [changes, diff] = await Promise.all([
        trees.changes(before.tree, tree.tree),
        this.keepDiffs ? trees.diff(before.tree, tree.tree) : '',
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
      await this.ledger.saveCheckpoint(checkpoint)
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
        ...(files.length > 0 ? { files, changes, ...(this.keepDiffs ? { diff } : {}) } : {}),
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
    const at = await this.rootOf(input)
    return this.inLine(at.key, async () => {
      const recording = await this.recording(at)
      const { run, trees, root } = recording
      const id = stableId('cp', run.id, input.conversationId, 'round', input.assistantEntryId)
      if (recording.written.has(id)) {
        const kept = await this.ledger.loadCheckpoint(run.id, id)
        if (kept) return kept
      }

      const tree = await trees.capture(root, {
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
      await this.ledger.saveCheckpoint(checkpoint)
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
  async close(workspace: string | Where): Promise<Run | null> {
    const at = await this.rootOf(typeof workspace === 'string' ? { workspace } : workspace)
    return this.closeKey(at.key)
  }

  private closeKey(key: string): Promise<Run | null> {
    return this.inLine(key, async () => {
      const recording = this.recordings.get(key)
      if (!recording) return null
      this.recordings.delete(key)
      return this.endRun(recording.run)
    })
  }

  /** Ends a run this process records, without asking its place anything. */
  async closeRun(runId: string): Promise<Run | null> {
    for (const [key, recording] of this.recordings) if (recording.run.id === runId) return this.closeKey(key)
    return null
  }

  /**
   * Ends a run by its id, whichever process recorded it. An agent still at
   * work in the checkout begins a new run at its next tool.
   */
  async stop(runId: string): Promise<Run | null> {
    const closed = await this.closeRun(runId)
    if (closed) return closed
    const run = await this.ledger.loadRun(runId)
    if (!run || run.source !== 'pi-durable') return null
    return run.status === 'recording' ? this.endRun(run) : run
  }

  private async endRun(run: Run): Promise<Run> {
    const ended: Run = { ...run, status: 'completed', endedAt: Date.now() }
    await this.ledger.saveRun(ended)
    await this.ledger.appendEvent(run.id, {
      id: newId('evt'),
      runId: run.id,
      type: 'run_end',
      timestamp: ended.endedAt!,
      label: 'Recording stopped',
    })
    return ended
  }

  /**
   * What an event changed, as a diff a person can read: its checkpoint
   * against the one before it, whole or for one path. Empty when either is no
   * longer in the store.
   */
  async diff(runId: string, checkpointId: string, place?: Place, path?: string): Promise<string> {
    const [run, checkpoint] = await Promise.all([
      this.ledger.loadRun(runId),
      this.ledger.loadCheckpoint(runId, checkpointId),
    ])
    if (!run || !checkpoint?.tree) return ''
    const at = place ?? this.places.get(run.place ?? LOCAL)
    if (!at) throw new Error(`Run ${run.id} was recorded in the place "${run.place}", which this process cannot reach.`)
    return this.trees(at).diffOf(checkpoint.tree.commit, path)
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.recordings.keys()].map((key) => this.closeKey(key).catch(() => null)))
  }

  /**
   * Puts a tree checkpoint back over the checkout it was taken in: its files
   * and its branch, as they were (`TreeStore.restore`). The checkout as it was
   * just before is kept as a safety checkpoint first, so nothing is lost and
   * the rewind can be undone by rewinding to that one. The recording goes on:
   * the rewind is a `restore` event with what it changed, and the next tool
   * call is compared with the checkout as the rewind left it.
   *
   * Refused while a tool runs in the checkout: its work would be written over
   * under it. Unlike a tool call, a rewind is not recorded once by an id: a
   * person asks for it, and asking twice rewinds twice.
   */
  async rewind(runId: string, checkpointId: string, opts: { place?: Place } = {}): Promise<RewindResult> {
    const [run, checkpoint] = await Promise.all([
      this.ledger.loadRun(runId),
      this.ledger.loadCheckpoint(runId, checkpointId),
    ])
    if (!run || !checkpoint) throw new Error(`There is no checkpoint ${checkpointId} in run ${runId}.`)
    const target = checkpoint.tree
    if (!target) {
      throw new Error(`Checkpoint ${checkpointId} is a patch, not a tree, so this recorder cannot put it back.`)
    }
    if (opts.place && opts.place.id !== (run.place ?? LOCAL)) {
      throw new Error(
        `Run ${run.id} was recorded in the place "${run.place ?? LOCAL}", not "${opts.place.id}". Give the place it was recorded in.`,
      )
    }
    const place = opts.place ?? this.places.get(run.place ?? LOCAL)
    if (!place) {
      throw new Error(
        `Run ${run.id} was recorded in the place "${run.place}", which this process cannot reach. Rewind it from the process that records it.`,
      )
    }
    const at = await this.rootOf({ workspace: run.repoPath, place })
    return this.inLine(at.key, async () => {
      // The run that records the checkout now: the one the checkpoint is of, or a later one of the same checkout.
      const recording = await this.recording(at)
      const { trees, root } = recording
      if (recording.inflight.size > 0) {
        const busy = [...new Set([...recording.inflight.values()].map((each) => each.agent))].sort()
        throw new Error(`${busy.join(', ')} ${busy.length === 1 ? 'has' : 'have'} a tool running in ${root}. Nothing was put back. Rewind when it has ended.`)
      }
      const now = recording.run

      const safetyId = newId('cp')
      const safetyEvent = newId('evt')
      const safety = await trees.capture(root, {
        name: `${now.id}/${safetyId}`,
        message: `ghostframe before rewind to ${checkpoint.id}`,
        parent: recording.last.commit,
      })
      // Kept before a file is touched: what the rewind undoes can always be found again.
      await this.ledger.saveCheckpoint({
        id: safetyId,
        runId: now.id,
        eventId: safetyEvent,
        timestamp: Date.now(),
        gitHead: safety.head,
        branch: safety.branch,
        trackedPatch: '',
        untrackedFiles: [],
        safety: true,
        label: `Before rewinding to ${checkpoint.id}`,
        tree: safety,
      })
      recording.written.add(safetyId)
      recording.last = safety

      const { head } = await trees.restore(target, root, { safety })

      const id = newId('cp')
      const eventId = newId('evt')
      const after = await trees.capture(root, {
        name: `${now.id}/${id}`,
        message: `ghostframe rewind to ${checkpoint.id}`,
        parent: safety.commit,
      })
      const [changes, diff] = await Promise.all([
        trees.changes(safety.tree, after.tree),
        this.keepDiffs ? trees.diff(safety.tree, after.tree) : '',
      ])
      const timestamp = Date.now()
      await this.ledger.saveCheckpoint({
        id,
        runId: now.id,
        eventId,
        timestamp,
        gitHead: after.head,
        branch: after.branch,
        trackedPatch: '',
        untrackedFiles: [],
        label: `Rewound to ${checkpoint.id}`,
        tree: after,
      })
      recording.written.add(id)
      recording.last = after

      const files = changes.map((change) => change.path)
      const event: RunEvent = {
        id: eventId,
        runId: now.id,
        type: 'restore',
        timestamp,
        label: `Rewound to ${checkpoint.label ?? checkpoint.id}`,
        message: `The checkout was put back as checkpoint ${checkpoint.id} holds it.`,
        ...(files.length > 0 ? { files, changes, ...(this.keepDiffs ? { diff } : {}) } : {}),
        checkpointId: id,
        restoredFromCheckpointId: checkpoint.id,
        safetyCheckpointId: safetyId,
        restoredHead: head,
        gitHead: after.head,
        branch: after.branch,
      }
      await this.emit(now.id, event)
      return { run: now, fromCheckpointId: checkpoint.id, safetyCheckpointId: safetyId, checkpointId: id, head, event }
    })
  }

  /**
   * Writes a tree checkpoint out as a new workspace and begins a run that
   * records it, tied to the run it came from. The checkout the checkpoint was
   * taken in is not touched, and its recording goes on.
   */
  async fork(
    runId: string,
    checkpointId: string,
    opts: { dest?: string; title?: string; place?: Place; /** The new workspace's branch. Default `ghostframe/<an id>`. */ branch?: string } = {},
  ): Promise<ForkResult> {
    const [run, checkpoint] = await Promise.all([
      this.ledger.loadRun(runId),
      this.ledger.loadCheckpoint(runId, checkpointId),
    ])
    if (!run || !checkpoint) throw new Error(`There is no checkpoint ${checkpointId} in run ${runId}.`)
    if (!checkpoint.tree) {
      throw new Error(`Checkpoint ${checkpointId} is a patch, not a tree, so it has no workspace of its own to fork into.`)
    }
    if (opts.place && opts.place.id !== (run.place ?? LOCAL)) {
      throw new Error(
        `Run ${run.id} was recorded in the place "${run.place ?? LOCAL}", not "${opts.place.id}". Give the place it was recorded in.`,
      )
    }
    const place = opts.place ?? this.places.get(run.place ?? LOCAL)
    if (!place) {
      throw new Error(
        `Run ${run.id} was recorded in the place "${run.place}", which this process cannot reach. Fork it from the process that records it.`,
      )
    }
    const name = newId('fork')
    const dest =
      place.id === LOCAL
        ? path.resolve(opts.dest ?? path.join(place.workspaces, name))
        : (opts.dest ?? `${place.workspaces}/${name}`)
    const made = await this.trees(place).materialise(checkpoint.tree, dest, {
      source: run.repoPath,
      branch: opts.branch ?? `ghostframe/${name}`,
    })
    const forked = await this.open(
      { workspace: made.path, place },
      {
        title: opts.title ?? `Fork of ${run.title ?? run.repoName} @ ${checkpoint.id}`,
        parentRunId: run.id,
        forkedFromCheckpointId: checkpoint.id,
      },
    )
    return {
      run: forked,
      fromCheckpointId: checkpoint.id,
      workspacePath: forked.repoPath,
      ...(checkpoint.conversation ? { forkEntryId: checkpoint.conversation.forkEntryId } : {}),
    }
  }
}

function oneLine(text: string, max = 120): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max - 1)}…`
}

