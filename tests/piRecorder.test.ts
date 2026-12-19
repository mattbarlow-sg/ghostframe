import fs from 'node:fs/promises'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { RunDetail } from '../shared/types.js'
import { cleanup, git, makeTempHome, makeTempRepo } from './helpers/tmpRepo.js'

let home: string
let repo: string
let app: FastifyInstance
let recorder: import('../server/pi/recorder.js').PiRecorder
let PiRecorder: typeof import('../server/pi/recorder.js').PiRecorder

const detail = async (id: string) => (await app.inject({ method: 'GET', url: `/api/runs/${id}` })).json() as RunDetail
const tool = (agent: string, callId: string, extra: Record<string, unknown> = {}) => ({
  workspace: repo,
  agent,
  conversationId: `conv-${agent}`,
  callId,
  toolName: 'bash',
  ...extra,
})

beforeAll(async () => {
  home = await makeTempHome('pi')
  process.env.GHOSTFRAME_HOME = home
  repo = await makeTempRepo('pi')
  const { buildApp } = await import('../server/app.js')
  app = await buildApp()
  ;({ PiRecorder } = await import('../server/pi/recorder.js'))
  recorder = (await import('../server/pi/recorder.js')).piRecorder
})

afterAll(async () => {
  await recorder.closeAll()
  await app?.close()
  await cleanup(home, repo)
})

describe('recording Pi Durable agents', () => {
  it('checkpoints at the end of a tool call and credits the agent that made it', async () => {
    await recorder.toolStarted({ workspace: repo, agent: 'ada', callId: 'c1' })
    await fs.writeFile(path.join(repo, 'src.txt'), 'ada was here\n')
    const event = await recorder.toolDone(tool('ada', 'c1', { summary: 'edit src', command: 'echo ada > src.txt' }))
    expect(event).toMatchObject({ type: 'agent_tool', agent: 'ada', files: ['src.txt'], toolCallId: 'c1' })
    expect(event!.diff).toContain('+ada was here')
    expect(event!.sharedWith).toBeUndefined()

    // A call that changed nothing is recorded with no files to its name.
    await recorder.toolStarted({ workspace: repo, agent: 'ada', callId: 'c2' })
    const quiet = await recorder.toolDone(tool('ada', 'c2'))
    expect(quiet!.files).toBeUndefined()
  })

  it('records a tool call once, however often it is reported', async () => {
    expect(await recorder.toolDone(tool('ada', 'c1'))).toBeNull()
    const run = await recorder.open(repo)
    expect((await detail(run.id)).events.filter((e) => e.toolCallId === 'c1')).toHaveLength(1)
  })

  it('says the credit is shared when two agents had tools running in one checkout', async () => {
    await recorder.toolStarted({ workspace: repo, agent: 'ada', callId: 'c3' })
    await recorder.toolStarted({ workspace: repo, agent: 'bo', callId: 'd1' })
    await fs.writeFile(path.join(repo, 'ada.txt'), 'a\n')
    await fs.writeFile(path.join(repo, 'bo.txt'), 'b\n')
    const first = await recorder.toolDone(tool('ada', 'c3'))
    // Both files were on disk when ada's call ended: nobody can say whose they are.
    expect(first!.files).toEqual(['ada.txt', 'bo.txt'])
    expect(first!.sharedWith).toEqual(['bo'])

    await fs.writeFile(path.join(repo, 'bo.txt'), 'b again\n')
    const second = await recorder.toolDone(tool('bo', 'd1'))
    expect(second!.files).toEqual(['bo.txt'])
    expect(second!.sharedWith).toEqual(['ada'])

    // Alone again, the credit is bo's alone.
    await recorder.toolStarted({ workspace: repo, agent: 'bo', callId: 'd2' })
    await fs.writeFile(path.join(repo, 'bo.txt'), 'b alone\n')
    const third = await recorder.toolDone(tool('bo', 'd2'))
    expect(third!.sharedWith).toBeUndefined()
  })

  it('writes one round checkpoint with the entry a conversation can be forked at', async () => {
    const round = { workspace: repo, agent: 'ada', conversationId: 'conv-ada', assistantEntryId: '7', resultEntryIds: ['8', '9'] }
    const cp = await recorder.roundDone(round)
    expect(cp.boundary).toBe('round')
    expect(cp.conversation).toEqual({ conversationId: 'conv-ada', assistantEntryId: '7', resultEntryIds: ['8', '9'], forkEntryId: '9' })
    expect((await recorder.roundDone(round)).id).toBe(cp.id)
    const run = await recorder.open(repo)
    const d = await detail(run.id)
    expect(d.checkpoints.filter((c) => c.boundary === 'round')).toHaveLength(1)
    expect(d.run.source).toBe('pi-durable')
  })

  it('refuses to restore a tree checkpoint over the checkout', async () => {
    const run = await recorder.open(repo)
    const cp = (await detail(run.id)).checkpoints.find((c) => c.boundary === 'round')!
    await fs.writeFile(path.join(repo, 'src.txt'), 'work under way\n')
    const res = await app.inject({ method: 'POST', url: `/api/runs/${run.id}/checkpoints/${cp.id}/restore` })
    expect(res.statusCode).toBe(409)
    expect(res.json().error ?? res.json().message).toMatch(/Fork it instead/)
    expect(await fs.readFile(path.join(repo, 'src.txt'), 'utf8')).toBe('work under way\n')
  })

  it('forks through the API into a workspace of its own, and the recording goes on', async () => {
    const run = await recorder.open(repo)
    const cp = (await detail(run.id)).checkpoints.find((c) => c.boundary === 'round')!
    const res = await app.inject({ method: 'POST', url: `/api/runs/${run.id}/checkpoints/${cp.id}/fork` })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.run.parentRunId).toBe(run.id)
    expect(body.run.forkedFromCheckpointId).toBe(cp.id)
    expect(body.forkEntryId).toBe('9')
    expect(body.workspacePath.startsWith(path.join(home, 'workspaces'))).toBe(true)
    expect(await fs.readFile(path.join(body.workspacePath, 'bo.txt'), 'utf8')).toBe('b alone\n')
    // The checkout it came from kept its later work and its recording.
    expect(await fs.readFile(path.join(repo, 'src.txt'), 'utf8')).toBe('work under way\n')
    expect((await detail(run.id)).run.status).toBe('recording')
    // The fork is recorded as a run of its own.
    await recorder.toolStarted({ workspace: body.workspacePath, agent: 'cy', callId: 'e1' })
    await fs.writeFile(path.join(body.workspacePath, 'cy.txt'), 'c\n')
    const event = await recorder.toolDone({ ...tool('cy', 'e1'), workspace: body.workspacePath })
    expect(event!.runId).toBe(body.run.id)
    expect(event!.files).toEqual(['cy.txt'])
    expect((await git(repo, ['status', '--porcelain'])).includes('cy.txt')).toBe(false)
  })

  it('picks a run up again after the process that recorded it stopped', async () => {
    const run = await recorder.open(repo)
    const again = new PiRecorder()
    await fs.writeFile(path.join(repo, 'late.txt'), 'after a restart\n')
    const event = await again.toolDone(tool('ada', 'c9'))
    expect(event!.runId).toBe(run.id)
    // Only what changed since the last checkpoint, not the whole checkout.
    expect(event!.files).toEqual(['late.txt', 'src.txt'])
    expect(await again.toolDone(tool('ada', 'c1'))).toBeNull()

    // The daemon's start-up sweep leaves a run it does not record alone.
    const { reconcileOnStartup } = await import('../server/core/recorder.js')
    await reconcileOnStartup()
    expect((await detail(run.id)).run.status).toBe('recording')
  })

  it('stops a run through the API', async () => {
    const run = await recorder.open(repo)
    const res = await app.inject({ method: 'POST', url: `/api/runs/${run.id}/stop` })
    expect(res.json().run.status).toBe('completed')
    expect((await detail(run.id)).events.at(-1)!.type).toBe('run_end')
  })
})
