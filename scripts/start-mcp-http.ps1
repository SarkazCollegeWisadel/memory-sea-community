param(
  [string]$DataHome = "",
  [string]$TokenFile = "",
  [string]$BindHost = "127.0.0.1",
  [ValidateRange(1024,65535)][int]$Port = 8790,
  [switch]$Studio,
  [ValidateRange(1024,65535)][int]$StudioPort = 8795,
  [string]$AllowedHosts = "",
  [string]$NodeExe = "",
  [switch]$CheckOnly,
  [switch]$ForceRestart
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$SeaEntry = Join-Path $RepoRoot "sea.mjs"
$HealthUrl = "http://${BindHost}:${Port}/health"
$verb = if ($Studio) { 'studio' } else { 'mcp-http' }
$mode = if ($Studio) { 'read-and-propose' } else { 'read-only' }
if ($BindHost -notmatch '^[a-zA-Z0-9.-]+$' -or ($Studio -and ($BindHost -ne '127.0.0.1' -or $Port -eq $StudioPort))) {
  throw 'Invalid binding. Studio requires two distinct loopback ports.'
}
if ($CheckOnly -and $ForceRestart) { throw 'Choose a check or a restart.' }

function Test-BridgeHealth {
  param([string]$Url)
  try {
    $resp = Invoke-RestMethod -Uri $Url -Method Get -TimeoutSec 3 -MaximumRedirection 0
    return ($resp.ok -eq $true -and $resp.service -eq "memory-sea-community-mcp" -and $resp.mode -eq $mode)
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

if ([string]::IsNullOrWhiteSpace($DataHome)) {
  $DataHome = Join-Path $RepoRoot ".memory-sea"
}
if (!$TokenFile -and $Studio) { $TokenFile = Join-Path $DataHome 'studio.token' }
if (!$TokenFile -or !(Test-Path -LiteralPath $TokenFile -PathType Leaf)) { throw 'Specify a token file or run node sea.mjs studio once.' }
$TokenFile = (Resolve-Path -LiteralPath $TokenFile).Path
if ([IO.File]::ReadAllText($TokenFile).Trim() -notmatch '^[\x21-\x7e]{8,256}$') { throw 'Invalid token file.' }
if ([string]::IsNullOrWhiteSpace($NodeExe)) {
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if (-not $cmd) { $cmd = Get-Command node -ErrorAction Stop }
  $NodeExe = $cmd.Source
}

$NodeExe = (Resolve-Path -LiteralPath $NodeExe).Path
if ($ForceRestart) {
  $existingPids = @(Get-ListeningBridgePids -TargetHost $BindHost -TargetPort $Port)
  if ($existingPids.Count -gt 1) { throw 'Competing listeners.' }
  foreach ($procId in $existingPids) {
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $procId" -ErrorAction SilentlyContinue
    $expected = '(?:^|\s)"?'+[regex]::Escape($SeaEntry)+'"?\s+'+$verb+'\s*$'
    if (!$proc -or $proc.ExecutablePath -ine $NodeExe -or $proc.CommandLine.Replace('/','\') -notmatch $expected) {
      throw 'Unrecognized listener. It was left running.'
    }
    Stop-Process -Id $procId -ErrorAction Stop
  }
  Start-Sleep -Milliseconds 300
}

# WMI does not necessarily inherit the caller's environment. Pass only required settings.
$vars = @(
  "MEMORY_SEA_HOME=$([IO.Path]::GetFullPath($DataHome))", "MEMORY_SEA_MCP_HOST=$BindHost",
  "MEMORY_SEA_MCP_PORT=$Port", "MEMORY_SEA_MCP_TOKEN_FILE=$TokenFile",
  "MEMORY_SEA_MCP_ALLOWED_HOSTS=$AllowedHosts", "MEMORY_SEA_STUDIO_PORT=$StudioPort"
)
$names = @('SystemRoot','WINDIR','ProgramFiles','Path','PATHEXT','COMSPEC','TEMP','TMP',
  'APPDATA','LOCALAPPDATA','USERPROFILE','HOMEDRIVE','HOMEPATH','SystemDrive')
if ($Studio -and $env:MEMORY_SEA_GO -eq '1') {
  $names += @('MEMORY_SEA_GO','MEMORY_SEA_MODEL','OPENCODE_GO_API_KEY')
}
foreach ($name in $names) {
  $val = [Environment]::GetEnvironmentVariable($name)
  if ($val) { $vars += "$name=$val" }
}

$startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{
  ShowWindow = [uint16]0
  EnvironmentVariables = [string[]]$vars
}
$cmdLine = ('"{0}" "{1}" {2}' -f $NodeExe,$SeaEntry,$verb)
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
  if ((Test-BridgeHealth -Url $HealthUrl) -and
      ($result.ProcessId -in @(Get-ListeningBridgePids $BindHost $Port)) -and
      (!$Studio -or $result.ProcessId -in @(Get-ListeningBridgePids $BindHost $StudioPort))) {
    Write-Output "Started $verb PID=$($result.ProcessId) at $HealthUrl"
    exit 0
  }
  Start-Sleep -Milliseconds 250
}

throw "Timed out waiting for $HealthUrl after starting PID=$($result.ProcessId)"
