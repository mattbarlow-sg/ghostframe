/**
 * GhostFrame's core: tree checkpoints, places and the recorder, with no page,
 * no daemon and no files of its own. A host gives a `Ledger` for the records
 * and a `Place` for each checkout.
 */
export { PiRecorder, newId, type Ledger, type PiRecorderOptions, type RoundEnd, type ToolEnd, type ToolStart, type Where } from './recorder.js'
export { EMPTY_TREE, MAX_UNTRACKED_FILE_BYTES, refProblem, REWOUND_REFS, TreeStore, type RestoredHead, type TreeChange } from './tree.js'
export { commandPlace, LOCAL, localPlaceAt, placeIdProblem, type Exec, type Place, type RunOptions, type RunResult } from './place.js'
export { memoryLedger, type MemoryLedger } from './memory.js'
export { extractHosts, flagSensitive, isSensitivePath } from './sensitive.js'
export type * from './types.js'
