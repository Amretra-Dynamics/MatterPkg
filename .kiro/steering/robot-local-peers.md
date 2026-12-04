# Robot-local Megas Moves architecture

Each participating robot has its own Megas Moves agent harness. Agents and native apps on a robot can issue commands only to that robot. The MatterPkg store distributes packages. An operator console may observe or start a work order. During the mission, peers exchange addressed work offers, responses and evidence. Each receiving robot evaluates its own installed apps, tools, payload and observations before it accepts or declines.

When a reply is lost, peers use the mission information already delivered. A backup can place the block only after confirming it remains at source and establishing that the original robot's outstanding command can no longer take effect. If the block is already in its destination, issue zero replacement moves. If either fact is unresolved, wait and report what is missing. Exercise these branches with the store and console disconnected. Record simulated runtime and live robot-local Megas evidence separately.
