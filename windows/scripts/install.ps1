# Installs the packaged app (npm run package) for the current user:
#   %LOCALAPPDATA%\Programs\Frame\Frame.exe
# Frame adds its own Start Menu shortcut (with its AppUserModelID) on first launch.
# -PipelineEndpoint seeds this PC's media-pipeline URL if none is set yet; it is kept
# out of the repository on purpose.
param(
    [string]$Source = (Join-Path $PSScriptRoot '..\out\Frame-win32-x64'),
    [string]$Destination = (Join-Path $env:LOCALAPPDATA 'Programs\Frame'),
    [string]$PipelineEndpoint = '',
    [switch]$NoLaunch
)
$ErrorActionPreference = 'Stop'

$Source = (Resolve-Path -LiteralPath $Source).Path
if (-not (Test-Path -LiteralPath (Join-Path $Source 'Frame.exe'))) {
    throw "No packaged build at $Source. Run: npm run package"
}

# Close a running installed copy so its files can be replaced.
$running = Get-Process -Name Frame -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -and $_.Path.StartsWith($Destination, [StringComparison]::OrdinalIgnoreCase) }
foreach ($process in $running) {
    Stop-Process -Id $process.Id -Force
    $process.WaitForExit(5000) | Out-Null
}

New-Item -ItemType Directory -Force -Path $Destination | Out-Null
& robocopy.exe $Source $Destination /MIR /NFL /NDL /NJH /NJS /NP /R:2 /W:1 | Out-Null
if ($LASTEXITCODE -ge 8) { throw "Copying Frame failed (robocopy exit $LASTEXITCODE)." }
$global:LASTEXITCODE = 0

if ($PipelineEndpoint) {
    $settingsDir = Join-Path $env:APPDATA 'Frame'
    $settingsFile = Join-Path $settingsDir 'settings.json'
    New-Item -ItemType Directory -Force -Path $settingsDir | Out-Null
    $settings = [ordered]@{}
    if (Test-Path -LiteralPath $settingsFile) {
        $stored = Get-Content -LiteralPath $settingsFile -Raw | ConvertFrom-Json
        foreach ($property in $stored.PSObject.Properties) { $settings[$property.Name] = $property.Value }
    }
    if (-not $settings['pipelineEndpointURL']) {
        $settings['pipelineEndpointURL'] = $PipelineEndpoint
        $json = $settings | ConvertTo-Json
        [IO.File]::WriteAllText($settingsFile, $json, (New-Object Text.UTF8Encoding($false)))
        Write-Host "Media pipeline endpoint set for this PC."
    }
}

$exe = Join-Path $Destination 'Frame.exe'
Write-Host "Installed $exe"
if (-not $NoLaunch) { Start-Process -FilePath $exe }
