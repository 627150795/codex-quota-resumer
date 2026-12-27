param([switch]$Hidden)

$ErrorActionPreference = 'Stop'
& (Join-Path $PSScriptRoot 'watch-codex.ps1') -Hidden:$Hidden
