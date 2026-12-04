# Evidence and reproduction

Run `npm ci` once (installs `better-sqlite3`). Node.js 22 or later, Linux x86-64, `gcc` only if you rebuild the native apps (`npm run build:native`).

| Result | Command | Mode |
| --- | --- | --- |
| Whole suite (unit, integration, fault injection, restart, end to end) | `npm test` | Local workers, simulated device |
| Baseline resolver and fixtures | `node scripts/evaluate.mjs` | Fixture simulation |
| Python collector tests | `python3 -m unittest discover -s test -p 'test_capture_ros_state.py'` | Offline parser tests |
| Native apps launch, tamper and arch rejection (T23) | `node --test test/native-launch.test.mjs` | Real compiled processes |
| Two apps, one batch through two workers (T24) | `node scripts/run-batch-demo.mjs` and `node --test test/handoff.test.mjs` | Local workers |
| Same lost reply twice: one move, zero moves, unknown, 137 g refusal (T25, T26) | `node scripts/frankenstein-demo.mjs` | Local workers, simulated device |
| Restart durability, delayed old command, duplicate delivery (T28) | `node --test test/handoff.test.mjs` | Local workers, simulated device |
| Shared pad, disconnected pad, tool change, goal revision (T27, T29) | `node --test test/route.test.mjs` | Local workers, simulated device |
| Operator view with editable controls | `node scripts/operator-view.mjs --interrupt before-effect --mass 137 --html status.html` | Local workers, simulated device |
| Handoff over live Megas Moves agent sessions | `MATTERPKG_MEGAS_ADAPTER=… node scripts/live-megas-handoff.mjs` | Live Megas mailbox, simulated device |

## Labels

- **Local workers**: compiled Linux apps and robot runtimes as separate OS processes, own state roots, one host, local sockets.
- **Live Megas**: peer messages carried by Megas Moves 0.5.0 agent mailboxes. One installation, one MCP session per robot process.
- **Simulated device**: `src/scene.mjs`. Every position, load and fence in these runs comes from it.
- **Physical robotics**: none. No result here is physical-robot evidence.

Saved outputs: `evidence/frankenstein-local.json`, `evidence/live-megas.json`, `docs/screenshots/`.
The ownership model in the private handoff is design evidence only and is not part of this repository.
