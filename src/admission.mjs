// admission.mjs — robot-local admission of a placement against the package's
// declared limits and the receiving robot's own tool and payload.
//
// Pure function. The package limits come from the digest-pinned manifest
// (see identityDigest in native.mjs), the robot limits from the robot's own
// identity, and the load from a measurement taken on this robot's side.
//
// SPDX-License-Identifier: Apache-2.0

/**
 * @param {{ pkg: import('./native.mjs').NativePackage,
 *           robot: { robotId: string, maxMassG: number, toolId?: string },
 *           massG: number|null|undefined }} input
 * @returns {{ ok: true, massG: number, limitG: number }
 *         | { ok: false, reason: string, massG: number|null, limitG: number|null }}
 */
export function admitPlacement({ pkg, robot, massG }) {
  const range = pkg.admission?.massRangeG ?? null;
  if (typeof massG !== 'number' || !Number.isFinite(massG) || massG <= 0) {
    return { ok: false, reason: 'mass_not_measured', massG: null, limitG: robot.maxMassG ?? null };
  }
  if (range && (massG < range.min || massG > range.max)) {
    return { ok: false, reason: 'mass_outside_package_range', massG, limitG: range.max };
  }
  if (massG > robot.maxMassG) {
    return { ok: false, reason: 'mass_exceeds_robot_limit', massG, limitG: robot.maxMassG };
  }
  const tools = pkg.admission?.tools;
  if (tools && !tools.includes(robot.toolId)) {
    return { ok: false, reason: 'tool_not_admitted', massG, limitG: robot.maxMassG };
  }
  return { ok: true, massG, limitG: robot.maxMassG };
}
