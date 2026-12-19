/**
 * The core by itself: a host's own ledger, no GhostFrame home, no daemon.
 */
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { localPlaceAt, memoryLedger, PiRecorder } from '../core/src/index.js'
import { cleanup, makeTempDir, makeTempHome, makeTempRepo } from './helpers/tmpRepo.js'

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
})
