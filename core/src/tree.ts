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
 *  - A checkpoint can be put back over the workspace it was taken in
 *    (`restore`), but only over files a checkpoint already holds, so a rewind
 *    loses nothing and can itself be rewound.
 *  - git runs in a `Place`: this machine, or the container a checkout is in.
 */
import { createHash } from 'node:crypto'
import type { Place, RunOptions, RunResult } from './place.js'
import type { TreeRef } from './types.js'

/** git's well-known id of the tree that holds nothing. */
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

/** Untracked files larger than this are left out and named in `skipped`. */
export const MAX_UNTRACKED_FILE_BYTES = 10 * 1024 * 1024

export type { TreeRef }

/** What became of the workspace's branch when a checkpoint was put back. */
export type RestoredHead =
  /** It was at the checkpoint's commit already. */
  | 'same'
  /** It was moved back to the checkpoint's commit. */
  | 'moved'
  /** The checkpoint's commit or branch is not in the workspace any more: the files are back, the branch is where it was. */
  | 'left'

/** Where a restore keeps the commit a branch was moved away from, in the workspace's own repository. */
export const REWOUND_REFS = 'refs/ghostframe/rewound'

export interface TreeChange {
  path: string
  kind: 'add' | 'change' | 'unlink'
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

  constructor(
    readonly dir: string,
    readonly place: Place,
  ) {}

  private async ready(): Promise<void> {
    if (await this.place.exists(`${this.dir}/HEAD`)) return
    await this.place.mkdir(this.dir)
    await this.place.git(['init', '-q', '--bare', this.dir])
  }

  private indexFile(workspace: string): string {
    const key = createHash('sha256').update(workspace).digest('hex').slice(0, 24)
    return `${this.dir}/ghostframe-index/${key}`
  }

  private store(args: string[], opts: RunOptions & { allowFailure?: boolean } = {}): Promise<RunResult> {
    return this.place.git(['--git-dir', this.dir, ...args], opts)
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
    const inside = await this.place.git(['rev-parse', '--is-inside-work-tree'], { cwd: workspace, allowFailure: true })
    if (inside.exitCode !== 0 || inside.stdout.trim() !== 'true') {
      throw new Error(`${workspace} is not a git working directory, so it cannot be checkpointed. Run "git init" there first.`)
    }

    const { head, branch, tree, skipped } = await this.indexed(workspace)

    const parents = opts.parent ? ['-p', opts.parent] : []
    const commit = (
      await this.store(['commit-tree', '--no-gpg-sign', ...parents, '-m', opts.message, tree], { env: IDENTITY })
    ).stdout.trim()
    const ref = `refs/ghostframe/${opts.name}`
    await this.store(['update-ref', ref, commit])

    return { commit, tree, head, branch, ref, ...(skipped.length > 0 ? { skipped } : {}) }
  }

  /**
   * Brings the private index of a workspace up to its files and writes them as
   * a tree in the store. The workspace's own repository is only read.
   */
  private async indexed(workspace: string): Promise<{ head: string; branch: string; tree: string; skipped: string[] }> {
    const [headOut, branchOut, othersOut] = await Promise.all([
      this.place.git(['rev-parse', '--verify', '-q', 'HEAD'], { cwd: workspace, allowFailure: true }),
      this.place.git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: workspace, allowFailure: true }),
      this.place.git(['ls-files', '--others', '--exclude-standard', '-z'], { cwd: workspace }),
    ])
    const head = headOut.exitCode === 0 ? headOut.stdout.trim() : ''
    const branch = branchOut.exitCode === 0 && branchOut.stdout.trim() ? branchOut.stdout.trim() : 'HEAD'

    const skipped = await this.place.oversized(
      workspace,
      othersOut.stdout.split('\0').filter(Boolean),
      MAX_UNTRACKED_FILE_BYTES,
    )

    // The private index and the store's objects: `git add` hashes what changed
    // since the last capture and writes it to the store, nowhere else.
    await this.place.mkdir(`${this.dir}/ghostframe-index`)
    const env = this.privately(workspace)
    const excludes = skipped.map((rel) => `:(exclude,literal)${rel}`)
    await this.place.git(['add', '--all', '--', '.', ...excludes], { cwd: workspace, env })
    if (skipped.length > 0) {
      // A file that grew past the limit since the last capture leaves the tree.
      await this.place.git(['--literal-pathspecs', 'rm', '-q', '--cached', '--ignore-unmatch', '--', ...skipped], {
        cwd: workspace,
        env,
      })
    }
    const tree = (await this.place.git(['write-tree'], { cwd: workspace, env })).stdout.trim()
    return { head, branch, tree, skipped }
  }

  /** What makes a git command in a workspace use its private index and the store's objects. */
  private privately(workspace: string): Record<string, string> {
    return { GIT_INDEX_FILE: this.indexFile(workspace), GIT_OBJECT_DIRECTORY: `${this.dir}/objects` }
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

  /** What changed between two trees, as a diff a person can read: whole, or for one path. */
  async diff(from: string, to: string, path?: string): Promise<string> {
    if (from === to) return ''
    const only = path === undefined ? [] : ['--', `:(literal,top)${path}`]
    return (await this.store(['diff', '--no-color', '--no-ext-diff', '--no-renames', from, to, ...only])).stdout
  }

  /** What a checkpoint changed since the one before it; everything, for a first one. */
  async diffOf(commit: string, path?: string): Promise<string> {
    if (!(await this.has(commit))) return ''
    const parent = await this.store(['rev-parse', '--verify', '-q', `${commit}^^{tree}`], { allowFailure: true })
    const from = parent.exitCode === 0 ? parent.stdout.trim() : EMPTY_TREE
    return this.diff(from, `${commit}^{tree}`, path)
  }

  /** Whether the store still holds a checkpoint's commit. */
  async has(commit: string): Promise<boolean> {
    if (!/^[0-9a-f]{40,64}$/.test(commit)) return false
    if (!(await this.place.exists(`${this.dir}/HEAD`))) return false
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
    if (!(await this.place.empty(dest))) {
      throw new Error(`${dest} already holds files. Give a folder that does not exist yet, so nothing is overwritten.`)
    }
    await this.place.mkdir(dest)

    const source = opts.source
    const history =
      Boolean(source && tree.head) &&
      (await this.place.exists(source!)) &&
      (await this.place.git(['cat-file', '-e', `${tree.head}^{commit}`], { cwd: source, allowFailure: true })).exitCode === 0

    if (history) {
      await this.place.git(['clone', '-q', '--no-checkout', '--no-tags', source!, dest])
      // The clone's origin would be the workspace it was forked from. Point it
      // where that workspace pushes, or nowhere.
      const upstream = await this.place.git(['remote', 'get-url', 'origin'], { cwd: source, allowFailure: true })
      if (upstream.exitCode === 0 && upstream.stdout.trim()) {
        await this.place.git(['remote', 'set-url', 'origin', upstream.stdout.trim()], { cwd: dest })
      } else {
        await this.place.git(['remote', 'remove', 'origin'], { cwd: dest })
      }
      await this.place.git(['checkout', '-q', '-b', opts.branch, tree.head], { cwd: dest })
    } else {
      await this.place.git(['init', '-q', '-b', opts.branch, dest])
    }

    await this.place.git(['fetch', '-q', '--no-tags', this.dir, tree.ref], { cwd: dest })
    await this.place.git(['read-tree', '--reset', '-u', tree.tree], { cwd: dest })
    // With history, leave the index at HEAD so the checkpoint's work shows as
    // modified and untracked files, as it did where it was captured.
    if (history) await this.place.git(['reset', '-q'], { cwd: dest })
    return { path: dest, history }
  }

  /**
   * Puts a checkpoint back over the workspace it was taken in: its files, and
   * its branch at the commit it was on then, with the checkpoint's work as
   * uncommitted work, as `materialise` leaves a fork.
   *
   * Nothing is lost by it. `safety` is a checkpoint the caller took just
   * before, and the restore is refused unless the workspace's files are still
   * exactly that checkpoint's: every file it overwrites or removes is in the
   * store. A branch that is moved back leaves the commit it was at under
   * `refs/ghostframe/rewound/<commit>` in the workspace's repository, so the
   * commits made since stay reachable and the safety checkpoint can be put
   * back in turn.
   *
   * Files git ignores are not in a checkpoint and are left as they are. An
   * untracked file too large for a checkpoint is left too, and the restore is
   * refused when the checkpoint would write over one.
   */
  restore(tree: TreeRef, workspace: string, opts: { safety: TreeRef }): Promise<{ head: RestoredHead }> {
    const before = this.lines.get(workspace) ?? Promise.resolve()
    const next = before.catch(() => undefined).then(() => this.restoreNow(tree, workspace, opts.safety))
    this.lines.set(workspace, next)
    return next
  }

  private async restoreNow(tree: TreeRef, workspace: string, safety: TreeRef): Promise<{ head: RestoredHead }> {
    for (const each of [tree, safety]) {
      if (!(await this.has(each.commit))) {
        throw new Error(`The checkpoint's files (${each.commit.slice(0, 7)}) are not in the store at ${this.dir}, so nothing was put back.`)
      }
    }
    const now = await this.indexed(workspace)
    if (now.tree !== safety.tree) {
      throw new Error(`The files of ${workspace} changed after the safety checkpoint was taken, so nothing was put back. Take a new one and ask again.`)
    }
    const env = this.privately(workspace)
    if (now.skipped.length > 0) {
      const inTree = await this.store(['ls-tree', '-r', '-z', '--name-only', tree.tree])
      const held = new Set(inTree.stdout.split('\0').filter(Boolean))
      const lost = now.skipped.filter((rel) => held.has(rel))
      if (lost.length > 0) {
        throw new Error(`${lost.join(', ')} ${lost.length === 1 ? 'is' : 'are'} too large to be kept in a checkpoint, and putting this one back would write over ${lost.length === 1 ? 'it' : 'them'}. Nothing was put back. Move ${lost.length === 1 ? 'it' : 'them'} away and ask again.`)
      }
    }

    // The private index holds the workspace's files as they are, so git writes
    // only what differs and removes what the checkpoint does not have.
    await this.place.git(['read-tree', '--reset', '-u', tree.tree], { cwd: workspace, env })

    // The workspace's own repository: HEAD and the branch as they were, and the
    // index at HEAD, so the checkpoint's work shows as modified and untracked.
    let head: RestoredHead = 'same'
    const sameBranch = tree.branch === now.branch
    if (tree.head && (tree.head !== now.head || !sameBranch)) {
      const there = /^[0-9a-f]{40,64}$/.test(tree.head) &&
        (await this.place.git(['cat-file', '-e', `${tree.head}^{commit}`], { cwd: workspace, allowFailure: true })).exitCode === 0
      const named = tree.branch === 'HEAD' || refProblem(tree.branch) === null
      if (!there || !named) {
        head = 'left'
      } else {
        if (now.head && now.head !== tree.head) {
          await this.place.git(['update-ref', `${REWOUND_REFS}/${now.head}`, now.head], { cwd: workspace })
        }
        if (!sameBranch) {
          // Onto the branch the checkpoint was taken on, or off every branch, without touching a file.
          if (tree.branch === 'HEAD') await this.place.git(['update-ref', '--no-deref', 'HEAD', tree.head], { cwd: workspace })
          else await this.place.git(['symbolic-ref', 'HEAD', `refs/heads/${tree.branch}`], { cwd: workspace })
        }
        await this.place.git(['reset', '-q', tree.head], { cwd: workspace })
        head = 'moved'
      }
    }
    if (head !== 'moved' && now.head) await this.place.git(['reset', '-q'], { cwd: workspace })
    return { head }
  }
}
