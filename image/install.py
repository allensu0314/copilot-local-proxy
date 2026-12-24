"""Check, install or remove the optional Copilot image MCP for this Windows user."""

import sys

if sys.platform != "win32" or sys.version_info < (3, 12):
    sys.exit("This package requires Windows and Python 3.12+ (python.org).")

import argparse
from contextlib import ExitStack
import ctypes
from hashlib import sha256
import http.client
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import tomllib

SOURCE = Path(__file__).resolve().parent
REPO = SOURCE.parent
sys.path.insert(0, str(SOURCE))
from copilot_image import CLI_FLAGS, DECODER, Failure, TOOL, VERSION, client_env, isolated_env, launch


SERVER = "copilot_image"
START = "# Managed by codex-copilot-image "
BLOCK = re.compile(
    rf"^{re.escape(START)}v1 (new|pad|keep) ([a-f0-9]{{64}}) ([a-f0-9]{{64}}) ([1-9]\d{{0,3}})\r?\n",
    re.MULTILINE,
)
TOOL_TIMEOUT = 300
HIDDEN = subprocess.CREATE_NO_WINDOW


def run(command, *, cwd, hint, env=None, data=None, timeout=30):
    try:
        result = subprocess.run(command, cwd=cwd, env=env, capture_output=True, timeout=timeout,
                                stdin=subprocess.DEVNULL if data is None else None,
                                input=data, creationflags=HIDDEN)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise Failure(f"{hint} ({type(error).__name__})") from error
    if result.returncode:
        raise Failure(f"{hint} (exit {result.returncode})")
    return result.stdout


def find(name, npm=False):
    for item in os.get_exec_path():
        directory = Path(item.strip('"'))
        if not directory.is_absolute():
            continue
        for suffix in (".exe", ".ps1") if npm else (".exe",):
            path = directory / (name + suffix)
            if path.is_file():
                return path
    return None


def require_node(temp):
    node = find("node")
    if node:
        number = run([node, "--version"], cwd=temp, hint="Node.js could not start.")
        match = re.match(rb"v(\d+)\.", number)
        if match and int(match[1]) >= 22:
            return node
    raise Failure("Install Node.js 22+ and put node.exe on PATH.")


def dependencies(temp, *, with_proxy=False):
    pwsh = find("pwsh")
    if not pwsh:
        raise Failure("Install PowerShell 7 (Microsoft.PowerShell) and put pwsh.exe on PATH.")
    version = run([pwsh, "-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.Major"],
                  cwd=temp, hint="PowerShell 7 could not start.")
    if not version.strip().isdigit() or int(version) < 7:
        raise Failure("PowerShell 7 or later is required.")
    run([DECODER, "-NoProfile", "-NonInteractive", "-Command",
         "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Drawing; "
         "if (-not ([Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object MimeType -eq 'image/jpeg')) "
         "{ throw 'Missing JPEG encoder' }"],
        cwd=temp, hint="Windows PowerShell and System.Drawing (PNG/JPEG) are required to verify PNGs and build inline previews.")
    codex = find("codex", npm=True)
    if not codex or with_proxy:
        path = run([pwsh, "-NoProfile", "-NonInteractive", "-Command",
                    "$ErrorActionPreference='Stop'; $app = Get-AppxPackage -Name OpenAI.Codex | "
                    "Sort-Object Version -Descending | Select-Object -First 1; "
                    r"if ($app) { [Console]::Write((Join-Path $app.InstallLocation 'app\resources\codex.exe')) }"],
                   cwd=temp, hint="Cannot locate the Codex desktop app. Put Codex CLI on PATH.")
        bundled = Path(path.decode("utf-8").strip())
        codex = bundled if bundled.is_file() else find("codex")
    if not codex or not codex.is_absolute() or not codex.is_file():
        if with_proxy:
            raise Failure("The proxy needs Codex desktop or codex.exe on PATH. A Codex npm launcher alone is MCP-only.")
        raise Failure("Install Codex desktop with its bundled CLI, or put Codex CLI on PATH.")
    gh = find("gh")
    if not gh:
        raise Failure("Install GitHub CLI from cli.github.com and put gh.exe on PATH.")
    copilot = find("copilot", npm=True)
    if not copilot:
        raise Failure("Install official GitHub Copilot CLI (e.g. npm install -g @github/copilot) on PATH.")
    node = require_node(temp)
    binaries = argparse.Namespace(copilot=copilot, pwsh=pwsh, gh=gh, node=node)
    cli = launch(codex, pwsh)
    version = run([*cli, "--version"], cwd=temp, env=client_env(binaries), hint="Cannot start the Codex CLI.")
    match = re.search(rb"codex-cli (\d+)\.(\d+)\.(\d+)", version)
    if not match or tuple(map(int, match.groups())) < (0, 134, 0):
        raise Failure("Install Codex 0.134+ with v2 profiles and MCP support.")
    cp_home = temp / "copilot"
    cp_home.mkdir()
    env = isolated_env(binaries, cp_home)
    run([gh, "auth", "status", "--hostname", "github.com"], env=env, cwd=temp,
        hint="No usable saved github.com login. Check connectivity and run gh auth login --hostname github.com.")
    cp = launch(copilot, pwsh)
    hint = "Cannot start GitHub Copilot CLI. Check the official installation and your PowerShell policy."
    version = run([*cp, "--version"], cwd=temp, env=env, hint=hint)
    help_text = run([*cp, "--help"], cwd=temp, env=env, hint=hint)
    hooks = run([*cp, "help", "hooks"], cwd=temp, env=env, hint="Update GitHub Copilot CLI for command hooks.")
    flags = [flag.split("=")[0] for flag in CLI_FLAGS] + ["--usage-output-file", "--model", "--session-id"]
    if (b"copilot" not in version.lower() or b"preToolUse" not in hooks or
            any(flag.encode() not in help_text for flag in flags)):
        raise Failure("Update the official GitHub Copilot CLI for tool isolation, JSONL, hooks and usage output.")
    print("OK: Python, Node.js, PowerShell, PNG decoder, CLI launchers and saved gh login.")
    return binaries, cli


def codex_mcp(cli, binaries, home, temp, *args):
    env = client_env(binaries)
    env["CODEX_HOME"] = str(home)
    return run([*cli, "mcp", *args], env=env, cwd=temp,
               hint=f"Codex mcp {args[0]} failed. Check the CLI version, config.toml and organization policy.")


def registration(cli, binaries, script, temp):
    args = ["-I", "-B", str(script)]
    for name, path in vars(binaries).items():
        if path:
            args.extend(["--" + name, str(path)])
    entry = {"command": sys.executable, "args": args, "tool_timeout_sec": TOOL_TIMEOUT}
    # Ask Codex to serialize just our server, never to rewrite unrelated user TOML.
    shadow = temp / "codex"
    shadow.mkdir()
    codex_mcp(cli, binaries, shadow, temp, "add", SERVER, "--", sys.executable, *args)
    path = shadow / "config.toml"
    snippet = path.read_text(encoding="utf-8").rstrip("\n") + f"\ntool_timeout_sec = {TOOL_TIMEOUT}\n"
    if parse(snippet) != {"mcp_servers": {SERVER: entry}}:
        raise Failure("This Codex CLI produced an unexpected MCP configuration. No user changes made.")
    path.write_text(snippet, encoding="utf-8", newline="\n")
    verify_registration(cli, binaries, shadow, temp, entry)
    return entry, snippet


def verify_registration(cli, binaries, home, temp, expected):
    servers = json.loads(codex_mcp(cli, binaries, home, temp, "list", "--json"))
    matches = [server for server in servers if server.get("name") == SERVER]
    if expected is None and not matches:
        return
    if not expected or len(matches) != 1:
        raise Failure("Codex reports a conflicting copilot_image registration. Resolve it manually.")
    server = matches[0]
    transport = server.get("transport", {})
    if (server.get("enabled") is not True or transport.get("type") != "stdio"
            or transport.get("command") != expected["command"] or transport.get("args") != expected["args"]
            or server.get("tool_timeout_sec") != expected["tool_timeout_sec"]):
        raise Failure("The effective copilot_image registration differs or is disabled. Check Codex settings and policy.")


def verify_mcp(entry, temp):
    messages = [
        {"id": 1, "method": "initialize", "params": {"protocolVersion": "2025-11-25", "capabilities": {},
                                                    "clientInfo": {"name": "image-setup", "version": VERSION}}},
        {"method": "notifications/initialized"},
        {"id": 2, "method": "tools/list", "params": {}},
    ]
    data = b"".join(json.dumps({"jsonrpc": "2.0", **m}).encode() + b"\n" for m in messages)
    output = run([entry["command"], *entry["args"]], cwd=temp, data=data,
                 hint="The installed MCP server could not start.")
    replies = {m["id"]: m.get("result", {}) for m in map(json.loads, output.splitlines())}
    if (replies.get(1, {}).get("serverInfo", {}).get("name") != SERVER
            or replies.get(2, {}).get("tools") != [TOOL]):
        raise Failure("MCP initialization or tool discovery failed.")


def read_owned_path(path):
    try:
        stat = path.lstat()
    except FileNotFoundError:
        return None
    if path.is_symlink() or path.is_junction() or not path.is_file() or stat.st_nlink != 1:
        raise Failure(f"Refusing to replace a linked or non-regular {path.name}.")
    return path.read_bytes()


def replace(path, expected, new):
    """Stage beside the destination and reject edits since the snapshot."""
    temporary = None
    try:
        if new is not None:
            with tempfile.NamedTemporaryFile(dir=path.parent, delete=False, prefix=".image-", suffix=".tmp") as file:
                temporary = Path(file.name)
                file.write(new)
                file.flush()
                os.fsync(file.fileno())
        if read_owned_path(path) != expected:
            raise Failure(f"{path.name} changed concurrently. Stopped without overwriting that edit.")
        if new is None:
            path.unlink()
        elif expected is None:
            temporary.rename(path)
        else:
            # Preserve the existing file's Windows ACL and encryption attributes.
            swap = ctypes.WinDLL("kernel32", use_last_error=True).ReplaceFileW
            swap.argtypes = (ctypes.c_wchar_p, ctypes.c_wchar_p, ctypes.c_wchar_p,
                             ctypes.c_uint, ctypes.c_void_p, ctypes.c_void_p)
            if not swap(str(path), str(temporary), None, 0, None, None):
                raise ctypes.WinError(ctypes.get_last_error())
    finally:
        if temporary:
            temporary.unlink(missing_ok=True)


def parse(text):
    try:
        doc = tomllib.loads(text.removeprefix("\ufeff"))
    except tomllib.TOMLDecodeError as error:
        raise Failure("Invalid or incompatible config.toml. Check the TOML and avoid inline mcp_servers tables.") from error
    if not isinstance(doc.get("mcp_servers", {}), dict):
        raise Failure("Expected mcp_servers to be a TOML table.")
    return doc


def check_delta(base, configured, entry):
    expected = parse(base or "")
    servers = expected.setdefault("mcp_servers", {})
    if SERVER in servers:
        raise Failure("An unmanaged copilot_image server already exists. Refusing to replace it.")
    servers[SERVER] = entry
    if expected != parse(configured):
        raise Failure("The change would affect other Codex settings. Nothing was written.")


def fingerprint(text):
    return sha256(text.replace("\r\n", "\n").encode()).hexdigest()


def unpack(original, installed, script):
    text = original.decode("utf-8") if original is not None else ""
    servers = parse(text).get("mcp_servers", {})
    if START not in text:
        if SERVER in servers or installed is not None:
            raise Failure("An unmanaged copilot_image server or script exists. Refusing to overwrite it.")
        return text if original is not None else None, None
    match = BLOCK.search(text)
    if not match or text.count(START) != 1 or SERVER not in servers:
        raise Failure("Managed MCP markers changed. Inspect config.toml before proceeding.")
    # Codex can append other tables before a trailing comment. Only own the exact lines we added.
    mode, script_hash, block_hash, count = match.groups()
    snippet = "".join(text[match.end():].splitlines(keepends=True)[:int(count)])
    entry = servers[SERVER]
    if (fingerprint(snippet) != block_hash or not isinstance(entry, dict)
            or parse(snippet) != {"mcp_servers": {SERVER: entry}}
            or entry.get("args", [])[:3] != ["-I", "-B", str(script)]):
        raise Failure("The managed MCP entry was edited or moved. Refusing to replace it.")
    if installed is not None and sha256(installed).hexdigest() != script_hash:
        raise Failure("The installed script was edited. Refusing to overwrite or delete it.")
    before, after = text[:match.start()], text[match.end() + len(snippet):]
    if mode == "pad" and not after:
        before = before.removesuffix("\r\n") if before.endswith("\r\n") else before.removesuffix("\n")
    base = before + after
    check_delta(base, text, entry)
    return None if mode == "new" and not base else base, entry


def add_block(base, entry, snippet, code):
    newline = "\r\n" if "\r\n" in (base or "") else "\n"
    mode = "new" if base is None else "pad" if base and not base.endswith("\n") else "keep"
    header = f"{START}v1 {mode} {sha256(code).hexdigest()} {fingerprint(snippet)} {len(snippet.splitlines())}"
    text = (base or "") + (newline if mode == "pad" else "")
    text += (header + "\n" + snippet).replace("\n", newline)
    check_delta(base, text, entry)
    return text.encode("utf-8")


def fixed_drive(path):
    return (path.is_absolute() and bool(re.fullmatch(r"[a-zA-Z]:", path.drive))
            and ctypes.windll.kernel32.GetDriveTypeW(path.anchor) == 3)


def check_proxy_paths(home):
    if (not fixed_drive(Path(os.environ.get("LOCALAPPDATA", ""))) or not os.environ.get("USERPROFILE")
            or home != (Path(os.environ["USERPROFILE"]) / ".codex").resolve()
            or os.environ.get("COPILOT_PROXY_CONFIG") or os.environ.get("COPILOT_PROXY_DATA_DIR")):
        raise Failure("Combined setup requires the standard Windows proxy state and default Codex home. "
                      "For a custom CODEX_HOME, use MCP-only setup without --with-proxy.")


def windows_status(binaries):
    probe = r"""
$ErrorActionPreference = 'Stop'
. .\windows-task.ps1
$null = Get-Command Get-NetTCPConnection,Get-CimInstance,Register-ScheduledTask -ErrorAction Stop
$tasks = @(Get-ScheduledTask -ErrorAction Stop | Where-Object TaskName -eq 'CopilotProxy')
if ($tasks.Count -gt 1) { throw 'Ambiguous CopilotProxy tasks' }
$task = $null
if ($tasks.Count) {
    $directory = [string]$tasks[0].Actions[0].WorkingDirectory
    if (-not $directory -or -not (Test-ProxyTaskOwnership $tasks[0] $directory)) { throw 'Unknown task action' }
    $task = @{ directory = $directory; running = ($tasks[0].State -eq 'Running') }
}
$ports = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
[Console]::Write((@{ task = $task; busy = ($ports.Port -contains 39117)
    wscript = (Test-Path -LiteralPath $proxyTaskLauncher -PathType Leaf) } | ConvertTo-Json -Compress))
"""
    return json.loads(run([binaries.pwsh, "-NoProfile", "-NonInteractive", "-Command", probe],
                          cwd=REPO, env=client_env(binaries),
                          hint="Cannot establish Windows scheduled-task or port state. Check CopilotProxy manually."))


def check_health(port):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        connection.request("GET", "/health")
        response = connection.getresponse()
        if response.status == 200:
            data = json.loads(response.read(1025))
            if isinstance(data, dict) and data.get("status") == "ok" and data.get("service") == "copilot-proxy":
                return
    except (OSError, http.client.HTTPException, ValueError) as exc:
        raise Failure("The proxy health check failed. Inspect the existing service; no automatic repair.") from exc
    finally:
        connection.close()
    raise Failure("Unexpected proxy health response. Check the saved port and service; no automatic repair.")


def proxy_state(home, original, binaries):
    data = Path(os.environ["LOCALAPPDATA"]) / "CopilotProxy"
    if data.is_symlink() or data.is_junction():
        raise Failure("The proxy state directory is redirected. Inspect it manually.")
    settings = parse((original or b"").decode("utf-8"))
    provider = settings.get("model_providers", {}).get("copilot-local")
    profile = read_owned_path(home / "copilot-local.config.toml")
    saved = read_owned_path(data / "installation.json")
    status = windows_status(binaries)
    task = status["task"]
    if saved is None:
        try:
            data.lstat()
        except FileNotFoundError:
            pass
        else:
            raise Failure("CopilotProxy state exists without installation.json. Inspect it before installing.")
        if (task is not None or profile is not None or provider is not None
                or settings.get("model_provider") == "copilot-local" or settings.get("profile") == "copilot-local"
                or "copilot-local" in settings.get("profiles", {})):
            raise Failure("An existing CopilotProxy task, provider or profile has no matching installation. Inspect it.")
        if status["busy"] is not False:
            raise Failure("Port 39117 is in use. Resolve the conflict with the official proxy installer first.")
        if status["wscript"] is not True:
            raise Failure("Windows Script Host (wscript.exe) is required for the official proxy installer.")
        return None
    try:
        info = json.loads(saved)
        path, port = info["sourceDir"], info["port"]
    except (ValueError, KeyError, TypeError) as exc:
        raise Failure("Invalid proxy installation.json. Inspect it manually before proceeding.") from exc
    if (not isinstance(path, str) or not fixed_drive(Path(path)) or type(port) is not int
            or not 1024 <= port <= 65535 or not (Path(path) / "server.mjs").is_file()
            or not (Path(path) / "token.ps1").is_file() or not (data / "local-key.dpapi").is_file()
            or not task or task.get("running") is not True or Path(task["directory"]) != Path(path)):
        raise Failure("Incomplete or conflicting proxy installation, checkout or task. No reinstall will be attempted.")
    if not profile or not profile.startswith(b"# Managed by copilot-local-proxy"):
        raise Failure("The installed proxy has no matching managed Codex profile. Check it manually.")
    config = parse(profile.decode("utf-8"))
    dedicated = config.get("model_providers", {}).get("copilot-local", {})
    auth = dedicated.get("auth", {})
    helper = Path(auth.get("command", ""))
    expected = f"http://127.0.0.1:{port}/v1"
    if (config.get("model_provider") != "copilot-local" or dedicated.get("base_url") != expected
            or dedicated.get("wire_api") != "responses" or not fixed_drive(helper)
            or helper.name.lower() != "pwsh.exe" or not helper.is_file()
            or auth.get("args", [])[-2:] != ["-File", str(Path(path) / "token.ps1")]
            or (provider is not None and provider.get("base_url") != expected)):
        raise Failure("Proxy settings and the Codex provider/profile disagree. Resolve the mismatch first.")
    check_health(port)
    return Path(path), port


def ensure_proxy(home, original, binaries, check_only):
    existing = proxy_state(home, original, binaries)
    if existing:
        print(f"Healthy managed proxy on port {existing[1]}; leaving it unchanged.")
        return
    if (not fixed_drive(REPO) or not (REPO / ".git").is_dir()
            or REPO.is_relative_to(Path(tempfile.gettempdir()).resolve())):
        raise Failure("Use a trusted permanent Git clone on a local fixed drive, not a temporary folder or worktree.")
    files = ("manage.mjs", "install.ps1", "windows-task.ps1", "server.mjs", "runtime.mjs",
             "chat-bridge.mjs", "token.ps1", "codex.ps1", "run.ps1", "run-hidden.js")
    if any(not (REPO / name).is_file() or (REPO / name).is_symlink() for name in files):
        raise Failure("Incomplete or redirected proxy checkout. Use a full copilot-local-proxy clone.")
    # install.ps1 writes the codex-copilot.cmd launcher as ASCII.
    paths = str(REPO) + str(binaries.pwsh)
    if not paths.isascii() or any(c in paths for c in "%!"):
        raise Failure("The upstream .cmd launcher requires ASCII checkout and pwsh paths without % or !.")
    if check_only:
        print("Proxy not installed; the standard Windows CLI-profile installation can be requested.")
        return
    lock = Path(os.environ["LOCALAPPDATA"]) / ".codex-copilot-image-setup.lock"
    try:
        handle = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_TEMPORARY)
    except FileExistsError as exc:
        raise Failure("Another combined setup may be active. Wait and check again.") from exc
    try:
        if read_owned_path(home / "config.toml") != original or proxy_state(home, original, binaries):
            raise Failure("Codex or proxy state changed during preflight. Check again before installing.")
        print("Starting the trusted checkout's node manage.mjs install (CLI profile only).", flush=True)
        run([binaries.node, "manage.mjs", "install"], cwd=REPO, env=client_env(binaries), timeout=None,
            hint="Official proxy setup failed and may have created partial state. Check the task and service.log. "
                 "No MCP change or automatic reinstall was attempted.")
        if proxy_state(home, original, binaries) != (REPO, 39117):
            raise Failure("Cannot verify the new proxy installation. Inspect it manually; MCP was not installed.")
        print("Verified the new proxy. If MCP setup fails, retry only the MCP after resolving the error.")
    finally:
        os.close(handle)


def main(action, with_proxy=False):
    home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex").expanduser()
    if not home.is_absolute():
        raise Failure("Set CODEX_HOME to an absolute directory.")
    home = home.resolve()
    if with_proxy:
        if action == "remove":
            raise Failure("Use image remove for the MCP only. Uninstall the proxy separately from its own checkout.")
        check_proxy_paths(home)
    config = home / "config.toml"
    folder = home / "copilot-image"
    script = folder / "copilot_image.py"
    if folder.is_symlink() or folder.is_junction():
        raise Failure("Refusing a redirected copilot-image directory.")
    original, installed = read_owned_path(config), read_owned_path(script)
    base, previous = unpack(original, installed, script)
    with ExitStack() as rollback:
        def change(path, old, new):
            if old != new:
                replace(path, old, new)
                rollback.callback(replace, path, new, old)

        if action == "remove":
            if previous is None:
                print("copilot_image is not installed.")
                return
            change(config, original, base.encode("utf-8") if base is not None else None)
            change(script, installed, None)
            rollback.pop_all()
            if folder.is_dir() and not any(folder.iterdir()):
                folder.rmdir()
            print("Removed copilot_image. Images, usage files and other Codex settings are preserved.")
            return
        with tempfile.TemporaryDirectory(prefix="codex-image-check-") as workspace:
            temp = Path(workspace)
            binaries, cli = dependencies(temp, with_proxy=with_proxy)
            entry, snippet = registration(cli, binaries, script, temp)
            if home.exists():
                verify_registration(cli, binaries, home, temp, previous)
            code = (SOURCE / "copilot_image.py").read_bytes()
            candidate = add_block(base, entry, snippet, code)
            if previous == entry and installed == code:
                candidate = original
            if action == "check" or with_proxy:
                probe = {**entry, "args": [*entry["args"][:2], str(SOURCE / "copilot_image.py"), *entry["args"][3:]]}
                verify_mcp(probe, temp)
            if action == "check" and previous:
                if previous != entry or installed is None:
                    raise Failure("The registered paths changed or the script is missing. Run node manage.mjs image install.")
                verify_mcp(entry, temp)
            if with_proxy:
                ensure_proxy(home, original, binaries, action == "check")
            if action == "check":
                print(f"OK: {SERVER} / {TOOL['name']} discovered. No image or inference request was made.")
                status = "not installed (ready to install)"
                if previous:
                    status = ("installed" if installed == code
                              else "installed (update available; run node manage.mjs image install)")
                print("Registration:", status)
                return
            folder.mkdir(parents=True, exist_ok=True)
            change(script, installed, code)
            verify_mcp(entry, temp)
            change(config, original, candidate)
            verify_registration(cli, binaries, home, temp, entry)
        rollback.pop_all()
    print(f"Ready: {SERVER} {VERSION} / {TOOL['name']}\nInstalled script: {script}")
    print("Start a new local Codex session. No image or inference request was made.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(prog="node manage.mjs image", description=__doc__, allow_abbrev=False)
    parser.add_argument("action", choices=["install", "check", "remove"])
    parser.add_argument("--with-proxy", action="store_true", help="Also check or install the proxy CLI profile.")
    try:
        options = parser.parse_args()
        main(options.action, options.with_proxy)
    except Failure as exc:
        sys.exit(f"Setup stopped: {exc}")
    except (OSError, UnicodeError, json.JSONDecodeError, KeyError, TypeError, AttributeError) as exc:
        sys.exit(f"Setup stopped: {type(exc).__name__}. Check paths, permissions and CLI output formats.")
