#requires -Version 5.1
<#
  Keeps a Cloudflare quick tunnel alive for the local assistant.

  - Starts cloudflared, records the current public URL in tunnel-url.txt
  - Restarts cloudflared if the process exits
  - Restarts cloudflared if the public URL stops responding (the Error 1033 case)
  - Appends everything to tunnel.log

  Usage:
    powershell -ExecutionPolicy Bypass -File .\tunnel.ps1
#>
[CmdletBinding()]
param(
  [string]$LocalUrl = "http://localhost:3000",
  [int]$MetricsPort = 20241,
  [string]$Cloudflared = "$env:LOCALAPPDATA\MyAssistant\cloudflared.exe",
  [string]$LogFile = (Join-Path $PSScriptRoot "tunnel.log"),
  [string]$UrlFile = (Join-Path $PSScriptRoot "tunnel-url.txt"),
  [int]$HealthCheckSeconds = 30,
  [int]$MaxFailures = 3
)

$ErrorActionPreference = "Stop"

function Write-Log {
  param([string]$Message)
  $line = "[$((Get-Date).ToString('s'))] $Message"
  Add-Content -Path $LogFile -Value $line
  Write-Host $line
}

function Get-TunnelUrl {
  try {
    $r = Invoke-RestMethod -Uri "http://127.0.0.1:$MetricsPort/quicktunnel" -TimeoutSec 2
    if ($r.hostname) { return "https://$($r.hostname)" }
  } catch { }
  return $null
}

function Test-TunnelUrl {
  param([string]$Url)
  try {
    $r = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 15 -MaximumRedirection 5
    return ($r.StatusCode -lt 500)
  } catch {
    return $false
  }
}

function Test-PortBusy {
  param([int]$Port)
  return [bool](Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
}

if (-not (Test-Path $Cloudflared)) {
  throw "cloudflared not found: $Cloudflared"
}

if (Test-PortBusy $MetricsPort) {
  $owner = (Get-NetTCPConnection -LocalPort $MetricsPort -State Listen | Select-Object -First 1).OwningProcess
  throw "Metrics port $MetricsPort is already in use by PID $owner. Stop that cloudflared instance first."
}

$backoff = 2

while ($true) {
  $cfArgs = @(
    "tunnel",
    "--url", $LocalUrl,
    "--no-autoupdate",
    "--metrics", "127.0.0.1:$MetricsPort"
  )

  $stderrFile = Join-Path $env:TEMP "cloudflared-stderr.log"
  Remove-Item $stderrFile -ErrorAction SilentlyContinue

  Write-Log "starting cloudflared: $($cfArgs -join ' ')"
  $proc = Start-Process -FilePath $Cloudflared -ArgumentList $cfArgs `
    -NoNewWindow -PassThru -RedirectStandardError $stderrFile

  # Wait for the quick tunnel hostname to appear.
  $url = $null
  while (-not $proc.HasExited -and -not $url) {
    Start-Sleep -Milliseconds 500
    $url = Get-TunnelUrl
  }

  if ($url) {
    Set-Content -Path $UrlFile -Value $url -Encoding ascii
    Write-Log "public URL: $url"
    $backoff = 2
  } else {
    Write-Log "cloudflared exited before publishing a URL"
  }

  # Watchdog: quick tunnels can lose their edge connection while the process
  # stays alive. That is exactly what produces Cloudflare Error 1033.
  $failures = 0
  $killReason = $null
  while (-not $proc.HasExited) {
    Start-Sleep -Seconds $HealthCheckSeconds
    if ($proc.HasExited) { break }
    if (-not $url) { continue }

    if (Test-TunnelUrl $url) {
      $failures = 0
      continue
    }

    $failures++
    Write-Log "health check failed ($failures/$MaxFailures): $url"
    if ($failures -ge $MaxFailures) {
      $killReason = "public URL unreachable $failures times"
      break
    }
  }

  if ($killReason) {
    Write-Log "restarting cloudflared: $killReason"
    try { $proc.Kill() } catch { }
    try { $proc.WaitForExit(5000) | Out-Null } catch { }
  } else {
    Write-Log "cloudflared exited (code $($proc.ExitCode))"
  }

  if (Test-Path $stderrFile) {
    Get-Content $stderrFile | Add-Content -Path $LogFile
    Remove-Item $stderrFile -ErrorAction SilentlyContinue
  }

  Write-Log "restarting in ${backoff}s"
  Start-Sleep -Seconds $backoff
  $backoff = [Math]::Min($backoff * 2, 60)
}
