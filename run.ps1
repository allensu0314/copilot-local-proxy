param([switch]$StopWithLauncher)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'windows-task.ps1')
$launcher = $null
$launcherExit = $null
if ($StopWithLauncher) {
    $launcherId = (Get-CimInstance Win32_Process -Filter "ProcessId = $PID").ParentProcessId
    $launcher = Get-Process -Id $launcherId -ErrorAction SilentlyContinue
    if (-not $launcher -or $launcher.ProcessName -ne 'wscript' -or $launcher.StartTime -gt (Get-Process -Id $PID).StartTime) {
        return
    }
    $launcherExit = $launcher.WaitForExitAsync()
}
$data = Join-Path $env:LOCALAPPDATA 'CopilotProxy'
$configPath = Join-Path $data 'installation.json'
$config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$mutex = New-Object Threading.Mutex($false, "Local\CopilotProxy-$sid")

function Wait-WhileLauncherRuns([Threading.Tasks.Task]$Operation) {
    return (-not $launcherExit -or [Threading.Tasks.Task]::WhenAny($launcherExit, $Operation).GetAwaiter().GetResult() -eq $Operation)
}

function Write-ProxyLog([string]$Line) {
    $log = Join-Path $data 'service.log'
    if ((Test-Path -LiteralPath $log) -and (Get-Item -LiteralPath $log).Length -ge 2MB) {
        Move-Item -LiteralPath $log -Destination (Join-Path $data 'service.previous.log') -Force
    }
    Add-Content -LiteralPath $log -Value $Line -Encoding UTF8
}

try { $uploadSettings = Read-ProxyUploadSettings $data }
catch {
    Write-ProxyLog '{"event":"startup_error","message":"Invalid upload.json; check the two upload switches."}'
    throw
}
$ownsMutex = $false
try {
    # A previous launcher may have just stopped and still be releasing its worker.
    try { $ownsMutex = $mutex.WaitOne(5000) } catch [Threading.AbandonedMutexException] { $ownsMutex = $true }
    if (-not $ownsMutex -or ($launcherExit -and $launcherExit.IsCompleted)) { return }
    # A supervisor terminated forcibly can leave its worker alive.
    $pidPath = Join-Path $data 'worker.pid'
    if (Test-Path -LiteralPath $pidPath) {
        $previousId = [int](Get-Content -LiteralPath $pidPath -Raw).Trim()
        $previous = Get-CimInstance Win32_Process -Filter "ProcessId = $previousId"
        if ($previous -and $previous.ExecutablePath -eq $config.nodePath -and $previous.CommandLine.Contains((Join-Path $PSScriptRoot 'server.mjs'))) {
            Stop-Process -Id $previousId -ErrorAction Stop
        }
    }
    $env:COPILOT_PROXY_CONFIG = $configPath
    $env:COPILOT_PROXY_LOCAL_TOKEN = & (Join-Path $PSScriptRoot 'token.ps1')
    foreach ($key in @('GH_TOKEN', 'GITHUB_TOKEN', 'COPILOT_GITHUB_TOKEN')) {
        [Environment]::SetEnvironmentVariable($key, $null, 'Process')
    }
    $delay = 2
    while (-not $launcherExit -or -not $launcherExit.IsCompleted) {
        $started = Get-Date
        $worker = New-Object Diagnostics.Process
        $worker.StartInfo.FileName = $config.nodePath
        $worker.StartInfo.Arguments = '"' + (Join-Path $PSScriptRoot 'server.mjs') + '"'
        $worker.StartInfo.UseShellExecute = $false
        $worker.StartInfo.CreateNoWindow = $true
        $worker.StartInfo.RedirectStandardOutput = $true
        $worker.StartInfo.RedirectStandardError = $true
        foreach ($key in $uploadSettings.Keys) {
            $worker.StartInfo.Environment[$key] = $uploadSettings[$key]
        }
        $workerStarted = $false
        try {
            $workerStarted = $worker.Start()
            Set-Content -LiteralPath (Join-Path $data 'worker.pid') -Value $worker.Id -Encoding ASCII
            $errors = $worker.StandardError.ReadToEndAsync()
            while ($true) {
                $read = $worker.StandardOutput.ReadLineAsync()
                if (-not (Wait-WhileLauncherRuns $read)) { return }
                $line = $read.GetAwaiter().GetResult()
                if ($null -eq $line) { break }
                Write-ProxyLog $line
            }
            $workerExit = $worker.WaitForExitAsync()
            if (-not (Wait-WhileLauncherRuns $workerExit)) { return }
            $null = $workerExit.GetAwaiter().GetResult()
            if (-not (Wait-WhileLauncherRuns $errors)) { return }
            # Do not persist stderr: a dependency failure can contain credential material.
            if ($errors.GetAwaiter().GetResult()) { Write-ProxyLog ('{"event":"worker_stderr","message":"Worker emitted an error; run npm test and check installation."}') }
            if (((Get-Date) - $started).TotalSeconds -ge 60) { $delay = 2 }
            Write-ProxyLog ('{"event":"worker_exit","exit_code":' + $worker.ExitCode + ',"restart_seconds":' + $delay + '}')
        } finally {
            if ($workerStarted -and -not $worker.HasExited) {
                try { Stop-Process -Id $worker.Id -ErrorAction Stop } catch {
                    if (-not $worker.HasExited) { throw }
                }
                $worker.WaitForExit()
            }
            $worker.Dispose()
        }
        if ($launcherExit) {
            if ($launcherExit.Wait([TimeSpan]::FromSeconds($delay))) { return }
        } else {
            Start-Sleep -Seconds $delay
        }
        $delay = [Math]::Min(60, $delay * 2)
    }
}
finally {
    if ($ownsMutex) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
    if ($launcher) { $launcher.Dispose() }
    Remove-Item Env:\COPILOT_PROXY_LOCAL_TOKEN -ErrorAction SilentlyContinue
}
