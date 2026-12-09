# Installs a CoByte build after the client exits, showing progress, then reopens the client.
# Started through WMI so it outlives the client's job object; see WindowsLocalUpdate.ts.
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$RequestPath,
    # No window or dialogs, for tests (skips relaunch).
    [switch]$Quiet,
    # Unattended remote/auto update: no blocking dialogs or window, logs to update.log, still relaunches CoByte.
    [switch]$Unattended
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$request = Get-Content -LiteralPath $RequestPath -Raw -Encoding UTF8 | ConvertFrom-Json
$logPath = Join-Path (Split-Path -Parent $RequestPath) 'update.log'
$installRoot = $request.installDirectory.TrimEnd('\') + '\'
$noUi = $Quiet -or $Unattended
$form = $null
$status = $null
$backupDir = $null

function Get-RequestProp([string]$Name) {
    $prop = $request.PSObject.Properties[$Name]
    if ($null -eq $prop) { return $null }
    return $prop.Value
}

$stagedDirectory = Get-RequestProp 'stagedDirectory'
$parentPid = Get-RequestProp 'parentPid'
$shutdownReadyPath = Get-RequestProp 'shutdownReadyPath'

function Write-UpdateLog([string]$Message) {
    Add-Content -LiteralPath $logPath -Value ('[{0}] {1}' -f (Get-Date -Format 'HH:mm:ss'), $Message) -Encoding UTF8
}

function Show-Step([int]$Step, [string]$Message) {
    Write-UpdateLog "$Step/3 $Message"
    if ($null -eq $script:status) { return }
    $script:status.Text = "$Step/3  $Message"
    [Windows.Forms.Application]::DoEvents()
}

# Keeps the window responsive while waiting; returns $false on timeout.
function Wait-Until([scriptblock]$Condition, [int]$TimeoutSeconds, [int]$IntervalMilliseconds = 150) {
    $watch = [Diagnostics.Stopwatch]::StartNew()
    while (-not (& $Condition)) {
        if ($watch.Elapsed.TotalSeconds -ge $TimeoutSeconds) { return $false }
        if ($null -ne $script:form) { [Windows.Forms.Application]::DoEvents() }
        Start-Sleep -Milliseconds $IntervalMilliseconds
    }
    return $true
}

function Get-DirectoryExeNames([string]$RootDir) {
    $names = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    if (-not [IO.Directory]::Exists($RootDir)) {
        return ,$names
    }
    try {
        foreach ($file in [IO.Directory]::EnumerateFiles($RootDir, '*.exe', [IO.SearchOption]::AllDirectories)) {
            $baseName = [IO.Path]::GetFileNameWithoutExtension($file)
            if (-not [string]::IsNullOrWhiteSpace($baseName)) {
                [void]$names.Add($baseName)
            }
        }
        return ,$names
    } catch {
        # Fall back to scanning all running processes if directory enumeration is restricted.
        return $null
    }
}

$installCandidateNames = Get-DirectoryExeNames $installRoot

function Get-InstalledProcesses {
    if ($null -ne $installCandidateNames -and $installCandidateNames.Count -eq 0) {
        return @()
    }
    $matched = New-Object 'System.Collections.Generic.List[object]'
    foreach ($proc in @(Get-Process -ErrorAction SilentlyContinue)) {
        if ($null -ne $installCandidateNames -and -not $installCandidateNames.Contains($proc.ProcessName)) {
            continue
        }
        $ep = $null
        try { $ep = $proc.Path } catch {}
        if ($ep -and $ep.StartsWith($installRoot, [StringComparison]::OrdinalIgnoreCase)) {
            $hwnd = [IntPtr]::Zero
            try { $hwnd = $proc.MainWindowHandle } catch {}
            [void]$matched.Add([PSCustomObject]@{
                ProcessId = [int]$proc.Id
                Name = "$($proc.ProcessName).exe"
                ExecutablePath = $ep
                MainWindowHandle = $hwnd
            })
        }
    }
    return $matched.ToArray()
}

function Test-ProcessHasWindow($Process) {
    if ($null -eq $Process) { return $false }
    return $Process.MainWindowHandle -ne [IntPtr]::Zero
}

function Format-InstalledProcessDiagnostics($Processes) {
    $procList = @($Processes)
    if ($procList.Count -eq 0) { return '' }
    $cimById = @{}
    $idClauses = @(foreach ($proc in $procList) { "ProcessId = $([int]$proc.ProcessId)" })
    try {
        foreach ($cim in @(Get-CimInstance Win32_Process -Filter ($idClauses -join ' OR ') -Property ProcessId,ParentProcessId,Name,CommandLine -ErrorAction SilentlyContinue)) {
            $cimById[[int]$cim.ProcessId] = $cim
        }
    } catch {}
    $items = @(foreach ($proc in $procList) {
        $procId = [int]$proc.ProcessId
        $cim = if ($cimById.ContainsKey($procId)) { $cimById[$procId] } else { $null }
        $name = if ($null -ne $cim -and $null -ne $cim.Name) { [string]$cim.Name } else { [string]$proc.Name }
        $ppid = if ($null -ne $cim -and $null -ne $cim.ParentProcessId) { [int]$cim.ParentProcessId } else { 0 }
        $cmdRaw = if ($null -ne $cim -and $null -ne $cim.CommandLine) { ([string]$cim.CommandLine).Trim() } else { '' }
        $cmdTrimmed = if ($cmdRaw.Length -gt 200) { $cmdRaw.Substring(0, 200) + '...' } else { $cmdRaw }
        "$name (pid=$procId, ppid=$ppid, cmd=$cmdTrimmed)"
    })
    return ($items -join '; ')
}

function Stop-InstalledProcessTrees([int[]]$ProcessIds) {
    $liveIds = New-Object 'System.Collections.Generic.List[int]'
    $seen = New-Object 'System.Collections.Generic.HashSet[int]'
    foreach ($procId in @($ProcessIds)) {
        if ($procId -le 0 -or $procId -eq $PID -or -not $seen.Add($procId)) { continue }
        if ($null -ne (Get-Process -Id $procId -ErrorAction SilentlyContinue)) {
            [void]$liveIds.Add($procId)
        }
    }
    if ($liveIds.Count -eq 0) { return }
    $taskkillArgs = New-Object 'System.Collections.Generic.List[string]'
    foreach ($procId in $liveIds) {
        [void]$taskkillArgs.Add('/PID')
        [void]$taskkillArgs.Add("$procId")
    }
    [void]$taskkillArgs.Add('/T')
    [void]$taskkillArgs.Add('/F')
    try {
        $taskkill = Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\taskkill.exe') -ArgumentList $taskkillArgs.ToArray() -WindowStyle Hidden -PassThru -ErrorAction SilentlyContinue
        if ($null -ne $taskkill) {
            $taskkill.WaitForExit(10000) | Out-Null
            $taskkill.Dispose()
        }
    } catch {}
    foreach ($procId in $liveIds) {
        Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
    }
}

function Stop-AllInstalledProcesses($Processes, [string]$Reason) {
    $remaining = @($Processes)
    if ($remaining.Count -eq 0) { return }
    Write-UpdateLog ("{0}: {1}" -f $Reason, (Format-InstalledProcessDiagnostics $remaining))
    $orderedIds = New-Object 'System.Collections.Generic.List[int]'
    $parentPidInt = if ($null -ne $parentPid) { [int]$parentPid } else { $null }
    if ($null -ne $parentPidInt) {
        $parentMatch = @($remaining | Where-Object { [int]$_.ProcessId -eq $parentPidInt })
        if ($parentMatch.Count -gt 0) {
            [void]$orderedIds.Add($parentPidInt)
        }
    }
    foreach ($proc in $remaining) {
        [void]$orderedIds.Add([int]$proc.ProcessId)
    }
    Stop-InstalledProcessTrees $orderedIds.ToArray()
}

function Show-Message([string]$Text, [string]$Title, [string]$Icon) {
    Write-UpdateLog $Text
    if ($noUi) { return }
    [Windows.Forms.MessageBox]::Show($script:form, $Text, $Title, 'OK', $Icon) | Out-Null
}

function Update-UninstallRegistry([string]$InstallDir, [string]$TargetVersion) {
    $normalized = $InstallDir.TrimEnd('\')
    $keys = Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall' -ErrorAction SilentlyContinue
    foreach ($key in $keys) {
        try {
            $props = Get-ItemProperty -LiteralPath $key.PSPath -ErrorAction SilentlyContinue
            if ($null -eq $props) { continue }
            $uninstallProp = $props.PSObject.Properties['UninstallString']
            $iconProp = $props.PSObject.Properties['DisplayIcon']
            $locProp = $props.PSObject.Properties['InstallLocation']
            $uninstallStr = if ($null -ne $uninstallProp) { [string]$uninstallProp.Value } else { '' }
            $iconStr = if ($null -ne $iconProp) { [string]$iconProp.Value } else { '' }
            $locStr = if ($null -ne $locProp) { [string]$locProp.Value } else { '' }
            $matchesInstall =
                ($uninstallStr.IndexOf($normalized, [StringComparison]::OrdinalIgnoreCase) -ge 0) -or
                ($iconStr.IndexOf($normalized, [StringComparison]::OrdinalIgnoreCase) -ge 0) -or
                ($locStr.TrimEnd('\').Equals($normalized, [StringComparison]::OrdinalIgnoreCase))
            if (-not $matchesInstall) { continue }
            Set-ItemProperty -LiteralPath $key.PSPath -Name 'DisplayVersion' -Value $TargetVersion -ErrorAction SilentlyContinue
            $displayProp = $props.PSObject.Properties['DisplayName']
            if ($null -ne $displayProp -and ([string]$displayProp.Value) -match '^CoByte \d+\.\d+\.\d+') {
                Set-ItemProperty -LiteralPath $key.PSPath -Name 'DisplayName' -Value "CoByte $TargetVersion" -ErrorAction SilentlyContinue
            }
        } catch {}
    }
}

function Invoke-FastSwap([string]$StageDir) {
    if ([string]::IsNullOrWhiteSpace($StageDir) -or -not (Test-Path -LiteralPath $StageDir)) {
        return $false
    }
    $installDir = $request.installDirectory.TrimEnd('\')
    if ([IO.Path]::GetPathRoot($StageDir) -ine [IO.Path]::GetPathRoot($installDir)) {
        Write-UpdateLog '预装目录与安装目录不在同一卷，跳过快速切换'
        return $false
    }
    $exeName = Split-Path -Leaf $request.executable
    $stagedExe = Join-Path $StageDir $exeName
    if (-not (Test-Path -LiteralPath $stagedExe)) {
        Write-UpdateLog '预装目录缺少主程序文件，回退到安装包'
        return $false
    }
    $stagedVersion = (Get-Item -LiteralPath $stagedExe).VersionInfo.FileVersion
    if ($stagedVersion -ne $request.targetVersion) {
        Write-UpdateLog "预装目录版本 ($stagedVersion) 与目标版本 ($($request.targetVersion)) 不一致，回退到安装包"
        return $false
    }

    # Ensure the NSIS uninstaller stays in place after directory swap.
    $uninstallerName = 'Uninstall CoByte.exe'
    $currentUninstaller = Join-Path $installDir $uninstallerName
    $stagedUninstaller = Join-Path $StageDir $uninstallerName
    if ((Test-Path -LiteralPath $currentUninstaller) -and -not (Test-Path -LiteralPath $stagedUninstaller)) {
        try { Copy-Item -LiteralPath $currentUninstaller -Destination $stagedUninstaller -Force } catch {}
    }

    $parentDir = Split-Path -Parent $installDir
    $backup = Join-Path $parentDir ('.cobyte-update-backup-' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
    $movedOld = $false
    for ($attempt = 1; $attempt -le 8; $attempt++) {
        try {
            Move-Item -LiteralPath $installDir -Destination $backup -ErrorAction Stop
            $movedOld = $true
            break
        } catch {
            if ($attempt -lt 8) {
                if ($null -ne $script:form) { [Windows.Forms.Application]::DoEvents() }
                Start-Sleep -Milliseconds 250
            } else {
                Write-UpdateLog "无法重命名旧安装目录（可能被其他程序占用）：$($_.Exception.Message)"
            }
        }
    }
    if (-not $movedOld) { return $false }

    try {
        Move-Item -LiteralPath $StageDir -Destination $installDir -ErrorAction Stop
    } catch {
        Write-UpdateLog "切入新版本目录失败，正在自动回滚：$($_.Exception.Message)"
        try { Move-Item -LiteralPath $backup -Destination $installDir -ErrorAction Stop } catch {}
        return $false
    }

    $script:backupDir = $backup
    Update-UninstallRegistry $installDir $request.targetVersion
    Write-UpdateLog '快速原子切换完成'
    return $true
}

function Invoke-NsisInstaller {
    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = $request.installer
    # NSIS takes /D= only as the last argument, unquoted even with spaces.
    $info.Arguments = '--updated /S /D=' + $request.installDirectory
    $info.UseShellExecute = $false
    $info.WorkingDirectory = Split-Path -Parent $request.installer
    $installer = [Diagnostics.Process]::Start($info)
    if (-not (Wait-Until { $installer.HasExited } 600 200)) { throw '安装程序 10 分钟内没有完成。' }
    if ($installer.ExitCode -ne 0) { throw "安装程序失败（退出代码 $($installer.ExitCode)）。" }
}

if (-not $noUi) {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    [Windows.Forms.Application]::EnableVisualStyles()
    $form = New-Object Windows.Forms.Form
    $form.Text = 'CoByte 更新'
    $form.ClientSize = New-Object Drawing.Size(460, 140)
    $form.Font = New-Object Drawing.Font('Microsoft YaHei UI', 9.5)
    $form.StartPosition = 'CenterScreen'
    $form.FormBorderStyle = 'FixedDialog'
    $form.MaximizeBox = $false
    $form.MinimizeBox = $false
    $form.ControlBox = $false
    $form.TopMost = $true
    try { $form.Icon = [Drawing.Icon]::ExtractAssociatedIcon($request.executable) } catch {}
    $heading = New-Object Windows.Forms.Label
    $heading.Location = New-Object Drawing.Point(20, 16)
    $heading.Size = New-Object Drawing.Size(420, 24)
    $heading.Text = "正在更新到 $($request.targetVersion)"
    $status = New-Object Windows.Forms.Label
    $status.Location = New-Object Drawing.Point(20, 48)
    $status.Size = New-Object Drawing.Size(420, 40)
    $bar = New-Object Windows.Forms.ProgressBar
    $bar.Location = New-Object Drawing.Point(20, 98)
    $bar.Size = New-Object Drawing.Size(420, 18)
    $bar.Style = 'Marquee'
    $bar.MarqueeAnimationSpeed = 30
    $form.Controls.AddRange(@($heading, $status, $bar))
    $form.Show()
    [Windows.Forms.Application]::DoEvents()
}

$stage = 0
try {
    $stage = 1
    Show-Step 1 '等待 CoByte 退出'
    $script:exitWatch = [Diagnostics.Stopwatch]::StartNew()
    $script:readySeenWatch = $null
    $script:parentGoneWatch = $null
    $script:lastReapWatch = $null
    $exited = Wait-Until {
        $procs = @(Get-InstalledProcesses)
        if ($procs.Count -eq 0) { return $true }

        $canReapNow = ($null -eq $script:lastReapWatch) -or ($script:lastReapWatch.Elapsed.TotalSeconds -ge 2)
        if (-not $canReapNow) { return $false }

        $parentPidInt = if ($null -ne $parentPid) { [int]$parentPid } else { $null }
        $parentPresent = ($null -ne $parentPidInt) -and (@($procs | Where-Object { [int]$_.ProcessId -eq $parentPidInt }).Count -gt 0)
        $anyWindowed = @($procs | Where-Object { Test-ProcessHasWindow $_ }).Count -gt 0
        $readyExists = (-not [string]::IsNullOrWhiteSpace($shutdownReadyPath)) -and (Test-Path -LiteralPath $shutdownReadyPath)

        if ($readyExists) {
            if ($null -eq $script:readySeenWatch) { $script:readySeenWatch = [Diagnostics.Stopwatch]::StartNew() }
            if ($script:readySeenWatch.Elapsed.TotalSeconds -ge 5) {
                Stop-AllInstalledProcesses $procs "CoByte shutdown-ready observed; terminating remaining installed processes after grace period"
                $script:lastReapWatch = [Diagnostics.Stopwatch]::StartNew()
            }
        } elseif ($null -ne $parentPidInt -and -not $parentPresent -and -not $anyWindowed) {
            if ($null -eq $script:parentGoneWatch) { $script:parentGoneWatch = [Diagnostics.Stopwatch]::StartNew() }
            if ($script:parentGoneWatch.Elapsed.TotalSeconds -ge 5) {
                Stop-AllInstalledProcesses $procs "Parent process ($parentPidInt) already exited; terminating remaining headless installed processes"
                $script:lastReapWatch = [Diagnostics.Stopwatch]::StartNew()
            }
        } elseif ($script:exitWatch.Elapsed.TotalSeconds -ge 25 -and -not $anyWindowed) {
            Stop-AllInstalledProcesses $procs "No CoByte windows remain after 25s; terminating stuck installed processes"
            $script:lastReapWatch = [Diagnostics.Stopwatch]::StartNew()
        }
        return $false
    } 90 150
    if (-not $exited) {
        $remainingDiagnostics = Format-InstalledProcessDiagnostics (Get-InstalledProcesses)
        Write-UpdateLog "Timed out waiting 90s for CoByte processes to exit: $remainingDiagnostics"
        throw "CoByte did not exit within 90 seconds; installation was not modified. Still running: $remainingDiagnostics"
    }

    $stage = 2
    $swapped = $false
    if (-not [string]::IsNullOrWhiteSpace($stagedDirectory) -and (Test-Path -LiteralPath $stagedDirectory)) {
        Show-Step 2 '正在快速切换新版本'
        $swapped = Invoke-FastSwap $stagedDirectory
        if (-not $swapped) {
            try { Remove-Item -LiteralPath $stagedDirectory -Recurse -Force -ErrorAction SilentlyContinue } catch {}
            Show-Step 2 '正在使用安装包更新'
            Invoke-NsisInstaller
        }
    } else {
        Show-Step 2 '正在安装新版本'
        Invoke-NsisInstaller
    }

    $version = (Get-Item -LiteralPath $request.executable).VersionInfo.FileVersion
    if ($version -ne $request.targetVersion) {
        throw "安装后的版本是 $version，不是 $($request.targetVersion)。"
    }

    $stage = 3
    Show-Step 3 '正在打开 CoByte'
    if ($Quiet) { exit 0 }
    # Explorer starts it like the Start menu does, so nothing ties it to this hidden console.
    Start-Process -FilePath (Join-Path $env:SystemRoot 'explorer.exe') -ArgumentList ('"' + $request.executable + '"')
    $opened = Wait-Until {
        @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
            $_.MainWindowHandle -ne [IntPtr]::Zero -and $_.Path -eq $request.executable
        }).Count -gt 0
    } 60 200
    if (-not $opened) {
        Show-Message "已更新到 $($request.targetVersion)，但新版本 60 秒内没有打开。请从开始菜单打开 CoByte。" 'CoByte 更新' 'Information'
    }
    Write-UpdateLog 'done'
    exit 0
} catch {
    $detail = $_.Exception.Message
    if (-not [string]::IsNullOrWhiteSpace($stagedDirectory) -and (Test-Path -LiteralPath $stagedDirectory)) {
        try { Remove-Item -LiteralPath $stagedDirectory -Recurse -Force -ErrorAction SilentlyContinue } catch {}
    }
    $hint = if ($stage -eq 2) { "`n`n如果 CoByte 无法正常使用，请手动运行安装包：`n$($request.installer)" } else { '' }
    Show-Message "更新没有完成：`n$detail$hint`n`n日志：$logPath" 'CoByte 更新失败' 'Error'
    # Reopen what is installed now, unless the client never exited.
    if (-not $Quiet -and $stage -ge 2 -and (Test-Path -LiteralPath $request.executable)) {
        Start-Process -FilePath (Join-Path $env:SystemRoot 'explorer.exe') -ArgumentList ('"' + $request.executable + '"')
    }
    exit 1
} finally {
    if ($null -ne $form) {
        $form.Close()
        $form.Dispose()
    }
    if (-not [string]::IsNullOrWhiteSpace($script:backupDir) -and (Test-Path -LiteralPath $script:backupDir)) {
        try { Remove-Item -LiteralPath $script:backupDir -Recurse -Force -ErrorAction SilentlyContinue } catch {}
    }
}
