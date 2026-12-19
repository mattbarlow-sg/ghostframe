import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MAX_UNTRACKED_FILE_BYTES, refProblem, TreeStore } from '../server/tree/index.js'
import { localPlace } from '../server/tree/place.js'
import { cleanup, git, makeTempDir, makeTempRepo } from './helpers/tmpRepo.js'

let repo: string
let home: string
let store: TreeStore

beforeAll(async () => {
  repo = await makeTempRepo('tree')
  home = await makeTempDir('tree-store')
  store = new TreeStore(path.join(home, 'trees.git'), localPlace)
})

afterAll(async () => {
  await cleanup(repo, home)
})

/** Everything git can say about a repository's own state, to prove it was only read. */
async function stateOf(dir: string): Promise<string> {
  const [status, refs, stash, objects] = await Promise.all([
    git(dir, ['status', '--porcelain=v1', '--untracked-files=all']),
    git(dir, ['for-each-ref']),
    git(dir, ['stash', 'list']),
    git(dir, ['count-objects', '-v']),
  ])
  const index = fsSync.readFileSync(path.join(dir, '.git', 'index')).toString('base64')
  return [status, refs, stash, objects, index].join('\n--\n')
}

describe('tree checkpoints', () => {
  it('captures tracked edits, staged files, untracked files and deletions without touching the repository', async () => {
    await fs.writeFile(path.join(repo, 'src.txt'), 'edited\n')
    await fs.writeFile(path.join(repo, 'staged.txt'), 'staged\n')
    await git(repo, ['add', 'staged.txt'])
    await fs.mkdir(path.join(repo, 'notes'))
    await fs.writeFile(path.join(repo, 'notes', 'new file.txt'), 'untracked\n')
    await fs.writeFile(path.join(repo, '.gitignore'), 'ignored/\n')
    await fs.mkdir(path.join(repo, 'ignored'))
    await fs.writeFile(path.join(repo, 'ignored', 'secret.txt'), 'never captured\n')

    const before = await stateOf(repo)
    const first = await store.capture(repo, { name: 'run_a/cp_1', message: 'first' })
    expect(await stateOf(repo)).toBe(before)
    expect(first.head).toBe((await git(repo, ['rev-parse', 'HEAD'])).trim())
    expect(first.branch).toBe('main')

    const held = await git(home, ['--git-dir', store.dir, 'ls-tree', '-r', '--name-only', first.tree])
    expect(held.split('\n').filter(Boolean).sort()).toEqual(
      ['.gitignore', 'README.md', 'notes/new file.txt', 'src.txt', 'staged.txt'].sort(),
    )

    await fs.rm(path.join(repo, 'README.md'))
    await fs.writeFile(path.join(repo, 'src.txt'), 'edited twice\n')
    const second = await store.capture(repo, { name: 'run_a/cp_2', message: 'second', parent: first.commit })
    const changes = await store.changes(first.tree, second.tree)
    expect(changes).toEqual([
      { path: 'README.md', kind: 'unlink' },
      { path: 'src.txt', kind: 'change' },
    ])
    expect(await store.diff(first.tree, second.tree)).toContain('+edited twice')
    expect((await git(home, ['--git-dir', store.dir, 'rev-parse', `${second.commit}^`])).trim()).toBe(first.commit)
  })

  it('gives the same tree for the same files, so an unchanged checkout costs nothing', async () => {
    const a = await store.capture(repo, { name: 'run_a/cp_3', message: 'a' })
    const b = await store.capture(repo, { name: 'run_a/cp_4', message: 'b' })
    expect(b.tree).toBe(a.tree)
    expect(await store.changes(a.tree, b.tree)).toEqual([])
  })

  it('leaves a very large untracked file out and says so', async () => {
    const big = path.join(repo, 'huge.bin')
    await fs.writeFile(big, Buffer.alloc(MAX_UNTRACKED_FILE_BYTES + 1))
    const cp = await store.capture(repo, { name: 'run_a/cp_5', message: 'big' })
    expect(cp.skipped).toEqual(['huge.bin'])
    const held = await git(home, ['--git-dir', store.dir, 'ls-tree', '-r', '--name-only', cp.tree])
    expect(held).not.toContain('huge.bin')
    await fs.rm(big)
  })

  it('writes a checkpoint out as an independent workspace and leaves the source alone', async () => {
    await fs.writeFile(path.join(repo, 'src.txt'), 'the state to fork\n')
    const cp = await store.capture(repo, { name: 'run_a/cp_6', message: 'fork me' })
    await fs.writeFile(path.join(repo, 'src.txt'), 'the source moved on\n')
    const before = await stateOf(repo)

    const dest = path.join(home, 'forks', 'one')
    const made = await store.materialise(cp, dest, { source: repo, branch: 'ghostframe/fork_one' })
    expect(made.history).toBe(true)
    expect(await stateOf(repo)).toBe(before)
    expect(await fs.readFile(path.join(repo, 'src.txt'), 'utf8')).toBe('the source moved on\n')

    expect(await fs.readFile(path.join(dest, 'src.txt'), 'utf8')).toBe('the state to fork\n')
    expect(await fs.readFile(path.join(dest, 'notes', 'new file.txt'), 'utf8')).toBe('untracked\n')
    expect(fsSync.existsSync(path.join(dest, 'README.md'))).toBe(false)
    expect(fsSync.existsSync(path.join(dest, 'ignored'))).toBe(false)
    expect((await git(dest, ['rev-parse', 'HEAD'])).trim()).toBe(cp.head)
    expect((await git(dest, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()).toBe('ghostframe/fork_one')
    // The checkpoint's work shows as uncommitted work, as the agent saw it.
    const status = await git(dest, ['status', '--porcelain=v1', '--untracked-files=all'])
    expect(status).toContain(' M src.txt')
    expect(status).toContain(' D README.md')
    expect(status).toContain('?? "notes/new file.txt"')
    // The fork does not push into the checkout it came from.
    expect(await git(dest, ['remote'])).toBe('')

    // Two forks of one checkpoint do not share files.
    const other = path.join(home, 'forks', 'two')
    await store.materialise(cp, other, { source: repo, branch: 'ghostframe/fork_two' })
    await fs.writeFile(path.join(dest, 'src.txt'), 'fork one went left\n')
    expect(await fs.readFile(path.join(other, 'src.txt'), 'utf8')).toBe('the state to fork\n')
  })

  it('refuses to write over a folder that holds files', async () => {
    const cp = await store.capture(repo, { name: 'run_a/cp_7', message: 'x' })
    const dest = path.join(home, 'occupied')
    await fs.mkdir(dest)
    await fs.writeFile(path.join(dest, 'mine.txt'), 'keep me\n')
    await expect(store.materialise(cp, dest, { source: repo, branch: 'ghostframe/x' })).rejects.toThrow(/already holds files/)
    expect(await fs.readFile(path.join(dest, 'mine.txt'), 'utf8')).toBe('keep me\n')
  })

  it('writes the files with no history when the source is gone', async () => {
    const cp = await store.capture(repo, { name: 'run_a/cp_8', message: 'x' })
    const dest = path.join(home, 'forks', 'orphan')
    const made = await store.materialise(cp, dest, { source: path.join(home, 'no-such-repo'), branch: 'ghostframe/orphan' })
    expect(made.history).toBe(false)
    expect(await fs.readFile(path.join(dest, 'src.txt'), 'utf8')).toBe('the source moved on\n')
  })

  it('refuses a name git would not take as a ref', async () => {
    for (const bad of ['', '../x', 'a..b', '-x', 'a b', 'a/', '/a', 'a.lock', 'a~1', 'a:b']) {
      expect(refProblem(bad), bad).not.toBeNull()
      await expect(store.capture(repo, { name: bad, message: 'x' })).rejects.toThrow()
    }
    expect(refProblem('run_abc/cp_123')).toBeNull()
  })

  it('refuses a folder that is not a git working directory', async () => {
    const plain = await makeTempDir('plain')
    await expect(store.capture(plain, { name: 'run_b/cp_1', message: 'x' })).rejects.toThrow(/not a git working directory/)
    await cleanup(plain)
  })
})
