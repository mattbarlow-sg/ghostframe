/**
 * A checkout in a place reached only by starting programs there, as a
 * container is. The made-up place runs the programs on this machine and
 * notes each one, so the test can say what was asked of it.
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { commandPlace, placeIdProblem, type Exec, type Place } from '../server/tree/place.js'
import { MAX_UNTRACKED_FILE_BYTES, TreeStore } from '../server/tree/index.js'
import { cleanup, makeTempDir, makeTempHome, makeTempRepo } from './helpers/tmpRepo.js'

let home: string
let box: string
let repo: string
let place: Place
const asked: string[][] = []

const exec: Exec = (argv, options) =>
  new Promise((resolve) => {
    asked.push(argv)
    execFile(
      argv[0],
      argv.slice(1),
      { cwd: options.cwd, encoding: 'utf8', env: { ...process.env, ...options.env } },
      (error, stdout, stderr) => resolve({ stdout, stderr, exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0 }),
    )
  })

beforeAll(async () => {
  home = await makeTempHome('place')
  process.env.GHOSTFRAME_HOME = home
  box = await makeTempDir('box')
  repo = await makeTempRepo('place')
  place = commandPlace({ id: 'box-1', store: `${box}/trees.git`, workspaces: `${box}/workspaces`, exec })
})

afterAll(async () => {
  const { piRecorder } = await import('../server/pi/recorder.js')
  await piRecorder.closeAll()
  await cleanup(home, box, repo)
})

describe('a place reached by commands', () => {
  it('captures, compares and forks with nothing but git, test, mkdir and find', async () => {
    const store = new TreeStore(place.store, place)
    await fs.writeFile(path.join(repo, 'src.txt'), 'one\n')
    await fs.writeFile(path.join(repo, 'big.bin'), Buffer.alloc(MAX_UNTRACKED_FILE_BYTES + 1))
    const first = await store.capture(repo, { name: 'run_a/cp_1', message: 'first' })
    expect(first.skipped).toEqual(['big.bin'])
    await fs.writeFile(path.join(repo, 'new.txt'), 'two\n')
    const second = await store.capture(repo, { name: 'run_a/cp_2', message: 'second', parent: first.commit })
    expect(await store.changes(first.tree, second.tree)).toEqual([{ path: 'new.txt', kind: 'add' }])

    const dest = `${place.workspaces}/fork_1`
    const made = await store.materialise(first, dest, { source: repo, branch: 'ghostframe/fork_1' })
    expect(made.history).toBe(true)
    expect(await fs.readFile(path.join(dest, 'src.txt'), 'utf8')).toBe('one\n')
    expect(fsSync.existsSync(path.join(dest, 'new.txt'))).toBe(false)
    await expect(store.materialise(first, dest, { source: repo, branch: 'ghostframe/fork_2' })).rejects.toThrow(/already holds files/)

    expect([...new Set(asked.map((argv) => argv[0]))].sort()).toEqual(['find', 'git', 'mkdir', 'test'])
    await fs.rm(path.join(repo, 'big.bin'))
  })

  it('records a run there, keeps its trees there, and forks it there', async () => {
    const { PiRecorder, piRecorder } = await import('../server/pi/recorder.js')
    const storage = await import('../server/storage/index.js')
    await piRecorder.toolStarted({ workspace: repo, place, agent: 'ada', callId: 'c1' })
    await fs.writeFile(path.join(repo, 'src.txt'), 'ada in the box\n')
    const event = await piRecorder.toolDone({ workspace: repo, place, agent: 'ada', conversationId: 'conv', callId: 'c1', toolName: 'bash' })
    expect(event!.files).toEqual(['src.txt'])
    const round = await piRecorder.roundDone({ workspace: repo, place, agent: 'ada', conversationId: 'conv', assistantEntryId: '3', resultEntryIds: ['4'] })

    const run = (await storage.loadRun(event!.runId))!
    expect(run.place).toBe('box-1')
    // The trees are in the place's store, and none on this machine.
    expect(fsSync.existsSync(path.join(box, 'trees.git', 'HEAD'))).toBe(true)
    expect(fsSync.existsSync(path.join(home, 'trees.git'))).toBe(false)

    const fork = await piRecorder.fork(run.id, round.id)
    expect(fork.workspacePath!.startsWith(`${box}/workspaces/`)).toBe(true)
    expect(fork.run.place).toBe('box-1')
    expect(await fs.readFile(path.join(fork.workspacePath!, 'src.txt'), 'utf8')).toBe('ada in the box\n')

    // A process that was never shown the place cannot reach it, and says so.
    const stranger = new PiRecorder()
    await expect(stranger.fork(run.id, round.id)).rejects.toThrow(/cannot reach/)
    // Shown the place, it can; shown another, it refuses.
    const other = commandPlace({ id: 'box-2', store: `${box}/other.git`, workspaces: `${box}/other`, exec })
    await expect(stranger.fork(run.id, round.id, { place: other })).rejects.toThrow(/not "box-2"/)
    expect((await stranger.fork(run.id, round.id, { place })).run.parentRunId).toBe(run.id)

    // The same path on this machine is another checkout, with a run of its own.
    const local = await piRecorder.open(repo)
    expect(local.id).not.toBe(run.id)
    expect(local.place).toBeUndefined()
  })

  it('refuses an id or a path that cannot be a place', () => {
    for (const bad of ['local', '', 'a b', '../x', 'a/b', '-x']) expect(placeIdProblem(bad), bad).not.toBeNull()
    expect(placeIdProblem('session-12.box:1')).toBeNull()
    expect(() => commandPlace({ id: 'box', store: 'trees.git', workspaces: '/w', exec })).toThrow(/whole path/)
    expect(() => commandPlace({ id: 'box', store: '/s/../trees.git', workspaces: '/w', exec })).toThrow(/whole path/)
    expect(() => commandPlace({ id: 'local', store: '/s', workspaces: '/w', exec })).toThrow(/names this machine/)
  })
})
