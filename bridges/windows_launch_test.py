"""Check the argument shapes used by Claude and Codex against actual launchers."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
import venv


class LauncherArguments(unittest.TestCase):
    def test_prompt_arguments(self):
        prompt = 'First line\nSecond line with & | % ^ " punctuation'
        with tempfile.TemporaryDirectory(prefix="bridge launch ") as directory:
            root = Path(directory)
            venv.EnvBuilder().create(root)
            python = root / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
            probe = root / "report argv.py"
            probe.write_text("import json, sys\nprint(json.dumps(sys.argv[1:]))\n")
            shim = root / "fixture shim.cmd"
            shim.write_text(f'@echo off\n"{python}" "{probe}" %*\n')
            for args in (["--append-system-prompt", prompt],
                         ["-c", "developer_instructions=" + json.dumps(prompt)]):
                with self.subTest(flag=args[0]):
                    result = subprocess.run([python, probe, *args], capture_output=True,
                                            text=True, check=True, timeout=15)
                    self.assertEqual(json.loads(result.stdout), args)
                    if os.name == "nt":
                        # Batch forwarding is diagnostic. Native launchers must preserve argv.
                        result = subprocess.run([shim, *args], capture_output=True,
                                                text=True, timeout=15)
                        print(f"Batch {args[0]} expected {args!r}, received {result.stdout!r}, "
                              f"exit {result.returncode}, stderr {result.stderr!r}")


if __name__ == "__main__":
    unittest.main()
