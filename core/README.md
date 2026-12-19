# ghostframe-core

GhostFrame's internals with no page, no daemon and no dependencies: for a host
that shows the history in its own app and keeps the records in its own storage.

- **`TreeStore`**: a checkpoint is one git tree in a bare store, written with a
  private index, after [Pi Rewind](https://github.com/arpagon/pi-rewind) (MIT).
  A checkpoint can be written out as a new, independent workspace.
- **`Place`**: where a checkout lives and where git runs for it. This machine
  (`localPlaceAt`), or anywhere a program can be started from a list of
  arguments (`commandPlace`), such as a container.
- **`PiRecorder`**: a checkpoint when a tool call ends and when a round ends,
  with credit for each agent, and `sharedWith` when two agents had a tool
  running in one checkout. It keeps its records in the `Ledger` the host gives.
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

## Pack it

```sh
npm run pack:core     # in the repository's root: builds core/dist and writes core/ghostframe-core-<version>.tgz
```

A host keeps the packed file and names it in its `package.json`
(`"ghostframe-core": "file:vendor/ghostframe-core-0.3.0-<commit>.tgz"`).
