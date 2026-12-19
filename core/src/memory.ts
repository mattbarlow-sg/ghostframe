/**
 * A ledger that keeps everything in memory: for a host's tests, and the
 * smallest example of what a ledger is.
 */
import type { Ledger } from './recorder.js'
import { LOCAL } from './place.js'
import type { Checkpoint, Run, RunEvent } from './types.js'

export interface MemoryLedger extends Ledger {
  readonly runs: Map<string, Run>
  readonly checkpoints: Map<string, Checkpoint[]>
  readonly events: Map<string, RunEvent[]>
}

export function memoryLedger(): MemoryLedger {
  const runs = new Map<string, Run>()
  const checkpoints = new Map<string, Checkpoint[]>()
  const events = new Map<string, RunEvent[]>()
  const copy = <T>(value: T): T => structuredClone(value)
  return {
    runs,
    checkpoints,
    events,
    findOpen: async (root, placeId) => {
      const run = [...runs.values()].find(
        (each) => each.status === 'recording' && each.repoPath === root && (each.place ?? LOCAL) === placeId,
      )
      return run ? { run: copy(run), checkpoints: copy(checkpoints.get(run.id) ?? []) } : null
    },
    loadRun: async (runId) => copy(runs.get(runId) ?? null),
    loadCheckpoint: async (runId, id) => copy((checkpoints.get(runId) ?? []).find((cp) => cp.id === id) ?? null),
    saveRun: async (run) => {
      runs.set(run.id, copy(run))
    },
    saveCheckpoint: async (checkpoint) => {
      const kept = (checkpoints.get(checkpoint.runId) ?? []).filter((cp) => cp.id !== checkpoint.id)
      checkpoints.set(checkpoint.runId, [...kept, copy(checkpoint)])
    },
    appendEvent: async (runId, event) => {
      events.set(runId, [...(events.get(runId) ?? []), copy(event)])
    },
  }
}
