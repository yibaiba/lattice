# One-line Windows PowerShell installer for Lattice (requires Node >= 22.13, git, and pnpm)
# Usage: irm https://raw.githubusercontent.com/yibaiba/lattice/main/install.ps1 | iex
$ErrorActionPreference = 'Stop'

$RepoUrl    = if ($env:LATTICE_REPO_URL)    { $env:LATTICE_REPO_URL }    else { 'https://github.com/yibaiba/lattice.git' }
$InstallDir = if ($env:LATTICE_INSTALL_DIR) { $env:LATTICE_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'lattice\repo' }
$BinDir     = if ($env:LATTICE_BIN_DIR)     { $env:LATTICE_BIN_DIR }     else { Join-Path $env:LOCALAPPDATA 'lattice\bin' }

function Assert-Command([string]$Name, [string]$Hint) {
  if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
    throw "Required command '$Name' not found. $Hint"
  }
}

Assert-Command 'node' 'Install Node.js >= 22.13 from https://nodejs.org/'
Assert-Command 'git'  'Install Git for Windows from https://git-scm.com/download/win'
Assert-Command 'pnpm' "Install pnpm via 'corepack enable' or 'npm install -g pnpm'"

$NodeVerRaw = (& node -p "process.versions.node").Trim()
$Parts = $NodeVerRaw.Split('.')
$Major = [int]$Parts[0]
$Minor = [int]$Parts[1]
if ($Major -lt 22 -or ($Major -eq 22 -and $Minor -lt 13)) {
  throw "Node.js >= 22.13.0 is required (found v$NodeVerRaw)."
}

$ParentDir = Split-Path -Parent $InstallDir
if (-not (Test-Path $ParentDir)) { New-Item -ItemType Directory -Path $ParentDir -Force | Out-Null }
if (-not (Test-Path $BinDir))    { New-Item -ItemType Directory -Path $BinDir -Force | Out-Null }

if (Test-Path (Join-Path $InstallDir '.git')) {
  Write-Host "Updating Lattice in $InstallDir..."
  & git -C $InstallDir pull --ff-only
  if ($LASTEXITCODE -ne 0) { throw "git pull failed with exit code $LASTEXITCODE" }
} else {
  Write-Host "Cloning Lattice into $InstallDir..."
  & git clone --depth 1 $RepoUrl $InstallDir
  if ($LASTEXITCODE -ne 0) { throw "git clone failed with exit code $LASTEXITCODE" }
}

Write-Host "Installing dependencies & building standalone bundles..."
Push-Location $InstallDir
try {
  & pnpm install --frozen-lockfile
  if ($LASTEXITCODE -ne 0) { throw "pnpm install failed with exit code $LASTEXITCODE" }
  & pnpm build
  if ($LASTEXITCODE -ne 0) { throw "pnpm build failed with exit code $LASTEXITCODE" }

  # Generate native .ps1 + .cmd + Git Bash shims with collision-safe `lt` guard
  $PrevBinEnv = $env:LATTICE_BIN_DIR
  $env:LATTICE_BIN_DIR = $BinDir
  try {
    & node (Join-Path $InstallDir 'scripts\link-global.mjs')
    if ($LASTEXITCODE -ne 0) { throw "link-global.mjs failed with exit code $LASTEXITCODE" }
  } finally {
    $env:LATTICE_BIN_DIR = $PrevBinEnv
  }
} finally {
  Pop-Location
}

# Persist BinDir in User PATH if missing (no admin rights required)
$UserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
$UserEntries = if ($UserPath) { $UserPath.Split(';') | Where-Object { $_ -ne '' } } else { @() }
$AlreadyInUserPath = $UserEntries | Where-Object { $_.TrimEnd('\').ToLowerInvariant() -eq $BinDir.TrimEnd('\').ToLowerInvariant() }
if (-not $AlreadyInUserPath) {
  $NewUserPath = if ($UserPath) { "$UserPath;$BinDir" } else { $BinDir }
  [Environment]::SetEnvironmentVariable('Path', $NewUserPath, 'User')
  Write-Host "Added $BinDir to your User PATH (new terminals will pick it up automatically)."
}

# Also expose in the current PowerShell session immediately
$SessionEntries = $env:Path.Split(';') | Where-Object { $_ -ne '' }
$AlreadyInSession = $SessionEntries | Where-Object { $_.TrimEnd('\').ToLowerInvariant() -eq $BinDir.TrimEnd('\').ToLowerInvariant() }
if (-not $AlreadyInSession) {
  $env:Path = "$BinDir;$env:Path"
}

Write-Host ""
Write-Host "Lattice installed successfully!"
& (Join-Path $BinDir 'lattice.ps1') --version
