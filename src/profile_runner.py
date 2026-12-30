"""Run the bundled adapter in the saved installation's own Hermes environment."""
import json
import os
import re
import shutil
import subprocess
import sys


def run(request):
    exe = shutil.which(os.path.expanduser(request["exe"]))
    if not exe:
        return {"error": "installation"}
    q = request["query"]
    if q["action"] == "create":
        name = q["name"]
        if not re.fullmatch(r"[a-z][a-z0-9_-]{0,62}", name) or name == "default":
            return {"error": "name"}
        result = subprocess.run([exe, "-p", "default", "profile", "create", name, "--no-alias",
                                 "--isolated-auth", "--no-credentials"], capture_output=True, timeout=60)
        return {} if result.returncode == 0 else {"error": "create"}
    # Keep Hermes' dependency bootstrap, replace only the CLI entry point.
    raw = subprocess.run([exe, "--print-runtime-command"], capture_output=True, timeout=15, check=True)
    command = json.loads(raw.stdout)
    if len(command) != 4 or command[1:3] != ["-I", "-c"]:
        return {"error": "installation"}
    bootstrap, sep, entry = command[3].rpartition("runpy.run_module(")
    if not sep or not entry.startswith(("'hermes_cli.main'", '"hermes_cli.main"')):
        return {"error": "installation"}
    command[3] = bootstrap + "\n" + request["adapter"]
    result = subprocess.run(command, input=json.dumps(q).encode(), capture_output=True, timeout=120)
    if result.returncode:
        return {"error": "hermes"}
    return json.loads(result.stdout.splitlines()[-1])


if __name__ == "__main__":
    try:
        print(json.dumps(run(json.load(sys.stdin))))
    except Exception:
        # CLI diagnostics can include profile data and must never reach the browser.
        print('{"error":"installation"}')
