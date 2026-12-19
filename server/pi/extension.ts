/**
 * The Pi Durable extension as the daemon's package gives it: the core's,
 * recording into the GhostFrame home unless another recorder is given.
 */
import type { Conversation } from '@earendil-works/pi-durable'
import {
  createGhostFrameExtension as createCoreExtension,
  forkConversationAt as forkCoreConversationAt,
  type ConversationFork,
  type GhostFrameExtensionOptions as CoreOptions,
} from '../../core/src/extension.js'
import { piRecorder } from './recorder.js'

export { envPlace, type ConversationFork } from '../../core/src/extension.js'

export type GhostFrameExtensionOptions = Omit<CoreOptions, 'recorder'> & Partial<Pick<CoreOptions, 'recorder'>>

export function createGhostFrameExtension(options: GhostFrameExtensionOptions = {}) {
  return createCoreExtension({ ...options, recorder: options.recorder ?? piRecorder })
}

type ForkOptions = Parameters<typeof forkCoreConversationAt>[3]

export function forkConversationAt(
  conversation: Conversation,
  point: { runId: string; checkpointId: string },
  context: Parameters<Conversation['fork']>[2],
  options: Omit<ForkOptions, 'recorder'> & Partial<Pick<ForkOptions, 'recorder'>> = {},
): Promise<ConversationFork> {
  return forkCoreConversationAt(conversation, point, context, { ...options, recorder: options.recorder ?? piRecorder })
}
