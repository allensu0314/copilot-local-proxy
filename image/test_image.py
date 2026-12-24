"""Offline Windows tests: no real proxy, Codex config, login or image service."""

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import tomllib
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import install


class ImageSetup(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="image setup "))).resolve()
        self.home = root / "user \u6d4b\u8bd5" / ".codex"
        self.data = root / "local" / "CopilotProxy"
        self.config = self.home / "config.toml"
        self.script = self.home / "copilot-image" / "copilot_image.py"
        self.repo = root / "trusted clone"
        self.data.parent.mkdir()
        (root / "temp").mkdir()
        (self.repo / ".git").mkdir(parents=True)
        for source in install.REPO.iterdir():
            if source.suffix in {".ps1", ".js", ".mjs"}:
                (self.repo / source.name).touch()
        self.enterContext(patch.object(install, "REPO", self.repo))
        self.enterContext(patch.object(tempfile, "tempdir", str(root / "temp")))
        self.enterContext(patch.dict(os.environ, USERPROFILE=str(self.home.parent), CODEX_HOME=str(self.home),
                                     LOCALAPPDATA=str(self.data.parent), COPILOT_PROXY_CONFIG="", COPILOT_PROXY_DATA_DIR=""))
        self.tools = argparse.Namespace(**{name: root / (name + ".exe") for name in ("pwsh", "node", "gh", "copilot")})
        self.tools.pwsh.touch()
        self.deps = self.enterContext(patch.object(install, "dependencies", return_value=(self.tools, [])))
        self.enterContext(patch.object(install, "codex_mcp", self.codex_mcp))
        self.status = {"task": None, "busy": False, "wscript": True}
        self.enterContext(patch.object(install, "windows_status", return_value=self.status))
        self.health = self.enterContext(patch.object(install, "check_health"))
        self.disabled = False
        self.installs = 0
        real_run = install.run

        def run(command, **options):
            if command[0] == sys.executable:
                return real_run(command, **options)  # Real initialize + tools/list, never tools/call.
            self.assertEqual(command, [self.tools.node, "manage.mjs", "install"])
            self.assertEqual(options["cwd"], self.repo)
            self.installs += 1
            self.managed_proxy(self.repo, 39117)

        self.enterContext(patch.object(install, "run", run))

    def codex_mcp(self, cli, binaries, home, temp, verb, *args):
        path = home / "config.toml"
        if verb == "add":
            self.assertTrue(path.is_relative_to(temp))
            name, separator, command, *argv = args
            self.assertEqual((name, separator), ("copilot_image", "--"))
            path.write_text(f"[mcp_servers.{name}]\ncommand = {json.dumps(command)}\nargs = {json.dumps(argv)}\n")
            return
        self.assertEqual((verb, *args), ("list", "--json"))
        settings = tomllib.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
        entry = settings.get("mcp_servers", {}).get("copilot_image")
        if not entry:
            return b"[]"
        return json.dumps([{"name": "copilot_image", "enabled": not (self.disabled and home == self.home),
                            "tool_timeout_sec": entry["tool_timeout_sec"], "transport": {"type": "stdio", **entry}}])

    def managed_proxy(self, directory, port):
        directory.mkdir(exist_ok=True)
        for name in ("server.mjs", "token.ps1"):
            (directory / name).touch()
        self.data.mkdir()
        (self.data / "local-key.dpapi").touch()
        (self.data / "installation.json").write_text(json.dumps({"sourceDir": str(directory), "port": port}))
        self.home.mkdir(parents=True, exist_ok=True)
        (self.home / "copilot-local.config.toml").write_text(
            '# Managed by copilot-local-proxy\nmodel_provider = "copilot-local"\n[model_providers.copilot-local]\n'
            f'base_url = "http://127.0.0.1:{port}/v1"\nwire_api = "responses"\n[model_providers.copilot-local.auth]\n'
            f'command = {json.dumps(str(self.tools.pwsh))}\nargs = ["-File", {json.dumps(str(directory / "token.ps1"))}]\n')
        self.status.update(task={"directory": str(directory), "running": True}, busy=True)

    def test_clean_check_install_repeat_and_remove(self):
        install.main("check", True)
        self.assertFalse(self.data.exists() or self.home.exists())
        install.main("install", True)
        first = self.config.read_bytes()
        self.assertTrue(self.script.is_file())
        self.assertNotIn(str(self.repo), first.decode())
        install.main("install", True)
        install.main("check", True)
        self.assertEqual(self.config.read_bytes(), first)
        self.assertEqual(self.installs, 1)
        install.main("remove")
        self.assertFalse(self.config.exists() or self.script.exists())
        self.assertTrue((self.home / "copilot-local.config.toml").is_file())

    def test_other_checkout_and_port_preserve_settings_and_artifacts(self):
        self.managed_proxy(self.repo.parent / "original", 41701)
        original = b'model_provider = "other" # keep\r\n[mcp_servers.elsewhere]\r\ncommand = "unrelated"'
        self.config.write_bytes(original)
        install.main("install", True)
        self.assertTrue(self.config.read_bytes().startswith(original))
        self.health.assert_called_once_with(41701)
        self.assertEqual(self.installs, 0)
        runs = self.script.parent / "runs"
        runs.mkdir()
        install.main("remove")
        self.assertTrue(runs.is_dir())
        self.assertEqual(self.config.read_bytes(), original)

    def test_conflicts_and_preflight_failures_do_not_install(self):
        self.home.mkdir(parents=True)
        foreign = b'[mcp_servers.copilot_image]\ncommand="other"\n'
        self.config.write_bytes(foreign)
        for action in ("install", "remove"):
            with self.assertRaisesRegex(install.Failure, "unmanaged"):
                install.main(action)
        self.assertEqual(self.config.read_bytes(), foreign)
        self.config.unlink()
        self.status["busy"] = True
        with self.assertRaisesRegex(install.Failure, "39117"):
            install.main("install", True)
        self.status["busy"] = False
        self.deps.side_effect = install.Failure("missing dependency")
        with self.assertRaisesRegex(install.Failure, "missing dependency"):
            install.main("install", True)
        self.assertEqual(self.installs, 0)
        self.assertFalse(self.config.exists() or self.script.exists())

    def test_failed_verification_rolls_back_mcp_not_the_proxy(self):
        self.disabled = True
        with self.assertRaisesRegex(install.Failure, "disabled"):
            install.main("install", True)
        self.assertFalse(self.config.exists() or self.script.exists())
        self.assertTrue((self.data / "installation.json").exists())
        self.disabled = False
        install.main("install")
        self.script.write_text("local change")
        with self.assertRaisesRegex(install.Failure, "edited"):
            install.main("remove")
        self.assertEqual(self.script.read_text(), "local change")


class ImageCalls(unittest.TestCase):
    def test_same_prompt_new_request_ids_and_visible_failure(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="mock frames "))).resolve()
        script = root / "copilot_image.py"
        shutil.copyfile(install.SOURCE / script.name, script)
        cli = root / "copilot.ps1"
        cli.write_text(r"""
$ErrorActionPreference = 'Stop'
$inputText = [Console]::In.ReadToEnd()
Add-Content -LiteralPath (Join-Path $PSScriptRoot 'calls') -Value 'called'
if ($inputText.Contains('"denied"')) { [Console]::Error.Write('403'); exit 1 }
if ($env:GH_TOKEN -or $args -notcontains '--available-tools=image_generation') { exit 2 }
$id = $args[[array]::IndexOf($args, '--session-id') + 1]
$usage = $args[[array]::IndexOf($args, '--usage-output-file') + 1]
$settings = Get-Content -Raw -LiteralPath (Join-Path $env:COPILOT_HOME 'settings.json') | ConvertFrom-Json
$hook = $settings.hooks.preToolUse[0].powershell
$event = '{"toolName":"image_generation","toolCallId":"frame","toolArgs":{"prompt":"test"}}'
foreach ($expected in 'allow','deny') {
    $result = $event | & (Join-Path $PSHOME 'pwsh.exe') -NoProfile -NonInteractive -Command $hook | ConvertFrom-Json
    if ($result.permissionDecision -ne $expected) { exit 3 }
}
$folder = [IO.Directory]::CreateDirectory((Join-Path $env:COPILOT_HOME "session-state\$id\images"))
Add-Type -AssemblyName System.Drawing
$bitmap = [Drawing.Bitmap]::new(2, 3)
$path = Join-Path $folder.FullName 'frame.png'
$bitmap.Save($path, [Drawing.Imaging.ImageFormat]::Png)
$bitmap.Dispose()
if ($inputText.Contains('"corrupt"')) { [IO.File]::WriteAllText($path, 'not a PNG') }
[IO.File]::WriteAllText($usage, '{"totalNanoAiu":500000000,"aiCreditsStatus":"available"}')
'{"type":"tool.execution_start","data":{"toolName":"image_generation","toolCallId":"frame"}}'
'{"type":"tool.execution_complete","data":{"success":true,"toolCallId":"frame"}}'
@{type='result'; exitCode=0; sessionId=$id} | ConvertTo-Json -Compress
""", encoding="utf-8")
        command = [sys.executable, "-I", "-B", script, "--copilot", cli, "--pwsh", install.find("pwsh"),
                   "--gh", sys.executable]
        with subprocess.Popen(command, cwd=root, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              env={**os.environ, "GH_TOKEN": "must-not-propagate"}) as server:
            def request(rid, method, **params):
                data = {"jsonrpc": "2.0", "id": rid, "method": method, "params": params}
                server.stdin.write(json.dumps(data).encode() + b"\n")
                server.stdin.flush()
                reply = json.loads(server.stdout.readline())
                self.assertEqual(reply["id"], rid)
                return reply["result"]

            request(1, "initialize", protocolVersion="2025-11-25")
            tool, = request(2, "tools/list")["tools"]
            self.assertEqual(tool["name"], "generate_copilot_image")

            def frame(rid, prompt):
                result = request(rid, "tools/call", name=tool["name"], arguments={"prompt": prompt})
                return result["isError"], json.loads(result["content"][0]["text"])

            paths = set()
            for rid in (3, 4):
                failed, result = frame(rid, "same prompt")
                self.assertFalse(failed, result)
                path = Path(result["path"])
                self.assertTrue(path.is_relative_to(root / "runs") and path.is_file())
                self.assertEqual((result["width"], result["height"], result["cliCredits"]), (2, 3, 0.5))
                paths.add(path)
            self.assertEqual(len(paths), 2)
            self.assertTrue(frame(4, "same prompt")[0])
            failed, result = frame(5, "denied")
            self.assertTrue(failed)
            self.assertIn("denied", result["error"])
            failed, result = frame(6, "corrupt")
            self.assertTrue(failed)
            self.assertIn("PNG", result["error"])
            self.assertNotIn("path", result)
            self.assertEqual(len((root / "calls").read_text().splitlines()), 4)


if __name__ == "__main__":
    unittest.main()
