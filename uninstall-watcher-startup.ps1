$ErrorActionPreference = 'Stop'
$path = Join-Path ([Environment]::GetFolderPath('Startup')) 'Codex Quota Resumer V2.lnk'
if (Test-Path -LiteralPath $path) {
    Remove-Item -LiteralPath $path
}
Write-Output 'V2 startup disabled. Exit the tray app to stop monitoring. Local queue retained.'
