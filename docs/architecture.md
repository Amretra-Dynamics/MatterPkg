# Architecture

MatterPkg has no central controller. Each robot runs its own MatterPkg runtime and decides from its own evidence.

```
 package store ──(distributes verified apps; offline after install)
 operator console ──(starts a work order, reads status; offline during the interruption)

 inspect-arm            bench-gripper (original)        slide-table (backup, 120 g)
 own process + state    own process + state             own process + state
 Inspect app            Place app                       Place app
      \                      |                               /
       └──── addressed peer messages (transport: local sockets, or Megas mailbox) ────┘
                              |
                     simulated scene device (shared resource, execution fence)
```

| Piece | File | Role |
| --- | --- | --- |
| Native packages | `packages/inspect`, `packages/place`, `src/native.mjs`, `src/launcher.mjs` | Compiled Linux x86-64 apps. Artifact digest and an identity digest that binds the declared mass range and tool list are verified before launch. |
| Admission | `src/admission.mjs` | Package range, robot payload limit, tool list. Runs on the receiving robot. |
| Robot runtime | `src/robot.mjs` | One robot: identity, SQLite state (`src/store.mjs`), native apps, peer messages, recovery, route legs. |
| Recovery decision | `src/frankenstein.mjs` | Pure function. One command, zero commands, refused, or unknown with the missing evidence. |
| Device | `src/scene.mjs` | SIMULATED. Serializes authority per block with a fence generation, validates generation, source and operation key when a command takes effect, and commits the effect with its record. |
| Transport | `src/adapters/transport.mjs`, `src/adapters/megas.mjs` | Contract plus local sockets. The live Megas adapter is loaded from a private path. |
| Routes | `src/route.mjs` | Shared pad, disconnected pad, tool change, goal revision. |
| Operator | `src/operator.mjs`, `src/status.mjs`, `scripts/operator-view.mjs` | Starts a work order and renders one row per block. |

## Decision rules

The backup acts only on evidence it collected itself. A lost reply and an expired timer never count as proof.

| Evidence at the backup | Result |
| --- | --- |
| No observation, or one older than 30 s | `unknown`, observation requested |
| Block seen at its intended bin | zero commands |
| Block seen elsewhere, or receipt and observation disagree | `unknown` |
| Block at source, local admission fails | `refused` with the measured reason, zero commands, no fence raised |
| Block at source, device offers no fence | `unknown` (`old-authority-unsettled`), zero commands |
| Block at source, device reports the original effect already committed | zero commands |
| Block at source, fence raised on the device | exactly one backup command |

One logical operation key (`mission/goal-revision/block/leg`) is carried across retries and owners. The claim generation is separate: the device refuses a command whose generation is below its fence, and refuses a second effect for the same key.

## What is simulated

The scene device, the three robots' hardware and the load readings are simulated. The native apps, the OS processes, the SQLite state and the peer messages are real. See `docs/evidence.md` for what each run proves.
