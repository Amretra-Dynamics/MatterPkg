// megas.mjs — loader for the robot-local Megas Moves transport adapter.
//
// The public repository ships the transport contract (transport.mjs) and the
// local simulator transport. The adapter that drives a robot's own Megas Moves
// harness is private (credentials, installation details and OS internals), so
// this module only loads it from a path the robot's owner supplies:
//
//   MATTERPKG_MEGAS_ADAPTER=/path/to/private/megas-adapter.mjs
//
// The private module must export `createMegasTransport(options)` returning an
// object that satisfies assertTransport() with label 'megas'. Credentials are
// read by that module from its own environment, never from this repository.
//
// SPDX-License-Identifier: Apache-2.0

import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { assertTransport } from './transport.mjs';

export class MegasAdapterUnavailable extends Error {
  constructor(message) {
    super(message);
    this.name = 'MegasAdapterUnavailable';
  }
}

/**
 * @param {object} options  passed through to the private adapter (selfId, peers, ...)
 * @param {{ adapterPath?: string }} [config]
 */
export async function loadMegasTransport(options, { adapterPath = process.env.MATTERPKG_MEGAS_ADAPTER } = {}) {
  if (!adapterPath) {
    throw new MegasAdapterUnavailable(
      'MATTERPKG_MEGAS_ADAPTER is not set; the live Megas transport is not available in this environment.');
  }
  const mod = await import(pathToFileURL(path.resolve(adapterPath)).href);
  if (typeof mod.createMegasTransport !== 'function') {
    throw new MegasAdapterUnavailable('Adapter module does not export createMegasTransport().');
  }
  return assertTransport(await mod.createMegasTransport(options));
}
