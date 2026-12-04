# Megas Moves integration

Verified against Megas Moves 0.5.0 (`megas serve`, MCP over stdio).

## What the interface provides

- Per-agent durable mailboxes: `agent_send`, `agent_inbox`, `agent_ack`, `agent_reply`, `agent_status`.
- Each message has `message_id`, `sequence`, `trace_id`, `sender_agent`, `recipient_agent`.
- Delivery only. Every message reports `authority_granted: false` and `execution_started: false`. The MCP client label is the agent identity and is not a credential.
- It exposes no task ID for a handoff. MatterPkg stores `message_id`, `sequence` and `trace_id`.

## How MatterPkg uses it

Each robot process starts its own `megas serve` session (agent `matterpkg-<run>-<robotId>`). Peers exchange the same typed messages they send over local sockets, inside `agent_send`. The relay delivers messages. It does not select a robot, grant control or start an app. Each receiving robot still admits work from its own tools, load and observations.

The adapter that drives `megas serve` is private and is not in this repository. `src/adapters/megas.mjs` loads it from `MATTERPKG_MEGAS_ADAPTER`; the contract it must satisfy is `assertTransport` in `src/adapters/transport.mjs`.

## What the live run does and does not show

- Shown: three independent robot processes, each with its own Megas MCP session, completed both lost-reply branches with every peer message carried over the Megas mailbox. Captured Megas message ids are in `evidence/live-megas.json`.
- Not shown: a Megas harness resident on each of several physical robots. All sessions use one Megas installation on one host. The scene device is simulated. No physical robot took part.

Reproduce (needs a local Megas Moves install and the private adapter):

```sh
MATTERPKG_MEGAS_ADAPTER=/path/to/megas-adapter.mjs node scripts/live-megas-handoff.mjs
```

Without the adapter the command exits with `BLOCKED` and performs no run.
