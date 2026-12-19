/**
 * GhostFrame for Pi Durable: an extension that records every tool call and
 * every round of an agent into GhostFrame, and a helper that forks a
 * conversation together with its files.
 *
 * It uses only what Pi Durable gives an extension (`defineExtension`, `hook`,
 * the hook's `api`) and a conversation's own `fork()`. Nothing of Pi Durable
 * is patched, wrapped or reached into.
 *
 *   registry.install(createGhostFrameExtension())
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
import type { Checkpoint, ForkResult } from '../../shared/types.js'
import { loadCheckpoint } from '../storage/index.js'
import { piRecorder, type PiRecorder } from './recorder.js'

type HookContext = Parameters<HookApi['entries']>[3]

export interface GhostFrameExtensionOptions {
  /** The extension's name in the registry. Default `ghostframe`. */
  name?: string
  /** Default: the recorder of this process. */
  recorder?: PiRecorder
  /**
   * The checkout a conversation works in. Default: the conversation's agent
   * `cwd`. A conversation with no checkout is not recorded.
   */
  workspace?: (api: HookApi, context: HookContext) => string | undefined | Promise<string | undefined>
  /** The name the timeline shows for a conversation's agent. Default: the conversation's id. */
  agent?: (api: HookApi, context: HookContext) => string | undefined | Promise<string | undefined>
  /** Told when recording failed. Default: nothing; the agent is never disturbed. */
  onError?: (error: Error, where: 'beforeTool' | 'afterTool' | 'afterTools') => void
}

export function createGhostFrameExtension(options: GhostFrameExtensionOptions = {}) {
  const recorder = options.recorder ?? piRecorder

  const workspaceOf = async (api: HookApi, context: HookContext): Promise<string | undefined> => {
    if (options.workspace) return (await options.workspace(api, context)) || undefined
    const agent = await api.snapshot(AgentDoc, api.conversationId, context)
    return agent?.cwd || undefined
  }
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
            const workspace = await workspaceOf(api, context)
            if (!workspace) return
            await recorder.toolStarted({ workspace, agent: await agentOf(api, context), callId: call.id })
          })
          return undefined
        },
        afterTool: async (call, result, api, context) => {
          await quietly('afterTool', async () => {
            const workspace = await workspaceOf(api, context)
            if (!workspace) return
            const described = describe(call.arguments)
            await recorder.toolDone({
              workspace,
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
            const workspace = await workspaceOf(api, context)
            if (!workspace) return
            await recorder.roundDone({
              workspace,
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
    agent?: ConversationCreateOptions['agent']
    recorder?: PiRecorder
  } = {},
): Promise<ConversationFork> {
  const checkpoint = await loadCheckpoint(point.runId, point.checkpointId)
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
  const recorder = options.recorder ?? piRecorder
  const fork = await recorder.fork(point.runId, point.checkpointId, {
    ...(options.dest ? { dest: options.dest } : {}),
    ...(options.title ? { title: options.title } : {}),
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
