# Implementation Plan: Native Robot Handoff

## Overview

Implement the native two-worker handoff pipeline for MatterPkg: digest-pinned compiled apps launched as OS processes, local mission evidence in SQLite, the Frankenstein pre/post-commit decision logic, a Megas transport adapter, an operator status view, and multi-leg route composition. The existing fixture tests remain green throughout. Tasks build incrementally; Tasks 4, 5, and 6 are independent of each other and can run after Task 3 completes.

## Tasks

- [x] 1. Launch the two native apps
  - [x] 1.1 Define the native package schema and digest-pin format
    - Write the JSON schema for a compiled app package entry (name, arch, os, digest, path)
    - Add digest verification logic (SHA-256) in `src/matterpkg.mjs` or a new `src/native.mjs`
    - _Requirements: FR-18 / T23_
  - [x] 1.2 Build the Inspect binary for Linux x86-64
    - Write a minimal C or Go program that opens a local Unix socket, reads an observation request, and writes a typed JSON observation response
    - Provide a `Makefile` or `build.sh` that pins the output digest
    - _Requirements: FR-18 / T23_
  - [x] 1.3 Build the Place binary for Linux x86-64
    - Write a minimal C or Go program that connects to the same socket, reads a placement command, and writes a typed JSON placement receipt
    - Pin the output digest alongside the Inspect binary
    - _Requirements: FR-18 / T23_
  - [x] 1.4 Implement the host launcher in Node.js
    - Add `src/launcher.mjs` that reads a package manifest, verifies both digests, checks target arch/OS, and spawns Inspect and Place as independent child processes
    - Reject on digest mismatch or unsupported target before launch; write rejection reason to stderr
    - _Requirements: FR-18 / T23_
  - [x]* 1.5 Write tests for T23 (clean launch, bad digest, bad arch)
    - Verify that a clean manifest starts two live processes
    - Verify that a tampered binary is rejected before any process starts
    - Verify that a manifest for a non-matching arch/OS is rejected
    - _Requirements: FR-18 / T23_

- [x] 2. Complete one batch through two workers
  - [x] 2.1 Implement the mission and worker session model
    - Define `Mission`, `Worker`, and `RobotIdentity` types in `src/mission.mjs`
    - Keep worker identity and robot identity in separate fields (never merged)
    - _Requirements: FR-19 / T24_
  - [x] 2.2 Implement object-specific observation exchange over IPC
    - Add `src/exchange.mjs` that routes an observation from the Inspect worker to the Place worker using the object ID as a key
    - Record actual process, worker, target, package, and transport identities in each message envelope
    - _Requirements: FR-19 / T24_
  - [x] 2.3 Implement the SQLite evidence store
    - Create `src/store.mjs` using `better-sqlite3` (or equivalent)
    - Schema: objects, workers, observations, placements, receipts; one logical operation key per (mission, goal revision, object, leg)
    - _Requirements: FR-19 / T24_
  - [x] 2.4 Implement interrupt and checkpoint support
    - Add a `checkpoint` function that snapshots current evidence so a run can resume from that point
    - On interrupt of the second block, preserve the first block's completed evidence untouched
    - _Requirements: FR-19 / T24_
  - [x]* 2.5 Write tests for T24
    - Two local worker sessions complete one full batch (first block succeeds, second is interrupted)
    - Verify that per-object evidence is preserved for completed objects after the interrupt
    - _Requirements: FR-19 / T24_

- [x] 3. Checkpoint — ensure Tasks 1 and 2 pass before proceeding
  - Ensure all tests pass, ask the user if questions arise.

- [x] 4. Implement the Frankenstein decision logic
  - [x] 4.1 Implement claim generation and operation key
    - Add `claimGeneration` counter per object in the SQLite store
    - New assignment → new generation; retry → same logical operation key
    - _Requirements: FR-20 / T25_
  - [x] 4.2 Implement the pre-commit interruption path
    - Detect pending (not yet committed) move: source observation present, no receipt
    - Exclude old authority, verify object at source, then issue one backup move
    - _Requirements: FR-20 / T25_
  - [x] 4.3 Implement the post-commit zero-dispatch path
    - Detect confirmed complete move: receipt present and freshly observed correct bin
    - Issue zero replacement commands
    - _Requirements: FR-20 / T25_
  - [x] 4.4 Implement the unknown/evidence-missing path
    - When evidence is insufficient to settle the decision, return `Unknown` status and emit an observation request
    - Leave the step unresolved in the store
    - _Requirements: FR-20 / T25_
  - [x] 4.5 Implement mass binding and 120 g / 137 g refusal
    - Bind declared mass range to the package digest
    - Verify that a 120 g backup refuses a 137 g task input under a package that only permits that input
    - _Requirements: FR-22 / T26_
  - [x] 4.6 Implement delayed-generation refusal
    - Reject any commit attempt whose claim generation is older than the current generation for that object
    - _Requirements: FR-22 / T26, T28_
  - [x] 4.7 Implement restart durability
    - On supervisor restart, reload all evidence from SQLite and resume from the last checkpoint
    - Earlier completed objects and receipts must survive a full process exit and restart
    - _Requirements: FR-22 / T28_
  - [x]* 4.8 Write tests for T25, T26, and T28
    - Pre-commit case: one backup move dispatched, assert dispatch count = 1
    - Post-commit case: zero backup commands dispatched, assert dispatch count = 0
    - Unknown case: status is `Unknown`, observation request emitted
    - Mass refusal: 120 g backup refuses 137 g request
    - Delayed generation: old-generation commit is rejected
    - Restart durability: completed objects and receipts present after restart
    - _Requirements: FR-20, FR-22 / T25, T26, T28_

- [x] 5. Checkpoint — ensure Task 4 passes before proceeding
  - Ensure all tests pass, ask the user if questions arise.

- [x] 6. Implement the Megas transport adapter
  - [x] 6.1 Define the Megas adapter interface
    - Add `src/adapters/megas.mjs` that exposes the same `assign`, `observe`, and `place` interface used by the local worker path
    - Keep credentials out of the repository; read them from environment variables
    - _Requirements: FR-19 / T24 (Megas integration path)_
  - [x] 6.2 Implement agent session 1 (inspector)
    - Wire the Inspect worker to a real Megas agent session; capture and store the Megas task ID
    - Implemented over the Megas agent mailbox (`agent_send`/`agent_inbox`). The interface exposes `message_id`, `sequence` and `trace_id`, not a task ID; those are stored. See docs/megas-integration.md.
    - _Requirements: FR-19 / T24_
  - [x] 6.3 Implement agent session 2 (placer/backup)
    - Wire the Place worker to a second real Megas agent session; capture and store its Megas task ID
    - _Requirements: FR-19 / T24_
  - [x] 6.4 Implement per-trace transport labeling
    - Every evidence record and log line must carry a `transport` field (`"local"` or `"megas"`)
    - _Requirements: FR-19 / T24_
  - [x]* 6.5 Write tests for T24 on the live Megas path
    - Two Megas agent sessions complete the same batch as the local run
    - Verify that task IDs are captured and that all traces carry the `megas` transport label
    - Compare final evidence store state with the local-run baseline
    - _Requirements: FR-19 / T24_

- [x] 7. Implement the operator status view
  - [x] 7.1 Implement the per-block status model
    - Add `src/status.mjs` that queries the SQLite store and returns one record per block: expected location, observed location, owner, decision, and reason
    - _Requirements: FR-20 / T25_
  - [x] 7.2 Implement the operator CLI or HTML table
    - Render the per-block status as a plain CLI table or a minimal HTML table row-per-block
    - Expose interruption-point and load as editable controls (input fields or CLI flags)
    - _Requirements: FR-20 / T25_
  - [x] 7.3 Implement revision recording
    - Record the tested goal revision, the Kiro spec identifier, the code change reference, and the regression description alongside each status snapshot
    - _Requirements: FR-20 / T25_
  - [x]* 7.4 Write tests for operator view coverage of T25 and T26 results
    - Verify that the status model returns the correct decision and reason for pre-commit and post-commit interrupt scenarios
    - Verify that interruption point and load values round-trip through the control layer
    - _Requirements: FR-20, FR-22 / T25, T26_

- [x] 8. Implement multi-leg route composition
  - [x] 8.1 Define the staged route model
    - Add `src/route.mjs` with leg entries carrying source pad, destination pad, tool identity, and completion status
    - _Requirements: Follow-on FR-21 / T27_
  - [x] 8.2 Implement the shared-pad check
    - Permit a complete two-leg route when both legs share pad P
    - _Requirements: Follow-on FR-21 / T27_
  - [x] 8.3 Implement disconnected-pad refusal
    - Block a route and issue zero moves when the destination machine uses disconnected pad Q
    - _Requirements: Follow-on FR-21 / T27_
  - [x] 8.4 Implement first-leg reuse on tool change
    - When the tool identity changes on leg 2, invalidate leg 2 but preserve and reuse the completed leg 1 result
    - _Requirements: Follow-on FR-21 / T29_
  - [x] 8.5 Implement goal-revision / receipt relationship
    - A fresh goal revision must preserve its relationship to historical receipts from prior revisions
    - _Requirements: Follow-on FR-21 / T29_
  - [x]* 8.6 Write tests for T27 and T29
    - Shared-pad route: both legs complete, dispatch counts > 0
    - Disconnected-pad route: zero moves issued, route blocked
    - Tool-change reuse: leg 1 evidence intact, leg 2 invalidated
    - Goal-revision receipt: new revision references prior receipts correctly
    - _Requirements: Follow-on FR-21 / T27, T29_

- [x] 9. Final checkpoint — ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

## Notes

- Status: every task above is implemented and verified by `npm test`; see docs/evidence.md for the commands and the live/simulated labels. The live Megas run uses one Megas installation with one MCP session per robot process. It is not a harness resident on each of several physical robots.

- Tasks marked with `*` are optional and can be skipped for faster MVP progress
- Tasks 6, 7, and 8 are independent of each other and can run in parallel after Task 4 completes
- The first reviewable milestone is Tasks 1–4 on the direct route
- External-author validation, URSim, commercial distribution, private OS integration, and real hardware are later milestones
- Keep Megas credentials in environment variables; never commit them

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1"] },
    { "id": 1, "tasks": ["1.2", "1.3"] },
    { "id": 2, "tasks": ["1.4"] },
    { "id": 3, "tasks": ["1.5"] },
    { "id": 4, "tasks": ["2.1"] },
    { "id": 5, "tasks": ["2.2", "2.3"] },
    { "id": 6, "tasks": ["2.4"] },
    { "id": 7, "tasks": ["2.5"] },
    { "id": 8, "tasks": ["3"] },
    { "id": 9, "tasks": ["4.1"] },
    { "id": 10, "tasks": ["4.2", "4.3", "4.4"] },
    { "id": 11, "tasks": ["4.5", "4.6", "4.7"] },
    { "id": 12, "tasks": ["4.8"] },
    { "id": 13, "tasks": ["5"] },
    { "id": 14, "tasks": ["6.1", "7.1", "8.1"] },
    { "id": 15, "tasks": ["6.2", "7.2", "8.2", "8.3"] },
    { "id": 16, "tasks": ["6.3", "7.3", "8.4", "8.5"] },
    { "id": 17, "tasks": ["6.4"] },
    { "id": 18, "tasks": ["6.5", "7.4", "8.6"] },
    { "id": 19, "tasks": ["9"] }
  ]
}
```
