# MatterPkg product direction

Initial owner-directed planning brief prepared before implementation. Use Kiro to refine requirements, design, tasks and tests; preserve genuine development evidence.

## Goal

Make robotic application requirements portable across compatible robot models by combining software dependency management with verified physical capabilities. Demonstrate this through a complete local simulator and application catalog, not a proprietary service dependency.

## Scope

- Discover three synthetic robot profiles with explicit capability provenance and limits.
- Define versioned application manifests declaring software packages, hardware capabilities, environmental requirements and resource constraints.
- Resolve dependencies deterministically, including alternative compatible adapters, explicit conflicts and missing requirements.
- Present an explainable compatibility result and reproducible lockfile.
- Run only benign, abstract simulated actions (sorting, educational demonstrations, and moving virtual objects). No real-world robot execution in this prototype.
- Require explicit authorization for future adapters; never infer that network discovery grants control.

## Quality gates

Test missing, incompatible, unverified and cyclic dependencies; stable resolution; permission denial; reproducibility; and simulated execution refusal when constraints are not met. Include working installation instructions, automated tests and a repeatable demonstration. Clearly label simulated versus verified hardware capabilities.

## Project boundaries

New repository and implementation, independently functional. Do not import private Amretra code, credentials, real user data, proprietary hardware assets, or unlicensed third-party assets. Preserve upstream notices. Apache-2.0 for original contributions. Keep Chitraagni commercial marketplace and Megas Moves unchanged. Do not use AWS startup-funded infrastructure for this project pending eligibility clarification.
