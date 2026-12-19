/**
 * The daemon's recorder of Pi Durable agents: the core's recorder, keeping
 * its records as the JSON files of the GhostFrame home and telling the page.
 */
import { PiRecorder as CoreRecorder, type Ledger } from '../../core/src/recorder.js'
import type { Run } from '../../shared/types.js'
import { bus } from '../core/bus.js'
import {
  appendEvent,
  ensureLayout,
  listCheckpoints,
  listRuns,
  loadCheckpoint,
  loadRun,
  saveCheckpoint,
  saveRun,
} from '../storage/index.js'
import { localPlace } from '../tree/place.js'

export type { Ledger, RoundEnd, ToolEnd, ToolStart, Where } from '../../core/src/recorder.js'

export const fileLedger: Ledger = {
  findOpen: async (root, placeId) => {
    await ensureLayout()
    const run = (await listRuns()).find(
      (each) =>
        each.source === 'pi-durable' &&
        each.status === 'recording' &&
        each.repoPath === root &&
        (each.place ?? localPlace.id) === placeId,
    )
    return run ? { run, checkpoints: await listCheckpoints(run.id) } : null
  },
  loadRun,
  loadCheckpoint,
  saveRun: async (run) => {
    await ensureLayout()
    await saveRun(run)
    bus.publish({ type: 'run', run })
    bus.publish({ type: 'runs-changed' })
  },
  saveCheckpoint,
  appendEvent: async (runId, event) => {
    await appendEvent(runId, event)
    bus.publish({ type: 'event', runId, event })
  },
}

/** A recorder over the GhostFrame home, read when it is used. */
export class PiRecorder extends CoreRecorder {
  constructor() {
    super({ ledger: fileLedger, local: localPlace })
  }
}

/** The recorder of this process, shared by the extension and the daemon's routes. */
export const piRecorder = new PiRecorder()

export function treeStoreDir(): string {
  return localPlace.store
}

/** The folder a fork's workspace is written to when none is given. */
export function workspacesDir(): string {
  return localPlace.workspaces
}

/** Ends a Pi Durable run by its id, whichever process recorded it. */
export function stopPiRun(runId: string): Promise<Run | null> {
  return piRecorder.stop(runId)
}
