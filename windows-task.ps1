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
