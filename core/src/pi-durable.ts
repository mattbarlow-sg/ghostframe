/**
 * The Pi Durable side of the core: `ghostframe-core/pi-durable`. Apart from
 * this file the core does not know Pi Durable.
 */
export {
  createGhostFrameExtension,
  envPlace,
  forkConversationAt,
  type ConversationFork,
  type GhostFrameExtensionOptions,
} from './extension.js'
