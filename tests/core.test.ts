/**
 * The core by itself: a host's own ledger, no GhostFrame home, no daemon.
 */
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { localPlaceAt, memoryLedger, PiRecorder } from '../core/src/index.js'
import { cleanup, git, makeTempDir, makeTempHome, makeTempRepo } from './helpers/tmpRepo.js'

let home: string
let data: string
let repo: string

beforeAll(async () => {
  home = await makeTempHome('core')
  process.env.GHOSTFRAME_HOME = home
  data = await makeTempDir('core-data')
  repo = await makeTempRepo('core')
})

afterAll(async () => {
  await cleanup(home, data, repo)
})

describe('the core with a ledger of the host', () => {
  it('records into the ledger and the store the host gave, and nowhere else', async () => {
    const ledger = memoryLedger()
    const local = localPlaceAt({ store: () => path.join(data, 'trees.git'), workspaces: () => path.join(data, 'workspaces') })
    const recorder = new PiRecorder({ ledger, local, keepDiffs: false })

    await recorder.toolStarted({ workspace: repo, agent: 'tests', callId: 'c1' })
    await fs.writeFile(path.join(repo, 'src.txt'), 'changed by tests\n')
    const event = await recorder.toolDone({ workspace: repo, agent: 'tests', conversationId: '5', callId: 'c1', toolName: 'bash' })
    expect(event!.files).toEqual(['src.txt'])
    // The diff is not kept with the event; it is read from the trees when asked for.
    expect(event!.diff).toBeUndefined()
    expect(await recorder.diff(event!.runId, event!.checkpointId!)).toContain('+changed by tests')
    expect(await recorder.diff(event!.runId, event!.checkpointId!, undefined, 'src.txt')).toContain('+changed by tests')
    expect(await recorder.diff(event!.runId, event!.checkpointId!, undefined, 'README.md')).toBe('')
    // With no place of its own machine, a checkout given no place is refused.
    const away = new PiRecorder({ ledger: memoryLedger() })
    await expect(away.open(repo)).rejects.toThrow(/No place was given/)

    const round = await recorder.roundDone({ workspace: repo, agent: 'tests', conversationId: '5', assistantEntryId: '8', resultEntryIds: ['9'] })
    expect(ledger.runs.size).toBe(1)
    expect(ledger.checkpoints.get(event!.runId)!.map((cp) => cp.boundary)).toEqual(['baseline', 'tool', 'round'])
    expect(ledger.events.get(event!.runId)!.map((e) => e.type)).toEqual(['run_start', 'agent_tool', 'checkpoint'])

    // Another recorder over the same ledger goes on with the run, and repeats nothing.
    const again = new PiRecorder({ ledger, local, keepDiffs: false })
    expect(await again.toolDone({ workspace: repo, agent: 'tests', conversationId: '5', callId: 'c1', toolName: 'bash' })).toBeNull()
    expect((await again.roundDone({ workspace: repo, agent: 'tests', conversationId: '5', assistantEntryId: '8', resultEntryIds: ['9'] })).id).toBe(round.id)

    const fork = await again.fork(event!.runId, round.id)
    expect(fork.workspacePath!.startsWith(path.join(data, 'workspaces'))).toBe(true)
    expect(ledger.runs.get(fork.run.id)!.parentRunId).toBe(event!.runId)

    expect((await again.stop(event!.runId))!.status).toBe('completed')
    expect(ledger.events.get(event!.runId)!.at(-1)!.type).toBe('run_end')
    // Nothing was written under a GhostFrame home.
    expect(fsSync.readdirSync(home)).toEqual([])
  })

  it('rewinds a checkout to a checkpoint, keeps what it undid, and goes on recording', async () => {
    const work = await makeTempRepo('core-rewind')
    const ledger = memoryLedger()
    const local = localPlaceAt({ store: () => path.join(data, 'rewind.git'), workspaces: () => path.join(data, 'rewind-workspaces') })
    const recorder = new PiRecorder({ ledger, local, keepDiffs: false })
    const tool = (callId: string) => ({ workspace: work, agent: 'ada', conversationId: '5', callId, toolName: 'bash' })

    await recorder.toolStarted({ workspace: work, agent: 'ada', callId: 'c1' })
    await fs.writeFile(path.join(work, 'src.txt'), 'the first step\n')
    const first = await recorder.toolDone(tool('c1'))
    await recorder.toolStarted({ workspace: work, agent: 'ada', callId: 'c2' })
    await fs.writeFile(path.join(work, 'src.txt'), 'the second step\n')
    await fs.writeFile(path.join(work, 'extra.txt'), 'made by the second step\n')
    await recorder.toolDone(tool('c2'))

    // Refused while a tool runs in the checkout, and nothing is touched.
    await recorder.toolStarted({ workspace: work, agent: 'bo', callId: 'c3' })
    await expect(recorder.rewind(first!.runId, first!.checkpointId!)).rejects.toThrow(/bo has a tool running/)
    expect(await fs.readFile(path.join(work, 'src.txt'), 'utf8')).toBe('the second step\n')
    await recorder.toolDone({ ...tool('c3'), agent: 'bo' })

    const rewound = await recorder.rewind(first!.runId, first!.checkpointId!)
    expect(await fs.readFile(path.join(work, 'src.txt'), 'utf8')).toBe('the first step\n')
    expect(fsSync.existsSync(path.join(work, 'extra.txt'))).toBe(false)
    expect(rewound).toMatchObject({ fromCheckpointId: first!.checkpointId, head: 'same' })
    expect(rewound.event).toMatchObject({ type: 'restore', restoredFromCheckpointId: first!.checkpointId, safetyCheckpointId: rewound.safetyCheckpointId, checkpointId: rewound.checkpointId })
    expect([...rewound.event.changes!].sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: 'extra.txt', kind: 'unlink' },
      { path: 'src.txt', kind: 'change' },
    ])
    const kept = ledger.checkpoints.get(first!.runId)!
    expect(kept.find((cp) => cp.id === rewound.safetyCheckpointId)).toMatchObject({ safety: true })
    // What the rewind changed is read from the trees like any step's.
    expect(await recorder.diff(first!.runId, rewound.checkpointId, undefined, 'src.txt')).toContain('+the first step')

    // The next tool call is compared with the checkout as the rewind left it.
    await recorder.toolStarted({ workspace: work, agent: 'ada', callId: 'c4' })
    await fs.writeFile(path.join(work, 'other.txt'), 'another way\n')
    const next = await recorder.toolDone(tool('c4'))
    expect(next!.files).toEqual(['other.txt'])

    // Rewinding to the safety checkpoint undoes the rewind.
    await recorder.rewind(first!.runId, rewound.safetyCheckpointId)
    expect(await fs.readFile(path.join(work, 'src.txt'), 'utf8')).toBe('the second step\n')
    expect(await fs.readFile(path.join(work, 'extra.txt'), 'utf8')).toBe('made by the second step\n')
    expect(fsSync.existsSync(path.join(work, 'other.txt'))).toBe(false)

    await expect(recorder.rewind(first!.runId, 'cp_none')).rejects.toThrow(/no checkpoint/)

    // A fork may be given its branch.
    const fork = await recorder.fork(first!.runId, first!.checkpointId!, { dest: path.join(data, 'named-fork'), branch: 'hosts/own-name' })
    expect((await git(fork.workspacePath!, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()).toBe('hosts/own-name')
    expect(await fs.readFile(path.join(fork.workspacePath!, 'src.txt'), 'utf8')).toBe('the first step\n')
    await recorder.closeAll()
    await cleanup(work)
  })
})
