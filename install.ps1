# One-line PowerShell installer for Lattice (requires Node >= 22.13, git, and pnpm)
# Works on Windows PowerShell 5.1+, PowerShell 7+ (Windows, macOS, Linux).
# Usage: irm https://raw.githubusercontent.com/yibaiba/lattice/main/install.ps1 | iex
$ErrorActionPreference = 'Stop'

$IsWinEnv = ($env:OS -eq 'Windows_NT') -or ($PSVersionTable.Platform -eq 'Win32NT')
$DefaultDataRoot = if ($env:LOCALAPPDATA) {
  $env:LOCALAPPDATA
} elseif ($env:XDG_DATA_HOME) {
  $env:XDG_DATA_HOME
} else {
  Join-Path (Join-Path $HOME '.local') 'share'
}

$RepoUrl    = if ($env:LATTICE_REPO_URL)    { $env:LATTICE_REPO_URL }    else { 'https://github.com/yibaiba/lattice.git' }
$InstallDir = if ($env:LATTICE_INSTALL_DIR) { $env:LATTICE_INSTALL_DIR } else { Join-Path (Join-Path $DefaultDataRoot 'lattice') 'repo' }
$BinDir     = if ($env:LATTICE_BIN_DIR)     { $env:LATTICE_BIN_DIR }     else { Join-Path (Join-Path $DefaultDataRoot 'lattice') 'bin' }

function Assert-Command([string]$Name, [string]$Hint) {
  if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
    throw "Required command '$Name' not found. $Hint"
  }
}

# Run native commands without letting harmless git/pnpm stderr progress messages
# abort Windows PowerShell 5.1 under $ErrorActionPreference = 'Stop'.
function Invoke-Native([string]$Label, [scriptblock]$Command) {
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & $Command
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevEap
  }
  if ($code -ne 0) {
    throw "$Label failed with exit code $code"
  }
}

Assert-Command 'node' 'Install Node.js >= 22.13 from https://nodejs.org/'
Assert-Command 'git'  'Install Git for Windows from https://git-scm.com/download/win'
Assert-Command 'pnpm' "Install pnpm via 'corepack enable' or 'npm install -g pnpm'"

$NodeVerRaw = (& node -p "process.versions.node").Trim()
if ($LASTEXITCODE -ne 0 -or -not ($NodeVerRaw -match '^\d+\.\d+')) {
  throw "Failed to detect Node.js version (got '$NodeVerRaw')."
}
$Parts = $NodeVerRaw.Split('.')
$Major = [int]$Parts[0]
$Minor = [int]$Parts[1]
if ($Major -lt 22 -or ($Major -eq 22 -and $Minor -lt 13)) {
  throw "Node.js >= 22.13.0 is required (found v$NodeVerRaw)."
}

$ParentDir = Split-Path -Parent $InstallDir
if ($ParentDir -and -not (Test-Path $ParentDir)) {
  New-Item -ItemType Directory -Path $ParentDir -Force | Out-Null
}
if (-not (Test-Path $BinDir)) {
  New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
}

if (Test-Path (Join-Path $InstallDir '.git')) {
  Write-Host "Updating Lattice in $InstallDir..."
  Invoke-Native 'git pull' { & git -C $InstallDir pull --ff-only }
} else {
  Write-Host "Cloning Lattice into $InstallDir..."
  Invoke-Native 'git clone' { & git clone --depth 1 $RepoUrl $InstallDir }
}

Write-Host "Installing dependencies & building standalone bundles..."
Push-Location $InstallDir
try {
  Invoke-Native 'pnpm install' { & pnpm install --frozen-lockfile }
  Invoke-Native 'pnpm build'   { & pnpm build }

  # Generate native .ps1 + .cmd + POSIX shims with collision-safe `lt` guard
  $PrevBinEnv = $env:LATTICE_BIN_DIR
  $env:LATTICE_BIN_DIR = $BinDir
  try {
    $LinkScript = Join-Path (Join-Path $InstallDir 'scripts') 'link-global.mjs'
    Invoke-Native 'link-global.mjs' { & node $LinkScript }
  } finally {
    if ($null -eq $PrevBinEnv) {
      Remove-Item Env:LATTICE_BIN_DIR -ErrorAction SilentlyContinue
    } else {
      $env:LATTICE_BIN_DIR = $PrevBinEnv
    }
  }
} finally {
  Pop-Location
}

$PathSep = [IO.Path]::PathSeparator

if ($IsWinEnv) {
  # Persist BinDir in Windows User PATH if missing (no admin rights required)
  $UserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  $UserEntries = if ($UserPath) { $UserPath.Split($PathSep) | Where-Object { $_ -ne '' } } else { @() }
  $AlreadyInUserPath = $UserEntries | Where-Object { $_.TrimEnd('\').ToLowerInvariant() -eq $BinDir.TrimEnd('\').ToLowerInvariant() }
  if (-not $AlreadyInUserPath) {
    $NewUserPath = if ($UserPath) { "$UserPath$PathSep$BinDir" } else { $BinDir }
    [Environment]::SetEnvironmentVariable('Path', $NewUserPath, 'User')
    Write-Host "Added $BinDir to your User PATH (new terminals will pick it up automatically)."
  }
}

# Expose in the current PowerShell session immediately (handles case-sensitive PATH on Linux/macOS)
$CurrentPath = if ($env:PATH) { $env:PATH } elseif ($env:Path) { $env:Path } else { '' }
$SessionEntries = if ($CurrentPath) { $CurrentPath.Split($PathSep) | Where-Object { $_ -ne '' } } else { @() }
$NormBin = $BinDir.TrimEnd('\', '/')
$AlreadyInSession = $SessionEntries | Where-Object {
  $cand = $_.TrimEnd('\', '/')
  if ($IsWinEnv) { $cand.ToLowerInvariant() -eq $NormBin.ToLowerInvariant() } else { $cand -eq $NormBin }
}
if (-not $AlreadyInSession) {
  $UpdatedPath = if ($CurrentPath) { "$BinDir$PathSep$CurrentPath" } else { $BinDir }
  if ($IsWinEnv) { $env:Path = $UpdatedPath } else { $env:PATH = $UpdatedPath }
}

Write-Host ""
Write-Host "Lattice installed successfully!"

# Invoke built bin.js directly so Windows default ExecutionPolicy=Restricted never crashes `irm | iex`
$BuiltBin = Join-Path (Join-Path (Join-Path (Join-Path $InstallDir 'packages') 'cli') 'dist') 'bin.js'
Invoke-Native 'lattice --version' { & node $BuiltBin --version }

if ($IsWinEnv) {
  try {
    $policy = Get-ExecutionPolicy
    if ($policy -eq 'Restricted' -or $policy -eq 'AllSigned') {
      Write-Host "Note: PowerShell ExecutionPolicy is '$policy'. You can run 'lattice.cmd' right away, or allow '.ps1' shims via:"
      Write-Host "  Set-ExecutionPolicy -Scope CurrentUser RemoteSigned"
    }
  } catch {
    # Non-fatal
  }
}
