# @sulla/plugin-sdk

Everything a third party needs to build a Sulla Desktop plugin:

- **Protocol v1 types** (`@sulla/plugin-sdk/protocol`): manifest, permissions, slots, bridge
  methods, topics, data shapes, error codes and limits. A standalone copy of Desktop's
  contract (`pkg/sulla-desktop/shared/plugins/`); the names are identical.
- **`SullaPluginClient`**: a typed client over `window.sullaPlugin`
  (`host`, `theme`, `chat.{agents,results,decisions,files,artifacts}`, `navigate`, `storage`,
  `subscribe`, `watch`, `onRevoked`), with errors mapped to `SullaPluginError` codes.
- **`BridgeTransport`**: protocol v1 on the wire (request/response correlation, explicit
  `bridge.subscribe`/`bridge.unsubscribe`, `bridge.revoked`), for preloads, tests and tools.
- **`sulla-plugin` CLI** (`@sulla/plugin-sdk/tooling` in code): `validate <dir>` and
  `pack <dir> [--out file]`, which writes a deterministic zip and prints its sha256.

```ts
import { SullaPluginClient } from '@sulla/plugin-sdk';

const sulla = SullaPluginClient.fromWindow();
const stop = sulla.chat.agents.watch(rows => render(rows), error => console.warn(error.code));
```

Full guide: [`docs/plugins/README.md`](../../docs/plugins/README.md).

## Build

Standalone (not a root Yarn workspace), with no runtime dependencies:

```sh
cd packages/plugin-sdk
npm install      # TypeScript + @types/node only
npm run build    # → dist/
node dist/cli/bin.js validate ../../examples/plugins/hello-plugin
```

`dist/index.js` and `dist/protocol/v1.js` are browser-safe ES modules. `dist/tooling.js` and
the CLI use Node (22+).

Tests live with the Desktop suite: `pkg/sulla-desktop/agent/tests/Unit/Plugins/PluginSdk*.spec.ts`.
