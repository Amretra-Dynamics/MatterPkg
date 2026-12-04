# MatterPkg

A package manager for robot applications. This reference implementation checks an application against a workcell, explains which software and capability requirements are satisfied, and runs eligible packages in a local synthetic scene. It runs without an Amretra account or cloud service.

## Run the workbench

From a checkout with Python 3, run:

```sh
python3 -m http.server --bind 127.0.0.1 8000
```

Open [the local workbench](http://127.0.0.1:8000/). To share a single offline build, use the command below and open the resulting HTML in a modern browser. Dependencies and catalog data are embedded at build time.

```sh
python3 scripts/build_workbench.py MatterPkg-Workbench.html
```

1. Choose **block sort** and **bench gripper**. Inspect the checks, install the plan, and run it. Inspect the trace and final positions. Repeat with **slide table**. The same application binds to different simulated movement mechanisms.
2. Choose **lab prototype**. Its declared transfer rating lacks confirming fixture evidence. Change only the application to **color count**. Counting runs on the same profile using the color reader.
3. Try **load transfer** with **cell light tool**, **cell heavy tool**, and **cell old evidence**. The 4 kg part and 1.5 kg gripper exceed the 5 kg synthetic ceiling. A replacement tool with its predecessor’s rating produces an unknown load check. Compare workcells to inspect which checks changed.
4. Under **Check independent task evidence**, keep the controller result fixed and change what the simulated observer saw. A wrong destination gives a failed task. A missing or pre-action observation gives an unknown task.
5. Edit the input JSON and apply it to exercise the same resolver with your own task or profile. Export a fixture lock and verify it against the current selection. Lock verification recomputes the current assignment. It does not install arbitrary code or re-execute a previous physical operation.

## Native robot handoff (Frankenstein demo)

Two compiled Linux apps (Inspect and Place) run on independent robot runtimes against a simulated device. Each robot is its own OS process with its own state; there is no central controller, and the package store and operator console are not needed once a mission starts.

```sh
npm ci
npm test                                  # full suite
node scripts/frankenstein-demo.mjs        # same lost reply, twice, from one checkpoint
node scripts/operator-view.mjs --interrupt before-effect --mass 137
```

From the same checkpoint (block 1 sorted), with the original robot lost and its reply never delivered:

| Case | Evidence at the 120 g backup | Result |
| --- | --- | --- |
| Lost before the effect | Block in tray, old command fenced at the device | one backup command, block in its bin |
| Lost after the effect | Block observed in its bin | zero backup commands |
| Old command cannot be excluded | Block in tray, device has no fence | unknown, zero commands |
| Observation missing or stale | none usable | unknown, observation requested |
| Load changed from 100 g to 137 g | Block in tray | backup declines (`mass_exceeds_robot_limit`), the 250 g robot accepts the same load |

The devices are simulated. The live Megas run and all labels are in [docs/evidence.md](docs/evidence.md); the design is in [docs/architecture.md](docs/architecture.md) and [docs/megas-integration.md](docs/megas-integration.md).

![Operator status for the 137 g case](docs/screenshots/status-mass137.png)

## Author a fixture package

See [the catalog](fixtures/catalog.json) for three applications and six profiles. A package supplies numeric major.minor.patch software bounds (inclusive minimum, exclusive upper bound), capability names, and up to 64 ordered operations. The fixture world contains named bins and objects with unique IDs. The recipe visits objects initially in its source bin.

| Operation | Data | Result |
| --- | --- | --- |
| read | A named string field on the object and a matching read capability | Makes the value available to subsequent operations |
| route | A map from the last read value to a bin and a transfer provider | Moves the object to the selected destination |
| move | One destination and a transfer provider | Moves the object to that bin |
| count | A preceding read | Tallies the observed values without moving the object |

Workcell profiles name installed providers, versions, tool identity, tool mass, and the origin, scope and unit of the load claim. The fixture only admits a transfer if the combined mass of the tool and workpiece fits its confirmed gross ceiling for the installed tool. Catalog limits are synthetic. A source label in these imported files is a supplied assertion. A successful fixture check cannot establish physical eligibility or validate the manufacturer's load envelope.

## Reproduce the results

Node.js 22 or later runs the tests after `npm ci`. Python 3 and PyYAML run the ROS collector tests.

```sh
npm test
python3 -m unittest discover -s test -p 'test_*.py'
node scripts/evaluate.mjs
```

The [comparison report](fixtures/comparison-results.json) records all thirteen internally labelled synthetic cases. Both methods matched the five eligible cases and four known incompatibilities. Of the four cases labelled unknown, the declared-capability baseline approved two. It accepted a declared-only rating and a rating for the previously installed gripper. The evidence-aware resolver matched all thirteen labels. The static baseline matched eleven. Both methods checked the gross tool-plus-workpiece mass.

The fixture tests also exercise pre-action observations, different outcomes under the same controller result, rejection of an overweight scene object, and restoration of the original scene after a route fails. See the [Kiro review](.kiro/specs/workcell-evidence/requirements.md) for the requirement behind the stale-observation test.

## Vendor controller path and current limits

The [read-only ROS 2 collector](docs/controller-observations.md) can query a configured ROS graph. The development environment had no configured ROS 2 or URSim runtime, so the release evidence covers the collector's unavailable path and isolated parser tests. A live vendor session, a physical pickup, automated verification of physical evidence, and a comparison by an independent lab remain unverified. The fixture resolver currently checks installed versions and bindings. Searching alternative versions across transitive dependencies and validating a real tool's center-of-gravity envelope are open engineering work.

## Project and license

Developed for the Kiroween 2026 Frankenstein category. The original [steering brief](.kiro/steering/product.md) records the broader direction. MatterPkg runs without Megas Moves, Chitraagni or any commercial service. An optional, privately held Megas transport adapter can carry peer messages; the public repository contains only its contract. [Apache-2.0](LICENSE).
