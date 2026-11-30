$proxyTaskLauncher = Join-Path ([Environment]::GetFolderPath('System')) 'wscript.exe'
$proxyTaskArguments = '//B //NoLogo //E:JScript "' + (Join-Path $PSScriptRoot 'run-hidden.js') + '"'
$proxyLegacyTaskArguments = '-NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -WindowStyle Hidden -File "' + (Join-Path $PSScriptRoot 'run.ps1') + '"'

function Test-ProxyTaskOwnership($Task) {
    $actions = @($Task.Actions)
    if ($actions.Count -ne 1 -or $actions[0].WorkingDirectory -ne $PSScriptRoot) { return $false }
    $action = $actions[0]
    if ($action.Arguments -eq $proxyLegacyTaskArguments) {
        return [IO.Path]::GetFileName($action.Execute) -eq 'pwsh.exe'
    }
    return ($action.Execute -eq $proxyTaskLauncher -and
        $action.Arguments -match ('^' + [regex]::Escape($proxyTaskArguments) + ' "[^"]+\\pwsh\.exe"$'))
}
