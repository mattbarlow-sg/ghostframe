/**
 * GhostFrame for Pi Durable: an extension that records every tool call and
 * every round of an agent into GhostFrame, and a helper that forks a
 * conversation together with its files.
 *
 * It uses only what Pi Durable gives an extension (`defineExtension`, `hook`,
 * the hook's `api`) and a conversation's own `fork()`. Nothing of Pi Durable
 * is patched, wrapped or reached into.
 *
 *   registry.install(createGhostFrameExtension({ recorder }))
 *
 * A hook here never fails a call: when recording goes wrong the agent goes
 * on, and `onError` is told.
 */
import {
  AgentDoc,
  defineExtension,
  GenerationTask,
  hook,
  ToolTask,
  type Conversation,
  type ConversationCreateOptions,
  type HookApi,
} from '@earendil-works/pi-durable'
import type { Checkpoint, ForkResult } from './types.js'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import { commandPlace, type Place } from './place.js'
import type { PiRecorder, Where } from './recorder.js'

type HookContext = Parameters<HookApi['entries']>[3]

export interface GhostFrameExtensionOptions {
  /** The extension's name in the registry. Default `ghostframe`. */
  name?: string
  /**
   * Where what is recorded goes: one recorder, or the recorder of each
   * conversation, for a host that keeps each of its sessions' records apart.
   * A conversation given none is not recorded.
   */
  recorder: PiRecorder | ((api: HookApi, context: HookContext) => PiRecorder | undefined | Promise<PiRecorder | undefined>)
  /**
   * The checkout a conversation works in. Default: the conversation's agent
   * `cwd`. A conversation with no checkout is not recorded.
   */
  workspace?: (api: HookApi, context: HookContext) => string | undefined | Promise<string | undefined>
  /**
   * The place a conversation's checkout lives in, when it is not this
   * machine: for a container, a `commandPlace` over the host's way to start a
   * program there. Git then runs in that place and the tree store is kept
   * there, beside the checkout. Default: this machine.
   */
  place?: (api: HookApi, context: HookContext) => Place | undefined | Promise<Place | undefined>
  /** The name the timeline shows for a conversation's agent. Default: the conversation's id. */
  agent?: (api: HookApi, context: HookContext) => string | undefined | Promise<string | undefined>
  /**
   * Which tool calls are recorded. Default: every call the model made, and
   * none a running tool made through `executeTool()` (`call.parent`), whose
   * changes are its parent's.
   */
  records?: (call: { name: string; nested: boolean }) => boolean
  /** Told when recording failed. Default: nothing; the agent is never disturbed. */
  onError?: (error: Error, where: 'beforeTool' | 'afterTool' | 'afterTools') => void
}

/**
 * A place over a Pi Durable execution environment: git runs through the
 * environment's own `exec`, with a list of arguments and no shell, so a
 * checkout in a container is recorded where it is. `id` names the place (one
 * id for one container); `store` and `workspaces` are paths in it.
 */
export function envPlace(
  env: ExecutionEnv,
  context: Parameters<ExecutionEnv['exec']>[2],
  options: { id: string; store: string; workspaces: string },
): Place {
  return commandPlace({
    ...options,
    exec: async (argv, run) => {
      let stdout = ''
      let stderr = ''
      const result = await env.exec(
        argv,
        {
          ...(run.cwd ? { cwd: run.cwd } : {}),
          ...(run.env ? { env: run.env } : {}),
          onOutput: (text, _context, info) => {
            if (info.stream === 'stderr') stderr += text
            else stdout += text
          },
        },
        context,
      )
      if (!result.ok) return { stdout, stderr: stderr || String(result.error.message ?? result.error), exitCode: 1 }
      return { stdout, stderr, exitCode: result.value.exitCode }
    },
  })
}

export function createGhostFrameExtension(options: GhostFrameExtensionOptions) {
  const recorderOf = async (api: HookApi, context: HookContext): Promise<PiRecorder | undefined> =>
    typeof options.recorder === 'function' ? options.recorder(api, context) : options.recorder

  const whereOf = async (api: HookApi, context: HookContext): Promise<Where | undefined> => {
    const workspace = options.workspace
      ? await options.workspace(api, context)
      : (await api.snapshot(AgentDoc, api.conversationId, context))?.cwd
    if (!workspace) return undefined
    const place = options.place ? await options.place(api, context) : undefined
    return { workspace, ...(place ? { place } : {}) }
  }
  const records = (call: { name: string; parent?: unknown }): boolean =>
    options.records ? options.records({ name: call.name, nested: Boolean(call.parent) }) : !call.parent
  const agentOf = async (api: HookApi, context: HookContext): Promise<string> =>
    (options.agent ? await options.agent(api, context) : undefined) || String(api.conversationId)

  const quietly = async (where: 'beforeTool' | 'afterTool' | 'afterTools', work: () => Promise<void>): Promise<void> => {
    try {
      await work()
    } catch (error) {
      try {
        options.onError?.(error instanceof Error ? error : new Error(String(error)), where)
      } catch {
        // A reporter that throws must not reach the agent either.
      }
    }
  }

  return defineExtension({
    name: options.name ?? 'ghostframe',
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api, context) => {
          await quietly('beforeTool', async () => {
            if (!records(call)) return
            const recorder = await recorderOf(api, context)
            if (!recorder) return
            const where = await whereOf(api, context)
            if (!where) return
            await recorder.toolStarted({ ...where, agent: await agentOf(api, context), callId: call.id })
          })
          return undefined
        },
        afterTool: async (call, result, api, context) => {
          await quietly('afterTool', async () => {
            if (!records(call)) return
            const recorder = await recorderOf(api, context)
            if (!recorder) return
            const where = await whereOf(api, context)
            if (!where) return
            const described = describe(call.arguments)
            await recorder.toolDone({
              ...where,
              agent: await agentOf(api, context),
              conversationId: String(api.conversationId),
              callId: call.id,
              toolName: call.name,
              ...(described.summary ? { summary: described.summary } : {}),
              ...(described.command ? { command: described.command } : {}),
              ...(result.isError ? { isError: true } : {}),
            })
          })
          return undefined
        },
      }),
      hook(GenerationTask, {
        afterTools: async (assistant, results, api, context) => {
          await quietly('afterTools', async () => {
            const recorder = await recorderOf(api, context)
            if (!recorder) return
            const where = await whereOf(api, context)
            if (!where) return
            await recorder.roundDone({
              ...where,
              agent: await agentOf(api, context),
              conversationId: String(api.conversationId),
              assistantEntryId: String(assistant),
              resultEntryIds: results.map(String),
            })
          })
          return undefined
        },
      }),
    ],
  })
}

/** What a tool call was for, from the arguments the built-in tools take. */
function describe(args: Record<string, unknown>): { summary?: string; command?: string } {
  const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined)
  const command = text(args.command)
  const summary = text(args.description) ?? command ?? text(args.path) ?? text(args.file_path)
  return { ...(summary ? { summary } : {}), ...(command ? { command } : {}) }
}

export interface ConversationFork {
  conversation: Conversation
  /** The new, independent checkout, which is the fork's `cwd`. */
  workspacePath: string
  fork: ForkResult
  checkpoint: Checkpoint
}

/**
 * Forks a conversation at a round checkpoint, with its files: writes the
 * checkpoint out as a new workspace, then forks the conversation at the
 * round's last result with that workspace as its `cwd`. Call it twice for
 * two descendants; each gets a workspace of its own, and the conversation
 * and checkout they came from are not touched.
 *
 * `agent` is Pi Durable's own change of a fork's agent, for example another
 * model: `{ model: { provider, modelId } }`.
 */
export async function forkConversationAt(
  conversation: Conversation,
  point: { runId: string; checkpointId: string },
  context: Parameters<Conversation['fork']>[2],
  options: {
    dest?: string
    title?: string
    recorder: PiRecorder
    agent?: ConversationCreateOptions['agent']
    /** The place the run was recorded in, when it is not this machine. */
    place?: Place
  },
): Promise<ConversationFork> {
  const recorder = options.recorder
  const checkpoint = await recorder.ledger.loadCheckpoint(point.runId, point.checkpointId)
  if (!checkpoint) throw new Error(`There is no checkpoint ${point.checkpointId} in run ${point.runId}.`)
  if (!checkpoint.conversation) {
    throw new Error(
      `Checkpoint ${point.checkpointId} closes a tool call, not a round, so no conversation entry goes with its files. Fork at the round checkpoint that follows it.`,
    )
  }
  if (checkpoint.conversation.conversationId !== String(conversation.id)) {
    throw new Error(
      `Checkpoint ${point.checkpointId} belongs to conversation ${checkpoint.conversation.conversationId}, not ${String(conversation.id)}. Fork the conversation it was taken in.`,
    )
  }
  const fork = await recorder.fork(point.runId, point.checkpointId, {
    ...(options.dest ? { dest: options.dest } : {}),
    ...(options.title ? { title: options.title } : {}),
    ...(options.place ? { place: options.place } : {}),
  })
  const workspacePath = fork.workspacePath!
  const forked = await conversation.fork(
    // Pi Durable's entry ids are numbers; a trace keeps them as text.
    Number(checkpoint.conversation.forkEntryId) as unknown as Parameters<Conversation['fork']>[0],
    { ownership: { kind: 'ownerless' }, agent: { ...options.agent, cwd: workspacePath } },
    context,
  )
  return { conversation: forked, workspacePath, fork, checkpoint }
}
