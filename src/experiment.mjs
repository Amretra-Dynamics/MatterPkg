// experiment.mjs — the Frankenstein acceptance experiment.
//
// 1. Run block 1 through two robots (inspect-arm observes, bench-gripper places)
//    and save an identical checkpoint of every robot's state and the scene.
// 2. From that same checkpoint, run block 2 with the original robot lost at a
//    chosen point, and let the backup (slide-table) recover from its own evidence.
//
// SIMULATED devices, real OS processes, local transport. See harness.mjs.
//
// SPDX-License-Identifier: Apache-2.0

import { Workcell, DEFAULT_ROLES } from './harness.mjs';
import { setBlockMass, openScene, closeScene } from './scene.mjs';

export const MISSION_ID = 'mission-1';
export const GOAL_REVISION = 'goal-1';

export function orderFor(blocks, roles = DEFAULT_ROLES) {
  return { missionId: MISSION_ID, goalRevision: GOAL_REVISION, sourceLocation: 'tray', roles, blocks };
}

/** Block 1 sorted by the two-robot team; returns the saved checkpoint name. */
export async function buildCheckpoint(wc, { block2MassG = 100, observeTimeoutMs = 2000 } = {}) {
  wc.seed([{ objectId: 'block-1', massG: 100 }, { objectId: 'block-2', massG: block2MassG }]);
  for (const id of ['inspect-arm', 'bench-gripper', 'slide-table']) await wc.startRobot(id, { observeTimeoutMs });
  const op = await wc.startOperator();
  const acks = await op.startMission(orderFor([{ objectId: 'block-1', massG: 100 }]), Object.keys(wc.robots));
  await wc.waitFor(() => wc.readRobot('bench-gripper', MISSION_ID)?.receipts.length === 1, { label: 'block-1 receipt' });
  await wc.waitFor(() => wc.readRobot('slide-table', MISSION_ID)?.receipts.length === 1, { label: 'receipt mirrored to backup' });
  await wc.checkpoint('after-block-1');
  return { name: 'after-block-1', acks };
}

/**
 * Run block 2 from the checkpoint.
 *
 * @param {Workcell} wc
 * @param {{ interrupt?: 'after-accept'|'after-effect'|null, massG?: number, fenceSupported?: boolean,
 *           inspectorUp?: boolean, staleObservationMs?: number, recoveryTimeoutMs?: number,
 *           recoverVia?: 'watchdog'|'operator' }} variant
 */
export async function runBlock2(wc, variant = {}) {
  const { interrupt = 'after-accept', massG = 100, fenceSupported = true, inspectorUp = true,
          staleObservationMs = 0, recoveryTimeoutMs = 1200, recoverVia = (inspectorUp && !variant.restartBackup) ? 'watchdog' : 'operator',
          restartBackup = false, drainAfter = false, observeTimeoutMs = 1000 } = variant;
  wc.restore('after-block-1');
  wc.withScene(s => setBlockMass(s, 'block-2', massG));
  wc.setSceneMode({ fenceSupported, online: true });

  const inspectorFaults = staleObservationMs ? { staleObservationMs } : {};
  await wc.startRobot('inspect-arm', { faults: inspectorFaults, observeTimeoutMs });
  await wc.startRobot('slide-table', { recoveryTimeoutMs: recoverVia === 'watchdog' ? recoveryTimeoutMs : 0, observeTimeoutMs });
  const primaryFaults = interrupt ? { interrupt: { objectId: 'block-2', point: interrupt } } : {};
  await wc.startRobot('bench-gripper', { faults: primaryFaults, observeTimeoutMs });

  const op = await wc.startOperator();
  const order = orderFor([{ objectId: 'block-1', massG: 100 }, { objectId: 'block-2', massG }]);
  const robotIds = Object.keys(wc.robots);
  const acks = await op.startMission(order, robotIds);
  // The console and the package store are not needed from here on.
  await wc.stopOperator();

  let operatorRecovery = null;
  if (interrupt) {
    await wc.waitFor(() => !wc.isRunning('bench-gripper'), { label: 'original robot lost' });
    if (!inspectorUp) await wc.stopRobot('inspect-arm');
    if (restartBackup) {
      // Full process exit and restart of the backup: it must recover from its own stored evidence.
      await wc.stopRobot('slide-table');
      await wc.startRobot('slide-table', { observeTimeoutMs });
    }
    if (recoverVia === 'operator') {
      const consoleAgain = await wc.startOperator();
      operatorRecovery = (await consoleAgain.recover('slide-table', MISSION_ID, 'block-2'))?.payload ?? null;
      await wc.stopOperator();
    }
  }
  const backupDecided = () => wc.readRobot('slide-table', MISSION_ID)?.decisions.filter(d => d.objectId === 'block-2' && d.robotId === 'slide-table');
  const decisions = await wc.waitFor(() => { const d = backupDecided(); return d?.length ? d : null; },
    { timeoutMs: 15_000, label: 'backup decision' }).catch(() => []);
  // Give a late placement time to finish writing its receipt.
  await new Promise(r => setTimeout(r, 150));
  // The device now runs whatever it had already accepted: a fenced command must not take effect.
  const lateDrain = drainAfter ? wc.drainDeviceQueue('block-2') : null;
  return { acks, operatorRecovery, backupDecision: decisions.at(-1) ?? null, lateDrain };
}

/** Everything an auditor needs, read from each robot's own state and the independent scene file. */
export function collect(wc) {
  return { snapshots: wc.readAll(MISSION_ID), scene: wc.sceneState() };
}

/** Backup commands reaching the device: commands from `robotId` for `objectId`. */
export function deviceCommands(scene, robotId, objectId) {
  return scene.commands.filter(c => c.robotId === robotId && c.objectId === objectId);
}
