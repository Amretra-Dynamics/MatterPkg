#!/usr/bin/env node
// robot-node.mjs — run one robot's MatterPkg runtime as its own OS process.
//
// Usage: node scripts/robot-node.mjs '<json config>'
//   { robotId, robotType, maxMassG, toolId, stateRoot, scenePath, socketPath,
//     packages: { inspect?, place? }, faults?, recoveryTimeoutMs?, observeTimeoutMs?,
//     transport?: 'local' | 'megas' }
//
// Prints one line `READY {identity json}` once the robot accepts messages.
// SPDX-License-Identifier: Apache-2.0

import { RobotRuntime } from '../src/robot.mjs';
import { LocalSocketTransport } from '../src/adapters/transport.mjs';
import { loadMegasTransport } from '../src/adapters/megas.mjs';

const cfg = JSON.parse(process.argv[2] ?? '{}');
const transport = cfg.transport === 'megas'
  ? await loadMegasTransport({ selfId: cfg.robotId, peers: cfg.peers ?? {} })
  : new LocalSocketTransport({ selfId: cfg.robotId, socketPath: cfg.socketPath, peers: cfg.peers ?? {} });

const robot = new RobotRuntime({ ...cfg, transport, exitOnCrash: true });
const identity = await robot.start();
console.log(`READY ${JSON.stringify(identity)}`);

const shutdown = async () => { await robot.stop(); process.exit(0); };
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
