function Get-ProxyTaskArguments($Directory) {
    return '//B //NoLogo //E:JScript "' + (Join-Path $Directory 'run-hidden.js') + '"'
}

$proxyTaskLauncher = Join-Path ([Environment]::GetFolderPath('System')) 'wscript.exe'
$proxyTaskArguments = Get-ProxyTaskArguments $PSScriptRoot

function Test-ProxyTaskOwnership($Task, $Directory = $PSScriptRoot) {
    $actions = @($Task.Actions)
    if ($actions.Count -ne 1 -or $actions[0].WorkingDirectory -ne $Directory) { return $false }
    $action = $actions[0]
    $legacy = '-NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -WindowStyle Hidden -File "' + (Join-Path $Directory 'run.ps1') + '"'
    if ($action.Arguments -eq $legacy) {
        return [IO.Path]::GetFileName($action.Execute) -eq 'pwsh.exe'
    }
    return ($action.Execute -eq $proxyTaskLauncher -and
        $action.Arguments -match ('^' + [regex]::Escape((Get-ProxyTaskArguments $Directory)) + ' "[^"]+\\pwsh\.exe"$'))
}

function Read-ProxyUploadSettings($Directory) {
    $path = Join-Path $Directory 'upload.json'
    if (-not (Test-Path -LiteralPath $path)) { return @{} }
    $settings = @{}
    $document = $null
    try {
        $document = [Text.Json.JsonDocument]::Parse([IO.File]::ReadAllText($path))
        foreach ($entry in $document.RootElement.EnumerateObject()) {
            if ($entry.Name -cnotin 'COPILOT_PROXY_UPSTREAM_GZIP', 'COPILOT_PROXY_HISTORY_PREVIEWS' -or
                $settings.ContainsKey($entry.Name) -or $entry.Value.GetString() -cnotin '0', '1') {
                throw 'Invalid upload setting.'
            }
            $settings[$entry.Name] = $entry.Value.GetString()
        }
        if ($settings.Count -ne 2) { throw 'Missing upload setting.' }
        return $settings
    } catch {
        throw 'Invalid upload.json. Specify only COPILOT_PROXY_UPSTREAM_GZIP and COPILOT_PROXY_HISTORY_PREVIEWS, each once as "0" or "1".'
    } finally {
        if ($document) { $document.Dispose() }
    }
}
