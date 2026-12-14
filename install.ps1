# Agent Hub installer for Windows (PowerShell 5.1+).
#
# Hub (first machine, prints the access key):
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/FckingGreat/cursor-agent-hub/main/install.ps1))) -Init
# Agent (any other machine, link from the panel: Agents -> Connect agent):
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/FckingGreat/cursor-agent-hub/main/install.ps1))) -Join 'ahl1....'
#
# Options: -Init | -Join LINK, -Name NAME, -Repo owner/name, -Ref main, -Dir PATH, -NoSetup
param(
  [string]$Join = $env:AGENT_HUB_JOIN,
  [switch]$Init,
  [string]$Name,
  [string]$Repo = $(if ($env:AGENT_HUB_REPO) { $env:AGENT_HUB_REPO } else { 'FckingGreat/cursor-agent-hub' }),
  [string]$Ref = $(if ($env:AGENT_HUB_REF) { $env:AGENT_HUB_REF } else { 'main' }),
  [string]$Dir = $(if ($env:AGENT_HUB_DIR) { $env:AGENT_HUB_DIR } else { Join-Path $HOME '.cursor\skills\agent-hub' }),
  [switch]$NoSetup
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

function Say($msg) { Write-Host "  $msg" }
function Ok($msg) { Write-Host "  [ok] $msg" -ForegroundColor Green }
function Fail($msg) { Write-Host "  [x] $msg" -ForegroundColor Red; throw $msg }

Write-Host "`n  Agent Hub - install`n" -ForegroundColor Cyan

if ($Init -and $Join) { Fail 'Use either -Init (hub) or -Join (agent), not both.' }
if ($Repo -notmatch '^[\w.-]+/[\w.-]+$') { Fail "Invalid repository: $Repo" }
if ($Ref -notmatch '^[\w./-]+$') { Fail "Invalid ref: $Ref" }
if ($Join) {
  $Join = $Join.Trim()
  if ($Join -notmatch '^ahl1\.[A-Za-z0-9_-]+$') { Fail 'This does not look like an Agent Hub link (it starts with ahl1.).' }
}

# --- Node.js ---------------------------------------------------------------
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { Fail 'Node.js 20+ is required. Install it: winget install OpenJS.NodeJS.LTS  and reopen the terminal.' }
$major = [int]((& node -p "process.versions.node.split('.')[0]") | Out-String).Trim()
if ($major -lt 20) { Fail "Node.js 20+ is required, found $(& node -v)." }
Ok "Node.js $(& node -v)"

# --- Download --------------------------------------------------------------
$src = if ($env:AGENT_HUB_SRC_URL) { $env:AGENT_HUB_SRC_URL } else { "https://codeload.github.com/$Repo/tar.gz/$Ref" }
$tmp = Join-Path ([IO.Path]::GetTempPath()) ("agent-hub-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
  $tgz = Join-Path $tmp 'src.tgz'
  try {
    Invoke-WebRequest -UseBasicParsing -Uri $src -Headers @{ 'User-Agent' = 'agent-hub-installer' } -OutFile $tgz
  } catch {
    Fail "Cannot download $Repo@$Ref ($src)."
  }
  Ok "Downloaded $Repo@$Ref"

  $extract = Join-Path $tmp 'x'
  New-Item -ItemType Directory -Path $extract | Out-Null
  & "$env:SystemRoot\System32\tar.exe" -xzf $tgz -C $extract
  if ($LASTEXITCODE -ne 0) { Fail 'Failed to extract the archive.' }
  $top = Get-ChildItem $extract -Directory | Select-Object -First 1
  if (-not (Test-Path (Join-Path $top.FullName 'bin\agent-hub.js'))) { Fail 'bin/agent-hub.js not found in the archive. Is this the Agent Hub repository?' }

  New-Item -ItemType Directory -Force -Path $Dir | Out-Null
  Copy-Item -Path (Join-Path $top.FullName '*') -Destination $Dir -Recurse -Force
  Ok "Files: $Dir"
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}

# --- Dependencies (runtime only, no install scripts) ------------------------
Push-Location $Dir
try {
  & npm.cmd ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error
  if ($LASTEXITCODE -ne 0) { Fail 'npm ci failed.' }
} finally { Pop-Location }
Ok 'Dependencies installed'

# --- CLI shim on PATH ------------------------------------------------------
$agentHome = if ($env:AGENT_HUB_HOME) { $env:AGENT_HUB_HOME } else { Join-Path $HOME '.agent-hub' }
$binDir = Join-Path $agentHome 'bin'
New-Item -ItemType Directory -Force -Path $binDir | Out-Null
$cli = Join-Path $Dir 'bin\agent-hub.js'
Set-Content -Path (Join-Path $binDir 'agent-hub.cmd') -Encoding ASCII -Value "@echo off`r`n`"$($node.Source)`" `"$cli`" %*"
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if (-not (($userPath -split ';') -contains $binDir)) {
  [Environment]::SetEnvironmentVariable('Path', ($(if ($userPath) { "$userPath;" } else { '' }) + $binDir), 'User')
  Say "Added to PATH: $binDir (new terminals will see it)"
}
$env:Path = "$env:Path;$binDir"
Ok 'agent-hub command is available'

# --- Setup -----------------------------------------------------------------
function Invoke-Cli { & $node.Source $cli @args; if ($LASTEXITCODE -ne 0) { Fail "agent-hub $($args[0]) failed" } }

$env:AGENT_HUB_REPO = $Repo
$configured = Test-Path (Join-Path $agentHome 'config.json')
$nameArgs = if ($Name) { @('--name', $Name) } else { @() }
if ($NoSetup) {
  Say 'Setup skipped. Hub: agent-hub init   Agent: agent-hub join <link>'
} elseif ($Join) {
  $force = if ($configured) { @('--force') } else { @() }
  Invoke-Cli join $Join --yes @nameArgs @force
} elseif ($Init) {
  if ($configured) { Fail 'This machine is already set up. Re-create the hub: agent-hub init --force (all agents will need new links).' }
  Invoke-Cli init --yes @nameArgs
} elseif ($configured) {
  Invoke-Cli set repo $Repo
  try { Invoke-Cli restart } catch { Say 'Autostart is not installed. Run: agent-hub service install' }
  Ok 'Updated and restarted'
} else {
  Write-Host ''
  Say '1) Connect this machine to an existing hub (link from the panel)'
  Say '2) Make this machine the hub (first machine)'
  Say '3) Set up later'
  $choice = Read-Host '  Choice [1]'
  if ($choice -eq '2') { Invoke-Cli init @nameArgs }
  elseif ($choice -ne '3') { Invoke-Cli join (Read-Host '  Link (ahl1...)').Trim() @nameArgs }
}

Write-Host "`n  Done. Commands: agent-hub status | agent-hub url | agent-hub help`n" -ForegroundColor Cyan
