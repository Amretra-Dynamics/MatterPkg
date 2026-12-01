# MatterPkg

**Portable application packages for robots.**

MatterPkg is an independent open-source project from Amretra Dynamics exploring application discovery, capability matching, and resolution of both software and physical dependencies across compatible robots.

## Project status

Early development; the features below are goals, not claims of implemented functionality.

- A machine-readable robot capability profile and application manifest.
- A resolver that explains compatible, missing, conflicting, and unverified dependencies.
- A local, deterministic simulation of benign applications across different virtual robot profiles.
- An adapter interface for future manufacturer-authorized integration.

The initial demonstration runs in simulation only. It does not control physical robots or bypass device permissions. No hardware certification or universal compatibility is claimed.

## Development

The Kiroween 2026 project is planned for the Frankenstein category (combining software package management with physical resource and robotic capability resolution). See `.kiro/steering/product.md` for the initial project brief. Implementation and tests will be developed with Kiro; development evidence will reflect actual use.

## Licence

Apache-2.0. See [LICENSE](LICENSE).
