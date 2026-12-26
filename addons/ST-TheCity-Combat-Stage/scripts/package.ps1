[CmdletBinding()]
param([string]$OutputDirectory)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$source = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
if (-not $OutputDirectory) { $OutputDirectory = Join-Path $source 'dist' }
$manifest = Get-Content -LiteralPath (Join-Path $source 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$files = @(
    'manifest.json', 'index.js',
    'lib/battle.js', 'lib/common.js', 'lib/drafts.js', 'lib/generate.js',
    'lib/library.js', 'lib/media.js', 'lib/player.js', 'lib/reference.js', 'lib/scenery.js',
    'ui/asset-editor.js', 'ui/dom.js', 'ui/draft-editor.js', 'ui/portrait-picker.js', 'ui/studio.js',
    'ui/workshop.css', 'ui/workshop.html'
)
foreach ($file in $files) {
    if (-not (Test-Path -LiteralPath (Join-Path $source $file) -PathType Leaf)) {
        throw "Missing runtime file $file"
    }
}
$dir = [System.IO.Directory]::CreateDirectory($OutputDirectory)
$name = $manifest.name
$path = Join-Path $dir.FullName ($name + '-' + $manifest.version + '.zip')
if (Test-Path -LiteralPath $path) { throw "Already exists. Choose another output directory: $path" }
$archive = [System.IO.Compression.ZipFile]::Open($path, [System.IO.Compression.ZipArchiveMode]::Create)
try {
    foreach ($file in $files) {
        $entry = "$name/$file"
        [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, (Join-Path $source $file), $entry)
    }
} finally { $archive.Dispose() }
$check = [System.IO.Compression.ZipFile]::OpenRead($path)
try {
    if ($check.Entries.Count -ne $files.Count) { throw 'Unexpected file count' }
    foreach ($file in $files) {
        $entry = $check.GetEntry("$name/$file")
        if (-not $entry -or $entry.Length -ne (Get-Item -LiteralPath (Join-Path $source $file)).Length) {
            throw "Archive mismatch for $file"
        }
    }
} finally { $check.Dispose() }
Get-FileHash -LiteralPath $path -Algorithm SHA256 | Format-List Path, Hash
