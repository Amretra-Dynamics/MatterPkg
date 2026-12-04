import unittest
from unittest.mock import patch, call
from scripts import capture_ros_state as capture


TOPIC = """Type: sensor_msgs/msg/JointState

Publisher count: 1

Node name: broadcaster
Node namespace: /lab
Endpoint type: PUBLISHER

Subscription count: 0
"""
MESSAGE = """header:
  stamp: {sec: 12, nanosec: 43}
  frame_id: base
name: [j1, j2]
position: [0.1, 0.2]
---
"""


class CaptureTests(unittest.TestCase):
    @patch("scripts.capture_ros_state.subprocess.run", side_effect=FileNotFoundError())
    def test_missing_cli_produces_no_observations(self, execute):
        record = capture.collect("ursim", "/cm", "/js")
        self.assertEqual(record["controllers"]["status"], "cli-unavailable")
        self.assertEqual(record["sample"]["status"], "not-collected")
        self.assertEqual(record["status"], "incomplete")
        self.assertEqual(record["environment"]["source"], "operator-declared")
        execute.assert_called_once()

    @patch("scripts.capture_ros_state.read_ros")
    def test_queries_and_normalization(self, read):
        read.side_effect = [("ok", "arm [pkg/Arm] active\nother pkg/Passive inactive"),
                            ("ok", TOPIC), ("ok", MESSAGE)]
        result = capture.collect("ursim", "/cm", "/js")
        self.assertEqual(result["status"], "observed")
        self.assertEqual(result["controllers"]["listed"][0]["state"], "active")
        self.assertEqual(result["controllers"]["listed"][1]["state"], "inactive")
        self.assertEqual(result["topic"]["discovered_publishers"], ["/lab/broadcaster"])
        self.assertEqual(result["sample"]["position"], [.1, .2])
        self.assertEqual(result["sample"]["ros_stamp"], {"sec": 12, "nanosec": 43})
        self.assertEqual(read.call_args_list, [
            call(["control", "list_controllers", "-c", "/cm"]),
            call(["topic", "info", "--verbose", "/js"]),
            call(["topic", "echo", "--once", "--qos-reliability", "best_effort", "/js", capture.JOINT_TYPE])])

    @patch("scripts.capture_ros_state.read_ros")
    def test_no_echo_without_available_typed_publisher(self, read):
        for info in [("query-failed", ""), ("ok", TOPIC.replace("JointState", "Image")),
                     ("ok", "Type: sensor_msgs/msg/JointState\nPublisher count: 0")]:
            with self.subTest(info=info):
                read.side_effect = [("ok", "arm pkg/Arm active"), info]
                result = capture.collect("ursim", "/cm", "/js")
                self.assertEqual(result["status"], "incomplete")
                self.assertEqual(result["sample"]["status"], "not-collected")

    def test_malformed_samples_and_controller_output(self):
        for data in [MESSAGE.replace("0.1, 0.2", "0.1"), MESSAGE.replace("j1, j2", "j1, j1"),
                     MESSAGE.replace("0.2", ".nan")]:
            self.assertEqual(capture.joint_sample(data)["status"], "invalid-joint-sample")
        self.assertEqual(capture.controllers("service unavailable")["status"], "unrecognized-output")
        self.assertEqual(capture.joint_topic(TOPIC.replace("count: 1", "count: 2"))["status"],
                         "unrecognized-output")


if __name__ == "__main__":
    unittest.main()
