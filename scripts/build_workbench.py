"""Create a standalone local workbench from the exact tracked ES modules and catalog."""
import argparse
import base64
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def read(name):
    return (ROOT / name).read_text(encoding="utf-8")


def module_url(path):
    encoded = base64.b64encode(read(path).encode("utf-8")).decode("ascii")
    return "data:text/javascript;base64," + encoded


def replace_once(source, target, replacement):
    if source.count(target) != 1:
        raise ValueError(f"Expected a single template reference for {target}")
    return source.replace(target, replacement)


def build(output):
    script = read("src/workbench.mjs")
    for path in ("matterpkg.mjs", "lock.mjs"):
        script = replace_once(script, "'./" + path + "'", json.dumps(module_url("src/" + path)))
    encoded_script = base64.b64encode(script.encode("utf-8")).decode("ascii")
    catalog = json.dumps(json.loads(read("fixtures/catalog.json")), separators=(",", ":")).replace("<", r"\u003c")
    html = replace_once(read("index.html"), '<link rel="stylesheet" href="src/workbench.css">',
                        "<style>" + read("src/workbench.css") + "</style>")
    html = replace_once(html, '<script type="module" src="src/workbench.mjs"></script>',
                        f'<script type="application/json" id="fixture-catalog">{catalog}</script>\n'
                        f'<script type="module" src="data:text/javascript;base64,{encoded_script}"></script>')
    output.write_text(html, encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="Output HTML path")
    build(parser.parse_args().output)
