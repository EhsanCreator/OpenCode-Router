import { spawn, execSync } from 'child_process';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { db, getSetting } from '../db/database';
import { ErrorClassifier, ClassificationResult } from './error-classifier';
import { Platform } from '../platform/platform';

export const APPROVED_FREE_MODELS = [
  'opencode/deepseek-v4.1-flash-free',
  'opencode/beam-free',
  'opencode/crouton-alpha-free',
  'opencode/flint-40b-free',
  'opencode/glm-5.3-flash-free',
  'opencode/iceman-free',
  'opencode/inkling-2-small-free',
  'opencode/mimo-v2.6-flash-free',
  'opencode/nemotron-3.5-lightning-free',
  'opencode/nemotron-3.5-super-vl-free'
] as const;

export type ApprovedFreeModel = typeof APPROVED_FREE_MODELS[number];

export interface OpenCodeInfo {
  installed: boolean;
  version?: string;
  binaryPath: string;
  configPath?: string;
  defaultModel?: string;
}

export class OpenCodeService {
  private static instance: OpenCodeService | null = null;
  private binaryPath: string;
  private launcherPath: string;
  private cachedInfo: OpenCodeInfo | null = null;
  private lastInfoCheck: number = 0;

  private constructor() {
    const projectRoot = Platform.getProjectRoot();
    this.launcherPath = path.join(
      projectRoot,
      'bin',
      Platform.isWindows() ? 'opencode-vpn.cmd' : 'opencode-vpn'
    );
    this.binaryPath = Platform.resolveOpenCodeBinary();

    this.ensureLauncherScript();
  }

  public static getInstance(): OpenCodeService {
    if (!this.instance) {
      this.instance = new OpenCodeService();
    }
    return this.instance;
  }

  public getInfo(): OpenCodeInfo {
    const now = Date.now();
    // Cache info for 30 seconds to avoid blocking execSync on every progress event
    if (this.cachedInfo && (now - this.lastInfoCheck < 30000)) {
      return this.cachedInfo;
    }

    // Refresh binary resolution
    this.binaryPath = Platform.resolveOpenCodeBinary();
    const installed = fs.existsSync(this.binaryPath) || Boolean(Platform.lookupPathCommand('opencode'));
    let version: string | undefined;
    let configPath: string | undefined;
    let defaultModel: string | undefined;

    if (installed) {
      try {
        version = execSync(`"${this.binaryPath}" --version`, {
          encoding: 'utf-8',
          timeout: 3000,
          windowsHide: true
        }).trim();
      } catch {
        // ignore
      }

      const userConfigCandidates = Platform.getUserConfigPaths();
      for (const p of userConfigCandidates) {
        if (fs.existsSync(p)) {
          configPath = p;
          try {
            const cfg = JSON.parse(fs.readFileSync(p, 'utf-8'));
            if (cfg.model) {
              defaultModel = cfg.model;
              break;
            }
          } catch {
            // ignore
          }
        }
      }
    }

    this.cachedInfo = {
      installed,
      version,
      binaryPath: this.binaryPath,
      configPath,
      defaultModel
    };
    this.lastInfoCheck = now;

    return this.cachedInfo;
  }

  public getLauncherPath(): string {
    return this.launcherPath;
  }

  public ensureLauncherScript(): void {
    const projectRoot = Platform.getProjectRoot();
    const binDir = path.join(projectRoot, 'bin');
    if (!fs.existsSync(binDir)) {
      fs.mkdirSync(binDir, { recursive: true });
    }

    // 1. Linux/macOS Bash Launcher
    const bashScriptPath = path.join(binDir, 'opencode-vpn');
    const bashScript = `#!/usr/bin/env bash
# Dedicated OpenCode VPN Launcher (Multi-Slot & Smart Auto-Leasing)
# Injects the active local proxy specifically for OpenCode without system-wide routing changes.
# Enforces isolated standalone execution to prevent silently reusing unproxied background services.

ROUTER_URL="\${OPENCODE_ROUTER_URL:-http://127.0.0.1:\${PORT:-3000}}"
EXPLICIT_SLOT="\${OPENCODE_SLOT:-}"
EXPLICIT_PORT=""
FORCE_AUTO=false
PASSTHROUGH_ARGS=()

# Parse OpenCode-Router flags before forwarding remaining args to opencode
# Note: --auto is intentionally NOT consumed here so it passes through to OpenCode v2 (auto-approve permissions).
while [ \$# -gt 0 ]; do
  case "\$1" in
    --slot)
      EXPLICIT_SLOT="\$2"
      shift 2
      ;;
    --slot=*)
      EXPLICIT_SLOT="\${1#--slot=}"
      shift
      ;;
    --port)
      EXPLICIT_PORT="\$2"
      shift 2
      ;;
    --port=*)
      EXPLICIT_PORT="\${1#--port=}"
      shift
      ;;
    --auto-slot)
      FORCE_AUTO=true
      EXPLICIT_SLOT=""
      shift
      ;;
    --)
      shift
      PASSTHROUGH_ARGS+=("\$@")
      break
      ;;
    *)
      PASSTHROUGH_ARGS+=("\$1")
      shift
      ;;
  esac
done

set -- "\${PASSTHROUGH_ARGS[@]}"

HTTP_PORT="\${OPENCODE_HTTP_PROXY_PORT:-}"
SOCKS_PORT="\${OPENCODE_SOCKS_PROXY_PORT:-}"
ASSIGNED_SLOT=""
LEASE_ID=""
EGRESS_IP=""

if [ -n "\$EXPLICIT_PORT" ]; then
  HTTP_PORT="\$EXPLICIT_PORT"
  SOCKS_PORT="\$((EXPLICIT_PORT - 1))"
  ASSIGNED_SLOT="custom"
elif [ -z "\$HTTP_PORT" ]; then
  # Acquire a slot lease from the OpenCode Router backend (defaults to --auto)
  if command -v curl >/dev/null 2>&1; then
    SAFE_CWD="\$(pwd | sed 's/\\\\/\\\\\\\\/g; s/"/\\\\"/g')"
    if [ "\$FORCE_AUTO" = false ] && [ -n "\$EXPLICIT_SLOT" ]; then
      LEASE_PAYLOAD="{\\"slotId\\":\${EXPLICIT_SLOT},\\"pid\\":\$\$,\\"cwd\\":\\"\${SAFE_CWD}\\"}"
    else
      LEASE_PAYLOAD="{\\"pid\\":\$\$,\\"cwd\\":\\"\${SAFE_CWD}\\"}"
    fi

    LEASE_RESP="\$(curl -s --max-time 2 -X POST "\${ROUTER_URL}/api/slots/lease" -H "Content-Type: application/json" -d "\${LEASE_PAYLOAD}" 2>/dev/null || true)"
    if [ -n "\$LEASE_RESP" ]; then
      if command -v node >/dev/null 2>&1; then
        PARSED="\$(node -e 'try{const d=JSON.parse(process.argv[1]);if(d&&d.success&&d.httpPort){console.log([d.leaseId||"",d.slotId||"",d.socksPort||"",d.httpPort||"",d.egressIp||""].join("|"));}}catch{}' "\$LEASE_RESP" 2>/dev/null || true)"
        if [ -n "\$PARSED" ]; then
          IFS='|' read -r LEASE_ID ASSIGNED_SLOT SOCKS_PORT HTTP_PORT EGRESS_IP <<< "\$PARSED"
        fi
      else
        LEASE_ID="\$(echo "\$LEASE_RESP" | sed -n 's/.*"leaseId"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p')"
        ASSIGNED_SLOT="\$(echo "\$LEASE_RESP" | sed -n 's/.*"slotId"[[:space:]]*:[[:space:]]*\\([0-9]*\\).*/\\1/p')"
        SOCKS_PORT="\$(echo "\$LEASE_RESP" | sed -n 's/.*"socksPort"[[:space:]]*:[[:space:]]*\\([0-9]*\\).*/\\1/p')"
        HTTP_PORT="\$(echo "\$LEASE_RESP" | sed -n 's/.*"httpPort"[[:space:]]*:[[:space:]]*\\([0-9]*\\).*/\\1/p')"
        EGRESS_IP="\$(echo "\$LEASE_RESP" | sed -n 's/.*"egressIp"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p')"
      fi
    fi
  fi

  # Deterministic fallback when backend API is offline
  if [ -z "\$HTTP_PORT" ] || [ -z "\$SOCKS_PORT" ]; then
    FALLBACK_SLOT="\${EXPLICIT_SLOT:-1}"
    if ! [[ "\$FALLBACK_SLOT" =~ ^[0-9]+$ ]] || [ "\$FALLBACK_SLOT" -lt 1 ]; then
      FALLBACK_SLOT=1
    fi
    SOCKS_PORT="\$((10808 + (FALLBACK_SLOT - 1) * 2))"
    HTTP_PORT="\$((10809 + (FALLBACK_SLOT - 1) * 2))"
    ASSIGNED_SLOT="\$FALLBACK_SLOT"
    LEASE_ID=""
  fi
fi

if [ -z "\$SOCKS_PORT" ]; then
  SOCKS_PORT="\$((HTTP_PORT - 1))"
fi
if [ -z "\$ASSIGNED_SLOT" ]; then
  ASSIGNED_SLOT="env"
fi

export http_proxy="http://127.0.0.1:\${HTTP_PORT}"
export https_proxy="http://127.0.0.1:\${HTTP_PORT}"
export HTTP_PROXY="http://127.0.0.1:\${HTTP_PORT}"
export HTTPS_PROXY="http://127.0.0.1:\${HTTP_PORT}"
export all_proxy="socks5://127.0.0.1:\${SOCKS_PORT}"
export ALL_PROXY="socks5://127.0.0.1:\${SOCKS_PORT}"
export no_proxy="localhost,127.0.0.1,::1,192.168.0.0/16,10.0.0.0/8,172.16.0.0/12,192.168.18.1"
export NO_PROXY="localhost,127.0.0.1,::1,192.168.0.0/16,10.0.0.0/8,172.16.0.0/12,192.168.18.1"
export OPENCODE_ROUTER_SLOT="\${ASSIGNED_SLOT}"
export OPENCODE_ROUTER_LEASE_ID="\${LEASE_ID}"

if [ -n "\$EGRESS_IP" ]; then
  echo "[OpenCode Router] Slot #\${ASSIGNED_SLOT} -> HTTP :\${HTTP_PORT} | SOCKS :\${SOCKS_PORT} | Egress: \${EGRESS_IP}" >&2
else
  echo "[OpenCode Router] Slot #\${ASSIGNED_SLOT} -> HTTP :\${HTTP_PORT} | SOCKS :\${SOCKS_PORT}" >&2
fi

OPENCODE_BIN="${this.binaryPath}"
if [ ! -x "\$OPENCODE_BIN" ]; then
  OPENCODE_BIN=\$(which opencode 2>/dev/null || echo "opencode")
fi

# Detect explicit attach/server parameters to warn about external server routing
for arg in "\$@"; do
  if [[ "\$arg" == "--attach" || "\$arg" == "--server" || "\$arg" == "attach" || "\$arg" == --attach=* || "\$arg" == --server=* ]]; then
    echo "[OpenCode Router WARNING] Detected explicit --attach/--server parameter. Outgoing requests from an external OpenCode server are controlled by that server's process and may NOT route through this active proxy tunnel!" >&2
    break
  fi
done

# Decide whether to inject --standalone for private proxy-isolated execution
INJECT_STANDALONE=false
FIRST_ARG="\$1"

if [ -z "\$FIRST_ARG" ]; then
  INJECT_STANDALONE=true
elif [ "\$FIRST_ARG" = "run" ]; then
  INJECT_STANDALONE=true
elif [[ ! "\$FIRST_ARG" =~ ^- ]] && [[ ! " serve web attach completion models providers auth stats export import github pr session plugin db debug upgrade uninstall acp mcp " =~ " \$FIRST_ARG " ]]; then
  INJECT_STANDALONE=true
fi

for arg in "\$@"; do
  if [ "\$arg" = "--standalone" ]; then
    INJECT_STANDALONE=false
    break
  fi
done

FINAL_ARGS=("\$@")
if [ "\$INJECT_STANDALONE" = true ] && "\$OPENCODE_BIN" --help 2>&1 | grep -q -- '--standalone'; then
  if [ "\$FIRST_ARG" = "run" ]; then
    shift
    FINAL_ARGS=("run" "--standalone" "\$@")
  else
    FINAL_ARGS=("--standalone" "\$@")
  fi
fi

if [ -n "\$LEASE_ID" ]; then
  GW_CONFIG_FILE=""
  if [ -z "\${OPENCODE_CONFIG:-}" ] && [ "\${OPENCODE_GATEWAY_ENABLED:-1}" != "0" ]; then
    GW_CONFIG_FILE="/tmp/opencode-router-gw-\$\$.json"
    GW_BASE_URL="\${ROUTER_URL}/gateway/slot/\${ASSIGNED_SLOT}/inference/openai/v1"
    (umask 077 && printf '{"\$schema":"https://opencode.ai/config.json","providers":{"opencode":{"settings":{"baseURL":"%s"}}}}\n' "\$GW_BASE_URL" > "\$GW_CONFIG_FILE") 2>/dev/null || GW_CONFIG_FILE=""
    if [ -n "\$GW_CONFIG_FILE" ]; then
      export OPENCODE_CONFIG="\$GW_CONFIG_FILE"
      echo "[OpenCode Router] Transparent Failover Gateway active: \${GW_BASE_URL}" >&2
    fi
  fi

  cleanup_session() {
    if [ -n "\$GW_CONFIG_FILE" ] && [ -f "\$GW_CONFIG_FILE" ]; then
      rm -f "\$GW_CONFIG_FILE" >/dev/null 2>&1 || true
    fi
    curl -s --max-time 1 -X DELETE "\${ROUTER_URL}/api/slots/lease/\${LEASE_ID}" >/dev/null 2>&1 || true
  }
  trap cleanup_session EXIT INT TERM

  # Safety net for non-interactive 'opencode run': auto-rotate & --continue on recoverable stream/quota exit
  if [ "\$FIRST_ARG" = "run" ] && [ "\${OPENCODE_AUTO_RESUME:-1}" != "0" ]; then
    RUN_LOG="/tmp/opencode-router-run-\$\$.log"
    MAX_RESUMES=2
    RESUME_COUNT=0
    HAS_STANDALONE=false
    for fa in "\${FINAL_ARGS[@]}"; do
      if [ "\$fa" = "--standalone" ]; then HAS_STANDALONE=true; break; fi
    done

    "\$OPENCODE_BIN" "\${FINAL_ARGS[@]}" 2> >(tee "\$RUN_LOG" >&2)
    EXIT_CODE=\$?

    while [ \$EXIT_CODE -ne 0 ] && [ \$RESUME_COUNT -lt \$MAX_RESUMES ]; do
      if grep -Eqi "free usage limit|rate limit|http 429|econnreset|etimedout|stream error|socket hang up" "\$RUN_LOG" 2>/dev/null; then
        RESUME_COUNT=\$((RESUME_COUNT + 1))
        echo "[OpenCode Router] Recoverable interruption detected. Rotating Slot #\${ASSIGNED_SLOT} and resuming session (attempt \${RESUME_COUNT}/\${MAX_RESUMES})..." >&2
        curl -s --max-time 30 -X POST "\${ROUTER_URL}/api/slots/\${ASSIGNED_SLOT}/rotate" >/dev/null 2>&1 || true
        if [ "\$HAS_STANDALONE" = true ]; then
          "\$OPENCODE_BIN" run --standalone --continue "Continue from where you stopped and finish the task." 2> >(tee "\$RUN_LOG" >&2)
        else
          "\$OPENCODE_BIN" run --continue "Continue from where you stopped and finish the task." 2> >(tee "\$RUN_LOG" >&2)
        fi
        EXIT_CODE=\$?
      else
        break
      fi
    done

    rm -f "\$RUN_LOG" >/dev/null 2>&1 || true
    exit \$EXIT_CODE
  else
    "\$OPENCODE_BIN" "\${FINAL_ARGS[@]}"
    EXIT_CODE=\$?
    exit \$EXIT_CODE
  fi
else
  exec "\$OPENCODE_BIN" "\${FINAL_ARGS[@]}"
fi
`;
    try {
      fs.writeFileSync(bashScriptPath, bashScript, { encoding: 'utf-8', mode: 0o755 });
    } catch {}

    // Link to ~/.local/bin/opencode-vpn on Linux if directory exists
    if (!Platform.isWindows()) {
      const userLocalBin = path.join(process.env.HOME || os.homedir(), '.local', 'bin');
      if (fs.existsSync(userLocalBin)) {
        const userLink = path.join(userLocalBin, 'opencode-vpn');
        try {
          if (!fs.existsSync(userLink)) {
            fs.symlinkSync(bashScriptPath, userLink);
          }
        } catch {
          // ignore
        }
      }
    }

    // 2. Windows CMD Launcher (bin/opencode-vpn.cmd)
    const cmdScriptPath = path.join(binDir, 'opencode-vpn.cmd');
    const cmdScript = `@echo off
rem ============================================================================
rem OpenCode Router - Dedicated Windows OpenCode VPN Launcher (CMD)
rem Injects the active local proxy specifically for OpenCode without system-wide routing changes.
rem Enforces isolated standalone execution to prevent silently reusing unproxied background services.
rem ============================================================================

setlocal DisableDelayedExpansion

rem If native Windows launcher is compiled, prefer it to completely eliminate CMD syntax expansion
if exist "%~dp0opencode-vpn.exe" (
    "%~dp0opencode-vpn.exe" %*
    exit /b %ERRORLEVEL%
)

echo [OpenCode Router NOTICE] Native launcher (opencode-vpn.exe) not found. 1>&2
echo For guaranteed argument fidelity without CMD metacharacter expansion, build via: 1>&2
echo   powershell -File "%~dp0..\\scripts\\windows\\build-launcher.ps1" 1>&2
echo Or invoke PowerShell launcher directly: 1>&2
echo   powershell -File "%~dp0opencode-vpn.ps1" 1>&2
echo. 1>&2

if defined OPENCODE_STRICT_ARG_SAFETY (
    echo [OpenCode Router ERROR] Refusing unsafe batch argument forwarding because OPENCODE_STRICT_ARG_SAFETY=1 is set. 1>&2
    exit /b 1
)

if not defined OPENCODE_HTTP_PROXY_PORT set "OPENCODE_HTTP_PROXY_PORT=10809"
if not defined OPENCODE_SOCKS_PROXY_PORT set "OPENCODE_SOCKS_PROXY_PORT=10808"

set "http_proxy=http://127.0.0.1:%OPENCODE_HTTP_PROXY_PORT%"
set "https_proxy=http://127.0.0.1:%OPENCODE_HTTP_PROXY_PORT%"
set "HTTP_PROXY=http://127.0.0.1:%OPENCODE_HTTP_PROXY_PORT%"
set "HTTPS_PROXY=http://127.0.0.1:%OPENCODE_HTTP_PROXY_PORT%"
set "all_proxy=socks5://127.0.0.1:%OPENCODE_SOCKS_PROXY_PORT%"
set "ALL_PROXY=socks5://127.0.0.1:%OPENCODE_SOCKS_PROXY_PORT%"
set "no_proxy=localhost,127.0.0.1,::1,192.168.0.0/16,10.0.0.0/8,172.16.0.0/12,192.168.18.1"
set "NO_PROXY=localhost,127.0.0.1,::1,192.168.0.0/16,10.0.0.0/8,172.16.0.0/12,192.168.18.1"

rem Check for external server targeting using string search rather than parenthesis loops to avoid syntax breaks
echo "%* " | findstr /i /c:"--attach" /c:"--server" /c:" attach " >nul 2>&1
if not errorlevel 1 (
    echo [OpenCode Router WARNING] Detected explicit --attach/--server parameter. Outgoing requests from an external OpenCode server are controlled by that server's process, NOT by this launcher's active proxy! 1>&2
)

if defined OPENCODE_BIN if exist "%OPENCODE_BIN%" (
    set "TARGET_BIN=%OPENCODE_BIN%"
    goto :run
)

if exist "%LOCALAPPDATA%\\Programs\\opencode\\opencode.exe" (
    set "TARGET_BIN=%LOCALAPPDATA%\\Programs\\opencode\\opencode.exe"
    goto :run
)

if exist "%APPDATA%\\npm\\node_modules\\opencode-ai\\bin\\opencode.exe" (
    set "TARGET_BIN=%APPDATA%\\npm\\node_modules\\opencode-ai\\bin\\opencode.exe"
    goto :run
)

if exist "%APPDATA%\\npm\\opencode.exe" (
    set "TARGET_BIN=%APPDATA%\\npm\\opencode.exe"
    goto :run
)

for %%X in (opencode.exe opencode.cmd opencode) do (
    if not "%%~$PATH:X"=="" (
        set "TARGET_BIN=%%~$PATH:X"
        goto :run
    )
)

if exist "%APPDATA%\\npm\\opencode.cmd" (
    set "TARGET_BIN=%APPDATA%\\npm\\opencode.cmd"
    goto :run
)

set "TARGET_BIN=opencode"

:run
rem Check excluded subcommands that should never receive --standalone
for %%S in (serve web attach completion models providers auth stats export import github pr session plugin db debug upgrade uninstall acp mcp) do (
    if /i "%~1"=="%%S" goto :exec_direct
)

:exec_standalone
rem Check whether installed OpenCode binary supports --standalone (OpenCode v2+)
"%TARGET_BIN%" --help 2>&1 | findstr /c:"--standalone" >nul 2>&1
if errorlevel 1 (
    "%TARGET_BIN%" %*
) else (
    "%TARGET_BIN%" --standalone %*
)
set "EXIT_CODE=%ERRORLEVEL%"
endlocal & exit /b %EXIT_CODE%

:exec_direct
"%TARGET_BIN%" %*
set "EXIT_CODE=%ERRORLEVEL%"
endlocal & exit /b %EXIT_CODE%
`;
    try {
      fs.writeFileSync(cmdScriptPath, cmdScript, { encoding: 'utf-8' });
    } catch {}

    // 3. Windows PowerShell Launcher (bin/opencode-vpn.ps1)
    const psScriptPath = path.join(binDir, 'opencode-vpn.ps1');
    const psScript = `<#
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
        if (Test-Path "$env:LOCALAPPDATA\\Programs\\opencode\\opencode.exe") {
            $targetBin = "$env:LOCALAPPDATA\\Programs\\opencode\\opencode.exe"
        } elseif (Test-Path "$env:APPDATA\\npm\\node_modules\\opencode-ai\\bin\\opencode.exe") {
            $targetBin = "$env:APPDATA\\npm\\node_modules\\opencode-ai\\bin\\opencode.exe"
        } elseif (Test-Path "$env:APPDATA\\npm\\opencode.exe") {
            $targetBin = "$env:APPDATA\\npm\\opencode.exe"
        } else {
            $cmd = Get-Command opencode -ErrorAction SilentlyContinue
            if ($cmd) {
                $targetBin = $cmd.Source
            } elseif (Test-Path "$env:APPDATA\\npm\\opencode.cmd") {
                $targetBin = "$env:APPDATA\\npm\\opencode.cmd"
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
`;
    try {
      fs.writeFileSync(psScriptPath, psScript, { encoding: 'utf-8' });
    } catch {}
  }

  private supportsStandaloneCache: boolean | null = null;

  /**
   * Detect whether the installed OpenCode binary supports the --standalone flag (OpenCode v2+).
   * OpenCode v1.x runs in-process or per-command and rejects --standalone as an unknown option.
   */
  public supportsStandalone(): boolean {
    if (this.supportsStandaloneCache !== null) {
      return this.supportsStandaloneCache;
    }
    try {
      const output = execSync(`"${this.binaryPath}" --help`, {
        timeout: 3000,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore']
      });
      this.supportsStandaloneCache = output.includes('--standalone');
    } catch {
      this.supportsStandaloneCache = false;
    }
    return this.supportsStandaloneCache;
  }

  /**
   * Get the strictly approved OpenCode free verification model.
   * Never falls back to configured default models or paid providers.
   */
  public getApprovedVerificationModel(): string {
    const configured = getSetting('opencode_verification_model', 'opencode/deepseek-v4.1-flash-free');
    if (APPROVED_FREE_MODELS.includes(configured as any)) {
      return configured;
    }
    return 'opencode/deepseek-v4.1-flash-free';
  }

  /**
   * Run a controlled, non-interactive OpenCode test through the specific candidate proxy.
   * Strictly enforces using an approved OpenCode free-tier model.
   * Never calls paid providers (e.g. litellm/*) or unauthorized models.
   */
  public async testOpenCodeConnection(
    httpPort: number = 10809,
    socksPort: number = 10808,
    timeoutSeconds: number = 18,
    modelOverride?: string
  ): Promise<ClassificationResult> {
    const targetModel = modelOverride || this.getApprovedVerificationModel();

    // Strict model allowlist guard
    if (!APPROVED_FREE_MODELS.includes(targetModel as any)) {
      return {
        category: 'AUTH_ERROR',
        isRecoverableBySwitchingVpn: false,
        userMessage: `Verification blocked: Model '${targetModel || 'unspecified'}' is not in the approved OpenCode free models allowlist. Paid/third-party providers are strictly disabled for automated candidate screening.`
      };
    }

    const prompt = 'Reply with exactly: CONNECTION_OK';
    const args = ['run'];
    if (this.supportsStandalone()) {
      args.push('--standalone');
    }
    args.push(
      '-m', targetModel,
      '--title', 'opencode-proxy-probe',
      prompt,
      '--pure',
      '--format', 'json',
      '--print-logs'
    );

    // Write an ephemeral probe config to prevent stalling on offline remote MCP servers (e.g. windows-opencode)
    const probeConfigPath = path.join(os.tmpdir(), 'opencode-proxy-probe-config.json');
    try {
      fs.writeFileSync(probeConfigPath, JSON.stringify({
        mcp: {},
        model: targetModel,
        small_model: targetModel
      }), { mode: 0o600 });
    } catch {}

    // Proxy settings injected exclusively into this process
    const proxyEnv: NodeJS.ProcessEnv = {
      ...process.env,
      http_proxy: `http://127.0.0.1:${httpPort}`,
      https_proxy: `http://127.0.0.1:${httpPort}`,
      HTTP_PROXY: `http://127.0.0.1:${httpPort}`,
      HTTPS_PROXY: `http://127.0.0.1:${httpPort}`,
      all_proxy: `socks5://127.0.0.1:${socksPort}`,
      ALL_PROXY: `socks5://127.0.0.1:${socksPort}`,
      no_proxy: 'localhost,127.0.0.1,::1,192.168.0.0/16,10.0.0.0/8,172.16.0.0/12,192.168.18.1',
      NO_PROXY: 'localhost,127.0.0.1,::1,192.168.0.0/16,10.0.0.0/8,172.16.0.0/12,192.168.18.1',
      OPENCODE_CONFIG: probeConfigPath,
      OPENCODE_DISABLE_PROJECT_CONFIG: 'true'
    };

    return new Promise<ClassificationResult>((resolve) => {
      let stdout = '';
      let stderr = '';
      let isDone = false;

      const child = Platform.safeSpawn(this.binaryPath, args, {
        env: proxyEnv,
        cwd: process.cwd(),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });

      const timer = setTimeout(async () => {
        if (!isDone) {
          isDone = true;
          if (child.pid) {
            await Platform.terminateProcess(child.pid);
          }
          resolve({
            category: 'NETWORK_ERROR',
            isRecoverableBySwitchingVpn: true,
            userMessage: `OpenCode test timed out after ${timeoutSeconds}s through proxy.`,
            rawDetails: stderr || stdout
          });
        }
      }, timeoutSeconds * 1000);

      child.stdout.on('data', (d) => {
        stdout += d.toString();
      });

      child.stderr.on('data', (d) => {
        stderr += d.toString();
      });

      child.on('error', (err) => {
        if (!isDone) {
          isDone = true;
          clearTimeout(timer);
          resolve({
            category: 'CONFIG_ERROR',
            isRecoverableBySwitchingVpn: false,
            userMessage: `Failed to execute OpenCode binary: ${err.message}`,
            rawDetails: err.stack
          });
        }
      });

      child.on('exit', (code) => {
        if (!isDone) {
          isDone = true;
          clearTimeout(timer);

          let rawHeaders: Record<string, string> | undefined;
          // If quota reached or rate-limited, query endpoint directly through proxy to capture exact HTTP headers
          const combined = `${stdout}\n${stderr}`.toLowerCase();
          if (combined.includes('free usage limit') || combined.includes('rate limit') || combined.includes('429')) {
            try {
              const probeCmd = `curl -s -i --max-time 3 --proxy http://127.0.0.1:${httpPort} https://opencode.ai/inference/openai/v1/chat/completions -H "Authorization: Bearer public" -H "User-Agent: opencode/1.19.5" -H "Content-Type: application/json" -d '{"model":"${targetModel}","messages":[{"role":"user","content":"ping"}],"stream":false}'`;
              const probeOut = execSync(probeCmd, { encoding: 'utf-8', timeout: 3500 });
              rawHeaders = {};
              for (const line of probeOut.split('\n')) {
                const parts = line.split(':');
                if (parts.length >= 2) {
                  rawHeaders[parts[0].trim().toLowerCase()] = parts.slice(1).join(':').trim();
                }
              }
            } catch {
              // fallback to stderr parsing
            }
          }

          const classification = ErrorClassifier.classify(code, stdout, stderr, targetModel, rawHeaders);
          classification.rawDetails = stderr.slice(0, 1000) || stdout.slice(0, 1000);
          resolve(classification);
        }
      });
    });
  }
}
