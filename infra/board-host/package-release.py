#!/usr/bin/env python3
"""Package only Board runtime sources. Does not traverse env files or state."""
import json
import shutil
import tarfile
import tempfile
from pathlib import Path

root = Path(__file__).resolve().parents[2]
with tempfile.TemporaryDirectory(prefix="sortie-board-release-") as temp:
    stage = Path(temp)
    paths = ["packages/core", "packages/client", "packages/coordinator", "apps/board"]
    for path in paths:
        source, destination = root / path, stage / path
        shutil.copytree(source / "src", destination / "src")
        manifest = json.loads((source / "package.json").read_text())
        for key, value in manifest.get("dependencies", {}).items():
            if value == "workspace:*":
                manifest["dependencies"][key] = "*"
            else:
                installed = root / "node_modules" / key / "package.json"
                manifest["dependencies"][key] = json.loads(installed.read_text())["version"]
        manifest.pop("devDependencies", None)
        (destination / "package.json").write_text(json.dumps(manifest, indent=2) + "\n")
    (stage / "package.json").write_text(json.dumps({"name": "sortie-board-runtime", "private": True, "type": "module", "workspaces": paths}) + "\n")
    output = Path("/tmp/sortie-board-release.tar.gz")
    with tarfile.open(output, "w:gz") as archive:
        for child in stage.iterdir():
            archive.add(child, arcname=child.name)
    print(output)
