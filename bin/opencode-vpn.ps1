<#
.SYNOPSIS
    Dedicated OpenCode VPN Launcher for PowerShell (Multi-Slot & Smart Auto-Leasing)
.DESCRIPTION
    Injects the active local proxy specifically for OpenCode without system-wide routing changes.
    Supports --slot N, --port P, and default --auto smart leasing against the local Router API.
    Enforces isolated standalone execution to prevent silently reusing unproxied background services.
    Preserves real interactive console handles (TTY), raw keyboard input, ANSI sequences, and Ctrl+C.
#>

$routerUrl = if ($env:OPENCODE_ROUTER_URL) { $env:OPENCODE_ROUTER_URL } elseif ($env:PORT) { "http://127.0.0.1:$($env:PORT)" } else { "http://127.0.0.1:3000" }
$explicitSlot = if ($env:OPENCODE_SLOT) { $env:OPENCODE_SLOT } else { $null }
$explicitPort = $null
$forceAuto = $false
$passthroughArgs = @()

for ($i = 0; $i -lt $args.Count; $i++) {
    $a = [string]$args[$i]
    if ($a -eq '--slot' -and ($i + 1) -lt $args.Count) {
        $explicitSlot = [string]$args[$i + 1]
        $i++
    } elseif ($a -like '--slot=*') {
        $explicitSlot = $a.Substring(7)
    } elseif ($a -eq '--port' -and ($i + 1) -lt $args.Count) {
        $explicitPort = [string]$args[$i + 1]
        $i++
    } elseif ($a -like '--port=*') {
        $explicitPort = $a.Substring(7)
    } elseif ($a -eq '--auto-slot') {
        $forceAuto = $true
        $explicitSlot = $null
    } elseif ($a -eq '--') {
        if (($i + 1) -lt $args.Count) {
            $passthroughArgs += $args[($i + 1)..($args.Count - 1)]
        }
        break
    } else {
        $passthroughArgs += $args[$i]
    }
}

$httpPort = $env:OPENCODE_HTTP_PROXY_PORT
$socksPort = $env:OPENCODE_SOCKS_PROXY_PORT
$assignedSlot = $null
$leaseId = $null
$egressIp = $null

if ($explicitPort) {
    $httpPort = $explicitPort
    $socksPort = [string]([int]$explicitPort - 1)
    $assignedSlot = "custom"
} elseif (-not $httpPort) {
    try {
        $bodyObj = @{ pid = $PID; cwd = (Get-Location).Path }
        if (-not $forceAuto -and $explicitSlot) {
            $bodyObj.slotId = [int]$explicitSlot
        }
        $bodyJson = $bodyObj | ConvertTo-Json -Compress
        $resp = Invoke-RestMethod -Method Post -Uri "$routerUrl/api/slots/lease" -ContentType "application/json" -Body $bodyJson -TimeoutSec 2 -ErrorAction Stop
        if ($resp -and $resp.success -and $resp.httpPort) {
            $leaseId = [string]$resp.leaseId
            $assignedSlot = [string]$resp.slotId
            $socksPort = [string]$resp.socksPort
            $httpPort = [string]$resp.httpPort
            $egressIp = if ($resp.egressIp) { [string]$resp.egressIp } else { $null }
        }
    } catch {
        # Graceful offline fallback
    }

    if (-not $httpPort -or -not $socksPort) {
        $slotNum = 1
        if ($explicitSlot -and ($explicitSlot -match '^[0-9]+$')) {
            $slotNum = [Math]::Max(1, [int]$explicitSlot)
        }
        $socksPort = [string](10808 + ($slotNum - 1) * 2)
        $httpPort = [string](10809 + ($slotNum - 1) * 2)
        $assignedSlot = [string]$slotNum
        $leaseId = $null
    }
}

if (-not $socksPort) { $socksPort = [string]([int]$httpPort - 1) }
if (-not $assignedSlot) { $assignedSlot = "env" }

# Snapshot original proxy environment variables using canonical case-insensitive keys.
# On Windows, environment variable names are case-insensitive; duplicate case variants in hashtables cause parser errors.
$oldEnv = @{
    HTTP_PROXY  = [Environment]::GetEnvironmentVariable("HTTP_PROXY", "Process")
    HTTPS_PROXY = [Environment]::GetEnvironmentVariable("HTTPS_PROXY", "Process")
    ALL_PROXY   = [Environment]::GetEnvironmentVariable("ALL_PROXY", "Process")
    NO_PROXY    = [Environment]::GetEnvironmentVariable("NO_PROXY", "Process")
}

$httpProxyUrl = "http://127.0.0.1:$httpPort"
$socksProxyUrl = "socks5://127.0.0.1:$socksPort"
$noProxyList = "localhost,127.0.0.1,::1,192.168.0.0/16,10.0.0.0/8,172.16.0.0/12,192.168.18.1"

$env:HTTP_PROXY  = $httpProxyUrl
$env:HTTPS_PROXY = $httpProxyUrl
$env:ALL_PROXY   = $socksProxyUrl
$env:NO_PROXY    = $noProxyList

$env:http_proxy  = $httpProxyUrl
$env:https_proxy = $httpProxyUrl
$env:all_proxy   = $socksProxyUrl
$env:no_proxy    = $noProxyList

if ($egressIp) {
    [Console]::Error.WriteLine("[OpenCode Router] Slot #$assignedSlot -> HTTP :$httpPort | SOCKS :$socksPort | Egress: $egressIp")
} else {
    [Console]::Error.WriteLine("[OpenCode Router] Slot #$assignedSlot -> HTTP :$httpPort | SOCKS :$socksPort")
}

# Check for external server targeting
foreach ($arg in $passthroughArgs) {
    if ($arg -match "^(--attach|--server|attach)" -or $arg -eq "attach") {
        Write-Warning "[OpenCode Router] Explicit --attach/--server targets an external OpenCode server. Network routing is determined by that server's process, NOT by this launcher's active proxy!"
        break
    }
}

try {
    $targetBin = $env:OPENCODE_BIN
    if (-not $targetBin -or -not (Test-Path $targetBin)) {
        if (Test-Path "$env:LOCALAPPDATA\Programs\opencode\opencode.exe") {
            $targetBin = "$env:LOCALAPPDATA\Programs\opencode\opencode.exe"
        } elseif (Test-Path "$env:APPDATA\npm\node_modules\opencode-ai\bin\opencode.exe") {
            $targetBin = "$env:APPDATA\npm\node_modules\opencode-ai\bin\opencode.exe"
        } elseif (Test-Path "$env:APPDATA\npm\opencode.exe") {
            $targetBin = "$env:APPDATA\npm\opencode.exe"
        } else {
            $cmd = Get-Command opencode -ErrorAction SilentlyContinue
            if ($cmd) {
                $targetBin = $cmd.Source
            } elseif (Test-Path "$env:APPDATA\npm\opencode.cmd") {
                $targetBin = "$env:APPDATA\npm\opencode.cmd"
            } else {
                $targetBin = "opencode"
            }
        }
    }

    # Standalone injection logic
    $injectStandalone = $false
    $firstArg = if ($passthroughArgs.Count -gt 0) { $passthroughArgs[0] } else { $null }
    $excludedSubcommands = @('serve', 'web', 'attach', 'completion', 'models', 'providers', 'auth', 'stats', 'export', 'import', 'github', 'pr', 'session', 'plugin', 'db', 'debug', 'upgrade', 'uninstall', 'acp', 'mcp')

    if (-not $firstArg) {
        $injectStandalone = $true
    } elseif ($firstArg -eq 'run') {
        $injectStandalone = $true
    } elseif (-not $firstArg.StartsWith('-') -and ($excludedSubcommands -notcontains $firstArg)) {
        $injectStandalone = $true
    }

    if ($passthroughArgs -contains '--standalone') {
        $injectStandalone = $false
    }

    $finalArgs = @()
    if ($injectStandalone) {
        $helpText = & "$targetBin" --help 2>&1 | Out-String
        if ($helpText -match "--standalone") {
            if ($firstArg -eq 'run') {
                $remaining = if ($passthroughArgs.Count -gt 1) { $passthroughArgs[1..($passthroughArgs.Count - 1)] } else { @() }
                $finalArgs = @('run', '--standalone') + $remaining
            } else {
                $finalArgs = @('--standalone') + $passthroughArgs
            }
        } else {
            $finalArgs = $passthroughArgs
        }
    } else {
        $finalArgs = $passthroughArgs
    }

    if ($finalArgs.Count -gt 0) {
        & "$targetBin" @finalArgs
    } else {
        & "$targetBin"
    }
    $global:LASTEXITCODE = $LASTEXITCODE
    exit $LASTEXITCODE
} finally {
    if ($leaseId) {
        try {
            Invoke-RestMethod -Method Delete -Uri "$routerUrl/api/slots/lease/$leaseId" -TimeoutSec 1 -ErrorAction SilentlyContinue | Out-Null
        } catch {}
    }
    foreach ($k in $oldEnv.Keys) {
        $origVal = $oldEnv[$k]
        if ($null -ne $origVal) {
            [Environment]::SetEnvironmentVariable($k, $origVal, "Process")
            [Environment]::SetEnvironmentVariable($k.ToLowerInvariant(), $origVal, "Process")
        } else {
            [Environment]::SetEnvironmentVariable($k, $null, "Process")
            [Environment]::SetEnvironmentVariable($k.ToLowerInvariant(), $null, "Process")
        }
    }
}
