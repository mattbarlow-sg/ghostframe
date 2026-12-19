/**
 * A place: where a checkout lives and where git runs for it. This machine,
 * or anywhere a program can be started with a list of arguments, such as a
 * container. The tree store and the recorder touch files only through a
 * place, so a checkout inside a sandbox is recorded without leaving it.
 *
 * Paths given to a place are paths in that place, always with `/`.
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'

export interface RunResult {
  stdout: string
  stderr: string
  exitCode: number
}

export interface RunOptions {
  cwd?: string
  /** Added to the program's environment. */
  env?: Record<string, string>
}

/**
 * Starts one program from a list of arguments, never a shell line, and
 * answers when it ends with all it printed. Nothing is written to its input.
 */
export type Exec = (argv: string[], options: RunOptions) => Promise<RunResult>

export interface Place {
  /** Equal ids see the same files at the same paths. `local` is this machine. */
  readonly id: string
  /** The bare repository that keeps this place's tree checkpoints. */
  readonly store: string
  /** The folder a fork's workspace is written to when none is given. */
  readonly workspaces: string
  git(args: string[], options?: RunOptions & { allowFailure?: boolean }): Promise<RunResult>
  exists(target: string): Promise<boolean>
  mkdir(dir: string): Promise<void>
  /** True when the folder is not there or holds nothing. */
  empty(dir: string): Promise<boolean>
  /** Which of `candidates` (relative to `root`) are files larger than `bytes`. */
  oversized(root: string, candidates: string[], bytes: number): Promise<string[]>
}

function gitVia(exec: Exec): Place['git'] {
  return async (args, options = {}) => {
    const { allowFailure, ...rest } = options
    const result = await exec(['git', ...args], { ...rest, env: { GIT_TERMINAL_PROMPT: '0', ...rest.env } })
    if (result.exitCode !== 0 && !allowFailure) {
      const command = args.filter((arg, i) => !arg.startsWith('-') && args[i - 1] !== '--git-dir')[0] ?? args[0]
      throw new Error(`git ${command} failed: ${result.stderr.trim() || `exit ${result.exitCode}`}`)
    }
    return result
  }
}

const localExec: Exec = (argv, options) =>
  new Promise((resolve) => {
    execFile(
      argv[0],
      argv.slice(1),
      { cwd: options.cwd, maxBuffer: 256 * 1024 * 1024, encoding: 'utf8', env: { ...process.env, ...options.env } },
      (error, stdout, stderr) => {
        const exitCode = error ? (typeof error.code === 'number' ? error.code : 1) : 0
        resolve({ stdout, stderr: stderr || (error && exitCode === 1 ? error.message : ''), exitCode })
      },
    )
  })

/** The id of this machine as a place. A run recorded here names no place. */
export const LOCAL = 'local'

/**
 * This machine. `store` and `workspaces` are asked for at each use, so a host
 * may move them (GhostFrame's daemon reads its home folder each time).
 */
export function localPlaceAt(paths: { store: () => string; workspaces: () => string }): Place {
  return {
    id: LOCAL,
    get store() {
      return paths.store()
    },
    get workspaces() {
      return paths.workspaces()
    },
    git: gitVia(localExec),
    exists: async (target) => fsSync.existsSync(target),
    mkdir: async (dir) => {
      await fs.mkdir(dir, { recursive: true })
    },
    empty: async (dir) => {
      const entries = await fs.readdir(dir).catch(() => null)
      return !entries || entries.length === 0
    },
    oversized: async (root, candidates, bytes) => {
      const large: string[] = []
      for (const rel of candidates) {
        const stat = await fs.lstat(path.join(root, rel)).catch(() => null)
        if (stat?.isFile() && stat.size > bytes) large.push(rel)
      }
      return large
    },
  }
}

/** What an id of a place may be: it is kept in a run and compared, nothing more. */
export function placeIdProblem(id: string): string | null {
  if (id === LOCAL) return '"local" names this machine. Give the place another id, such as the container\'s name.'
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/.test(id)) {
    return `"${id}" cannot name a place: use letters, digits, "_", "-", "." and ":".`
  }
  return null
}

function absoluteProblem(what: string, value: string): string | null {
  if (!value.startsWith('/') || value.split('/').includes('..')) {
    return `The ${what} "${value}" must be a whole path in the place, from "/", with no "..".`
  }
  return null
}

/**
 * A place reached only by starting programs there: `git`, `test`, `mkdir`
 * and `find`, as any Linux container has them. `exec` is the host's own way
 * in (for Pi Durable, its environment's `exec`).
 */
export function commandPlace(options: { id: string; store: string; workspaces: string; exec: Exec }): Place {
  const problem =
    placeIdProblem(options.id) ??
    absoluteProblem('store', options.store) ??
    absoluteProblem('workspaces folder', options.workspaces)
  if (problem) throw new Error(problem)
  const { exec } = options
  return {
    id: options.id,
    store: options.store,
    workspaces: options.workspaces,
    git: gitVia(exec),
    exists: async (target) => (await exec(['test', '-e', target], {})).exitCode === 0,
    mkdir: async (dir) => {
      const made = await exec(['mkdir', '-p', '--', dir], {})
      if (made.exitCode !== 0) throw new Error(`Could not make the folder ${dir}: ${made.stderr.trim()}`)
    },
    empty: async (dir) => {
      if ((await exec(['test', '-d', dir], {})).exitCode !== 0) return true
      const found = await exec(['find', dir, '-mindepth', '1', '-maxdepth', '1', '-print', '-quit'], {})
      return found.exitCode === 0 && found.stdout.length === 0
    },
    oversized: async (root, candidates, bytes) => {
      if (candidates.length === 0) return []
      // One walk whatever the number of candidates; `.git` is never a candidate.
      const found = await exec(
        ['find', '.', '-name', '.git', '-prune', '-o', '-type', 'f', '-size', `+${bytes}c`, '-print0'],
        { cwd: root },
      )
      if (found.exitCode !== 0) throw new Error(`Could not look for large files in ${root}: ${found.stderr.trim()}`)
      const large = new Set(found.stdout.split('\0').filter(Boolean).map((p) => p.replace(/^\.\//, '')))
      return candidates.filter((rel) => large.has(rel))
    },
  }
}
