# Closes running CoByte processes locking the target or previously registered
# install directories before NSIS install/uninstall file operations.
# Also stops external provider daemons (such as agy.exe) currently parenting a
# target-directory acp-mcp-bridge process so they do not respawn it mid-upgrade.
$ErrorActionPreference = 'SilentlyContinue'
Set-StrictMode -Version Latest

$targetDirs = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)

function Add-TargetDirectory([string]$RawPath) {
    if ([string]::IsNullOrWhiteSpace($RawPath)) {
        return
    }
    $normalized = $RawPath.Trim().Trim('"').TrimEnd('\')
    # Reject bare drive roots (e.g. "C:") so prefix matching cannot target an entire drive.
    if ($normalized.Length -ge 3) {
        [void]$targetDirs.Add($normalized + '\')
    }
}

function Test-PathInTargetDirs([string]$ExecutablePath) {
    if ([string]::IsNullOrWhiteSpace($ExecutablePath)) {
        return $false
    }
    foreach ($dir in $targetDirs) {
        if ($ExecutablePath.StartsWith($dir, [StringComparison]::OrdinalIgnoreCase)) {
            return $true
        }
    }
    return $false
}

function Get-OptionalStringProperty($Object, [string]$Name) {
    if ($null -eq $Object) {
        return ''
    }
    $prop = $Object.PSObject.Properties[$Name]
    if ($null -eq $prop -or $null -eq $prop.Value) {
        return ''
    }
    return [string]$prop.Value
}

Add-TargetDirectory $env:COBYTE_NSIS_INSTDIR

$appGuid = if ($null -ne $env:COBYTE_NSIS_APP_GUID) { $env:COBYTE_NSIS_APP_GUID } else { '' }
$appId = if ($null -ne $env:COBYTE_NSIS_APP_ID) { $env:COBYTE_NSIS_APP_ID } else { '' }
$uninstallKey = if ($null -ne $env:COBYTE_NSIS_UNINSTALL_KEY) { $env:COBYTE_NSIS_UNINSTALL_KEY } else { '' }
$uninstallExe = if ($null -ne $env:COBYTE_NSIS_UNINSTALL_EXE) { $env:COBYTE_NSIS_UNINSTALL_EXE } else { '' }
$appExe = if ($null -ne $env:COBYTE_NSIS_APP_EXE) { $env:COBYTE_NSIS_APP_EXE } else { '' }

if ($env:COBYTE_NSIS_SKIP_REGISTRY -ne '1') {
    $uninstallSubkeys = @(
        '\Software\Microsoft\Windows\CurrentVersion\Uninstall',
        '\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
    )
    foreach ($hive in @('HKCU:', 'HKLM:')) {
        if (-not [string]::IsNullOrWhiteSpace($appGuid)) {
            $guidProps = Get-ItemProperty -LiteralPath ($hive + '\Software\' + $appGuid) -ErrorAction SilentlyContinue
            Add-TargetDirectory (Get-OptionalStringProperty $guidProps 'InstallLocation')
        }
        foreach ($subkey in $uninstallSubkeys) {
            foreach ($entry in @(Get-ChildItem -LiteralPath ($hive + $subkey) -ErrorAction SilentlyContinue)) {
                $props = Get-ItemProperty -LiteralPath $entry.PSPath -ErrorAction SilentlyContinue
                if ($null -eq $props) {
                    continue
                }
                $uninstallString = Get-OptionalStringProperty $props 'UninstallString'
                $installLocation = Get-OptionalStringProperty $props 'InstallLocation'
                $displayIcon = Get-OptionalStringProperty $props 'DisplayIcon'

                $matched = (
                    ($uninstallKey -and $entry.PSChildName -ieq $uninstallKey) -or
                    ($appGuid -and $entry.PSChildName -ieq $appGuid) -or
                    ($appId -and $entry.PSChildName -ieq $appId) -or
                    ($uninstallExe -and $uninstallString.IndexOf($uninstallExe, [StringComparison]::OrdinalIgnoreCase) -ge 0)
                )
                if (-not $matched) {
                    continue
                }

                Add-TargetDirectory $installLocation
                if ($uninstallString) {
                    $trimmedUninstall = $uninstallString.Trim()
                    $exePath = if ($trimmedUninstall.StartsWith('"')) {
                        ($trimmedUninstall.Substring(1) -split '"', 2)[0]
                    } else {
                        ($trimmedUninstall -split '\s+/', 2)[0]
                    }
                    if ($exePath -match '\.exe$') {
                        Add-TargetDirectory (Split-Path -Parent $exePath)
                    }
                }
                if ($displayIcon) {
                    $iconPath = ($displayIcon.Trim().Trim('"') -split ',', 2)[0]
                    if ($iconPath -match '\.exe$') {
                        Add-TargetDirectory (Split-Path -Parent $iconPath)
                    }
                }
            }
        }
    }
}

if ($targetDirs.Count -eq 0) {
    exit 0
}

function Get-TargetDirectoryExeNames($Dirs) {
    $names = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    foreach ($dir in $Dirs) {
        if (-not [IO.Directory]::Exists($dir)) {
            continue
        }
        try {
            foreach ($file in [IO.Directory]::EnumerateFiles($dir, '*.exe', [IO.SearchOption]::AllDirectories)) {
                $baseName = [IO.Path]::GetFileNameWithoutExtension($file)
                if (-not [string]::IsNullOrWhiteSpace($baseName)) {
                    [void]$names.Add($baseName)
                }
            }
        } catch {
            # Fall back to scanning all running processes if directory enumeration is restricted.
            return $null
        }
    }
    return ,$names
}

$candidateNames = Get-TargetDirectoryExeNames $targetDirs

function Test-AnyTargetProcessRunning($ExcludeIds) {
    if ($null -ne $candidateNames -and $candidateNames.Count -eq 0) {
        return $false
    }
    foreach ($proc in @(Get-Process -ErrorAction SilentlyContinue)) {
        $procId = [int]$proc.Id
        if ($procId -eq $PID) {
            continue
        }
        if ($null -ne $ExcludeIds -and $ExcludeIds.Contains($procId)) {
            continue
        }
        if ($null -ne $candidateNames -and -not $candidateNames.Contains($proc.ProcessName)) {
            continue
        }
        $exePath = $null
        try { $exePath = $proc.Path } catch {}
        if (Test-PathInTargetDirs $exePath) {
            return $true
        }
    }
    return $false
}

# Fast Get-Process pre-check avoids WMI Win32_Process enumeration when no target-dir process is running.
if (-not (Test-AnyTargetProcessRunning $null)) {
    exit 0
}

$allProcesses = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine -ErrorAction SilentlyContinue)
$byId = @{}
foreach ($proc in $allProcesses) {
    $byId[[int]$proc.ProcessId] = $proc
}

# Exclude this script and its ancestor chain (including the NSIS installer/uninstaller).
$selfTree = New-Object 'System.Collections.Generic.HashSet[int]'
$cursor = [int]$PID
while ($cursor -gt 0 -and $selfTree.Add($cursor)) {
    if ($byId.ContainsKey($cursor)) {
        $cursor = [int]$byId[$cursor].ParentProcessId
    } else {
        break
    }
}

$protectedParentNames = @(
    'explorer.exe',
    'svchost.exe',
    'services.exe',
    'wininit.exe',
    'csrss.exe',
    'lsass.exe',
    'smss.exe',
    'winlogon.exe',
    'dwm.exe',
    'system',
    'cmd.exe',
    'powershell.exe',
    'pwsh.exe',
    'conhost.exe',
    'windowsterminal.exe'
)

function Test-AnyLockingProcessRemaining {
    return Test-AnyTargetProcessRunning $selfTree
}

function Find-LockingProcesses($ProcessList) {
    if ($null -eq $ProcessList) {
        # Fast Get-Process check avoids a full WMI Win32_Process scan once targets have exited.
        if (-not (Test-AnyLockingProcessRemaining)) {
            return [PSCustomObject]@{
                InDir = @()
                ParentDaemons = @()
                ChildrenByParent = @{}
            }
        }
    }
    $list = if ($null -eq $ProcessList) {
        @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine -ErrorAction SilentlyContinue)
    } else {
        @($ProcessList)
    }
    $map = @{}
    foreach ($proc in $list) {
        $map[[int]$proc.ProcessId] = $proc
    }

    $inDir = New-Object 'System.Collections.Generic.List[object]'
    $parentDaemons = New-Object 'System.Collections.Generic.HashSet[int]'

    foreach ($proc in $list) {
        $procId = [int]$proc.ProcessId
        if ($selfTree.Contains($procId)) {
            continue
        }
        $exePath = if ($null -ne $proc.ExecutablePath) { [string]$proc.ExecutablePath } else { '' }
        if (-not (Test-PathInTargetDirs $exePath)) {
            continue
        }

        [void]$inDir.Add($proc)

        $parentPid = [int]$proc.ParentProcessId
        if ($parentPid -gt 0 -and -not $selfTree.Contains($parentPid) -and $map.ContainsKey($parentPid)) {
            $parent = $map[$parentPid]
            $parentExe = if ($null -ne $parent.ExecutablePath) { [string]$parent.ExecutablePath } else { '' }
            $parentInDir = Test-PathInTargetDirs $parentExe
            $parentName = if ($null -ne $parent.Name) { ([string]$parent.Name).ToLowerInvariant() } else { '' }
            $cmdLine = if ($null -ne $proc.CommandLine) { [string]$proc.CommandLine } else { '' }
            $isAppExe = [string]::IsNullOrWhiteSpace($appExe) -or $proc.Name -ieq $appExe

            if (
                -not $parentInDir -and
                $isAppExe -and
                ($protectedParentNames -notcontains $parentName) -and
                ($cmdLine.IndexOf('acp-mcp-bridge', [StringComparison]::OrdinalIgnoreCase) -ge 0 -or $parentName -eq 'agy.exe')
            ) {
                [void]$parentDaemons.Add($parentPid)
            }
        }
    }

    $childrenByParent = @{}
    foreach ($proc in $list) {
        $pPid = [int]$proc.ParentProcessId
        if (-not $childrenByParent.ContainsKey($pPid)) {
            $childrenByParent[$pPid] = New-Object 'System.Collections.Generic.List[int]'
        }
        [void]$childrenByParent[$pPid].Add([int]$proc.ProcessId)
    }

    return [PSCustomObject]@{
        InDir = $inDir.ToArray()
        ParentDaemons = @($parentDaemons)
        ChildrenByParent = $childrenByParent
    }
}

function Expand-ProcessSubtree($RootIds, $ChildrenByParent) {
    $ordered = New-Object 'System.Collections.Generic.List[int]'
    $seen = New-Object 'System.Collections.Generic.HashSet[int]'
    $queue = New-Object 'System.Collections.Generic.Queue[int]'

    foreach ($rawId in @($RootIds)) {
        $procId = [int]$rawId
        if ($procId -gt 0 -and -not $selfTree.Contains($procId) -and $seen.Add($procId)) {
            $queue.Enqueue($procId)
        }
    }

    while ($queue.Count -gt 0) {
        $current = $queue.Dequeue()
        [void]$ordered.Add($current)
        if ($null -ne $ChildrenByParent -and $ChildrenByParent.ContainsKey($current)) {
            foreach ($childId in $ChildrenByParent[$current]) {
                if ($childId -gt 0 -and -not $selfTree.Contains($childId) -and $seen.Add($childId)) {
                    $queue.Enqueue($childId)
                }
            }
        }
    }

    return $ordered.ToArray()
}

function Stop-ProcessTreeBatch($RootIds, $ChildrenByParent, [bool]$UseTaskkill) {
    $allIds = Expand-ProcessSubtree $RootIds $ChildrenByParent
    if ($allIds.Count -eq 0) {
        return
    }

    # Stop roots ahead of descendants via Stop-Process first (~30ms) so parent daemons
    # cannot respawn child processes while tree cleanup runs.
    foreach ($procId in $allIds) {
        Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
    }

    $survivors = New-Object 'System.Collections.Generic.List[int]'
    foreach ($procId in $allIds) {
        if ($null -ne (Get-Process -Id $procId -ErrorAction SilentlyContinue)) {
            [void]$survivors.Add($procId)
        }
    }
    if ($survivors.Count -eq 0 -or -not $UseTaskkill) {
        return
    }

    $taskkillArgs = New-Object 'System.Collections.Generic.List[string]'
    foreach ($procId in $survivors) {
        [void]$taskkillArgs.Add('/PID')
        [void]$taskkillArgs.Add("$procId")
    }
    [void]$taskkillArgs.Add('/T')
    [void]$taskkillArgs.Add('/F')

    try {
        $taskkill = Start-Process `
            -FilePath (Join-Path $env:SystemRoot 'System32\taskkill.exe') `
            -ArgumentList $taskkillArgs.ToArray() `
            -WindowStyle Hidden `
            -PassThru `
            -ErrorAction SilentlyContinue
        if ($null -ne $taskkill) {
            $taskkill.WaitForExit(10000) | Out-Null
            $taskkill.Dispose()
        }
    } catch {}

    foreach ($procId in $survivors) {
        Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
    }
}

function Stop-LockingBatch($Found, [bool]$UseTaskkill) {
    $roots = New-Object 'System.Collections.Generic.List[int]'
    foreach ($daemonPid in $Found.ParentDaemons) {
        [void]$roots.Add([int]$daemonPid)
    }
    foreach ($proc in $Found.InDir) {
        [void]$roots.Add([int]$proc.ProcessId)
    }
    Stop-ProcessTreeBatch $roots.ToArray() $Found.ChildrenByParent $UseTaskkill
}

$found = Find-LockingProcesses $allProcesses
if ($found.InDir.Count -eq 0) {
    exit 0
}

# Request a graceful window close first so CoByte can flush state cleanly.
$sentClose = $false
foreach ($proc in $found.InDir) {
    if ($appExe -and $proc.Name -ine $appExe) {
        continue
    }
    $winProc = $null
    try {
        $winProc = [Diagnostics.Process]::GetProcessById([int]$proc.ProcessId)
        if ($winProc.MainWindowHandle -ne [IntPtr]::Zero) {
            [void]$winProc.CloseMainWindow()
            $sentClose = $true
        }
    } catch {} finally {
        if ($null -ne $winProc) {
            $winProc.Dispose()
        }
    }
}

if ($sentClose) {
    $graceWatch = [Diagnostics.Stopwatch]::StartNew()
    while ($graceWatch.Elapsed.TotalSeconds -lt 5) {
        Start-Sleep -Milliseconds 200
        $found = Find-LockingProcesses $null
        if ($found.InDir.Count -eq 0) {
            exit 0
        }
    }
}

# Force-terminate external parent daemons and target-directory process trees.
Stop-LockingBatch $found $true

$forceWatch = [Diagnostics.Stopwatch]::StartNew()
while ($forceWatch.Elapsed.TotalSeconds -lt 10) {
    $found = Find-LockingProcesses $null
    if ($found.InDir.Count -eq 0) {
        exit 0
    }
    Stop-LockingBatch $found $true
    Start-Sleep -Milliseconds 250
}

$found = Find-LockingProcesses $null
if ($found.InDir.Count -eq 0) {
    exit 0
}
exit 1
