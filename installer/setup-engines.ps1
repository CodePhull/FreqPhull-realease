param(
    [switch] $Repair,          # targeted repair: skip provisioning, reinstall -Packages
    [string] $Packages = "",   # comma-separated pip package list for -Repair
    [string] $PythonExe = "",  # -Repair only: the EXACT interpreter the app verifies with (Round 80)
    [switch] $PipUser          # -Repair only: the broken copies load from the per-user folder (Round 82)
)
# Freq.Phull engines setup.
# Installs Python, audio packages, and Whisper/Demucs models.
# Emits one JSON line per status update on stdout; full log goes
# to %TEMP%\freqphull-setup.log.

$ErrorActionPreference = "Continue"
$logFile = "$env:TEMP\freqphull-setup.log"

# Fresh log per run.
if (Test-Path $logFile) { Remove-Item $logFile -Force -ErrorAction SilentlyContinue }

# ============================================================================
# Helpers
# ============================================================================

function Log($msg) {
    try {
        $ts = Get-Date -Format "HH:mm:ss"
        Add-Content -Path $logFile -Value "$ts  $msg" -Encoding utf8 -ErrorAction SilentlyContinue
    } catch {}
}

function Emit($obj) {
    try {
        $json = $obj | ConvertTo-Json -Compress
        [Console]::Out.WriteLine($json)
        [Console]::Out.Flush()
        Log "EMIT: $json"
    } catch {
        Log "Emit failed: $_"
    }
}

function EmitStatus($step, $progress, $msg, $detail = "") {
    Emit @{ type = "status"; step = $step; progress = $progress; message = $msg; detail = $detail }
}

function EmitError($message, $hint = "") {
    # Attach the log tail so the renderer + server can show what
    # actually failed (pip output, etc).
    $logTail = ""
    try {
        if (Test-Path $logFile) {
            $logTail = (Get-Content -Path $logFile -Tail 40 -Encoding utf8 -ErrorAction SilentlyContinue) -join "`n"
        }
    } catch {}
    Emit @{ type = "error"; message = $message; hint = $hint; log_tail = $logTail; log_path = $logFile }
    Log "FATAL: $message"
    exit 1
}

function EmitDone() {
    Emit @{ type = "done"; progress = 100 }
    Log "Setup complete."
}

Log "=== Freq.Phull Engines Setup ==="
Log "PSVersion: $($PSVersionTable.PSVersion)"
Log "OS: $([System.Environment]::OSVersion.VersionString)"

# Top-level guard: any unhandled error becomes a JSON event.
try {

# ============================================================================
# Step 0: Pre-flight environment checks
# ============================================================================
# Fail fast with actionable errors before any long-running step.
EmitStatus "preflight" 1 "Checking system requirements..."

# PyTorch 2.x wheels require Windows 10+. Older OS will
# fail at C extension load time with cryptic errors. Refuse upfront.
try {
    $osVer = [System.Environment]::OSVersion.Version
    if ($osVer.Major -lt 10) {
        EmitError "Windows 10 or newer is required (detected Windows $($osVer.Major).$($osVer.Minor))" "Upgrade Windows, or run Freq.Phull on a different machine."
    }
    Log "OS check passed: Windows $($osVer.Major).$($osVer.Minor) build $($osVer.Build)"
} catch {
    Log "OS version check threw (continuing): $_"
}

# 64-bit check: torch only ships 64-bit Windows wheels. 32-bit hosts (rare
# but they exist on old netbooks) cannot install torch and will burn 20
# minutes downloading wheels before failing.
try {
    if (-not [System.Environment]::Is64BitOperatingSystem) {
        EmitError "A 64-bit version of Windows is required" "PyTorch only ships 64-bit Windows packages."
    }
    Log "Architecture check passed: 64-bit OS"
} catch {
    Log "Arch check threw (continuing): $_"
}

# Disk space check: torch (~250MB), models (~970MB), pip cache (~200MB) +
# headroom = need ~1.5GB free on the user profile drive. Anything less and
# pip will crash partway through, often without a clear error.
try {
    $userDrive = (Get-Item $env:USERPROFILE).PSDrive.Name
    $drive = Get-PSDrive -Name $userDrive -ErrorAction Stop
    $freeGB = [math]::Round($drive.Free / 1GB, 1)
    Log "Disk space on ${userDrive}: $freeGB GB free"
    if ($drive.Free -lt 1.5GB) {
        EmitError "Not enough free disk space (need 1.5 GB, have $freeGB GB on ${userDrive}:)" "Free up space and re-run setup."
    }
} catch {
    Log "Disk check threw (continuing): $($_.Exception.Message)"
}

# AppData writable check: Some heavily-locked-down corporate machines have
# %APPDATA% on a read-only redirect. Setup writes the engines-ready marker
# there, so test now instead of crashing at the end.
try {
    $appDataDir = Join-Path $env:APPDATA "freqphull"
    if (-not (Test-Path $appDataDir)) {
        New-Item -ItemType Directory -Path $appDataDir -Force | Out-Null
    }
    $probeFile = Join-Path $appDataDir ".write-probe"
    "ok" | Set-Content -Path $probeFile -Encoding ASCII -ErrorAction Stop
    Remove-Item $probeFile -Force -ErrorAction SilentlyContinue
    Log "AppData write check passed"
} catch {
    EmitError "Cannot write to %APPDATA%\freqphull (read-only?)" "Check folder permissions or your IT policy. Path: $env:APPDATA\freqphull"
}

# Cache directory writable check: ~/.cache/freqphull-models stores ~1 GB of
# downloaded weights. If this is locked we'd fail mid-download.
try {
    $cacheRoot = Join-Path $env:USERPROFILE ".cache"
    if (-not (Test-Path $cacheRoot)) {
        New-Item -ItemType Directory -Path $cacheRoot -Force | Out-Null
    }
    $probeFile = Join-Path $cacheRoot ".freqphull-write-probe"
    "ok" | Set-Content -Path $probeFile -Encoding ASCII -ErrorAction Stop
    Remove-Item $probeFile -Force -ErrorAction SilentlyContinue
    Log "Cache dir write check passed"
} catch {
    EmitError "Cannot write to $env:USERPROFILE\.cache" "Check folder permissions; this is where AI models cache."
}

# Network reachability check: hit python.org + pytorch.org so we catch
# offline / firewall / corporate-proxy situations before we try to download
# 250 MB of wheels.
EmitStatus "preflight_network" 2 "Testing network..."
$netOk = $false
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $req = [System.Net.WebRequest]::Create("https://www.python.org/")
    $req.Timeout = 8000
    $req.Method = "HEAD"
    $resp = $req.GetResponse()
    $resp.Close()
    $netOk = $true
    Log "Network reachable: python.org responded"
} catch {
    Log "python.org HEAD failed: $($_.Exception.Message)"
}
if (-not $netOk) {
    # Try pytorch as fallback - some networks block python.org but allow CDN
    try {
        $req = [System.Net.WebRequest]::Create("https://download.pytorch.org/")
        $req.Timeout = 8000
        $req.Method = "HEAD"
        $resp = $req.GetResponse()
        $resp.Close()
        $netOk = $true
        Log "Network reachable via pytorch.org fallback"
    } catch {
        Log "pytorch.org HEAD also failed: $($_.Exception.Message)"
    }
}
if (-not $netOk) {
    EmitError "Cannot reach the internet (python.org and pytorch.org both unreachable)" "Check internet/VPN/firewall. Corporate proxies often need configuration to allow pip downloads."
}

# Disk space check. The combined install footprint is ~3 GB:
#   Python runtime + pip cache + torch wheels + whisper/demucs models.
# Bail now if the user profile drive has less than 3.5 GB free; pip
# failures partway through a torch install are nasty to recover from.
EmitStatus "preflight_disk" 2 "Checking disk space..."
try {
    $userDrive = (Get-Item $env:USERPROFILE).PSDrive.Name
    $drive = Get-PSDrive -Name $userDrive -ErrorAction Stop
    $freeGb = [math]::Round($drive.Free / 1GB, 2)
    Log "Free space on ${userDrive}: ${freeGb} GB"
    if ($freeGb -lt 3.5) {
        EmitError "Not enough disk space for engine setup (${freeGb} GB free, need at least 3.5 GB)." "Free up space on drive $userDrive and rerun setup. Common culprits: %USERPROFILE%\AppData\Local\Temp, browser caches, old Steam libraries."
    }
} catch {
    Log "Disk space check failed: $($_.Exception.Message)"
}

# Windows Defender real-time scanning on the user profile drive can make
# pip 5-10x slower. We log a hint so support can suggest an exclusion.
Log "HINT: If setup is slow or fails, add C:\Users\$env:USERNAME\AppData\Local\Programs\Python and ~\.cache to Windows Defender exclusions."

# ============================================================================
# Step 1: Find or install a compatible Python (3.9 - 3.12).
# ============================================================================
# Pre-built wheels are only available for these versions; 3.13/3.14
# wheels are still missing and torch installs but fails at runtime.
EmitStatus "checking_python" 3 "Checking for Python..."

# Returns 0 = compatible, 1 = too old, 2 = too new, -1 = unparseable

# Wraps Invoke-WebRequest with TLS 1.2, retries with exponential
# backoff, minimum-size sanity check, and multi-mirror fallback.
# Used by every download; returns $true on success.
function Invoke-RobustDownload {
    param(
        [string[]] $Urls,            # one or more mirrors, tried in order
        [string]   $OutFile,
        [int]      $MinSize = 1000000,
        [int]      $Retries = 4,
        [int]      $TimeoutSec = 300,
        [string]   $StepLabel = "download"
    )
    if (Test-Path $OutFile) {
        $sz = (Get-Item $OutFile).Length
        if ($sz -ge $MinSize) {
            Log "$StepLabel : output already exists with valid size ($sz bytes) - reusing"
            return $true
        } else {
            Log "$StepLabel : found partial file ($sz bytes), removing"
            try { Remove-Item $OutFile -Force -ErrorAction SilentlyContinue } catch {}
        }
    }
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $prevProgress = $ProgressPreference
    $ProgressPreference = 'SilentlyContinue'
    try {
        foreach ($url in $Urls) {
            for ($attempt = 1; $attempt -le $Retries; $attempt++) {
                Log "$StepLabel : attempt $attempt/$Retries from $url"
                try {
                    Invoke-WebRequest -Uri $url -OutFile $OutFile -UseBasicParsing -TimeoutSec $TimeoutSec
                } catch {
                    Log "$StepLabel : attempt $attempt failed: $($_.Exception.Message)"
                    if ($attempt -lt $Retries) {
                        $backoff = [Math]::Min(30, 2 * $attempt)
                        Log "$StepLabel : backing off $backoff s before retry"
                        Start-Sleep -Seconds $backoff
                    }
                    continue
                }
                if (-not (Test-Path $OutFile)) {
                    Log "$StepLabel : file missing after download"
                    continue
                }
                $sz = (Get-Item $OutFile).Length
                if ($sz -lt $MinSize) {
                    Log "$StepLabel : downloaded file too small ($sz bytes, expected >= $MinSize) - retrying"
                    try { Remove-Item $OutFile -Force -ErrorAction SilentlyContinue } catch {}
                    continue
                }
                Log "$StepLabel : success ($sz bytes from $url)"
                return $true
            }
            Log "$StepLabel : all $Retries attempts at $url failed - trying next mirror if any"
        }
    } finally {
        $ProgressPreference = $prevProgress
    }
    return $false
}

# ================================================================
# Try-Step: run an action that's allowed to fail without aborting
# the whole setup. Logs the failure, emits a non-fatal warning,
# and continues. Use for steps where partial setup is acceptable
# (model pre-caches, optional optimizations).
# ================================================================
function Try-Step {
    param(
        [string]   $Label,
        [scriptblock] $Action,
        [int]      $Retries = 2
    )
    for ($i = 1; $i -le $Retries; $i++) {
        try {
            & $Action
            return $true
        } catch {
            Log "$Label : attempt $i/$Retries failed: $($_.Exception.Message)"
            if ($i -lt $Retries) { Start-Sleep -Seconds (2 * $i) }
        }
    }
    Log "$Label : exhausted retries, continuing without it"
    EmitStatus "warning" 0 "$Label could not be completed - you can re-run setup later" ""
    return $false
}

function TestPythonVersion($versionStr) {
    if ($versionStr -match "Python (\d+)\.(\d+)") {
        $major = [int]$matches[1]
        $minor = [int]$matches[2]
        if ($major -ne 3) { return 1 }
        if ($minor -lt 9) { return 1 }
        if ($minor -gt 12) { return 2 }
        return 0
    }
    return -1
}

$pythonCmd = $null
$pythonVersionStr = $null
$incompatibleFound = @()  # list of (cmd, version) pairs we saw but rejected

# ============================================================================
# Round 80: repair the interpreter the app actually VERIFIES with.
# ============================================================================
# This script and server.js used to choose their Python independently, by
# different rules: the server prefers the embedded runtime only once it holds
# numpy, then the setup marker, then `py -3`; this script prefers the embedded
# runtime whenever it is 3.11 with pip, then `python` on PATH, then `py`. On a
# machine with an embedded runtime missing numpy, or with more than one system
# Python, the two disagree - the repair reinstalls packages into one
# interpreter, verification checks another, and "repair ran but verification
# still fails" follows on every launch. Seen in Sentry ELECTRON-4
# (engine_source: system, python_path_tail: py, 0.7.37).
#
# The server now passes the sys.executable its verification ran under, and
# -Repair installs into exactly that. Discovery below remains the fallback for
# a caller that does not pass it.
if ($Repair -and $PythonExe) {
    if (Test-Path $PythonExe) {
        $pythonCmd = $PythonExe
        $script:pythonExtraArgs = @()
        $pythonVersionStr = ("$(& $PythonExe --version 2>&1)").Trim()
        Log "Repair targeting the verified interpreter: $PythonExe ($pythonVersionStr)"
    } else {
        Log "Repair was given -PythonExe '$PythonExe' but it does not exist - falling back to discovery"
    }
}

# ============================================================================
# Step 1a: Private embedded Python runtime (the reliable path)
# ============================================================================
# Every real-world support case traces back to the machine's own Python:
# MS Store aliases, PATH damage, incompatible versions, admin-locked
# installs. The fix is to not depend on it: provision the official
# python.org embeddable package (~11MB, fully self-contained) into the
# app's own LOCALAPPDATA folder. No registry, no PATH, no admin, and no
# way for anything the user installs later to break it. System Python
# probing below remains as a fallback when this download is impossible.
$embedRoot = Join-Path $env:LOCALAPPDATA "freqphull\engines\python"
$embedExe  = Join-Path $embedRoot "python.exe"

function Test-EmbeddedRuntime {
    if (-not (Test-Path $embedExe)) { return $false }
    try {
        $v = & $embedExe --version 2>&1
        if ("$v" -notmatch "Python 3\.11") { return $false }
        $pipOk = & $embedExe -m pip --version 2>&1
        if ($LASTEXITCODE -ne 0) { return $false }
        return $true
    } catch { return $false }
}

if ($pythonCmd) {
    # Already pinned to the verified interpreter above (Round 80 repair).
    EmitStatus "python_found" 5 "Repairing the engine runtime in use" $pythonVersionStr
} elseif (Test-EmbeddedRuntime) {
    $pythonCmd = $embedExe
    $script:pythonExtraArgs = @()
    $pythonVersionStr = ("$(& $embedExe --version 2>&1)").Trim()
    Log "Embedded runtime present and healthy: $embedExe ($pythonVersionStr)"
    EmitStatus "python_found" 5 "Private Python runtime ready" $pythonVersionStr
} elseif ($Repair) {
    # Repair fixes the runtime already in use. Provisioning a new one
    # here would leave an empty Python holding only the packages being
    # repaired, which outranks the working interpreter and takes every
    # engine down with it.
    Log "Repair mode: no embedded runtime present, falling back to system Python"
} else {
    EmitStatus "provisioning_runtime" 4 "Setting up private Python runtime..." "~11MB - one time"
    $embedZip = Join-Path $env:TEMP "freqphull-py-embed.zip"
    $embedUrl = "https://www.python.org/ftp/python/3.11.9/python-3.11.9-embed-amd64.zip"
    $zipOk = Invoke-RobustDownload -Urls @($embedUrl) -OutFile $embedZip -MinSize 9000000 -Retries 4 -TimeoutSec 300 -StepLabel "py_embed"
    if ($zipOk) {
        try {
            if (Test-Path $embedRoot) { Remove-Item $embedRoot -Recurse -Force -ErrorAction SilentlyContinue }
            New-Item -ItemType Directory -Path $embedRoot -Force | Out-Null
            Expand-Archive -Path $embedZip -DestinationPath $embedRoot -Force
            # The embeddable package ships with site-packages DISABLED via
            # the ._pth file ("import site" commented out). pip cannot work
            # until that line is enabled.
            $pth = Get-ChildItem -Path $embedRoot -Filter "python311._pth" | Select-Object -First 1
            if ($pth) {
                $content = Get-Content $pth.FullName
                $content = $content -replace "^#\s*import site", "import site"
                Set-Content -Path $pth.FullName -Value $content -Encoding ascii
                Log "Enabled import site in $($pth.Name)"
            }
            # Bootstrap pip (embeddable has none).
            $getPip = Join-Path $env:TEMP "freqphull-get-pip.py"
            $gpOk = Invoke-RobustDownload -Urls @("https://bootstrap.pypa.io/get-pip.py") -OutFile $getPip -MinSize 500000 -Retries 4 -TimeoutSec 180 -StepLabel "get_pip"
            if ($gpOk) {
                & $embedExe $getPip --no-warn-script-location 2>&1 | ForEach-Object { Log "[get-pip] $_" }
            }
            if (Test-EmbeddedRuntime) {
                $pythonCmd = $embedExe
                $script:pythonExtraArgs = @()
                $pythonVersionStr = ("$(& $embedExe --version 2>&1)").Trim()
                Log "Embedded runtime provisioned: $embedExe ($pythonVersionStr)"
                EmitStatus "python_found" 5 "Private Python runtime installed" $pythonVersionStr
            } else {
                Log "Embedded runtime failed verification after provisioning - falling back to system Python"
            }
        } catch {
            Log "Embedded provisioning threw: $($_.Exception.Message) - falling back to system Python"
        }
    } else {
        Log "Embedded runtime download failed - falling back to system Python discovery"
    }
}

# Probe both bare commands AND `py -3.11` style version-specific launchers
$probes = @(
    @{ cmd = "python";   args = @() },
    @{ cmd = "python3";  args = @() },
    @{ cmd = "py";       args = @() },
    @{ cmd = "py";       args = @("-3.12") },
    @{ cmd = "py";       args = @("-3.11") },
    @{ cmd = "py";       args = @("-3.10") },
    @{ cmd = "py";       args = @("-3.9") }
)

foreach ($p in $probes) {
    if ($pythonCmd) { break }   # embedded runtime already resolved
    try {
        $checkArgs = $p.args + @("--version")
        $v = & $p.cmd $checkArgs 2>&1
        if ($v -is [System.Management.Automation.ErrorRecord]) { continue }
        $vStr = "$v".Trim()
        $compat = TestPythonVersion $vStr
        $cmdFull = if ($p.args.Count -gt 0) { "$($p.cmd) $($p.args -join ' ')" } else { $p.cmd }
        Log "Probed '$cmdFull' -> $vStr (compat=$compat)"

        if ($compat -eq 0) {
            $pythonCmd = $p.cmd
            if ($p.args.Count -gt 0) {
                # `py -3.11` launcher pattern - record the args too
                $script:pythonExtraArgs = $p.args
            }
            $pythonVersionStr = $vStr
            EmitStatus "python_found" 5 "Python detected" $vStr
            break
        } elseif ($compat -eq 1 -or $compat -eq 2) {
            $incompatibleFound += "$cmdFull -> $vStr"
        }
    } catch {
        Log "Probe failed for '$($p.cmd)': $_"
    }
}

# If no compatible Python found, install Python 3.11 ourselves
if (-not $pythonCmd) {
    if ($incompatibleFound.Count -gt 0) {
        Log "Found incompatible Python(s): $($incompatibleFound -join '; ')"
        EmitStatus "python_incompatible" 6 "Existing Python is too new/old. Installing Python 3.11..." "Adding 3.11 alongside; your other Python stays installed."
    } else {
        EmitStatus "downloading_python" 6 "Downloading Python 3.11..." "~30MB"
    }

    $pyInstaller = Join-Path $env:TEMP "python-installer.exe"
    $pyUrl = "https://www.python.org/ftp/python/3.11.9/python-3.11.9-amd64.exe"

    # Robust download: 4 retries with exponential backoff, ~25MB
    # minimum-size check (the installer is ~30MB; anything tiny is a
    # redirect page or proxy intercept).
    $pyOk = Invoke-RobustDownload `
        -Urls @($pyUrl) `
        -OutFile $pyInstaller `
        -MinSize 25000000 `
        -Retries 4 `
        -TimeoutSec 600 `
        -StepLabel "python_installer"
    if (-not $pyOk) {
        EmitError "Could not download Python installer after 4 retries" "Check your internet connection and firewall, then retry the setup. The error log is at $logFile."
    } else {
        Log "Python installer downloaded successfully"
    }

    EmitStatus "installing_python" 12 "Installing Python 3.11 (silent)..."
    try {
        # Args explained:
        #   /quiet                       - no UI
        #   InstallAllUsers=0            - per-user install (no admin needed)
        #   InstallLauncherAllUsers=0    - the launcher (py.exe) also goes per-user;
        #                                  this is critical because the default is 1,
        #                                  which conflicts with InstallAllUsers=0 and
        #                                  causes exit code 5 on non-admin runs.
        #                                  This was the bug reported by users on Win11
        #                                  with the bundled installer.
        #   PrependPath=0                - don't touch user's PATH; we launch via py -3.11
        #   Include_pip=1                - we need pip
        #   Include_tcltk=0, Include_test=0 - trim install size; we don't use these
        #   Include_launcher=1           - we want py.exe so we can pick the version
        #   SimpleInstall=1              - skip the optional features picker
        $proc = Start-Process -FilePath $pyInstaller -ArgumentList @(
            "/quiet",
            "InstallAllUsers=0",
            "InstallLauncherAllUsers=0",
            "PrependPath=0",
            "Include_pip=1",
            "Include_tcltk=0",
            "Include_test=0",
            "Include_launcher=1",
            "SimpleInstall=1"
        ) -Wait -PassThru -ErrorAction Stop

        # Python installer exit codes worth handling specifically:
        #   0     = success
        #   1602  = user cancelled
        #   1603  = generic fatal error during install
        #   3010  = success but reboot required
        # Anything else = our problem. We treat 3010 as success (very common).
        if ($proc.ExitCode -eq 0 -or $proc.ExitCode -eq 3010) {
            Log "Python 3.11 installed (exit $($proc.ExitCode))"
        } elseif ($proc.ExitCode -eq 1602) {
            EmitError "Python install was cancelled" "Re-run the setup."
        } else {
            # Provide a more useful hint based on common exit codes
            $hint = switch ($proc.ExitCode) {
                5    { "Permission denied. Try closing Freq.Phull and reopening it as Administrator, OR install Python 3.11 manually from python.org and skip this step." }
                1603 { "Python installer crashed. Check %TEMP%/Python*.log for details, or install Python 3.11 manually from python.org." }
                default { "Try running Freq.Phull as Administrator, or install Python 3.11 manually from python.org." }
            }
            EmitError "Python installer exit code: $($proc.ExitCode)" $hint
        }
    } catch {
        EmitError "Python install failed: $($_.Exception.Message)" "Try running as Administrator."
    }

    Remove-Item $pyInstaller -Force -ErrorAction SilentlyContinue

    # Refresh PATH for this session so we can find py.exe
    $env:PATH = [System.Environment]::GetEnvironmentVariable("PATH","User") + ";" + [System.Environment]::GetEnvironmentVariable("PATH","Machine")

    # The Windows Python launcher (`py -3.11`) is the most reliable way to
    # invoke a specific Python version side-by-side with others. Try that first.
    foreach ($p in @(
        @{ cmd = "py"; args = @("-3.11") },
        @{ cmd = "python"; args = @() },
        @{ cmd = "python3"; args = @() }
    )) {
        try {
            $checkArgs = $p.args + @("--version")
            $v = & $p.cmd $checkArgs 2>&1
            if ($v -is [System.Management.Automation.ErrorRecord]) { continue }
            $vStr = "$v".Trim()
            if ((TestPythonVersion $vStr) -eq 0) {
                $pythonCmd = $p.cmd
                if ($p.args.Count -gt 0) { $script:pythonExtraArgs = $p.args }
                $pythonVersionStr = $vStr
                Log "Post-install: using $($p.cmd) $($p.args -join ' ') -> $vStr"
                break
            }
        } catch {}
    }

    # HARD-PATH FALLBACK: if neither `py -3.11` nor `python` resolved, the
    # launcher install probably failed (seen on some Win11 builds where the
    # py.exe ALLUSERS bit is set wrong). Scan known per-user Python 3.11
    # install locations directly and use the exe full-path.
    if (-not $pythonCmd) {
        $hardPaths = @(
            (Join-Path $env:LOCALAPPDATA "Programs\Python\Python311\python.exe"),
            (Join-Path $env:LOCALAPPDATA "Programs\Python\Python312\python.exe"),
            (Join-Path $env:LOCALAPPDATA "Programs\Python\Python310\python.exe"),
            "C:\Program Files\Python311\python.exe",
            "C:\Program Files\Python312\python.exe",
            "C:\Python311\python.exe"
        )
        foreach ($hp in $hardPaths) {
            if (Test-Path $hp) {
                try {
                    $v = & $hp --version 2>&1
                    $vStr = "$v".Trim()
                    if ((TestPythonVersion $vStr) -eq 0) {
                        $pythonCmd = $hp
                        $script:pythonExtraArgs = @()
                        $pythonVersionStr = $vStr
                        Log "Hard-path fallback: using $hp -> $vStr"
                        break
                    }
                } catch {
                    Log "Hard-path probe failed for $hp : $_"
                }
            }
        }
    }

    if (-not $pythonCmd) {
        EmitError "Compatible Python not found after install (3.9-3.12 required)" "Restart the app and retry. If the problem persists, install Python 3.11 manually from python.org and make sure to check 'Add Python to PATH' during install."
    }
}

if (-not $script:pythonExtraArgs) { $script:pythonExtraArgs = @() }
Log "Using python: $pythonCmd $($script:pythonExtraArgs -join ' ') ($pythonVersionStr)"

# Helper to invoke the chosen Python with its launcher args
function Invoke-Py {
    param([Parameter(ValueFromRemainingArguments=$true)]$rest)
    $allArgs = $script:pythonExtraArgs + $rest
    & $pythonCmd $allArgs
}

# pip install with a --no-cache-dir retry on failure.
function Invoke-PipInstall {
    param(
        [string[]] $Packages,
        [string]   $Label = "pip",
        [string[]] $ExtraArgs = @()
    )
    $baseArgs = @("-m", "pip", "install") + $ExtraArgs + $Packages
    Log "[$Label] running: pip install $($ExtraArgs -join ' ') $($Packages -join ' ')"
    Invoke-Py @baseArgs 2>&1 | ForEach-Object { Log "[$Label] $_" }
    if ($LASTEXITCODE -eq 0) { return $true }
    Log "[$Label] first attempt failed (exit $LASTEXITCODE), retrying with --no-cache-dir"
    $retryArgs = @("-m", "pip", "install", "--no-cache-dir") + $ExtraArgs + $Packages
    Invoke-Py @retryArgs 2>&1 | ForEach-Object { Log "[$Label-retry] $_" }
    if ($LASTEXITCODE -eq 0) {
        Log "[$Label] retry with --no-cache-dir succeeded"
        return $true
    }
    Log "[$Label] retry also failed (exit $LASTEXITCODE)"
    return $false
}

# ============================================================================
# Repair mode: targeted package reinstall, then exit.
# ============================================================================
# Invoked by the server's self-healing loop when verification finds
# specific broken packages. Python is already resolved above (embedded
# runtime preferred); we force-reinstall exactly what was asked for,
# bypassing the wheel cache, and emit the same JSON events as full setup
# so the server's existing parser handles both modes.
if ($Repair) {
    # 0.7.49 (Sentry ELECTRON-11): split only at a comma that starts a new
    # package name. "numpy>=1.24,<2.1" is ONE requirement; a plain comma
    # split made "<2.1" a package of its own, pip refused it ("Invalid
    # requirement") and every numpy repair failed in seconds.
    $pkgList = @($Packages -split ",(?=\s*[A-Za-z0-9])" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    if ($pkgList.Count -eq 0) {
        EmitError "Repair mode called with no packages" "This is an app bug - report it."
    }
    EmitStatus "repairing" 20 "Repairing engine packages..." ($pkgList -join ", ")
    Log "REPAIR MODE: force-reinstalling: $($pkgList -join ', ')"
    # Round 82: all packages go to pip in ONE call (so a numpy ABI repair
    # resolves numpy, scipy and scikit-learn together). -PipUser: the copies
    # that actually load are in the per-user folder, which comes before the
    # interpreter's own on sys.path - reinstalling elsewhere changes nothing.
    $repairArgs = @("--force-reinstall", "--no-cache-dir")
    if ($PipUser) { $repairArgs += "--user"; Log "Repair targets the per-user site-packages (--user)" }
    $okRepair = Invoke-PipInstall -Packages $pkgList -Label "repair" -ExtraArgs $repairArgs
    if (-not $okRepair) {
        EmitError "Repair failed for: $($pkgList -join ', ')" "Run the full engine setup from Settings, or check the log for the pip error."
    }
    # Refresh the ready marker date if one exists. Repair does not
    # CREATE the marker - only a completed full setup may claim that.
    try {
        $mDir  = Join-Path $env:APPDATA "freqphull"
        $mFile = Join-Path $mDir "engines-ready.json"
        if (Test-Path $mFile) {
            $m = Get-Content $mFile -Raw | ConvertFrom-Json
            $m | Add-Member -NotePropertyName last_repair -NotePropertyValue (Get-Date -Format "yyyy-MM-dd HH:mm:ss") -Force
            $mTmp = "$mFile.tmp"
            $enc = New-Object System.Text.UTF8Encoding $false
            [System.IO.File]::WriteAllText($mTmp, ($m | ConvertTo-Json), $enc)
            Move-Item -Path $mTmp -Destination $mFile -Force
        }
    } catch { Log "Marker refresh failed: $($_.Exception.Message)" }
    EmitDone
    Log "Repair complete."
    exit 0
}

# ============================================================================
# Step 2: Upgrade pip
# ============================================================================
EmitStatus "upgrading_pip" 18 "Updating pip..."
try {
    Invoke-Py -m pip install --upgrade pip  2>&1 | ForEach-Object { Log "[pip] $_" }
} catch {
    Log "pip upgrade failed (non-fatal): $_"
}

# ============================================================================
# Step 2.5: Install core numerical stack (numpy + scipy)
# ============================================================================
# Pulled in transitively by torch, but install up front so an
# unreachable pypi or missing VC++ runtime fails fast instead of
# breaking partway through the torch download.
EmitStatus "installing_numerical" 20 "Installing numpy + scipy (audio analysis core)..."
try {
    # Routes through Invoke-PipInstall so cache-poisoning retries.
    $okNumerical = Invoke-PipInstall `
        -Packages @("numpy>=1.24,<2.1", "scipy>=1.10", "scikit-learn>=1.3", "soundfile>=0.12", "mutagen>=1.47") `
        -Label "numerical" `
        -ExtraArgs @("--retries", "3", "--timeout", "90")
    if (-not $okNumerical) {
        EmitError "Failed to install numpy/scipy (both attempts; cached + no-cache)" "Check your internet connection. If you are on a metered/corporate network, pip may be blocked. See log_tail for the exact pip error."
    }
    # Verify they actually import - some Windows machines need VC++
    # runtime for numpy native extensions (DLL load failure)
    $numCheck = Invoke-Py -c "import numpy, scipy, sklearn, soundfile, mutagen; print('OK')" 2>&1
    if ("$numCheck" -notmatch "^OK") {
        EmitError "numpy/scipy installed but cannot be imported: $numCheck" "Install Microsoft Visual C++ 2015-2022 Redistributable from microsoft.com and re-run setup."
    }
    Log "Numerical stack ready: $numCheck"
} catch {
    EmitError "Numerical install threw: $_" "See $logFile for details."
}

# ============================================================================
# Visual C++ Redistributable preflight check
# ============================================================================
# PyTorch's CPU wheels are compiled against MSVC and dynamically link against
# the Visual C++ 2015-2022 Redistributable. Without it, torch_cpu.dll and
# c10.dll exist on disk but can't load (WinError 127 - "specified procedure
# not found"). Detecting this before the 250MB pytorch download saves the
# user ~5 minutes of retries.
#
# The runtime is installed as MSVCP140.dll + VCRUNTIME140.dll + others into
# System32. We check the registry key the installer creates, which is the
# canonical way to detect the redist independent of file presence.
EmitStatus "checking_vcredist" 20 "Checking Visual C++ runtime..."
$vcRedistFound = $false
$vcRedistVersion = $null
try {
    # The 14.x line covers VC++ 2015, 2017, 2019, and 2022 (all binary-compatible).
    $vcKey = "HKLM:\SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64"
    if (Test-Path $vcKey) {
        $vcProp = Get-ItemProperty -Path $vcKey -ErrorAction Stop
        if ($vcProp.Installed -eq 1) {
            $vcRedistFound = $true
            $vcRedistVersion = "$($vcProp.Major).$($vcProp.Minor).$($vcProp.Bld)"
            Log "VC++ Redistributable detected: $vcRedistVersion"
        }
    }
    # Older registry location used by some VC++ 2017 versions.
    if (-not $vcRedistFound) {
        $vcKeyAlt = "HKLM:\SOFTWARE\Wow6432Node\Microsoft\VisualStudio\14.0\VC\Runtimes\x64"
        if (Test-Path $vcKeyAlt) {
            $vcProp = Get-ItemProperty -Path $vcKeyAlt -ErrorAction Stop
            if ($vcProp.Installed -eq 1) {
                $vcRedistFound = $true
                $vcRedistVersion = "$($vcProp.Major).$($vcProp.Minor).$($vcProp.Bld) (alt key)"
                Log "VC++ Redistributable detected via alt key: $vcRedistVersion"
            }
        }
    }
} catch {
    Log "VC++ Redist check threw: $($_.Exception.Message)"
}

if (-not $vcRedistFound) {
    # Auto-install. VC++ Redist is freely redistributable from Microsoft.
    # Need admin (writes to System32); aka.ms/vs/17 is the stable CDN url.
    # On failure we surface a manual-install message and continue.
    Log "Visual C++ 2015-2022 Redistributable not detected - attempting auto-install"
    EmitStatus "installing_vcredist" 20 "Installing Visual C++ runtime..." "~14MB download from Microsoft"

    $vcInstalledOk = $false
    $vcInstallStage = "init"
    try {
        # == Admin check ==================================================
        # If the user launched the engine setup from a non-elevated app
        # (which is the default), the redist install will fail. We can't
        # transparently elevate without a UAC prompt, so we detect non-admin
        # and fall back gracefully instead of attempting a doomed install.
        $vcInstallStage = "admin_check"
        $currentIdentity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
        $principal = New-Object System.Security.Principal.WindowsPrincipal($currentIdentity)
        $isAdmin = $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
        Log "Admin check: isAdmin=$isAdmin"

        # == Download =====================================================
        # Path under %TEMP% so it gets cleaned up by Windows / our own
        # sweeper eventually. ~14MB so the download is quick on most
        # connections (10-30 seconds).
        $vcInstallStage = "download"
        $vcUrl = "https://aka.ms/vs/17/release/vc_redist.x64.exe"
        $vcExe = Join-Path $env:TEMP "freqphull_vc_redist_x64.exe"
        Log "Downloading VC++ Redist from $vcUrl to $vcExe"
        # Force TLS 1.2 - some default PowerShell configs use SSL3/TLS1.0
        # which Microsoft's CDN now rejects.
        # Robust download with retries. Real redist is ~14MB; minimum-size
        # threshold catches redirect pages and proxy intercepts.
        $vcOk = Invoke-RobustDownload `
            -Urls @($vcUrl) `
            -OutFile $vcExe `
            -MinSize 5000000 `
            -Retries 4 `
            -TimeoutSec 300 `
            -StepLabel "vc_redist"
        if (-not $vcOk) {
            throw "VC++ Redist download failed after 4 retries"
        }
        $dlSize = (Get-Item $vcExe).Length
        Log "VC++ Redist download complete: $dlSize bytes"


        # == Install ======================================================
        # /install /quiet /norestart are the documented silent-mode flags.
        # The installer's exit codes:
        #   0    = success
        #   1638 = already installed (newer version present) - treat as OK
        #   3010 = success but reboot required (we accept; PyTorch doesn't
        #          need the reboot for DLLs to be picked up)
        #   1602 = user cancelled (UAC declined) -> fall through to manual
        #   1603 = generic fatal - fall through to manual
        $vcInstallStage = "install"
        Log "Running vc_redist.x64.exe /install /quiet /norestart"
        $proc = Start-Process -FilePath $vcExe -ArgumentList "/install","/quiet","/norestart" -Wait -PassThru -ErrorAction Stop
        $exitCode = $proc.ExitCode
        Log "vc_redist.x64.exe exited with code $exitCode"
        switch ($exitCode) {
            0    { $vcInstalledOk = $true; Log "VC++ Redist install succeeded" }
            1638 { $vcInstalledOk = $true; Log "VC++ Redist: newer version already installed (exit 1638)" }
            3010 { $vcInstalledOk = $true; Log "VC++ Redist install succeeded (reboot pending, but not required for PyTorch)" }
            1602 { Log "VC++ Redist install cancelled by user (exit 1602 - UAC declined?)" }
            1603 { Log "VC++ Redist install failed with generic fatal error (exit 1603)" }
            default { Log "VC++ Redist install exited with $exitCode (unknown - treating as failure)" }
        }

        # == Re-check the registry to be sure =============================
        # The exit code is a strong signal but not absolute proof. The
        # registry check is what actually matters for downstream PyTorch.
        if ($vcInstalledOk) {
            $vcInstallStage = "verify"
            try {
                $vcProp = Get-ItemProperty -Path "HKLM:\SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64" -ErrorAction Stop
                if ($vcProp.Installed -eq 1) {
                    $vcRedistFound = $true
                    $vcRedistVersion = "$($vcProp.Major).$($vcProp.Minor).$($vcProp.Bld)"
                    Log "Post-install verify: VC++ Redist now present at $vcRedistVersion"
                    EmitStatus "vcredist_installed" 21 "Visual C++ runtime installed" "$vcRedistVersion"
                } else {
                    Log "Post-install verify: registry says Installed=$($vcProp.Installed)"
                    $vcInstalledOk = $false
                }
            } catch {
                Log "Post-install verify: registry check threw: $($_.Exception.Message)"
                $vcInstalledOk = $false
            }
        }

        # Clean up the downloaded installer regardless of outcome.
        # The sweeper would catch it eventually but cleanup-on-success is
        # cleaner for the disk.
        try { Remove-Item $vcExe -Force -ErrorAction SilentlyContinue } catch {}
    } catch {
        Log "VC++ Redist auto-install failed at stage '$vcInstallStage': $($_.Exception.Message)"
    }

    if (-not $vcInstalledOk) {
        # Auto-install didn't work. Fall back to the warning + manual link
        # so the user still knows what to do. Don't fail setup outright -
        # PyTorch might still load if a partial install or a different
        # Visual Studio is providing the DLLs.
        if (-not $isAdmin) {
            Log "WARN: Auto-install likely failed because setup is not running with admin privileges"
            EmitStatus "vcredist_needs_admin" 21 "Couldn't auto-install VC++ runtime (admin required)" "If PyTorch fails: install https://aka.ms/vs/17/release/vc_redist.x64.exe manually and retry"
        } else {
            EmitStatus "vcredist_install_failed" 21 "Auto-install of VC++ runtime failed - proceeding anyway" "If PyTorch fails: install https://aka.ms/vs/17/release/vc_redist.x64.exe manually and retry"
        }
    }
} else {
    EmitStatus "vcredist_ok" 21 "Visual C++ runtime OK" "$vcRedistVersion"
}

# ============================================================================
# Step 3: Install PyTorch + torchaudio (CPU)
# ============================================================================
# We install torch and torchaudio TOGETHER from the same PyTorch index. They
# need matching versions and the engine package depends on torchaudio for I/O.
# Installing them separately invites version drift.
EmitStatus "installing_pytorch" 22 "Installing PyTorch + torchaudio..." "~250MB - this is the heaviest step"

# Two-stage validation: torch importable AND torchaudio importable AND a real
# tensor op succeeds. Catches partial installs where metadata is fine but
# native libs are broken.
$torchInstalled = $false
try {
    $check = Invoke-Py -c "import torch, torchaudio; t=torch.tensor([1.0]); print('OK', torch.__version__, torchaudio.__version__)" 2>&1
    if ("$check" -match "^OK ") {
        $torchInstalled = $true
        Log "PyTorch + torchaudio already installed: $check"
        EmitStatus "pytorch_cached" 35 "PyTorch + torchaudio already installed" "$check"
    } else {
        Log "PyTorch validation failed (will reinstall): $check"
    }
} catch {
    Log "PyTorch import threw: $_"
}

if (-not $torchInstalled) {
    # Retry the heavy download on transient failures (ConnectionResetError,
    # ReadTimeoutError, partial wheels). 3 attempts gives ~99% success rate
    # on flaky residential WiFi. The retry is cheap when it works the first
    # time (the loop exits immediately) and ~5 minutes amortized when it
    # doesn't.
    #
    # SPECIAL CASE: WinError 127 ("the specified procedure could not be
    # found") is NOT a network problem - it's a DLL dependency mismatch.
    # The torchaudio .pyd loaded but couldn't find a function in c10.dll
    # or torch_cpu.dll. Two known causes:
    #   1. Missing/old Visual C++ 2015-2022 Redistributable
    #   2. Stale broken install from a previous attempt that pip won't
    #      replace because it thinks the package is already there
    # Plain retry won't fix either, so when we see WinError 127 we
    # force-uninstall + purge the pip cache before the next attempt.
    $maxAttempts = 3
    $attempt = 0
    $succeeded = $false
    $sawWinError127 = $false
    while ($attempt -lt $maxAttempts -and -not $succeeded) {
        $attempt++
        try {
            if ($attempt -gt 1) {
                EmitStatus "installing_pytorch_retry" 22 "PyTorch install retry $attempt of $maxAttempts..." "Previous attempt failed; retrying"
                Start-Sleep -Seconds 5
                # If a previous attempt died with WinError 127, the existing
                # files on disk are broken and pip will skip reinstalling
                # them. Force-clean before retrying so the next install
                # writes fresh files.
                if ($sawWinError127) {
                    Log "Detected WinError 127 - uninstalling stale torch/torchaudio + purging cache before retry"
                    Invoke-Py -m pip uninstall -y torch torchaudio torchvision 2>&1 | ForEach-Object { Log "[uninstall] $_" }
                    Invoke-Py -m pip cache purge 2>&1 | ForEach-Object { Log "[cache] $_" }
                }
            }
            # Install both at once - guarantees compatible versions.
            # --retries 5 also handles within-pip transient errors.
            # --force-reinstall on attempt 2+ ensures we overwrite any
            # corrupt files left behind.
            $forceFlag = if ($attempt -gt 1) { "--force-reinstall" } else { "" }
            Invoke-Py -m pip install torch torchaudio $forceFlag --index-url https://download.pytorch.org/whl/cpu --retries 5 --timeout 120  2>&1 | ForEach-Object { Log "[torch] $_" }
            if ($LASTEXITCODE -eq 0) {
                # Re-verify post-install - the pip install can return 0 but
                # leave a broken install if a wheel was corrupted in transit
                # or if a DLL dependency is missing system-wide.
                $reverify = Invoke-Py -c "import torch, torchaudio; t=torch.tensor([1.0]); print('OK', torch.__version__, torchaudio.__version__)" 2>&1
                if ("$reverify" -match "^OK ") {
                    $succeeded = $true
                    EmitStatus "pytorch_installed" 35 "PyTorch + torchaudio installed" "$reverify"
                    break
                }
                Log "Pytorch install attempt ${attempt}: verify failed: $reverify"
                # WinError 127 detection: the message comes through as
                # "[WinError 127]" in the captured output regardless of
                # the user's system locale (the number is always English
                # even when the description is localized e.g. French
                # "La proc?dure sp?cifi?e est introuvable").
                if ("$reverify" -match "WinError 127" -or "$reverify" -match "specified procedure could not be found" -or "$reverify" -match "proc.dure sp.cifi.e est introuvable") {
                    $sawWinError127 = $true
                    Log "WinError 127 detected - will force-uninstall before next retry"
                }
            } else {
                Log "Pytorch install attempt ${attempt}: pip exit $LASTEXITCODE"
            }
        } catch {
            Log "Pytorch install attempt ${attempt} threw: $($_.Exception.Message)"
        }
    }
    if (-not $succeeded) {
        # Pick the right error message based on what we actually saw.
        # WinError 127 = DLL issue -> point at VC++ Redistributable.
        # Otherwise -> generic network/AV message.
        if ($sawWinError127) {
            EmitError "PyTorch can't load its native libraries (WinError 127)" "This usually means the Visual C++ 2015-2022 Redistributable (x64) is missing or outdated. Download and install it from: https://aka.ms/vs/17/release/vc_redist.x64.exe - then re-run Freq.Phull's setup. If it still fails after installing VC++ Redist, check %TEMP%\freqphull-setup.log and consider adding C:\Users\$($env:USERNAME)\AppData\Local\Programs\Python and ~\.cache to your antivirus exclusions."
        } else {
            EmitError "PyTorch install failed after $maxAttempts attempts" "Check %TEMP%\freqphull-setup.log for details. Common causes: flaky network, full disk, antivirus blocking python.exe, or missing Visual C++ Redistributable (https://aka.ms/vs/17/release/vc_redist.x64.exe)."
        }
    }
}

# ============================================================================
# Step 4: Install separation engine
# ============================================================================
EmitStatus "installing_separator" 40 "Installing separation engine..." "~30MB"

# Two-stage validation: import works AND the Separator class is loadable
$sepInstalled = $false
try {
    $check = Invoke-Py -c "from audio_separator.separator import Separator; print('OK')" 2>&1
    if ("$check" -match "^OK") {
        $sepInstalled = $true
        Log "Separation engine validated"
        EmitStatus "separator_cached" 50 "Separation engine already installed"
    } else {
        Log "Engine validation failed, will reinstall: $check"
    }
} catch {
    Log "Engine import threw: $_"
}

if (-not $sepInstalled) {
    try {
        Invoke-Py -m pip install "audio-separator[cpu]"  2>&1 | ForEach-Object { Log "[audio-sep] $_" }
        if ($LASTEXITCODE -ne 0) {
            EmitError "Separation engine install failed (pip exit $LASTEXITCODE)" "See log for details."
        }
        # Re-verify post-install
        $reverify = Invoke-Py -c "from audio_separator.separator import Separator; print('OK')" 2>&1
        if ("$reverify" -match "^OK") {
            EmitStatus "separator_installed" 50 "Separation engine installed"
        } else {
            EmitError "Engine installed but failed to load: $reverify" ""
        }
    } catch {
        EmitError "Engine install threw: $($_.Exception.Message)" ""
    }
}

# ============================================================================
# Step 5: Install openai-whisper
# ============================================================================
EmitStatus "installing_whisper" 54 "Installing transcription engine..."

# Validate that whisper is importable AND the load_model function exists
$whisperInstalled = $false
try {
    $check = Invoke-Py -c "import whisper; assert hasattr(whisper, 'load_model'); print('OK')" 2>&1
    if ("$check" -match "^OK") {
        $whisperInstalled = $true
        Log "Transcription engine validated"
        EmitStatus "whisper_cached" 60 "Transcription engine already installed"
    } else {
        Log "Whisper validation failed (will reinstall): $check"
    }
} catch {
    Log "Whisper import threw: $_"
}

if (-not $whisperInstalled) {
    try {
        Invoke-Py -m pip install openai-whisper  2>&1 | ForEach-Object { Log "[whisper] $_" }
        if ($LASTEXITCODE -ne 0) {
            EmitError "Whisper install failed (pip exit $LASTEXITCODE)" "See log for details."
        }
        EmitStatus "whisper_installed" 60 "Whisper installed"
    } catch {
        EmitError "Whisper install threw: $($_.Exception.Message)" ""
    }
}

# ============================================================================
# Step 6: Pre-download model weights
# ============================================================================
EmitStatus "downloading_models" 65 "Pre-downloading AI models..." "~970MB total, runs once"

# Single-quoted here-string -- PowerShell does NO variable expansion, so the Python
# code below is passed through verbatim. This avoids any $var collisions.
$preloadScript = @'
import sys, os, time, json

def emit(step, progress, message=""):
    sys.stdout.write("::progress::" + step + "::" + str(progress) + "::" + message + "\n")
    sys.stdout.flush()

def warn(msg):
    sys.stdout.write("::warn::" + msg + "\n")
    sys.stdout.flush()

sep_cache = os.path.join(os.path.expanduser("~"), ".cache", "freqphull-models")
os.makedirs(sep_cache, exist_ok=True)

# ---- Stage 1 model: vocal isolation (~640MB) ----
try:
    from audio_separator.separator import Separator
    emit("dl_vocal", 65, "Downloading Stage 1 model (~640MB)...")
    sep = Separator(model_file_dir=sep_cache, log_level=30)
    try:
        sep.download_model_files("model_bs_roformer_ep_317_sdr_12.9755.ckpt")
    except AttributeError:
        sep.load_model(model_filename="model_bs_roformer_ep_317_sdr_12.9755.ckpt")
    emit("dl_vocal_done", 78, "Stage 1 model ready")
except Exception as e:
    warn("Stage 1 model download failed: " + str(e))
    emit("dl_vocal_skip", 78, "Will retry on first separation")

# ---- Stage 2 model: instrumental decomposition (~330MB) ----
try:
    from audio_separator.separator import Separator
    emit("dl_demucs", 80, "Downloading Stage 2 model (~330MB)...")
    sep = Separator(model_file_dir=sep_cache, log_level=30)
    try:
        sep.download_model_files("htdemucs_ft.yaml")
    except AttributeError:
        sep.load_model(model_filename="htdemucs_ft.yaml")
    emit("dl_demucs_done", 92, "Stage 2 model ready")
except Exception as e:
    warn("Stage 2 model download failed: " + str(e))
    emit("dl_demucs_skip", 92, "Will retry on first separation")

# ---- Whisper base (~150MB) ----
try:
    emit("dl_whisper", 94, "Downloading transcription model (~150MB)...")
    import whisper, socket
    cache_dir = os.path.join(os.path.expanduser("~"), ".cache", "whisper")
    os.makedirs(cache_dir, exist_ok=True)
    model_file = os.path.join(cache_dir, "base.pt")
    if os.path.exists(model_file) and os.path.getsize(model_file) > 100 * 1024 * 1024:
        emit("dl_whisper_done", 99, "Whisper already cached")
    else:
        socket.setdefaulttimeout(60)
        whisper.load_model("base")
        emit("dl_whisper_done", 99, "Whisper ready")
except Exception as e:
    warn("Whisper model download failed: " + str(e))
    emit("dl_whisper_skip", 99, "Will retry on first transcription")

emit("all_models_done", 99, "All models ready")
'@

$tmpScript = Join-Path $env:TEMP "freqphull-preload-models.py"
# Write the Python file as plain ASCII to avoid any encoding surprises
Set-Content -Path $tmpScript -Value $preloadScript -Encoding ASCII

# Stream Python output line-by-line via the pipeline so we get progress in real time
# (Start-Process + RedirectStandardOutput is brittle when reading a file mid-write)
try {
    # Pipe stderr to stdout so warnings show up in the log
    Invoke-Py $tmpScript 2>&1 | ForEach-Object {
        $line = "$_"
        Log "[preload] $line"
        if ($line -match '^::progress::([^:]+)::(\d+)::(.*)$') {
            $step = $matches[1]
            $prog = [int]$matches[2]
            $msg = $matches[3]
            EmitStatus $step $prog $msg
        }
        elseif ($line -match '^::warn::(.+)$') {
            Log "WARN: $($matches[1])"
        }
    }
} catch {
    Log "Model preload pipeline error (non-fatal): $($_.Exception.Message)"
}

Remove-Item $tmpScript -Force -ErrorAction SilentlyContinue

# ============================================================================
# Step 7: Write marker file
# ============================================================================
EmitStatus "finalizing" 99 "Finalizing..."

# Resolve the FULL PATH to the Python executable that just ran the install.
# Storing only "python" in the marker is unreliable - Windows can have multiple
# Python installations and `python` at runtime might resolve to a different one
# that does not have the engine package installed.
$pythonFullPath = $null
try {
    $resolved = Invoke-Py -c "import sys; print(sys.executable)" 2>&1
    if ($resolved -and (Test-Path "$resolved".Trim())) {
        $pythonFullPath = "$resolved".Trim()
        Log "Resolved Python full path: $pythonFullPath"
    } else {
        Log "Could not resolve Python full path; got: $resolved"
    }
} catch {
    Log "Python path resolution failed: $_"
}

if (-not $pythonFullPath) {
    EmitError "Could not resolve full path to the verified Python install" "Restart the app and try setup again."
}

# Verify imports work AND torch can do real tensor work (catches partial installs
# where `import torch` succeeds but the C extensions are broken). If anything
# fails we DON'T write the marker - better to leave it un-set so the user is
# prompted to re-run setup than to have a marker pointing to a broken install.
$importsOk = $false
$importError = ""
$verifyScript = @'
import sys
try:
    import torch
    # Real tensor op - if torch's native libs are broken this throws
    t = torch.tensor([1.0, 2.0, 3.0])
    _ = (t * 2).sum().item()
    # torchaudio is required by the engine package, must be importable
    import torchaudio
    # Actually load the Separator class - not just the module - to catch
    # broken sub-imports (this is what fails at runtime if anything's wrong)
    from audio_separator.separator import Separator
    import whisper
    assert hasattr(whisper, "load_model")
    print("IMPORTS_OK", torch.__version__, torchaudio.__version__, sys.version_info[0:3])
except Exception as e:
    print("IMPORT_FAIL:", type(e).__name__, str(e))
    sys.exit(1)
'@
$verifyTmp = Join-Path $env:TEMP "freqphull-verify.py"
Set-Content -Path $verifyTmp -Value $verifyScript -Encoding ASCII

try {
    # Use the resolved FULL PATH (not the launcher) to verify the exact install
    # we'll record in the marker
    $verify = & $pythonFullPath $verifyTmp 2>&1
    if ("$verify" -match "IMPORTS_OK") {
        $importsOk = $true
        Log "Final import verification: PASS ($verify)"
    } else {
        $importError = "$verify"
        Log "Final import verification FAILED: $importError"
    }
} catch {
    $importError = $_.Exception.Message
    Log "Final import verification threw: $importError"
}

Remove-Item $verifyTmp -Force -ErrorAction SilentlyContinue

if (-not $importsOk) {
    EmitError "Setup completed but imports failed. Details: $($importError -replace '\s+',' ' | Out-String -NoNewline)" "Try setup again. If the problem persists, check %TEMP%\freqphull-setup.log."
}

$markerDir = Join-Path $env:APPDATA "freqphull"
if (-not (Test-Path $markerDir)) {
    New-Item -ItemType Directory -Path $markerDir -Force | Out-Null
}
$markerData = @{
    python = $pythonFullPath          # Full path so runtime uses the SAME install
    python_short = $pythonCmd         # Backward-compat: the short command name
    python_version = $pythonVersionStr
    imports_verified = $true
    version = "2.0"
    date = (Get-Date -Format "yyyy-MM-dd HH:mm:ss")
    engines = @("audio-separator", "openai-whisper", "torch")
}
$markerJson = $markerData | ConvertTo-Json
# Write WITHOUT BOM. Out-File -Encoding utf8 emits BOM on PowerShell 5.1, which
# breaks Node's JSON.parse. Use .NET's UTF8Encoding($false) instead.
$markerFile = Join-Path $markerDir "engines-ready.json"
# Atomic write via .tmp + rename. A kill mid-WriteAllText
# leaves a partial JSON, which fails on the server side.
$markerTmp = "$markerFile.tmp"
$utf8NoBom = New-Object System.Text.UTF8Encoding $false
[System.IO.File]::WriteAllText($markerTmp, $markerJson, $utf8NoBom)
Move-Item -Path $markerTmp -Destination $markerFile -Force

EmitDone

}
catch {
    # Catch-all for any unexpected error that escaped the per-step handlers
    Log "FATAL UNHANDLED: $($_.Exception.Message)"
    Log "Stack: $($_.ScriptStackTrace)"
    EmitError "Setup hit an unexpected error: $($_.Exception.Message)" "Check %TEMP%\freqphull-setup.log for details."
}
