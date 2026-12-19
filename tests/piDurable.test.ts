/**
 * The extension on a real Pi Durable harness, with a made-up model: an agent
 * edits files with `bash`, GhostFrame records it, and the conversation is
 * forked twice with its files, each fork going its own way.
 */
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'
import { createRegistry, Harness, MemoryStorage, type Conversation } from '@earendil-works/pi-durable'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { CodingTools } from '@earendil-works/pi-durable/tools'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Checkpoint, RunEvent } from '../shared/types.js'
import { cleanup, git, makeTempHome, makeTempRepo } from './helpers/tmpRepo.js'

type Context = Parameters<Conversation['fork']>[2]

let home: string
let repo: string
let harness: Harness
let context: Context
let root: Conversation
let mod: typeof import('../server/pi/extension.js')
let storage: typeof import('../server/storage/index.js')
let recorder: import('../server/pi/recorder.js').PiRecorder
const errors: Error[] = []

const bash = (command: string) => fauxAssistantMessage([fauxToolCall('bash', { command })], { stopReason: 'toolUse' })
const faux = fauxProvider({ models: [{ id: 'one' }, { id: 'two' }] })

async function say(conversation: Conversation, words: string): Promise<void> {
  const submission = await conversation.submit({ type: 'input', content: words }, context)
  const settled = await submission.wait(context)
  expect(settled.status).toBe('done')
}

beforeAll(async () => {
  home = await makeTempHome('pd')
  process.env.GHOSTFRAME_HOME = home
  repo = await makeTempRepo('pd')
  // Chord comes with Pi Durable; a host imports it by name.
  const durable = path.dirname(createRequire(import.meta.url).resolve('@earendil-works/pi-durable/package.json'))
  const chord = [path.join(durable, 'node_modules'), path.dirname(path.dirname(durable))]
    .map((dir) => path.join(dir, '@earendil-works', 'chord', 'dist', 'context', 'index.js'))
    .find((file) => fsSync.existsSync(file))!
  context = (await import(pathToFileURL(chord).href)).BACKGROUND_CONTEXT

  mod = await import('../server/pi/extension.js')
  storage = await import('../server/storage/index.js')
  recorder = (await import('../server/pi/recorder.js')).piRecorder

  const models = createModels()
  models.setProvider(faux.provider)
  const registry = createRegistry()
  registry.install(CodingTools)
  registry.install(mod.createGhostFrameExtension({ onError: (error) => errors.push(error) }))
  harness = await Harness.open(
    new MemoryStorage(),
    { models, registry, env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? repo }) },
    context,
  )
  const model = faux.getModel('one')!
  root = await harness.root(context, { agent: { model: { provider: model.provider, modelId: model.id }, cwd: repo } })
})

afterAll(async () => {
  await harness?.close(context)
  await recorder?.closeAll()
  await cleanup(home, repo)
})

describe('the GhostFrame extension on Pi Durable', () => {
  let rounds: Checkpoint[]
  let runId: string

  it('records each tool call and each round of a run', async () => {
    faux.setResponses([
      bash('echo first > a.txt'),
      // Two calls in one round.
      fauxAssistantMessage(
        [fauxToolCall('bash', { command: 'echo second > b.txt' }), fauxToolCall('bash', { command: 'echo third >> a.txt' })],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('Done.'),
    ])
    await say(root, 'Write the files.')
    expect(errors).toEqual([])

    const run = await recorder.open(repo)
    runId = run.id
    const events = await storage.loadEvents(run.id)
    const tools = events.filter((e: RunEvent) => e.type === 'agent_tool')
    expect(tools).toHaveLength(3)
    expect(tools[0]).toMatchObject({ toolName: 'bash', files: ['a.txt'], command: 'echo first > a.txt', conversationId: String(root.id) })
    expect(tools.flatMap((e) => e.files ?? []).sort()).toEqual(['a.txt', 'a.txt', 'b.txt'])
    // One agent: nothing is shared, however its own calls overlapped.
    expect(tools.every((e) => e.sharedWith === undefined)).toBe(true)

    rounds = (await storage.listCheckpoints(run.id)).filter((cp) => cp.boundary === 'round')
    expect(rounds).toHaveLength(2)
    expect(rounds[0].conversation!.resultEntryIds).toHaveLength(1)
    expect(rounds[1].conversation!.resultEntryIds).toHaveLength(2)
    // The entry of a round checkpoint is a tool result of this conversation.
    const entry = await root.commit((tx) => tx.entry(Number(rounds[0].conversation!.forkEntryId) as never), context)
    expect(entry?.kind).toBe('pi.tool-result')
  })

  it('forks a conversation twice at a round, each with files of its own and another model', async () => {
    const at = { runId, checkpointId: rounds[0].id }
    const two = faux.getModel('two')!
    const left = await mod.forkConversationAt(root, at, context)
    const right = await mod.forkConversationAt(root, at, context, {
      agent: { model: { provider: two.provider, modelId: two.id } },
    })
    expect(left.workspacePath).not.toBe(right.workspacePath)
    for (const fork of [left, right]) {
      // The files of the first round: a.txt as it was then, and no b.txt yet.
      expect(await fs.readFile(path.join(fork.workspacePath, 'a.txt'), 'utf8')).toBe('first\n')
      expect(fsSync.existsSync(path.join(fork.workspacePath, 'b.txt'))).toBe(false)
      expect((await fork.conversation.agent(context)).cwd).toBe(fork.workspacePath)
    }
    expect((await right.conversation.agent(context)).model).toMatchObject({ modelId: 'two' })

    // Each fork saw the conversation up to the round, and no later.
    const seen: string[] = []
    faux.setResponses([
      (request) => {
        seen.push(JSON.stringify(request.messages))
        return bash('echo left > c.txt')
      },
      fauxAssistantMessage('Left is done.'),
      bash('echo right > c.txt'),
      fauxAssistantMessage('Right is done.'),
    ])
    await say(left.conversation, 'Go on, your way.')
    await say(right.conversation, 'Go on, your way.')
    expect(errors).toEqual([])
    expect(seen[0]).toContain('echo first > a.txt')
    expect(seen[0]).not.toContain('echo second > b.txt')

    expect(await fs.readFile(path.join(left.workspacePath, 'c.txt'), 'utf8')).toBe('left\n')
    expect(await fs.readFile(path.join(right.workspacePath, 'c.txt'), 'utf8')).toBe('right\n')
    // The checkout and the conversation they came from are as they were.
    expect(fsSync.existsSync(path.join(repo, 'c.txt'))).toBe(false)
    expect(await fs.readFile(path.join(repo, 'a.txt'), 'utf8')).toBe('first\nthird\n')
    expect((await git(repo, ['branch', '--list', 'ghostframe/*'])).trim()).toBe('')

    // Each fork is a run of its own, tied to the checkpoint it came from.
    for (const fork of [left, right]) {
      expect(fork.fork.run.parentRunId).toBe(runId)
      expect(fork.fork.run.forkedFromCheckpointId).toBe(rounds[0].id)
      const events = await storage.loadEvents(fork.fork.run.id)
      const edits = events.filter((e: RunEvent) => e.type === 'agent_tool')
      expect(edits).toHaveLength(1)
      expect(edits[0]).toMatchObject({ files: ['c.txt'], conversationId: String(fork.conversation.id) })
    }
  })

  it('refuses to fork a conversation at a checkpoint that is not one of its rounds', async () => {
    const tool = (await storage.listCheckpoints(runId)).find((cp) => cp.boundary === 'tool')!
    await expect(mod.forkConversationAt(root, { runId, checkpointId: tool.id }, context)).rejects.toThrow(/not a round/)
    const other = await harness.createConversation({ ownership: { kind: 'ownerless' } }, context)
    await expect(mod.forkConversationAt(other, { runId, checkpointId: rounds[0].id }, context)).rejects.toThrow(/belongs to conversation/)
  })

  it('records a checkout it reaches only through the environment, as in a container', async () => {
    const box = await fs.mkdtemp(path.join(home, 'box-'))
    const inside = await makeTempRepo('pd-box')
    const env = new NodeExecutionEnv({ cwd: inside })
    const place = mod.envPlace(env, context, { id: 'box-9', store: `${box}/trees.git`, workspaces: `${box}/workspaces` })

    const models = createModels()
    models.setProvider(faux.provider)
    const registry = createRegistry()
    registry.install(CodingTools)
    registry.install(mod.createGhostFrameExtension({ place: () => place, onError: (error) => errors.push(error) }))
    const boxed = await Harness.open(new MemoryStorage(), { models, registry, env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? inside }) }, context)
    const model = faux.getModel('one')!
    const conversation = await boxed.root(context, { agent: { model: { provider: model.provider, modelId: model.id }, cwd: inside } })

    const before = errors.length
    faux.setResponses([bash('printf "in the box\\n" > boxed.txt'), fauxAssistantMessage('Done.')])
    await say(conversation, 'Write a file.')
    expect(errors.slice(before)).toEqual([])

    const run = await recorder.open({ workspace: inside, place })
    expect(run.place).toBe('box-9')
    const edits = (await storage.loadEvents(run.id)).filter((e: RunEvent) => e.type === 'agent_tool')
    expect(edits).toHaveLength(1)
    expect(edits[0].files).toEqual(['boxed.txt'])
    expect(edits[0].diff).toContain('+in the box')
    expect(fsSync.existsSync(path.join(box, 'trees.git', 'HEAD'))).toBe(true)

    const round = (await storage.listCheckpoints(run.id)).find((cp) => cp.boundary === 'round')!
    const fork = await mod.forkConversationAt(conversation, { runId: run.id, checkpointId: round.id }, context, { place })
    expect(fork.workspacePath.startsWith(`${box}/workspaces/`)).toBe(true)
    expect(await fs.readFile(path.join(fork.workspacePath, 'boxed.txt'), 'utf8')).toBe('in the box\n')
    await boxed.close(context)
    await cleanup(inside)
  })

  it('never disturbs the agent when recording fails', async () => {
    const plain = await fs.mkdtemp(path.join(home, 'not-a-repo-'))
    const lone = await harness.createConversation(
      { ownership: { kind: 'ownerless' }, agent: { model: { provider: faux.getModel('one')!.provider, modelId: 'one' }, cwd: plain } },
      context,
    )
    faux.setResponses([bash('echo ok > made.txt'), fauxAssistantMessage('Done.')])
    await say(lone, 'Write a file.')
    expect(await fs.readFile(path.join(plain, 'made.txt'), 'utf8')).toBe('ok\n')
    expect(errors.length).toBeGreaterThan(0)
  })
})
