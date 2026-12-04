# Native robot handoff design

## Execution and ownership

MatterPkg's compiler binds artifact digests, target OS and CPU, permitted capabilities and an observable finish condition. A robot's MatterPkg runtime verifies the artifact and forwards native app requests through that robot's capability checks. An Inspect observation includes the object, observed location or intended bin as appropriate, frame revision, capture time and observer identity. Place consumes a current observation plus verified mass. The new runtime may accept per-run mass within a manifest range. In the pinned fixture, Block Sort uses a package-wide maximum. Changing that maximum changes the digest. The companion mass replay documents the distinction.

Each robot hosts its own Megas Moves harness. Its local agents can inspect evidence, offer capabilities, accept work and call native apps on that robot. Peers exchange offers, claims, observations and receipts through the mechanism that the installed harness actually supports. Verify the existing interface before implementing an adapter. Preserve any real robot, harness, agent, session or message identifiers that the interface exposes. Record separately how each endpoint's identity was established. A shared relay may deliver messages but has no authority to select a machine or launch an application. The package store distributes verified artifacts. The console starts a job and projects the event trace. Local tests model the same boundaries with independent OS processes, separate state roots and independently restartable endpoints.

The lab prototype may provide the Inspect observation, the Bench Gripper attempts the original Place, and the Slide Table is the candidate backup. If all three participate, trace their three independent runtimes and, for a live integration claim covering all three, their own onboard harnesses. If an eligible placement robot also supplies Inspect, distinguish its two roles and local agents or processes in the trace. Record any independent simulator observation used as the test oracle separately.

## Transfer of one block

Carry one stable operation key for the mission, goal revision, block and leg across all retries and owners. The active owner acts under a generation. Admit a replacement only after the previous owner has demonstrably settled outstanding effects and released the operation, or a shared resource's execution boundary can fence the old generation atomically against effects, account for work already accepted, and hand authority to one replacement. An expired heartbeat proves lost contact. It cannot show whether a queued command can still act. If the required evidence is unavailable, keep the operation unresolved and log why. Recheck the current object location, tool, load and capabilities on the receiving robot before dispatch.

For the virtual workcell, the simulated object or device can serialize ownership for that resource, validate the generation at actual effect time, deduplicate by operation key and commit the scene change and receipt together. Keep scheduling decisions and robot-local state on each robot. Real actuators require their own supported settle or fencing evidence. A software token by itself cannot cancel motion already queued on a device. Record delivery acknowledgement, acceptance, observed effect and actor attribution separately. A newly observed destination can establish that no replacement placement is needed. If old authority is still uncertain, show that separately and continue withholding commands.

## Acceptance trace

Save an identical checkpoint after the first block is sorted. Run with the same pinned package, second block, goal and apparent timeout. Use independently read final scene state to check the trace. Show the following branches.

| Experiment | Evidence at backup | Required observation |
| --- | --- | --- |
| Lost reply before effect | Source confirmed, old authority settled, eligible backup accepts | One backup placement and one effect for this leg, with the block in its bin |
| Lost reply after effect | Fresh destination observation | Zero backup commands, one original effect, and the completed first block preserved |
| Source visible, former queue uncertain | Fresh source and no evidence that an old effect is excluded | Zero backup commands, unresolved authority with the recorded reason |
| Evidence missing, stale or contradictory | No usable current observation | Zero backup commands, observation requested and the step remains open |
| Overweight or changed tool | Source confirmed, original authority settled, local admission fails | Zero backup commands and the measured rejection reason |
| Duplicate or delayed command across restart | Old generation or an already committed operation | Zero additional effects, receipt and first block preserved |

Record each endpoint and its mode, robot ID, known local harness and agent/session ID, process and app digest, mission and operation key, generation, observation and age, eligibility decision, transfer evidence, dispatched count by robot, committed effects and final independent scene observation. If the harness does not expose a useful ID, retain the native evidence available and label any test correlation IDs separately. A stronger claim requires independently attributable evidence.
