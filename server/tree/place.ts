/** Places are the core's. `localPlace` is this machine, with its store under the GhostFrame home. */
import path from 'node:path'
import { localPlaceAt } from '../../core/src/place.js'
import { ghostHome } from '../storage/index.js'

export * from '../../core/src/place.js'

export const localPlace = localPlaceAt({
  store: () => path.join(ghostHome(), 'trees.git'),
  workspaces: () => path.join(ghostHome(), 'workspaces'),
})
