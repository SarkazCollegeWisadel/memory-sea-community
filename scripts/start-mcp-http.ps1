param(
  [string]$DataHome = "",
  [string]$TokenFile = "",
  [string]$BindHost = "127.0.0.1",
  [int]$Port = 8790,
  [string]$AllowedHosts = "",
  [string]$NodeExe = "",
  [switch]$CheckOnly,
  [switch]$ForceRestart
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$SeaEntry = Join-Path $RepoRoot "sea.mjs"
$HealthUrl = "http://${BindHost}:${Port}/health"

function Test-BridgeHealth {
  param([string]$Url)
  try {
    $resp = Invoke-RestMethod -Uri $Url -Method Get -TimeoutSec 2
    return ($null -ne $resp -and $resp.ok -eq $true -and $resp.service -eq "memory-sea-community-mcp")
  } catch {
    return $false
  }
}

function Get-ListeningBridgePids {
  param([string]$TargetHost, [int]$TargetPort)
  $conns = @(Get-NetTCPConnection -LocalPort $TargetPort -State Listen -ErrorAction SilentlyContinue |
    Where-Object { $_.LocalAddress -eq $TargetHost })
  $pids = @($conns | Select-Object -ExpandProperty OwningProcess -Unique)
  return $pids
}

if ($CheckOnly) {
  if (Test-BridgeHealth -Url $HealthUrl) {
    Write-Output "OK: memory-sea-community mcp-http healthy at $HealthUrl"
    exit 0
  }
  Write-Error "UNHEALTHY: memory-sea-community mcp-http not responding at $HealthUrl"
  exit 1
}

if (-not $ForceRestart -and (Test-BridgeHealth -Url $HealthUrl)) {
  Write-Output "OK: memory-sea-community mcp-http already running at $HealthUrl"
  exit 0
}

if ([string]::IsNullOrWhiteSpace($TokenFile) -or -not (Test-Path -LiteralPath $TokenFile)) {
  throw "Provide an existing -TokenFile containing your Bearer token."
}
if ([string]::IsNullOrWhiteSpace($DataHome)) {
  $DataHome = Join-Path $RepoRoot ".memory-sea"
}
if ([string]::IsNullOrWhiteSpace($NodeExe)) {
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if (-not $cmd) { $cmd = Get-Command node -ErrorAction Stop }
  $NodeExe = $cmd.Source
}

if ($ForceRestart) {
  $existingPids = @(Get-ListeningBridgePids -TargetHost $BindHost -TargetPort $Port)
  foreach ($procId in $existingPids) {
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $procId" -ErrorAction SilentlyContinue
    if ($proc -and $proc.CommandLine -match "sea\.mjs" -and $proc.CommandLine -match "mcp-http") {
      Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
    }
  }
  Start-Sleep -Milliseconds 300
}

$env:MEMORY_SEA_HOME = [System.IO.Path]::GetFullPath($DataHome)
$env:MEMORY_SEA_MCP_HOST = $BindHost
$env:MEMORY_SEA_MCP_PORT = "$Port"
$env:MEMORY_SEA_MCP_TOKEN_FILE = [System.IO.Path]::GetFullPath($TokenFile)
if (-not [string]::IsNullOrWhiteSpace($AllowedHosts)) {
  $env:MEMORY_SEA_MCP_ALLOWED_HOSTS = $AllowedHosts
}

$startup = ([wmiclass]"Win32_ProcessStartup").CreateInstance()
$startup.ShowWindow = 0
$cmdLine = "`"$NodeExe`" `"$SeaEntry`" mcp-http"
$result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
  CommandLine = $cmdLine
  CurrentDirectory = $RepoRoot
  ProcessStartupInformation = $startup
}
if ($result.ReturnValue -ne 0) {
  throw "Failed to launch mcp-http silently (Win32_Process.Create ReturnValue=$($result.ReturnValue))"
}

$deadline = (Get-Date).AddSeconds(15)
while ((Get-Date) -lt $deadline) {
  if (Test-BridgeHealth -Url $HealthUrl) {
    Write-Output "STARTED: memory-sea-community mcp-http PID=$($result.ProcessId) at $HealthUrl"
    exit 0
  }
  Start-Sleep -Milliseconds 250
}

throw "Timed out waiting for $HealthUrl after starting PID=$($result.ProcessId)"
