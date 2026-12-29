param([string]$BuildDir = (Join-Path $PSScriptRoot '..\work\windows'))

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.IO.Compression.FileSystem, System.IO.Compression, System.Drawing
$src = Split-Path -Parent $PSScriptRoot
$build = (New-Item -ItemType Directory -Path $BuildDir -Force).FullName
$node = 'node-v24.24.0-win-x64'
$archive = Join-Path $build "$node.zip"
# Pinned to the published Node.js distribution checksum.
$expected = '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc'
if (-not (Test-Path -LiteralPath $archive)) {
    Invoke-WebRequest -UseBasicParsing "https://nodejs.org/dist/v24.24.0/$node.zip" -OutFile $archive
}
if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $expected) {
    throw 'Node.js archive checksum mismatch'
}
$dist = [IO.Compression.ZipFile]::OpenRead($archive)
try {
    foreach ($name in 'node.exe','LICENSE') {
        [IO.Compression.ZipFileExtensions]::ExtractToFile($dist.GetEntry("$node/$name"), (Join-Path $build $name), $true)
    }
} finally { $dist.Dispose() }

# Package only the runtime files. Never include the queue or local settings.
$bundle = Join-Path $build 'app.zip'
$stream = [IO.File]::Create($bundle)
$zip = [IO.Compression.ZipArchive]::new($stream, [IO.Compression.ZipArchiveMode]::Create)
try {
    foreach ($file in 'watch-codex.ps1','codex-quota-resumer.mjs','engine.mjs','store.mjs','transport.mjs',
                      'assets/panel.xaml','assets/icons/tray-v2-loop-arrows.png') {
        [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, (Join-Path $src $file), $file)
    }
    foreach ($file in 'node.exe','LICENSE') {
        [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, (Join-Path $build $file), "runtime/$file")
    }
} finally { $zip.Dispose(); $stream.Dispose() }

$ico = Join-Path $build 'icon.ico'
$image = [Drawing.Bitmap]::new((Join-Path $src 'assets\icons\tray-v2-loop-arrows.png'))
$icon = [Drawing.Icon]::FromHandle($image.GetHicon())
$output = [IO.File]::Create($ico)
try { $icon.Save($output) } finally { $output.Dispose(); $icon.Dispose(); $image.Dispose() }

$exe = Join-Path $build 'CodexQuotaResumer-win-x64.exe'
$csc = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
& $csc /nologo /target:winexe /platform:x64 /optimize+ /codepage:65001 "/out:$exe" "/win32icon:$ico" "/resource:$bundle,app.zip" /reference:System.IO.Compression.dll /reference:System.IO.Compression.FileSystem.dll /reference:System.Windows.Forms.dll /reference:Microsoft.CSharp.dll (Join-Path $PSScriptRoot 'Launcher.cs')
if ($LASTEXITCODE -ne 0) { throw 'Failed to build Windows launcher' }
Get-FileHash -LiteralPath $exe -Algorithm SHA256
