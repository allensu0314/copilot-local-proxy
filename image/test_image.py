"""Offline Windows tests: no real proxy, Codex config, login or image service."""

import argparse
import base64
from contextlib import redirect_stderr, redirect_stdout
from hashlib import sha256
import io
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import tomllib
import unittest
from unittest.mock import patch
import zlib

sys.path.insert(0, str(Path(__file__).resolve().parent))
import copilot_image
import install


def make_complex_png(width, height, *, rgba=True):
    """Build a valid high-entropy PNG offline without external libraries or user assets."""
    channels = 4 if rgba else 3
    row = bytearray()
    for x in range(width):
        row.append((x * 37 + (x >> 2) * 19) & 255)
        row.append((x * 53 + (x >> 1) * 29) & 255)
        row.append((x * 71 + (x >> 3) * 43) & 255)
        if rgba:
            row.append(160 if (x & 3) == 0 else 255)
    raw = bytearray()
    stride = len(row)
    for y in range(height):
        raw.append(0)
        shift = ((y * 131 + (y * y) * 7) % width) * channels
        part = row[shift:] + row[:shift]
        mask = (y * 23) & 255
        if rgba:
            for i in range(0, stride, 4):
                raw.append(part[i] ^ mask)
                raw.append(part[i + 1] ^ ((mask * 3) & 255))
                raw.append(part[i + 2] ^ ((mask * 5) & 255))
                raw.append(part[i + 3])
        else:
            for b in part:
                raw.append(b ^ mask)

    def chunk(tag, data):
        return (struct.pack(">I", len(data)) + tag + data
                + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF))

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6 if rgba else 2, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr)
            + chunk(b"IDAT", zlib.compress(bytes(raw), 1)) + chunk(b"IEND", b""))


def inspect_image_via_gdi(data):
    """Verify encoded image bytes with built-in Windows GDI+ and return (width, height, format_guid)."""
    script = """
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$ms = [IO.MemoryStream]::new()
[Console]::OpenStandardInput().CopyTo($ms)
$ms.Position = 0
$img = [Drawing.Image]::FromStream($ms, $false, $true)
try {
    [Console]::Write(('{0}x{1}:{2}' -f $img.Width, $img.Height, $img.RawFormat.Guid))
} finally {
    $img.Dispose()
    $ms.Dispose()
}
"""
    res = subprocess.run([copilot_image.DECODER, "-NoProfile", "-NonInteractive", "-Command", script],
                         input=data, capture_output=True, timeout=15, creationflags=subprocess.CREATE_NO_WINDOW)
    if res.returncode != 0:
        raise AssertionError(f"GDI+ decode failed: {res.stderr.decode(errors='replace')}")
    dims, guid = res.stdout.decode("ascii").split(":")
    w, h = map(int, dims.split("x"))
    return w, h, guid.lower()


def write_sample_mock_cli(cli_path, sample_path):
    """Write an offline mock Copilot CLI that copies a local sample PNG and checks env isolation."""
    cli_path.write_text(r"""
$ErrorActionPreference = 'Stop'
$inputText = [Console]::In.ReadToEnd()
if ($env:GH_TOKEN -or $env:COPILOT_IMAGE_FULL_INLINE -or $env:COPILOT_IMAGE_INLINE_MODE) { exit 2 }
if ($args -notcontains '--available-tools=image_generation') { exit 2 }
$id = $args[[array]::IndexOf($args, '--session-id') + 1]
$usage = $args[[array]::IndexOf($args, '--usage-output-file') + 1]
$settings = Get-Content -Raw -LiteralPath (Join-Path $env:COPILOT_HOME 'settings.json') | ConvertFrom-Json
$hook = $settings.hooks.preToolUse[0].powershell
$event = '{"toolName":"image_generation","toolCallId":"frame","toolArgs":{"prompt":"test"}}'
$result = $event | & (Join-Path $PSHOME 'pwsh.exe') -NoProfile -NonInteractive -Command $hook | ConvertFrom-Json
if ($result.permissionDecision -ne 'allow') { exit 3 }
$folder = [IO.Directory]::CreateDirectory((Join-Path $env:COPILOT_HOME "session-state\$id\images"))
[IO.File]::WriteAllBytes((Join-Path $folder.FullName 'frame.png'), [IO.File]::ReadAllBytes(""" + "'" + str(sample_path).replace("'", "''") + "'" + r"""))
[IO.File]::WriteAllText($usage, '{"totalNanoAiu":500000000,"aiCreditsStatus":"available"}')
'{"type":"tool.execution_start","data":{"toolName":"image_generation","toolCallId":"frame"}}'
'{"type":"tool.execution_complete","data":{"success":true,"toolCallId":"frame"}}'
@{type='result'; exitCode=0; sessionId=$id} | ConvertTo-Json -Compress
""", encoding="utf-8")


def call_mcp_once(script, cli, *, extra_args=(), env_overrides=None, prompt="large offline sample"):
    """Start copilot_image.py over stdio MCP, issue initialize + tools/call, and return the result."""
    command = [sys.executable, "-I", "-B", script, "--copilot", cli, "--pwsh", install.find("pwsh"),
               "--gh", sys.executable, *extra_args]
    env = {k: v for k, v in os.environ.items() if not k.startswith("COPILOT_IMAGE_")}
    env["GH_TOKEN"] = "must-not-propagate"
    if env_overrides:
        env.update(env_overrides)
    with subprocess.Popen(command, cwd=script.parent, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          env=env, creationflags=subprocess.CREATE_NO_WINDOW) as server:
        def request(rid, method, **params):
            data = {"jsonrpc": "2.0", "id": rid, "method": method, "params": params}
            server.stdin.write(json.dumps(data).encode() + b"\n")
            server.stdin.flush()
            reply = json.loads(server.stdout.readline())
            assert reply["id"] == rid
            return reply["result"]

        init = request(1, "initialize", protocolVersion="2025-11-25")
        result = request(2, "tools/call", name="generate_copilot_image", arguments={"prompt": prompt})
        server.stdin.close()
        return init, result


class ImageSetup(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="image setup "))).resolve()
        self.root = root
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
        self.assertEqual(self.script.read_bytes(), (install.SOURCE / "copilot_image.py").read_bytes())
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

    def test_upgrade_updates_managed_script_and_runs_new_preview_code(self):
        # First install current source, then simulate an older managed script matching its header hash.
        install.main("install")
        current_bytes = (install.SOURCE / "copilot_image.py").read_bytes()
        older_bytes = current_bytes.replace(b'VERSION = "1.1.0"', b'VERSION = "1.0.0"')
        self.assertNotEqual(older_bytes, current_bytes)
        old_hash = sha256(older_bytes).hexdigest()
        new_hash = sha256(current_bytes).hexdigest()
        self.script.write_bytes(older_bytes)
        cfg = self.config.read_text(encoding="utf-8")
        self.assertIn(new_hash, cfg)
        self.config.write_text(cfg.replace(new_hash, old_hash), encoding="utf-8")

        buf = io.StringIO()
        with redirect_stdout(buf):
            install.main("check")
        self.assertIn("update available", buf.getvalue())

        install.main("install")
        self.assertEqual(self.script.read_bytes(), current_bytes)
        self.assertIn(new_hash, self.config.read_text(encoding="utf-8"))

        buf = io.StringIO()
        with redirect_stdout(buf):
            install.main("check")
        self.assertIn("Registration: installed", buf.getvalue())
        self.assertNotIn("update available", buf.getvalue())

        # Verify the actually installed script executes the new lightweight preview logic on a large PNG.
        sample = self.root / "sample.png"
        sample_bytes = make_complex_png(1200, 675, rgba=True)
        self.assertGreater(len(sample_bytes), copilot_image.INLINE_PREVIEW_MAX_BYTES)
        sample.write_bytes(sample_bytes)
        cli = self.root / "copilot.ps1"
        write_sample_mock_cli(cli, sample)

        init, result = call_mcp_once(self.script, cli)
        self.assertEqual(init["serverInfo"]["version"], copilot_image.VERSION)
        self.assertFalse(result["isError"], result)
        info = json.loads(result["content"][0]["text"])
        image_block = result["content"][1]
        self.assertEqual(image_block["mimeType"], "image/jpeg")
        preview_bytes = base64.b64decode(image_block["data"], validate=True)
        self.assertLessEqual(len(preview_bytes), copilot_image.INLINE_PREVIEW_MAX_BYTES)
        saved_png = Path(info["path"])
        self.assertTrue(saved_png.is_relative_to(self.script.parent / "runs"))
        self.assertEqual(saved_png.read_bytes(), sample_bytes)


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
                return result, json.loads(result["content"][0]["text"])

            paths = set()
            for rid in (3, 4):
                raw_result, result = frame(rid, "same prompt")
                self.assertFalse(raw_result["isError"], result)
                path = Path(result["path"])
                self.assertTrue(path.is_relative_to(root / "runs") and path.is_file())
                self.assertEqual((result["width"], result["height"], result["cliCredits"]), (2, 3, 0.5))
                # Small PNG (<= 160 KiB) stays inline as lossless image/png with no preview.jpg.
                self.assertEqual(raw_result["content"][1]["mimeType"], "image/png")
                self.assertEqual(base64.b64decode(raw_result["content"][1]["data"], validate=True), path.read_bytes())
                self.assertEqual(result["inlinePreviewMimeType"], "image/png")
                self.assertEqual(result["inlinePreviewBytes"], result["originalBytes"])
                self.assertNotIn("previewPath", result)
                self.assertFalse((path.parent / "preview.jpg").exists())
                paths.add(path)
            self.assertEqual(len(paths), 2)
            self.assertTrue(frame(4, "same prompt")[0]["isError"])
            raw_result, result = frame(5, "denied")
            self.assertTrue(raw_result["isError"])
            self.assertIn("denied", result["error"])
            raw_result, result = frame(6, "corrupt")
            self.assertTrue(raw_result["isError"])
            self.assertIn("PNG", result["error"])
            self.assertNotIn("path", result)
            self.assertEqual(len((root / "calls").read_text().splitlines()), 4)

    def test_large_png_inline_preview_and_fallback_switches(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="large preview "))).resolve()
        script = root / "copilot_image.py"
        shutil.copyfile(install.SOURCE / script.name, script)
        sample = root / "sample.png"
        sample_bytes = make_complex_png(1200, 675, rgba=True)
        self.assertGreater(len(sample_bytes), 500_000)
        sample_sha = sha256(sample_bytes).hexdigest()
        sample.write_bytes(sample_bytes)
        cli = root / "copilot.ps1"
        write_sample_mock_cli(cli, sample)

        # 1. Default mode: compact <= 160 KiB JPEG preview, lossless original PNG preserved byte-for-byte.
        _, res = call_mcp_once(script, cli)
        self.assertFalse(res["isError"], res)
        self.assertEqual(len(res["content"]), 2)
        info = json.loads(res["content"][0]["text"])
        block = res["content"][1]
        self.assertEqual(block["type"], "image")
        self.assertEqual(block["mimeType"], "image/jpeg")
        jpeg_bytes = base64.b64decode(block["data"], validate=True)
        self.assertTrue(jpeg_bytes.startswith(b"\xff\xd8\xff") and jpeg_bytes.endswith(b"\xff\xd9"))
        self.assertLessEqual(len(jpeg_bytes), copilot_image.INLINE_PREVIEW_MAX_BYTES)
        self.assertEqual(info["originalBytes"], len(sample_bytes))
        self.assertEqual(info["inlinePreviewBytes"], len(jpeg_bytes))
        self.assertEqual(info["inlinePreviewMimeType"], "image/jpeg")
        self.assertEqual(info["inlinePreviewMode"], "preview")
        self.assertEqual((info["width"], info["height"]), (1200, 675))
        saved_png = Path(info["path"])
        self.assertEqual(sha256(saved_png.read_bytes()).hexdigest(), sample_sha)
        self.assertEqual(saved_png.read_bytes(), sample_bytes)
        preview_file = Path(info["previewPath"])
        self.assertEqual(preview_file.read_bytes(), jpeg_bytes)
        pw, ph, guid = inspect_image_via_gdi(jpeg_bytes)
        self.assertEqual((pw, ph), (768, 432))
        self.assertEqual(guid, "b96b3cae-0728-11d3-9d7b-0000f81ef32e")

        # 2. Full-inline fallback switch via env var returns lossless original PNG inline.
        _, res = call_mcp_once(script, cli, env_overrides={"COPILOT_IMAGE_FULL_INLINE": "1"})
        self.assertFalse(res["isError"], res)
        info = json.loads(res["content"][0]["text"])
        block = res["content"][1]
        self.assertEqual(block["mimeType"], "image/png")
        inline_png = base64.b64decode(block["data"], validate=True)
        self.assertEqual(inline_png, sample_bytes)
        self.assertEqual(info["inlinePreviewMode"], "full")
        self.assertEqual(info["inlinePreviewBytes"], len(sample_bytes))
        self.assertNotIn("previewPath", info)
        self.assertFalse((Path(info["path"]).parent / "preview.jpg").exists())
        self.assertEqual(Path(info["path"]).read_bytes(), sample_bytes)

        # 3. Full-inline fallback switch via CLI flag overrides env.
        _, res = call_mcp_once(script, cli, extra_args=("--full-inline",),
                               env_overrides={"COPILOT_IMAGE_INLINE_MODE": "none"})
        self.assertFalse(res["isError"], res)
        info = json.loads(res["content"][0]["text"])
        self.assertEqual(res["content"][1]["mimeType"], "image/png")
        self.assertEqual(base64.b64decode(res["content"][1]["data"], validate=True), sample_bytes)
        self.assertEqual(info["inlinePreviewMode"], "full")

        # 4. Inline disabled mode omits image block but keeps isError=False and intact original PNG.
        _, res = call_mcp_once(script, cli, env_overrides={"COPILOT_IMAGE_INLINE_MODE": "none"})
        self.assertFalse(res["isError"], res)
        self.assertEqual(len(res["content"]), 1)
        info = json.loads(res["content"][0]["text"])
        self.assertTrue(info["inlinePreviewOmitted"])
        self.assertEqual(info["inlinePreviewReason"], "inline_preview_disabled")
        self.assertEqual(info["inlinePreviewMode"], "none")
        self.assertFalse((Path(info["path"]).parent / "preview.jpg").exists())
        self.assertEqual(Path(info["path"]).read_bytes(), sample_bytes)

        # 5. Custom tighter preview budget and max edge are honored.
        _, res = call_mcp_once(script, cli, env_overrides={
            "COPILOT_IMAGE_PREVIEW_MAX_BYTES": "24576",
            "COPILOT_IMAGE_PREVIEW_MAX_EDGE": "320",
        })
        self.assertFalse(res["isError"], res)
        info = json.loads(res["content"][0]["text"])
        jpeg_small = base64.b64decode(res["content"][1]["data"], validate=True)
        self.assertEqual(res["content"][1]["mimeType"], "image/jpeg")
        self.assertLessEqual(len(jpeg_small), 24576)
        sw, sh, _ = inspect_image_via_gdi(jpeg_small)
        self.assertLessEqual(max(sw, sh), 320)
        self.assertEqual(Path(info["path"]).read_bytes(), sample_bytes)

        # 6. Impossible byte budget omits inline preview gracefully without failing or corrupting PNG.
        _, res = call_mcp_once(script, cli, env_overrides={"COPILOT_IMAGE_PREVIEW_MAX_BYTES": "100"})
        self.assertFalse(res["isError"], res)
        self.assertEqual(len(res["content"]), 1)
        info = json.loads(res["content"][0]["text"])
        self.assertTrue(info["inlinePreviewOmitted"])
        self.assertEqual(info["inlinePreviewReason"], "preview_exceeds_budget")
        self.assertFalse((Path(info["path"]).parent / "preview.jpg").exists())
        self.assertEqual(Path(info["path"]).read_bytes(), sample_bytes)


class ImagePreviewUnitTests(unittest.TestCase):
    def test_resolve_preview_options_and_cli_parsing(self):
        defaults = copilot_image.resolve_preview_options(environ={})
        self.assertEqual(defaults, copilot_image.PreviewOptions("preview", 160 * 1024, 768))

        full_env = copilot_image.resolve_preview_options(environ={"COPILOT_IMAGE_FULL_INLINE": "true"})
        self.assertEqual(full_env.mode, "full")

        none_env = copilot_image.resolve_preview_options(environ={"COPILOT_IMAGE_INLINE_MODE": "NONE"})
        self.assertEqual(none_env.mode, "none")

        clamped = copilot_image.resolve_preview_options(environ={
            "COPILOT_IMAGE_PREVIEW_MAX_BYTES": str(copilot_image.MAX_PNG * 5),
            "COPILOT_IMAGE_PREVIEW_MAX_EDGE": "99999",
        })
        self.assertEqual(clamped.max_bytes, copilot_image.MAX_PNG)
        self.assertEqual(clamped.max_edge, 4096)

        invalid = copilot_image.resolve_preview_options(environ={
            "COPILOT_IMAGE_INLINE_MODE": "invalid",
            "COPILOT_IMAGE_FULL_INLINE": "0",
            "COPILOT_IMAGE_PREVIEW_MAX_BYTES": "not-a-number",
            "COPILOT_IMAGE_PREVIEW_MAX_EDGE": "-5",
        })
        self.assertEqual(invalid, defaults)

        base_args = ["--copilot", "c.exe", "--pwsh", "p.exe", "--gh", "g.exe"]
        with patch.dict(os.environ, {"COPILOT_IMAGE_FULL_INLINE": "1"}, clear=False):
            bins, opts = copilot_image.parse_server_args([*base_args, "--inline-mode", "preview",
                                                          "--preview-max-bytes", "65536",
                                                          "--preview-max-edge", "512"])
            self.assertEqual(set(vars(bins)), {"copilot", "pwsh", "gh", "node"})
            self.assertEqual(opts, copilot_image.PreviewOptions("preview", 65536, 512))

        with redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit):
                copilot_image.parse_server_args([*base_args, "--full-inline", "--inline-mode", "none"])
            with self.assertRaises(SystemExit):
                copilot_image.parse_server_args([*base_args, "--preview-max-bytes", "0"])
            with self.assertRaises(SystemExit):
                copilot_image.parse_server_args([*base_args, "--preview-max-edge", "5000"])

    def test_preview_encoder_failure_omits_inline_cleanly(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="preview fallback "))).resolve()
        png_bytes = b"\x89PNG" + (b"x" * (copilot_image.INLINE_PREVIEW_MAX_BYTES + 1024))
        opts = copilot_image.PreviewOptions("preview", copilot_image.INLINE_PREVIEW_MAX_BYTES, 768)

        for side_effect in (
            subprocess.TimeoutExpired(cmd="powershell", timeout=20),
            OSError("spawn failed"),
            subprocess.CompletedProcess(args=[], returncode=1, stdout=b"", stderr=b"boom"),
            subprocess.CompletedProcess(args=[], returncode=0, stdout=b"not-a-jpeg", stderr=b""),
        ):
            info = {}
            with patch.object(copilot_image.subprocess, "run",
                              side_effect=side_effect if isinstance(side_effect, BaseException) else None,
                              return_value=None if isinstance(side_effect, BaseException) else side_effect):
                data, mime = copilot_image.make_inline_preview(root, png_bytes, info, opts)
            self.assertIsNone(data)
            self.assertIsNone(mime)
            self.assertTrue(info["inlinePreviewOmitted"])
            self.assertEqual(info["inlinePreviewReason"], "preview_generation_failed")
            self.assertEqual(info["originalBytes"], len(png_bytes))
            self.assertFalse((root / "preview.jpg").exists())

    def test_preview_disk_write_error_still_returns_memory_preview(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="preview disk err "))).resolve()
        # Pre-create preview.jpg so exclusive "xb" creation raises FileExistsError (OSError).
        (root / "preview.jpg").write_bytes(b"preexisting")
        png_bytes = b"\x89PNG" + (b"x" * (copilot_image.INLINE_PREVIEW_MAX_BYTES + 1024))
        fake_jpeg = b"\xff\xd8\xff\xe0" + (b"a" * 512) + b"\xff\xd9"
        opts = copilot_image.PreviewOptions("preview", copilot_image.INLINE_PREVIEW_MAX_BYTES, 768)
        info = {}
        with patch.object(copilot_image, "encode_jpeg_preview", return_value=(fake_jpeg, None)):
            data, mime = copilot_image.make_inline_preview(root, png_bytes, info, opts)
        self.assertEqual((data, mime), (fake_jpeg, "image/jpeg"))
        self.assertEqual(info["inlinePreviewBytes"], len(fake_jpeg))
        self.assertEqual(info["inlinePreviewMimeType"], "image/jpeg")
        self.assertNotIn("previewPath", info)
        self.assertEqual((root / "preview.jpg").read_bytes(), b"preexisting")

    def test_client_env_does_not_leak_preview_settings(self):
        bins = argparse.Namespace(copilot=Path("C:/a/copilot.exe"), pwsh=Path("C:/b/pwsh.exe"),
                                  gh=Path("C:/c/gh.exe"), node=None)
        with patch.dict(os.environ, {"COPILOT_IMAGE_FULL_INLINE": "1", "COPILOT_IMAGE_INLINE_MODE": "full"}):
            env = copilot_image.client_env(bins)
        self.assertNotIn("COPILOT_IMAGE_FULL_INLINE", env)
        self.assertNotIn("COPILOT_IMAGE_INLINE_MODE", env)


if __name__ == "__main__":
    unittest.main()
