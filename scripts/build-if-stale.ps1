<#
.SYNOPSIS
    Builds the web app and the API only when their sources are newer than the last build.

.DESCRIPTION
    Called by start-reprompt.bat. On a normal start nothing has changed, so both builds
    are skipped and the app comes up in about a second instead of recompiling every time.

    Exit code 0 means both outputs are ready; anything else means a build failed.

.PARAMETER Force
    Rebuild both, regardless of timestamps.
#>
param([switch]$Force)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

$web = @{
    Name    = 'web app'
    Output  = Join-Path $root 'frontend\dist\frontend\browser\index.html'
    Inputs  = @('src', 'public', 'angular.json', 'package.json', 'package-lock.json',
                'tsconfig.json', 'tsconfig.app.json', 'tailwind.config.js') |
              ForEach-Object { Join-Path $root "frontend\$_" }
    Include = @('*')
}

$api = @{
    Name    = 'API'
    Output  = Join-Path $root 'backend\RePrompt.Api\bin\Release\net10.0\RePrompt.Api.dll'
    Inputs  = @(Join-Path $root 'backend\RePrompt.Api')
    # Only source counts. The project folder also holds the database and uploaded images,
    # which change all the time and must never trigger a rebuild.
    Include = @('*.cs', '*.csproj')
}

# Folders that hold build output or dependencies rather than source.
$excludedFolders = @('bin', 'obj', 'node_modules', 'dist', '.angular')

function Test-Excluded([System.IO.FileInfo]$file) {
    foreach ($segment in $file.FullName.Split([System.IO.Path]::DirectorySeparatorChar)) {
        if ($excludedFolders -contains $segment) { return $true }
    }
    return $file.Name -like '*.spec.ts'
}

function Get-NewestInput($target) {
    Get-ChildItem -Path ($target.Inputs | Where-Object { Test-Path $_ }) -Recurse -File -Include $target.Include |
        Where-Object { -not (Test-Excluded $_) } |
        Sort-Object LastWriteTimeUtc -Descending |
        Select-Object -First 1
}

function Test-Stale($target) {
    if ($Force -or -not (Test-Path $target.Output)) { return $true }
    $newest = Get-NewestInput $target
    return [bool]($newest -and $newest.LastWriteTimeUtc -gt (Get-Item $target.Output).LastWriteTimeUtc)
}

function Invoke-Step([string]$label, [scriptblock]$command) {
    Write-Host "[BUILD] $label"
    & $command
    if ($LASTEXITCODE -ne 0) { throw "$label failed (exit code $LASTEXITCODE)" }
}

try {
    if (Test-Stale $web) {
        if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
            throw 'Node.js / npm is needed to build the web app. Install it from https://nodejs.org/'
        }
        # npm runs from inside frontend/. `npm install --prefix <dir>` does not do what it
        # looks like: it still reads package.json from the current directory.
        Push-Location (Join-Path $root 'frontend')
        try {
            if (-not (Test-Path 'node_modules')) {
                Invoke-Step 'Installing web dependencies (first run only)...' { npm install --no-fund --no-audit }
            }
            Invoke-Step 'Building the web app...' { npm run build }
        } finally {
            Pop-Location
        }
    } else {
        Write-Host '[SKIP]  Web app is up to date'
    }

    if (Test-Stale $api) {
        $project = Join-Path $root 'backend\RePrompt.Api\RePrompt.Api.csproj'
        Invoke-Step 'Building the API...' { dotnet build $project -c Release --nologo -v q }
    } else {
        Write-Host '[SKIP]  API is up to date'
    }

    exit 0
} catch {
    Write-Host "[ERROR] $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
