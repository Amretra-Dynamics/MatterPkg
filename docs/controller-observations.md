# Capture one ROS 2 controller observation

From an environment with the ROS 2 Jazzy CLI, ros2controlcli and Python's PyYAML available, source the configured ROS workspace and select the intended ROS domain. To read a configured URSim session, run:

```sh
python3 scripts/capture_ros_state.py --environment ursim > observation.json
```

For namespaced installations use `--controller-manager /lab/controller_manager --joint-topic /lab/joint_states`. The collector lists loaded controllers with their types and lifecycle states, reads publisher identities for the selected JointState topic, and waits for one position sample. Each query times out after six seconds. It prints a JSON record and exits with status 2 if any necessary part is unavailable. If the selected topic has another type or no publisher, it skips sampling.

The environment label comes from the operator. Confirm simulator identity and driver configuration separately before using this observation as vendor evidence. Publisher identities describe the graph when queried. A subscription sample does not identify which publisher emitted it. ROS message time and local receipt time use separate clocks. Joint positions follow the JointState convention (radians for rotary joints, meters for prismatic joints). The observed sample establishes only the reported state. It cannot verify a completed trajectory, grasp, physical deployment or object destination. The collector never submits a motion request.

Run the parser and status tests offline from the repository root with:

```sh
python3 -m unittest discover -s test -p 'test_capture_ros_state.py'
```
