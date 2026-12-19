/**
 * Tree checkpoints: the whole working directory as one git tree, kept in a
 * store of GhostFrame's own.
 *
 * The approach is Pi Rewind's (https://github.com/arpagon/pi-rewind, MIT,
 * `src/core.ts`): a private index, `write-tree`, `commit-tree` and
 * `update-ref`, so a checkpoint never touches the branch, the real index or
 * the stash. It differs from Pi Rewind in three ways, on purpose:
 *
 *  - Objects go into a bare repository under the GhostFrame home, never into
 *    the workspace's own `.git`, so `git push --mirror` cannot publish them
 *    and the workspace's `git gc` cannot remove them.
 *  - Nothing is pruned. A checkpoint is a ref, and a ref is kept until a
 *    person removes it.
 *  - A checkpoint can be written out into a new, independent workspace, so a
 *    fork never overwrites the files it was forked from.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'
import type { TreeRef } from '../../shared/types.js'

/** git's well-known id of the tree that holds nothing. */
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

/** Untracked files larger than this are left out and named in `skipped`. */
export const MAX_UNTRACKED_FILE_BYTES = 10 * 1024 * 1024

export type { TreeRef }

export interface TreeChange {
  path: string
  kind: 'add' | 'change' | 'unlink'
}

interface RunResult {
  stdout: string
  stderr: string
  exitCode: number
}

function run(
  args: string[],
  opts: { cwd?: string; env?: Record<string, string>; input?: string; allowFailure?: boolean } = {},
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      args,
      {
        cwd: opts.cwd,
        maxBuffer: 256 * 1024 * 1024,
        encoding: 'utf8',
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...opts.env },
      },
      (error, stdout, stderr) => {
        const exitCode = error ? (typeof error.code === 'number' ? error.code : 1) : 0
        if (error && !opts.allowFailure) {
          reject(new Error(`git ${args[0]} failed: ${(stderr || error.message).trim()}`))
          return
        }
        resolve({ stdout, stderr, exitCode })
      },
    )
    if (opts.input !== undefined) child.stdin?.end(opts.input)
  })
}

/** A ref name is made only from ids GhostFrame minted; refuse anything else. */
export function refProblem(name: string): string | null {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/.test(name)) {
    return `"${name}" cannot name a checkpoint: use letters, digits, "_", "-", "." and "/".`
  }
  if (name.includes('..') || name.endsWith('.lock') || name.endsWith('.')) {
    return `"${name}" cannot name a checkpoint: git refuses it as a ref.`
  }
  return null
}

const IDENTITY = {
  GIT_AUTHOR_NAME: 'ghostframe',
  GIT_AUTHOR_EMAIL: 'ghostframe@localhost',
  GIT_COMMITTER_NAME: 'ghostframe',
  GIT_COMMITTER_EMAIL: 'ghostframe@localhost',
}

export class TreeStore {
  /** One capture at a time for a workspace: they share its private index. */
  private readonly lines = new Map<string, Promise<unknown>>()

  constructor(readonly dir: string) {}

  private async ready(): Promise<void> {
    if (fsSync.existsSync(path.join(this.dir, 'HEAD'))) return
    await fs.mkdir(this.dir, { recursive: true })
    await run(['init', '-q', '--bare', this.dir])
  }

  private indexFile(workspace: string): string {
    const key = createHash('sha256').update(workspace).digest('hex').slice(0, 24)
    return path.join(this.dir, 'ghostframe-index', key)
  }

  private store(args: string[], opts: Parameters<typeof run>[1] = {}): Promise<RunResult> {
    return run(['--git-dir', this.dir, ...args], opts)
  }

  /**
   * Captures the workspace as it is now. `name` becomes the ref
   * `refs/ghostframe/<name>`; `parent` is the checkpoint before it, if any.
   * The workspace's own repository is only read.
   */
  capture(workspace: string, opts: { name: string; message: string; parent?: string }): Promise<TreeRef> {
    const problem = refProblem(opts.name)
    if (problem) return Promise.reject(new Error(problem))
    const before = this.lines.get(workspace) ?? Promise.resolve()
    const next = before.catch(() => undefined).then(() => this.captureNow(workspace, opts))
    this.lines.set(workspace, next)
    return next
  }

  private async captureNow(
    workspace: string,
    opts: { name: string; message: string; parent?: string },
  ): Promise<TreeRef> {
    await this.ready()
    const inside = await run(['rev-parse', '--is-inside-work-tree'], { cwd: workspace, allowFailure: true })
    if (inside.exitCode !== 0 || inside.stdout.trim() !== 'true') {
      throw new Error(`${workspace} is not a git working directory, so it cannot be checkpointed. Run "git init" there first.`)
    }

    const [headOut, branchOut, othersOut] = await Promise.all([
      run(['rev-parse', '--verify', '-q', 'HEAD'], { cwd: workspace, allowFailure: true }),
      run(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: workspace, allowFailure: true }),
      run(['ls-files', '--others', '--exclude-standard', '-z'], { cwd: workspace }),
    ])
    const head = headOut.exitCode === 0 ? headOut.stdout.trim() : ''
    const branch = branchOut.exitCode === 0 && branchOut.stdout.trim() ? branchOut.stdout.trim() : 'HEAD'

    const skipped: string[] = []
    for (const rel of othersOut.stdout.split('\0').filter(Boolean)) {
      const stat = await fs.lstat(path.join(workspace, rel)).catch(() => null)
      if (stat?.isFile() && stat.size > MAX_UNTRACKED_FILE_BYTES) skipped.push(rel)
    }

    // The private index and the store's objects: `git add` hashes what changed
    // since the last capture and writes it to the store, nowhere else.
    const indexFile = this.indexFile(workspace)
    await fs.mkdir(path.dirname(indexFile), { recursive: true })
    const env = { GIT_INDEX_FILE: indexFile, GIT_OBJECT_DIRECTORY: path.join(this.dir, 'objects') }
    const excludes = skipped.map((rel) => `:(exclude,literal)${rel}`)
    await run(['add', '--all', '--', '.', ...excludes], { cwd: workspace, env })
    if (skipped.length > 0) {
      // A file that grew past the limit since the last capture leaves the tree.
      await run(['--literal-pathspecs', 'rm', '-q', '--cached', '--ignore-unmatch', '--', ...skipped], {
        cwd: workspace,
        env,
      })
    }
    const tree = (await run(['write-tree'], { cwd: workspace, env })).stdout.trim()

    const parents = opts.parent ? ['-p', opts.parent] : []
    const commit = (
      await this.store(['commit-tree', '--no-gpg-sign', ...parents, tree], { input: opts.message, env: IDENTITY })
    ).stdout.trim()
    const ref = `refs/ghostframe/${opts.name}`
    await this.store(['update-ref', ref, commit])

    return { commit, tree, head, branch, ref, ...(skipped.length > 0 ? { skipped } : {}) }
  }

  /** What changed between two trees, as paths. */
  async changes(from: string, to: string): Promise<TreeChange[]> {
    if (from === to) return []
    const out = await this.store(['diff-tree', '-r', '-z', '--no-renames', '--name-status', from, to])
    const parts = out.stdout.split('\0').filter(Boolean)
    const changes: TreeChange[] = []
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const status = parts[i]
      changes.push({ path: parts[i + 1], kind: status === 'A' ? 'add' : status === 'D' ? 'unlink' : 'change' })
    }
    return changes
  }

  /** What changed between two trees, as a diff a person can read. */
  async diff(from: string, to: string): Promise<string> {
    if (from === to) return ''
    return (await this.store(['diff', '--no-color', '--no-ext-diff', '--no-renames', from, to])).stdout
  }

  /** Whether the store still holds a checkpoint's commit. */
  async has(commit: string): Promise<boolean> {
    if (!/^[0-9a-f]{40,64}$/.test(commit)) return false
    if (!fsSync.existsSync(path.join(this.dir, 'HEAD'))) return false
    return (await this.store(['cat-file', '-e', `${commit}^{commit}`], { allowFailure: true })).exitCode === 0
  }

  /**
   * Writes a checkpoint out as a new workspace at `dest`, which must not
   * exist or must be empty. With `source` (the workspace the checkpoint was
   * taken in) the new one is a clone of it at the checkpoint's HEAD, on a
   * branch of its own, with the checkpoint's files as uncommitted work: what
   * the agent saw. Without it, the files are written with no history.
   * Nothing in `source` is changed.
   */
  async materialise(
    tree: TreeRef,
    dest: string,
    opts: { source?: string; branch: string },
  ): Promise<{ path: string; history: boolean }> {
    const problem = refProblem(opts.branch)
    if (problem) throw new Error(problem)
    if (!(await this.has(tree.commit))) {
      throw new Error(`The checkpoint's files (${tree.commit.slice(0, 7)}) are not in the store at ${this.dir}, so it cannot be forked.`)
    }
    const existing = await fs.readdir(dest).catch(() => null)
    if (existing && existing.length > 0) {
      throw new Error(`${dest} already holds files. Give a folder that does not exist yet, so nothing is overwritten.`)
    }
    await fs.mkdir(path.dirname(dest), { recursive: true })

    const source = opts.source
    const history =
      Boolean(source && tree.head) &&
      fsSync.existsSync(source!) &&
      (await run(['cat-file', '-e', `${tree.head}^{commit}`], { cwd: source, allowFailure: true })).exitCode === 0

    if (history) {
      await run(['clone', '-q', '--no-checkout', '--no-tags', source!, dest])
      // The clone's origin would be the workspace it was forked from. Point it
      // where that workspace pushes, or nowhere.
      const upstream = await run(['remote', 'get-url', 'origin'], { cwd: source, allowFailure: true })
      if (upstream.exitCode === 0 && upstream.stdout.trim()) {
        await run(['remote', 'set-url', 'origin', upstream.stdout.trim()], { cwd: dest })
      } else {
        await run(['remote', 'remove', 'origin'], { cwd: dest })
      }
      await run(['checkout', '-q', '-b', opts.branch, tree.head], { cwd: dest })
    } else {
      await fs.mkdir(dest, { recursive: true })
      await run(['init', '-q', '-b', opts.branch, dest])
    }

    await run(['fetch', '-q', '--no-tags', this.dir, tree.ref], { cwd: dest })
    await run(['read-tree', '--reset', '-u', tree.tree], { cwd: dest })
    // With history, leave the index at HEAD so the checkpoint's work shows as
    // modified and untracked files, as it did where it was captured.
    if (history) await run(['reset', '-q'], { cwd: dest })
    return { path: dest, history }
  }
}
