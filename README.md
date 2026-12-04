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

Node.js 22 or later runs the reference tests without installing npm packages. Python 3 and PyYAML run the ROS collector tests.

```sh
node --test test/*.test.mjs
python3 -m unittest discover -s test -p 'test_*.py'
node scripts/evaluate.mjs
```

The [comparison report](fixtures/comparison-results.json) records all thirteen internally labelled synthetic cases. Both methods matched the five eligible cases and four known incompatibilities. Of the four cases labelled unknown, the declared-capability baseline approved two. It accepted a declared-only rating and a rating for the previously installed gripper. The evidence-aware resolver matched all thirteen labels. The static baseline matched eleven. Both methods checked the gross tool-plus-workpiece mass.

The fixture tests also exercise pre-action observations, different outcomes under the same controller result, rejection of an overweight scene object, and restoration of the original scene after a route fails. See the [Kiro review](.kiro/specs/workcell-evidence/requirements.md) for the requirement behind the stale-observation test.

## Vendor controller path and current limits

The [read-only ROS 2 collector](docs/controller-observations.md) can query a configured ROS graph. The development environment had no configured ROS 2 or URSim runtime, so the release evidence covers the collector's unavailable path and isolated parser tests. A live vendor session, a physical pickup, automated verification of physical evidence, and a comparison by an independent lab remain unverified. The fixture resolver currently checks installed versions and bindings. Searching alternative versions across transitive dependencies and validating a real tool's center-of-gravity envelope are open engineering work.

## Project and license

Developed for the Kiroween 2026 Frankenstein category. The original [steering brief](.kiro/steering/product.md) records the broader direction. MatterPkg is independent of Megas Moves, Chitraagni and any commercial service. [Apache-2.0](LICENSE).
