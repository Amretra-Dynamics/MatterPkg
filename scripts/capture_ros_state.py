#!/usr/bin/env python3
"""Read ROS 2 controller metadata and one JointState message into a JSON observation."""

import argparse
from datetime import datetime, timezone
import json
import math
import re
import subprocess
import sys


JOINT_TYPE = "sensor_msgs/msg/JointState"
COMMAND_TIMEOUT = 6
ANSI_COLOR = re.compile(r"\x1b\[[0-9;]*m")
ROS_NAME = re.compile(r"/(?:[A-Za-z_][A-Za-z0-9_]*)(?:/[A-Za-z_][A-Za-z0-9_]*)*")
CONTROLLER_LINE = re.compile(r"([\w/]+)\s+\[?([\w/]+)\]?\s+(active|inactive|unconfigured|finalized)")


def utc_now():
    return datetime.now(timezone.utc).isoformat()


def read_ros(arguments):
    try:
        result = subprocess.run(
            ["ros2", *arguments], capture_output=True, text=True,
            timeout=COMMAND_TIMEOUT, check=False,
        )
    except FileNotFoundError:
        return "cli-unavailable", ""
    except subprocess.TimeoutExpired:
        return "timed-out", ""
    except OSError:
        return "cli-error", ""
    if result.returncode:
        return "query-failed", ""
    return "ok", ANSI_COLOR.sub("", result.stdout)


def controllers(output):
    rows = []
    for line in output.splitlines():
        line = line.strip()
        if not line:
            continue
        match = CONTROLLER_LINE.fullmatch(line)
        if not match:
            return {"status": "unrecognized-output"}
        name, kind, state = match.groups()
        rows.append({"name": name, "type": kind, "state": state})
    return {"status": "observed", "listed": rows}


def joint_topic(output):
    lines = output.splitlines()
    types = [line.removeprefix("Type: ").strip() for line in lines if line.startswith("Type: ")]
    if types != [JOINT_TYPE]:
        return {"status": "unsupported-or-unavailable"}
    count = re.search(r"(?m)^Publisher count:\s*(\d+)\s*$", output)
    if not count:
        return {"status": "unrecognized-output"}
    publishers = []
    for block in re.split(r"(?m)^Node name:\s*", output)[1:]:
        fields = {}
        for line in block.strip().splitlines()[1:]:
            key, sep, value = line.partition(": ")
            if sep:
                fields[key.strip()] = value.strip()
        if fields.get("Endpoint type") == "PUBLISHER":
            name = block.splitlines()[0].strip()
            namespace = fields.get("Node namespace")
            if not namespace or not namespace.startswith("/"):
                return {"status": "unrecognized-output"}
            publishers.append(namespace.rstrip("/") + "/" + name)
    if len(publishers) != int(count.group(1)):
        return {"status": "unrecognized-output"}
    return {"status": "observed" if publishers else "no-publisher",
            "type": JOINT_TYPE, "discovered_publishers": publishers}


def joint_sample(output):
    try:
        import yaml
    except ImportError:
        return {"status": "yaml-parser-unavailable"}
    try:
        docs = [value for value in yaml.safe_load_all(output) if value is not None]
    except yaml.YAMLError:
        return {"status": "invalid-joint-sample"}
    if len(docs) != 1 or not isinstance(docs[0], dict):
        return {"status": "invalid-joint-sample"}
    msg = docs[0]
    names, positions = msg.get("name"), msg.get("position")
    if (not isinstance(names, list) or not names or
            not all(isinstance(n, str) and n.strip() for n in names) or
            len(set(names)) != len(names) or not isinstance(positions, list) or
            len(names) != len(positions) or not all(
                type(p) in (float, int) and math.isfinite(p) for p in positions)):
        return {"status": "invalid-joint-sample"}
    hdr = msg.get("header")
    stamp = hdr.get("stamp") if isinstance(hdr, dict) else None
    if not isinstance(stamp, dict) or type(stamp.get("sec")) is not int or (
            type(stamp.get("nanosec")) is not int or not 0 <= stamp["nanosec"] < 10**9):
        return {"status": "invalid-joint-sample"}
    if not isinstance(hdr.get("frame_id"), str):
        return {"status": "invalid-joint-sample"}
    return {"status": "observed", "received_at_utc": utc_now(), "ros_stamp": stamp,
            "frame_id": hdr["frame_id"], "name": names, "position": positions}


def collect(environment, manager, topic):
    record = {"format": "matterpkg.ros-observation.v1", "started_at_utc": utc_now(),
              "environment": {"label": environment, "source": "operator-declared"},
              "controller_manager": manager, "joint_state_topic": topic}
    status, output = read_ros(["control", "list_controllers", "-c", manager])
    record["controllers"] = controllers(output) if status == "ok" else {"status": status}
    record["topic"] = {"status": "not-queried"}
    record["sample"] = {"status": "not-collected"}
    if status != "cli-unavailable":
        topic_status, topic_output = read_ros(["topic", "info", "--verbose", topic])
        record["topic"] = joint_topic(topic_output) if topic_status == "ok" else {"status": topic_status}
        if record["topic"]["status"] == "observed":
            sample_status, sample_output = read_ros(
                ["topic", "echo", "--once", "--qos-reliability", "best_effort", topic, JOINT_TYPE])
            record["sample"] = joint_sample(sample_output) if sample_status == "ok" else {"status": sample_status}
    record["status"] = "observed" if (
        record["controllers"]["status"] == "observed" and record["sample"]["status"] == "observed"
    ) else "incomplete"
    record["finished_at_utc"] = utc_now()
    return record


def graph_name(value):
    if not ROS_NAME.fullmatch(value):
        raise argparse.ArgumentTypeError("provide a fully qualified ROS graph name, such as /joint_states")
    return value


def main():
    parser = argparse.ArgumentParser(description=__doc__, epilog=(
        "The environment label is an operator declaration. The collector observes metadata and state. "
        "It does not command motion, verify target provenance or establish a physical task outcome. "
        "Each query has a six-second timeout. Exit code 2 means the capture is incomplete."))
    parser.add_argument("--environment", choices=["unspecified", "ursim", "physical", "other"],
                        default="unspecified", help="operator-declared environment label")
    parser.add_argument("--controller-manager", type=graph_name, default="/controller_manager")
    parser.add_argument("--joint-topic", type=graph_name, default="/joint_states")
    args = parser.parse_args()
    record = collect(args.environment, args.controller_manager, args.joint_topic)
    print(json.dumps(record, indent=2, allow_nan=False))
    return 0 if record["status"] == "observed" else 2


if __name__ == "__main__":
    sys.exit(main())
