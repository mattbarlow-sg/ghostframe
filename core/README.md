# ghostframe-core

GhostFrame's internals with no page, no daemon and no dependencies: for a host
that shows the history in its own app and keeps the records in its own storage.

- **`TreeStore`**: a checkpoint is one git tree in a bare store, written with a
  private index, after [Pi Rewind](https://github.com/arpagon/pi-rewind) (MIT).
  A checkpoint can be written out as a new, independent workspace
  (`materialise`), or put back over the workspace it was taken in (`restore`).
- **`Place`**: where a checkout lives and where git runs for it. This machine
  (`localPlaceAt`), or anywhere a program can be started from a list of
  arguments (`commandPlace`), such as a container.
- **`PiRecorder`**: a checkpoint when a tool call ends and when a round ends,
  with credit for each agent, and `sharedWith` when two agents had a tool
  running in one checkout. It keeps its records in the `Ledger` the host gives.
  `fork` writes a checkpoint out as a new workspace with a run of its own, and
  `rewind` puts one back over its checkout.
- **`ghostframe-core/pi-durable`**: the Pi Durable extension (hooks only),
  `envPlace` over an execution environment, and `forkConversationAt`.

```ts
import { PiRecorder, localPlaceAt, type Ledger } from 'ghostframe-core'
import { createGhostFrameExtension } from 'ghostframe-core/pi-durable'

const recorder = new PiRecorder({
  ledger,                       // yours: six small functions over your storage
  local: localPlaceAt({ store: () => '/data/trees.git', workspaces: () => '/data/workspaces' }),
  keepDiffs: false,             // read a diff from the trees when it is asked for
})
registry.install(createGhostFrameExtension({ recorder, place: (api) => placeOf(api.conversationId) }))
```

## Rewind

```ts
const rewound = await recorder.rewind(runId, checkpointId, { place })
```

The checkout's files and its branch are as they were at the checkpoint, with
the checkpoint's work as uncommitted work. Nothing is lost by it:

- The checkout as it was just before is kept first, as a checkpoint marked
  `safety` (`rewound.safetyCheckpointId`). Rewinding to that one undoes the
  rewind.
- A branch that is moved back leaves the commit it was at under
  `refs/ghostframe/rewound/<commit>` in the checkout's repository, so the
  commits made since stay reachable.
- Files git ignores are in no checkpoint and are left as they are.
- It is refused while a tool runs in the checkout.

The rewind is a `restore` event with what it changed (the reverse of what it
undid), and the recording goes on from the checkout as the rewind left it.

## Pack it

```sh
npm run pack:core     # in the repository's root: builds core/dist and writes core/ghostframe-core-<version>.tgz
```

A host keeps the packed file and names it in its `package.json`
(`"ghostframe-core": "file:vendor/ghostframe-core-0.4.0-<commit>.tgz"`).
