var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// plugins/plugin-legacy-importer/importer.ts
var importer_exports = {};
__export(importer_exports, {
  discoverLegacySourcesReadOnly: () => discoverLegacySourcesReadOnly,
  hasLegacyImportReceipt: () => hasLegacyImportReceipt,
  inferLegacySourceBrand: () => inferLegacySourceBrand,
  resolveAcpPlatformArch: () => resolveAcpPlatformArch,
  runLegacyReadOnlyImport: () => runLegacyReadOnlyImport,
  scanLegacySourceReadOnly: () => scanLegacySourceReadOnly
});
module.exports = __toCommonJS(importer_exports);
var NodeCrypto = __toESM(require("node:crypto"), 1);
var NodeFS2 = __toESM(require("node:fs"), 1);
var NodeOS2 = __toESM(require("node:os"), 1);
var NodePath2 = __toESM(require("node:path"), 1);
var NodeSqlite = __toESM(require("node:sqlite"), 1);
var NodeWorkerThreads = __toESM(require("node:worker_threads"), 1);

// packages/shared/src/cobytePaths.ts
function resolveLegacyReadOnlyImportCandidates(homeDirectory, joinPath) {
  const bytedockBase = joinPath(homeDirectory, ".bytedock");
  const plusBase = joinPath(homeDirectory, ".t3-plus");
  const officialBase = joinPath(homeDirectory, ".t3");
  return [
    {
      sourceBrand: "bytedock",
      baseDir: bytedockBase,
      settingsPath: joinPath(bytedockBase, "userdata", "settings.json"),
      keybindingsPath: joinPath(bytedockBase, "userdata", "keybindings.json")
    },
    {
      sourceBrand: "t3-plus",
      baseDir: plusBase,
      settingsPath: joinPath(plusBase, "userdata", "settings.json"),
      keybindingsPath: joinPath(plusBase, "userdata", "keybindings.json")
    },
    {
      sourceBrand: "t3",
      baseDir: officialBase,
      settingsPath: joinPath(officialBase, "userdata", "settings.json"),
      keybindingsPath: joinPath(officialBase, "userdata", "keybindings.json")
    }
  ];
}

// packages/shared/src/externalTunnelLauncher.ts
var NodeChildProcess = __toESM(require("node:child_process"), 1);
var NodeFS = __toESM(require("node:fs"), 1);
var NodeOS = __toESM(require("node:os"), 1);
var NodePath = __toESM(require("node:path"), 1);

// packages/shared/src/externalTunnelLauncherScripts.ts
function assertSafeScriptLiteral(field, value) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Invalid external tunnel launcher ${field}: must be a non-empty string.`);
  }
  if (/[\0\r\n]/.test(value)) {
    throw new Error(
      `Invalid external tunnel launcher ${field}: NUL, CR, and LF control characters are forbidden.`
    );
  }
}
function assertSafeLauncherOptions(options) {
  assertSafeScriptLiteral("installDir", options.installDir);
  assertSafeScriptLiteral("sshTarget", options.sshTarget);
  const trimmedSsh = options.sshTarget.trim();
  if (trimmedSsh.length === 0) {
    throw new Error("Invalid external tunnel launcher sshTarget: cannot be whitespace-only.");
  }
  if (trimmedSsh.startsWith("-")) {
    throw new Error(
      "Invalid external tunnel launcher sshTarget: leading '-' option prefix is forbidden."
    );
  }
  if (/\s/.test(trimmedSsh)) {
    throw new Error(
      "Invalid external tunnel launcher sshTarget: whitespace characters are forbidden."
    );
  }
  if (options.mode !== "auto" && options.mode !== "frp" && options.mode !== "ssh") {
    throw new Error(
      `Invalid external tunnel launcher mode: ${String(options.mode)} (expected "auto", "frp", or "ssh").`
    );
  }
  if (!Number.isInteger(options.remotePort) || options.remotePort < 1 || options.remotePort > 65535) {
    throw new Error(
      `Invalid external tunnel launcher remotePort: ${String(options.remotePort)} (expected integer 1..65535).`
    );
  }
  if (!Number.isInteger(options.localPort) || options.localPort < 1 || options.localPort > 65535) {
    throw new Error(
      `Invalid external tunnel launcher localPort: ${String(options.localPort)} (expected integer 1..65535).`
    );
  }
}
function encodePowerShellSingleQuotedLiteral(value) {
  assertSafeScriptLiteral("powershellLiteral", value);
  return `'${value.replace(/'/g, "''")}'`;
}
function encodePosixSingleQuotedLiteral(value) {
  assertSafeScriptLiteral("posixLiteral", value);
  return `'${value.replace(/'/g, "'\\''")}'`;
}
function generateWindowsLauncherScript(options) {
  assertSafeLauncherOptions(options);
  const psRootDir = encodePowerShellSingleQuotedLiteral(options.installDir);
  const psMode = encodePowerShellSingleQuotedLiteral(options.mode);
  const psSshTarget = encodePowerShellSingleQuotedLiteral(options.sshTarget.trim());
  return `# CoByte External Tunnel Launcher (Hardened Job-Object Supervisor)
$ErrorActionPreference = 'Continue'
$DefaultMode = ${psMode}
$DefaultRemotePort = ${options.remotePort}
$DefaultLocalPort = ${options.localPort}
$DefaultSshTarget = ${psSshTarget}
$RootDir = ${psRootDir}
$BinDir = Join-Path $RootDir 'bin'
$ConfigDir = Join-Path $RootDir 'config'
$LogDir = Join-Path $RootDir 'logs'
$LogFile = Join-Path $LogDir 'cobyte-tunnel.log'
$ControlLockPath = Join-Path $RootDir '.control.lock'
$AliveLockPath = Join-Path $RootDir '.supervisor.alive.lock'
$SupervisorStatePath = Join-Path $RootDir '.supervisor.json'
$LegacySupervisorStatePath = Join-Path $RootDir '.supervisor-state.json'
$SupervisorInitPath = Join-Path $RootDir '.supervisor.initialized'
$RuntimeChildrenPath = Join-Path $RootDir '.runtime-children.json'
$TunnelMetaPath = Join-Path $RootDir 'tunnel-meta.json'
$Hy2Bin = if ($env:COBYTE_TUNNEL_HY2_BIN) { $env:COBYTE_TUNNEL_HY2_BIN } else { Join-Path $BinDir 'hysteria.exe' }
$Hy2Config = Join-Path $ConfigDir 'hysteria.yaml'
$FrpcBin = if ($env:COBYTE_TUNNEL_FRPC_BIN) { $env:COBYTE_TUNNEL_FRPC_BIN } else { Join-Path $BinDir 'frpc.exe' }
$FrpcConfig = Join-Path $ConfigDir 'frpc.toml'
$SshBin = if ($env:COBYTE_TUNNEL_SSH_BIN) { $env:COBYTE_TUNNEL_SSH_BIN } else { 'ssh.exe' }

if (-not ('CoByteTunnelNative' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public sealed class StrictCliArgs {
  public bool HasMode;
  public string Mode;
  public bool HasRemotePort;
  public int RemotePort;
  public bool HasLocalPort;
  public int LocalPort;
  public bool HasSshTarget;
  public string SshTarget;
  public bool Force;
}

public static class StrictCli {
  private static bool IsValidMode(string v) {
    return string.Equals(v, "auto", StringComparison.Ordinal) ||
      string.Equals(v, "frp", StringComparison.Ordinal) ||
      string.Equals(v, "ssh", StringComparison.Ordinal);
  }

  private static bool TryParseStrictPort(string raw, out int port) {
    port = 0;
    if (string.IsNullOrEmpty(raw)) return false;
    for (int i = 0; i < raw.Length; i++) {
      if (raw[i] < '0' || raw[i] > '9') return false;
    }
    long parsed;
    if (!long.TryParse(raw, NumberStyles.None, CultureInfo.InvariantCulture, out parsed)) return false;
    if (parsed < 1 || parsed > 65535) return false;
    port = (int)parsed;
    return true;
  }

  private static string ValidateSshTarget(string raw) {
    if (raw == null) throw new ArgumentException("Missing value for --ssh-target.");
    for (int i = 0; i < raw.Length; i++) {
      char c = raw[i];
      if (c == (char)0 || c == (char)0x0A || c == (char)0x0D) {
        throw new ArgumentException("Invalid --ssh-target: control characters are forbidden.");
      }
    }
    string trimmed = raw.Trim();
    if (trimmed.Length == 0) throw new ArgumentException("Invalid --ssh-target: value cannot be empty.");
    if (trimmed[0] == '-') throw new ArgumentException("Invalid --ssh-target: leading '-' option prefix is forbidden.");
    for (int i = 0; i < trimmed.Length; i++) {
      if (char.IsWhiteSpace(trimmed[i])) {
        throw new ArgumentException("Invalid --ssh-target: whitespace characters are forbidden.");
      }
    }
    return trimmed;
  }

  public static StrictCliArgs ParseArgs(object[] rawArgs) {
    var result = new StrictCliArgs();
    if (rawArgs == null || rawArgs.Length == 0) return result;
    var tokens = new string[rawArgs.Length];
    for (int i = 0; i < rawArgs.Length; i++) {
      tokens[i] = rawArgs[i] == null ? "" : rawArgs[i].ToString();
    }
    int positionalIdx = 0;
    for (int i = 0; i < tokens.Length; i++) {
      string tok = tokens[i];
      if (tok.StartsWith("-", StringComparison.Ordinal)) {
        int eqIdx = tok.IndexOf('=');
        string flagPart = eqIdx > 0 ? tok.Substring(0, eqIdx) : tok;
        bool hasInline = eqIdx > 0;
        string inlineVal = hasInline ? tok.Substring(eqIdx + 1) : null;
        string lower = flagPart.ToLowerInvariant();
        if (lower == "-force" || lower == "--force") {
          if (hasInline) {
            if (string.Equals(inlineVal, "true", StringComparison.Ordinal)) result.Force = true;
            else if (string.Equals(inlineVal, "false", StringComparison.Ordinal)) result.Force = false;
            else throw new ArgumentException("Invalid value for " + flagPart + ": " + inlineVal);
          } else {
            result.Force = true;
          }
          continue;
        }
        if (lower == "-mode" || lower == "--mode") {
          string val;
          if (hasInline) { val = inlineVal; }
          else {
            if (i + 1 >= tokens.Length) throw new ArgumentException("Missing value for " + flagPart);
            val = tokens[++i];
          }
          if (!IsValidMode(val)) throw new ArgumentException("Invalid mode: " + val + " (expected auto, frp, or ssh)");
          result.HasMode = true;
          result.Mode = val;
          continue;
        }
        if (lower == "-remoteport" || lower == "--remote-port") {
          string val;
          if (hasInline) { val = inlineVal; }
          else {
            if (i + 1 >= tokens.Length) throw new ArgumentException("Missing value for " + flagPart);
            val = tokens[++i];
          }
          int port;
          if (!TryParseStrictPort(val, out port)) throw new ArgumentException("Invalid remotePort: " + val);
          result.HasRemotePort = true;
          result.RemotePort = port;
          continue;
        }
        if (lower == "-localport" || lower == "--local-port") {
          string val;
          if (hasInline) { val = inlineVal; }
          else {
            if (i + 1 >= tokens.Length) throw new ArgumentException("Missing value for " + flagPart);
            val = tokens[++i];
          }
          int port;
          if (!TryParseStrictPort(val, out port)) throw new ArgumentException("Invalid localPort: " + val);
          result.HasLocalPort = true;
          result.LocalPort = port;
          continue;
        }
        if (lower == "-sshtarget" || lower == "--ssh-target") {
          string val;
          if (hasInline) { val = inlineVal; }
          else {
            if (i + 1 >= tokens.Length) throw new ArgumentException("Missing value for " + flagPart);
            val = tokens[++i];
          }
          result.HasSshTarget = true;
          result.SshTarget = ValidateSshTarget(val);
          continue;
        }
        throw new ArgumentException("Unknown flag: " + tok);
      }
      if (positionalIdx == 0) {
        if (!IsValidMode(tok)) throw new ArgumentException("Invalid positional mode: " + tok);
        result.HasMode = true;
        result.Mode = tok;
      } else if (positionalIdx == 1) {
        int port;
        if (!TryParseStrictPort(tok, out port)) throw new ArgumentException("Invalid positional remotePort: " + tok);
        result.HasRemotePort = true;
        result.RemotePort = port;
      } else if (positionalIdx == 2) {
        int port;
        if (!TryParseStrictPort(tok, out port)) throw new ArgumentException("Invalid positional localPort: " + tok);
        result.HasLocalPort = true;
        result.LocalPort = port;
      } else if (positionalIdx == 3) {
        result.HasSshTarget = true;
        result.SshTarget = ValidateSshTarget(tok);
      } else {
        throw new ArgumentException("Unexpected positional argument: " + tok);
      }
      positionalIdx++;
    }
    return result;
  }
}

public static class CoByteTunnelNative {
  private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
  private const int JobObjectExtendedLimitInformation = 9;
  private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
  private const uint CREATE_SUSPENDED = 0x00000004;
  private const uint CREATE_NO_WINDOW = 0x08000000;
  private const uint STARTF_USESTDHANDLES = 0x00000100;
  private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  private const uint PROCESS_TERMINATE = 0x0001;
  private const uint SYNCHRONIZE = 0x00100000;
  private const uint MUTEX_MODIFY_STATE = 0x0001;
  private const uint MOVEFILE_REPLACE_EXISTING = 0x00000001;
  private const uint MOVEFILE_WRITE_THROUGH = 0x00000008;
  private const uint FILE_APPEND_DATA = 0x00000004;
  private const uint GENERIC_READ = 0x80000000;
  private const uint FILE_SHARE_ALL = 0x00000007;
  private const uint OPEN_ALWAYS = 4;
  private const uint OPEN_EXISTING = 3;
  private const uint FILE_ATTRIBUTE_NORMAL = 0x00000080;
  private const uint FILE_ATTRIBUTE_REPARSE_POINT = 0x00000400;
  private const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
  private const uint INVALID_FILE_ATTRIBUTES = 0xFFFFFFFF;
  private const uint WAIT_OBJECT_0 = 0x00000000;
  private const uint WAIT_ABANDONED = 0x00000080;
  private const int ERROR_ACCESS_DENIED = 5;
  private const int ERROR_INVALID_PARAMETER = 87;
  // ProcThreadAttributeValue(ProcThreadAttributeJobList = 13, FALSE, TRUE, FALSE) = 0x0002000D
  private static readonly IntPtr PROC_THREAD_ATTRIBUTE_JOB_LIST = (IntPtr)0x0002000D;
  // ProcThreadAttributeValue(ProcThreadAttributeHandleList = 2, FALSE, TRUE, FALSE) = 0x00020002
  private static readonly IntPtr PROC_THREAD_ATTRIBUTE_HANDLE_LIST = (IntPtr)0x00020002;
  private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

  [StructLayout(LayoutKind.Sequential)]
  private struct SECURITY_ATTRIBUTES {
    public int nLength;
    public IntPtr lpSecurityDescriptor;
    public int bInheritHandle;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct IO_COUNTERS {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct STARTUPINFOW {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX;
    public int dwY;
    public int dwXSize;
    public int dwYSize;
    public int dwXCountChars;
    public int dwYCountChars;
    public int dwFillAttribute;
    public uint dwFlags;
    public short wShowWindow;
    public short cbReserved2;
    public IntPtr lpReserved2;
    public IntPtr hStdInput;
    public IntPtr hStdOutput;
    public IntPtr hStdError;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct STARTUPINFOEXW {
    public STARTUPINFOW StartupInfo;
    public IntPtr lpAttributeList;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public uint dwProcessId;
    public uint dwThreadId;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct FILETIME {
    public uint dwLowDateTime;
    public uint dwHighDateTime;
  }

  // Single-owner wrapper guaranteeing hThread and hProcess are each closed at most once.
  public sealed class SpawnedProcessInfo {
    public int Pid;
    public string CreationFileTime;
    public string ImagePath;
    private IntPtr _processHandle;
    private IntPtr _threadHandle;
    private int _threadCloseCount;
    private int _processCloseCount;

    public SpawnedProcessInfo(int pid, string creationFileTime, string imagePath, IntPtr processHandle, IntPtr threadHandle) {
      Pid = pid;
      CreationFileTime = creationFileTime;
      ImagePath = imagePath;
      _processHandle = processHandle;
      _threadHandle = threadHandle;
    }

    public IntPtr ProcessHandle { get { return Volatile.Read(ref _processHandle); } }
    public IntPtr ThreadHandle { get { return Volatile.Read(ref _threadHandle); } }
    public int ThreadCloseCount { get { return Volatile.Read(ref _threadCloseCount); } }
    public int ProcessCloseCount { get { return Volatile.Read(ref _processCloseCount); } }

    public bool CloseThreadOnce() {
      IntPtr h = Interlocked.Exchange(ref _threadHandle, IntPtr.Zero);
      if (h == IntPtr.Zero || h == INVALID_HANDLE_VALUE) return false;
      Interlocked.Increment(ref _threadCloseCount);
      CloseHandle(h);
      return true;
    }

    public bool CloseProcessOnce() {
      IntPtr h = Interlocked.Exchange(ref _processHandle, IntPtr.Zero);
      if (h == IntPtr.Zero || h == INVALID_HANDLE_VALUE) return false;
      Interlocked.Increment(ref _processCloseCount);
      CloseHandle(h);
      return true;
    }

    public void ResumeAndCloseThreadOnce() {
      IntPtr h = Interlocked.Exchange(ref _threadHandle, IntPtr.Zero);
      if (h == IntPtr.Zero || h == INVALID_HANDLE_VALUE) return;
      try {
        uint res = ResumeThread(h);
        if (res == 0xFFFFFFFF) {
          throw new Win32Exception(Marshal.GetLastWin32Error(), "ResumeThread failed");
        }
      } finally {
        Interlocked.Increment(ref _threadCloseCount);
        CloseHandle(h);
      }
    }

    public bool IsExited(out int exitCode) {
      return CoByteTunnelNative.IsProcessHandleExited(Volatile.Read(ref _processHandle), out exitCode);
    }

    public string[] InheritedHandleRoles = new string[0];
    public bool InheritedHandleListContainsJobOrLock = false;

    public void TerminateAndCloseAll(int waitMs) {
      CloseThreadOnce();
      IntPtr hp = Interlocked.Exchange(ref _processHandle, IntPtr.Zero);
      if (hp != IntPtr.Zero && hp != INVALID_HANDLE_VALUE) {
        try {
          CoByteTunnelNative.TerminateHandle(hp, waitMs);
        } finally {
          Interlocked.Increment(ref _processCloseCount);
          CloseHandle(hp);
        }
      }
    }
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool SetInformationJobObject(
    IntPtr hJob,
    int JobObjectInfoClass,
    ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION lpJobObjectInfo,
    uint cbJobObjectInfoLength);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool InitializeProcThreadAttributeList(
    IntPtr lpAttributeList,
    int dwAttributeCount,
    int dwFlags,
    ref IntPtr lpSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool UpdateProcThreadAttribute(
    IntPtr lpAttributeList,
    uint dwFlags,
    IntPtr Attribute,
    IntPtr lpValue,
    IntPtr cbSize,
    IntPtr lpPreviousValue,
    IntPtr lpReturnSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CreateProcessW(
    string lpApplicationName,
    StringBuilder lpCommandLine,
    IntPtr lpProcessAttributes,
    IntPtr lpThreadAttributes,
    bool bInheritHandles,
    uint dwCreationFlags,
    IntPtr lpEnvironment,
    string lpCurrentDirectory,
    ref STARTUPINFOEXW lpStartupInfo,
    out PROCESS_INFORMATION lpProcessInformation);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr CreateFileW(
    string lpFileName,
    uint dwDesiredAccess,
    uint dwShareMode,
    ref SECURITY_ATTRIBUTES lpSecurityAttributes,
    uint dwCreationDisposition,
    uint dwFlagsAndAttributes,
    IntPtr hTemplateFile);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern uint GetFileAttributesW(string lpFileName);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern uint GetFinalPathNameByHandleW(
    IntPtr hFile,
    StringBuilder lpszFilePath,
    uint cchFilePath,
    uint dwFlags);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern uint ResumeThread(IntPtr hThread);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr GetCurrentProcess();

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetProcessTimes(
    IntPtr hProcess,
    out FILETIME lpCreationTime,
    out FILETIME lpExitTime,
    out FILETIME lpKernelTime,
    out FILETIME lpUserTime);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool QueryFullProcessImageNameW(
    IntPtr hProcess,
    uint dwFlags,
    StringBuilder lpExeName,
    ref uint lpdwSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CloseHandle(IntPtr hObject);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool MoveFileExW(string lpExistingFileName, string lpNewFileName, uint dwFlags);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr OpenMutexW(uint dwDesiredAccess, bool bInheritHandle, string lpName);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool ReleaseMutex(IntPtr hMutex);

  [DllImport("iphlpapi.dll", SetLastError = true)]
  private static extern uint GetExtendedTcpTable(
    IntPtr pTcpTable,
    ref int dwOutBufLen,
    bool sort,
    int ipVersion,
    int tblClass,
    uint reserved);

  public static string NormalizePath(string path) {
    if (string.IsNullOrEmpty(path)) return "";
    string p = path.Trim();
    if (p.StartsWith(@"\\\\?\\UNC\\", StringComparison.OrdinalIgnoreCase)) {
      p = @"\\\\" + p.Substring(8);
    } else if (p.StartsWith(@"\\\\?\\", StringComparison.Ordinal)) {
      p = p.Substring(4);
    }
    try { p = Path.GetFullPath(p); } catch {}
    return p.TrimEnd('\\\\', '/').ToLowerInvariant();
  }

  private static bool IsWithinNormalizedRoot(string childNorm, string rootNorm) {
    if (string.IsNullOrEmpty(childNorm) || string.IsNullOrEmpty(rootNorm)) return false;
    if (string.Equals(childNorm, rootNorm, StringComparison.Ordinal)) return true;
    return childNorm.StartsWith(rootNorm + "\\\\", StringComparison.Ordinal);
  }

  private static string[] GetCandidateHomeDirs() {
    var set = new HashSet<string>(StringComparer.Ordinal);
    string[] raw = new string[] {
      Environment.GetEnvironmentVariable("COBYTE_TUNNEL_HOME_DIR"),
      Environment.GetEnvironmentVariable("USERPROFILE"),
      Environment.GetEnvironmentVariable("HOME"),
      Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)
    };
    for (int i = 0; i < raw.Length; i++) {
      if (!string.IsNullOrWhiteSpace(raw[i])) {
        string norm = NormalizePath(raw[i]);
        if (!string.IsNullOrEmpty(norm)) set.Add(norm);
      }
    }
    var arr = new string[set.Count];
    set.CopyTo(arr);
    return arr;
  }

  private static bool IsForbiddenLegacyNormalizedPath(string normPath) {
    if (string.IsNullOrEmpty(normPath)) return false;
    string[] homes = GetCandidateHomeDirs();
    string[] legacyNames = new string[] { ".t3", ".t3-plus", ".bytedock" };
    for (int i = 0; i < homes.Length; i++) {
      for (int j = 0; j < legacyNames.Length; j++) {
        string legacyRoot = homes[i] + "\\\\" + legacyNames[j];
        if (IsWithinNormalizedRoot(normPath, legacyRoot)) return true;
      }
    }
    return false;
  }

  private static string ResolveFinalPathForExisting(string existingPath) {
    var sa = new SECURITY_ATTRIBUTES();
    sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
    sa.lpSecurityDescriptor = IntPtr.Zero;
    sa.bInheritHandle = 0;
    IntPtr h = CreateFileW(existingPath, 0, FILE_SHARE_ALL, ref sa, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, IntPtr.Zero);
    if (h == INVALID_HANDLE_VALUE) return existingPath;
    try {
      var sb = new StringBuilder(32768);
      uint len = GetFinalPathNameByHandleW(h, sb, (uint)sb.Capacity, 0);
      if (len == 0 || len >= (uint)sb.Capacity) return existingPath;
      string finalPath = sb.ToString(0, (int)len);
      if (finalPath.StartsWith(@"\\\\?\\UNC\\", StringComparison.OrdinalIgnoreCase)) {
        return @"\\\\" + finalPath.Substring(8);
      }
      if (finalPath.StartsWith(@"\\\\?\\", StringComparison.Ordinal)) {
        return finalPath.Substring(4);
      }
      return finalPath;
    } finally {
      CloseHandle(h);
    }
  }

  private static string ResolveLongestExistingRealpath(string targetPath) {
    string current = Path.GetFullPath(targetPath);
    var suffix = new List<string>();
    while (true) {
      uint attrs = GetFileAttributesW(current);
      if (attrs != INVALID_FILE_ATTRIBUTES) {
        string baseReal = ResolveFinalPathForExisting(current);
        for (int i = suffix.Count - 1; i >= 0; i--) {
          baseReal = Path.Combine(baseReal, suffix[i]);
        }
        return baseReal;
      }
      string parent = Path.GetDirectoryName(current);
      if (string.IsNullOrEmpty(parent) || string.Equals(parent, current, StringComparison.OrdinalIgnoreCase)) {
        return Path.GetFullPath(targetPath);
      }
      suffix.Add(Path.GetFileName(current));
      current = parent;
    }
  }

  public static void AssertSafePathNoReparseChain(string targetPath, string field) {
    if (string.IsNullOrWhiteSpace(targetPath)) {
      throw new UnauthorizedAccessException("Empty tunnel path (" + field + ").");
    }
    string full = Path.GetFullPath(targetPath);
    if (IsForbiddenLegacyNormalizedPath(NormalizePath(full))) {
      throw new UnauthorizedAccessException("Refusing legacy directory path (" + field + "): " + targetPath);
    }
    string root = Path.GetPathRoot(full);
    if (string.IsNullOrEmpty(root)) {
      throw new UnauthorizedAccessException("Unrooted tunnel path (" + field + "): " + targetPath);
    }
    string tail = full.Substring(root.Length);
    string[] parts = tail.Split(new char[] { '\\\\', '/' }, StringSplitOptions.RemoveEmptyEntries);
    string cursor = root;
    for (int i = 0; i < parts.Length; i++) {
      cursor = Path.Combine(cursor, parts[i]);
      uint attrs = GetFileAttributesW(cursor);
      if (attrs == INVALID_FILE_ATTRIBUTES) {
        break;
      }
      if ((attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
        throw new UnauthorizedAccessException("Refusing symlink/junction reparse point (" + field + "): " + cursor);
      }
    }
    string realNorm = NormalizePath(ResolveLongestExistingRealpath(full));
    if (IsForbiddenLegacyNormalizedPath(realNorm)) {
      throw new UnauthorizedAccessException("Refusing legacy realpath target (" + field + "): " + targetPath);
    }
  }

  public static void AssertSafeWorkspaceSubpath(string rootDir, string targetPath, string field) {
    AssertSafePathNoReparseChain(rootDir, field);
    AssertSafePathNoReparseChain(targetPath, field);
    string rootNorm = NormalizePath(rootDir);
    string targetNorm = NormalizePath(targetPath);
    if (!IsWithinNormalizedRoot(targetNorm, rootNorm)) {
      throw new UnauthorizedAccessException("Tunnel subpath escapes workspace root (" + field + "): " + targetPath);
    }
    string realRoot = NormalizePath(ResolveLongestExistingRealpath(rootDir));
    string realTarget = NormalizePath(ResolveLongestExistingRealpath(targetPath));
    if (!IsWithinNormalizedRoot(realTarget, realRoot)) {
      throw new UnauthorizedAccessException("Tunnel subpath realpath escapes workspace root (" + field + "): " + targetPath);
    }
  }

  public static void AssertSafeWorkspace(string rootDir) {
    string[] subpaths = new string[] {
      rootDir,
      Path.Combine(rootDir, "bin"),
      Path.Combine(rootDir, "config"),
      Path.Combine(rootDir, "logs"),
      Path.Combine(rootDir, "config", "hysteria.yaml"),
      Path.Combine(rootDir, "config", "frpc.toml"),
      Path.Combine(rootDir, "tunnel-meta.json"),
      Path.Combine(rootDir, "tunnel-meta.json.tmp"),
      Path.Combine(rootDir, ".control.lock"),
      Path.Combine(rootDir, ".supervisor.alive.lock"),
      Path.Combine(rootDir, ".supervisor.json"),
      Path.Combine(rootDir, ".supervisor.json.tmp"),
      Path.Combine(rootDir, ".supervisor-state.json"),
      Path.Combine(rootDir, ".supervisor-state.json.tmp"),
      Path.Combine(rootDir, ".runtime-children.json"),
      Path.Combine(rootDir, ".runtime-children.json.tmp"),
      Path.Combine(rootDir, ".supervisor.initialized"),
      Path.Combine(rootDir, ".supervisor.initialized.tmp"),
      Path.Combine(rootDir, "cobyte-tunnel.ps1"),
      Path.Combine(rootDir, "cobyte-tunnel.cmd"),
      Path.Combine(rootDir, "cobyte-tunnel.sh"),
      Path.Combine(rootDir, "logs", "cobyte-tunnel.log"),
      Path.Combine(rootDir, "logs", "t3-tunnel.log"),
      Path.Combine(rootDir, "logs", "hysteria.log"),
      Path.Combine(rootDir, "logs", "hysteria.err.log"),
      Path.Combine(rootDir, "logs", "frpc.log"),
      Path.Combine(rootDir, "logs", "frpc.err.log"),
      Path.Combine(rootDir, "logs", "ssh-fwd.log"),
      Path.Combine(rootDir, "logs", "ssh-fwd.err.log")
    };
    for (int i = 0; i < subpaths.Length; i++) {
      AssertSafeWorkspaceSubpath(rootDir, subpaths[i], "workspace");
    }
  }

  public static IntPtr CreateKillOnCloseJob() {
    IntPtr hJob = CreateJobObjectW(IntPtr.Zero, null);
    if (hJob == IntPtr.Zero) {
      throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateJobObjectW failed");
    }
    var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    uint size = (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
    if (!SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, ref info, size)) {
      int err = Marshal.GetLastWin32Error();
      CloseHandle(hJob);
      throw new Win32Exception(err, "SetInformationJobObject failed");
    }
    return hJob;
  }

  public static string GetCreationFileTime(IntPtr hProcess) {
    FILETIME creation, exit, kernel, user;
    if (!GetProcessTimes(hProcess, out creation, out exit, out kernel, out user)) {
      throw new Win32Exception(Marshal.GetLastWin32Error(), "GetProcessTimes failed");
    }
    ulong ft = ((ulong)creation.dwHighDateTime << 32) | (ulong)creation.dwLowDateTime;
    return ft.ToString(CultureInfo.InvariantCulture);
  }

  public static string GetImagePath(IntPtr hProcess) {
    uint cap = 32768;
    var sb = new StringBuilder((int)cap);
    if (!QueryFullProcessImageNameW(hProcess, 0, sb, ref cap)) {
      throw new Win32Exception(Marshal.GetLastWin32Error(), "QueryFullProcessImageNameW failed");
    }
    return NormalizePath(sb.ToString(0, (int)cap));
  }

  public static string GetCurrentCreationFileTime() {
    return GetCreationFileTime(GetCurrentProcess());
  }

  public static string GetCurrentImagePath() {
    return GetImagePath(GetCurrentProcess());
  }

  public static SpawnedProcessInfo SpawnInJobSuspended(
    IntPtr jobHandle,
    string filePath,
    string argsString,
    string workingDir,
    string stdoutPath,
    string stderrPath
  ) {
    if (jobHandle == IntPtr.Zero || jobHandle == INVALID_HANDLE_VALUE) {
      throw new InvalidOperationException("Invalid Job Object handle; refusing unsupervised spawn.");
    }
    AssertSafeWorkspaceSubpath(workingDir, stdoutPath, "stdoutLog");
    AssertSafeWorkspaceSubpath(workingDir, stderrPath, "stderrLog");

    var sa = new SECURITY_ATTRIBUTES();
    sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
    sa.lpSecurityDescriptor = IntPtr.Zero;
    sa.bInheritHandle = 1;

    IntPtr hIn = INVALID_HANDLE_VALUE;
    IntPtr hOut = INVALID_HANDLE_VALUE;
    IntPtr hErr = INVALID_HANDLE_VALUE;
    IntPtr attrList = IntPtr.Zero;
    IntPtr jobPtr = IntPtr.Zero;
    IntPtr handleArrayPtr = IntPtr.Zero;
    bool attrInitialized = false;

    try {
      hIn = CreateFileW("NUL", GENERIC_READ, FILE_SHARE_ALL, ref sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
      if (hIn == INVALID_HANDLE_VALUE) throw new Win32Exception(Marshal.GetLastWin32Error(), "Open NUL failed");

      hOut = CreateFileW(stdoutPath, FILE_APPEND_DATA | SYNCHRONIZE, FILE_SHARE_ALL, ref sa, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
      if (hOut == INVALID_HANDLE_VALUE) throw new Win32Exception(Marshal.GetLastWin32Error(), "Open stdout log failed");

      bool sameErr = string.Equals(NormalizePath(stdoutPath), NormalizePath(stderrPath), StringComparison.Ordinal);
      if (sameErr) {
        hErr = hOut;
      } else {
        hErr = CreateFileW(stderrPath, FILE_APPEND_DATA | SYNCHRONIZE, FILE_SHARE_ALL, ref sa, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
        if (hErr == INVALID_HANDLE_VALUE) throw new Win32Exception(Marshal.GetLastWin32Error(), "Open stderr log failed");
      }

      IntPtr attrSize = IntPtr.Zero;
      InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref attrSize);
      attrList = Marshal.AllocHGlobal(attrSize);
      if (!InitializeProcThreadAttributeList(attrList, 2, 0, ref attrSize)) {
        throw new Win32Exception(Marshal.GetLastWin32Error(), "InitializeProcThreadAttributeList failed");
      }
      attrInitialized = true;

      jobPtr = Marshal.AllocHGlobal(IntPtr.Size);
      Marshal.WriteIntPtr(jobPtr, jobHandle);
      if (!UpdateProcThreadAttribute(attrList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, jobPtr, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero)) {
        throw new Win32Exception(Marshal.GetLastWin32Error(), "UpdateProcThreadAttribute(JOB_LIST) failed");
      }

      IntPtr[] inheritedHandles = sameErr ? new IntPtr[] { hIn, hOut } : new IntPtr[] { hIn, hOut, hErr };
      handleArrayPtr = Marshal.AllocHGlobal(IntPtr.Size * inheritedHandles.Length);
      for (int i = 0; i < inheritedHandles.Length; i++) {
        Marshal.WriteIntPtr(handleArrayPtr, i * IntPtr.Size, inheritedHandles[i]);
      }
      if (!UpdateProcThreadAttribute(attrList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handleArrayPtr, (IntPtr)(IntPtr.Size * inheritedHandles.Length), IntPtr.Zero, IntPtr.Zero)) {
        throw new Win32Exception(Marshal.GetLastWin32Error(), "UpdateProcThreadAttribute(HANDLE_LIST) failed");
      }

      var siEx = new STARTUPINFOEXW();
      siEx.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEXW));
      siEx.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
      siEx.StartupInfo.hStdInput = hIn;
      siEx.StartupInfo.hStdOutput = hOut;
      siEx.StartupInfo.hStdError = hErr;
      siEx.lpAttributeList = attrList;

      string fullCmd = string.IsNullOrEmpty(argsString)
        ? "\\"" + filePath + "\\""
        : "\\"" + filePath + "\\" " + argsString;
      var cmdBuilder = new StringBuilder(fullCmd);

      PROCESS_INFORMATION pi;
      uint flags = EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_NO_WINDOW;
      bool ok = CreateProcessW(filePath, cmdBuilder, IntPtr.Zero, IntPtr.Zero, true, flags, IntPtr.Zero, workingDir, ref siEx, out pi);
      if (!ok) {
        int err = Marshal.GetLastWin32Error();
        throw new Win32Exception(err, "CreateProcessW failed (Win32=" + err + "): " + new Win32Exception(err).Message);
      }

      var spawned = new SpawnedProcessInfo((int)pi.dwProcessId, "", "", pi.hProcess, pi.hThread);
      spawned.InheritedHandleRoles = sameErr
        ? new string[] { "NUL:stdin", "log:stdout" }
        : new string[] { "NUL:stdin", "log:stdout", "log:stderr" };
      spawned.InheritedHandleListContainsJobOrLock = false;
      for (int i = 0; i < inheritedHandles.Length; i++) {
        if (inheritedHandles[i] == jobHandle) {
          spawned.InheritedHandleListContainsJobOrLock = true;
        }
      }
      try {
        spawned.CreationFileTime = GetCreationFileTime(pi.hProcess);
        spawned.ImagePath = GetImagePath(pi.hProcess);
        return spawned;
      } catch {
        spawned.TerminateAndCloseAll(2000);
        throw;
      }
    } finally {
      if (attrInitialized) DeleteProcThreadAttributeList(attrList);
      if (attrList != IntPtr.Zero) Marshal.FreeHGlobal(attrList);
      if (jobPtr != IntPtr.Zero) Marshal.FreeHGlobal(jobPtr);
      if (handleArrayPtr != IntPtr.Zero) Marshal.FreeHGlobal(handleArrayPtr);
      if (hErr != INVALID_HANDLE_VALUE && hErr != hOut) CloseHandle(hErr);
      if (hOut != INVALID_HANDLE_VALUE) CloseHandle(hOut);
      if (hIn != INVALID_HANDLE_VALUE) CloseHandle(hIn);
    }
  }

  // 3-state identity check: "alive_match" | "exited_or_reused" | "unknown".
  public static string CheckProcessAliveIdentity(int pid, string expectedCreationFileTime, string expectedImagePath) {
    if (pid <= 0 || string.IsNullOrEmpty(expectedCreationFileTime)) return "unknown";
    IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, false, pid);
    if (h == IntPtr.Zero) {
      int err = Marshal.GetLastWin32Error();
      return err == ERROR_INVALID_PARAMETER ? "exited_or_reused" : "unknown";
    }
    try {
      if (WaitForSingleObject(h, 0) == WAIT_OBJECT_0) return "exited_or_reused";
      string actualFt;
      string actualImg;
      try {
        actualFt = GetCreationFileTime(h);
        actualImg = GetImagePath(h);
      } catch {
        return "unknown";
      }
      if (string.IsNullOrEmpty(actualFt) || string.IsNullOrEmpty(actualImg)) return "unknown";
      if (!string.Equals(actualFt, expectedCreationFileTime, StringComparison.Ordinal)) return "exited_or_reused";
      if (!string.IsNullOrEmpty(expectedImagePath) &&
          !string.Equals(actualImg, NormalizePath(expectedImagePath), StringComparison.Ordinal)) {
        return "exited_or_reused";
      }
      return "alive_match";
    } finally {
      CloseHandle(h);
    }
  }

  // Returns: 0 = exited, 1 = verified & terminated, 2 = verified but timed out, -1 = reused/mismatch (untouched), -2 = access_denied/unknown.
  public static int TerminateVerifiedProcess(int pid, string expectedCreationFileTime, string expectedImagePath, int waitMs) {
    if (pid <= 0 || string.IsNullOrEmpty(expectedCreationFileTime)) return -2;
    IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE, false, pid);
    if (h == IntPtr.Zero) {
      int err = Marshal.GetLastWin32Error();
      return err == ERROR_INVALID_PARAMETER ? 0 : -2;
    }
    try {
      if (WaitForSingleObject(h, 0) == WAIT_OBJECT_0) return 0;
      string actualFt;
      string actualImg;
      try {
        actualFt = GetCreationFileTime(h);
        actualImg = GetImagePath(h);
      } catch {
        return WaitForSingleObject(h, 0) == WAIT_OBJECT_0 ? 0 : -2;
      }
      if (!string.Equals(actualFt, expectedCreationFileTime, StringComparison.Ordinal)) return -1;
      if (!string.IsNullOrEmpty(expectedImagePath) &&
          !string.Equals(actualImg, NormalizePath(expectedImagePath), StringComparison.Ordinal)) {
        return -1;
      }
      if (!TerminateProcess(h, 1)) {
        return WaitForSingleObject(h, 0) == WAIT_OBJECT_0 ? 0 : -2;
      }
      uint w = WaitForSingleObject(h, (uint)Math.Max(0, waitMs));
      return w == WAIT_OBJECT_0 ? 1 : 2;
    } finally {
      CloseHandle(h);
    }
  }

  // Single-handle 3-tuple (pid, creationFileTime, imagePath) check against recorded children:
  // returns 1 if reclaimed, 0 if already exited, 2 if timed out, -1 if unverified/mismatched.
  public static int ReclaimVerifiedListener(int listenerPid, int[] expectedPids, string[] expectedCreationFileTimes, string[] expectedImagePaths, int waitMs) {
    if (listenerPid <= 0 || expectedPids == null || expectedCreationFileTimes == null || expectedImagePaths == null) return -1;
    int count = Math.Min(expectedPids.Length, Math.Min(expectedCreationFileTimes.Length, expectedImagePaths.Length));
    if (count == 0) return -1;
    bool pidPresent = false;
    for (int i = 0; i < count; i++) {
      if (expectedPids[i] == listenerPid) { pidPresent = true; break; }
    }
    if (!pidPresent) return -1;
    IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE, false, listenerPid);
    if (h == IntPtr.Zero) {
      return Marshal.GetLastWin32Error() == ERROR_INVALID_PARAMETER ? 0 : -1;
    }
    try {
      if (WaitForSingleObject(h, 0) == WAIT_OBJECT_0) return 0;
      string actualFt;
      string actualImg;
      try {
        actualFt = GetCreationFileTime(h);
        actualImg = GetImagePath(h);
      } catch {
        return -1;
      }
      bool matched = false;
      for (int i = 0; i < count; i++) {
        if (expectedPids[i] == listenerPid &&
            !string.IsNullOrEmpty(expectedCreationFileTimes[i]) &&
            !string.IsNullOrEmpty(expectedImagePaths[i]) &&
            string.Equals(actualFt, expectedCreationFileTimes[i], StringComparison.Ordinal) &&
            string.Equals(actualImg, NormalizePath(expectedImagePaths[i]), StringComparison.Ordinal)) {
          matched = true;
          break;
        }
      }
      if (!matched) return -1;
      if (!TerminateProcess(h, 1)) {
        return WaitForSingleObject(h, 0) == WAIT_OBJECT_0 ? 0 : -1;
      }
      uint w = WaitForSingleObject(h, (uint)Math.Max(0, waitMs));
      return w == WAIT_OBJECT_0 ? 1 : 2;
    } finally {
      CloseHandle(h);
    }
  }

  public static int[] GetListeningPidsForPort(int port) {
    int bufLen = 0;
    GetExtendedTcpTable(IntPtr.Zero, ref bufLen, true, 2, 3, 0);
    if (bufLen <= 0) return new int[0];
    IntPtr buf = Marshal.AllocHGlobal(bufLen);
    try {
      uint res = GetExtendedTcpTable(buf, ref bufLen, true, 2, 3, 0);
      if (res != 0) return new int[0];
      int count = Marshal.ReadInt32(buf);
      uint targetPortNet = (uint)(((port & 0xFF) << 8) | ((port >> 8) & 0xFF));
      var pids = new HashSet<int>();
      // MIB_TCPROW_OWNER_PID: state(4), localAddr(4), localPort(4), remoteAddr(4), remotePort(4), owningPid(4) = 24 bytes
      IntPtr rowPtr = IntPtr.Add(buf, 4);
      for (int i = 0; i < count; i++) {
        uint localPort = (uint)Marshal.ReadInt32(rowPtr, 8) & 0xFFFF;
        int owningPid = Marshal.ReadInt32(rowPtr, 20);
        if (localPort == targetPortNet && owningPid > 4) {
          pids.Add(owningPid);
        }
        rowPtr = IntPtr.Add(rowPtr, 24);
      }
      var result = new int[pids.Count];
      pids.CopyTo(result);
      return result;
    } finally {
      Marshal.FreeHGlobal(buf);
    }
  }

  public static bool IsProcessHandleExited(IntPtr hProcess, out int exitCode) {
    exitCode = 0;
    if (hProcess == IntPtr.Zero || hProcess == INVALID_HANDLE_VALUE) return true;
    if (WaitForSingleObject(hProcess, 0) != WAIT_OBJECT_0) return false;
    uint code;
    if (GetExitCodeProcess(hProcess, out code)) exitCode = unchecked((int)code);
    return true;
  }

  public static void TerminateHandle(IntPtr hProcess, int waitMs) {
    if (hProcess == IntPtr.Zero || hProcess == INVALID_HANDLE_VALUE) return;
    if (WaitForSingleObject(hProcess, 0) != WAIT_OBJECT_0) {
      TerminateProcess(hProcess, 1);
      WaitForSingleObject(hProcess, (uint)Math.Max(0, waitMs));
    }
  }

  public static void CloseHandleSafe(IntPtr h) {
    if (h != IntPtr.Zero && h != INVALID_HANDLE_VALUE) {
      CloseHandle(h);
    }
  }

  public static void AtomicWriteAllText(string rootDir, string targetPath, string content) {
    string tmpPath = targetPath + ".tmp";
    AssertSafeWorkspaceSubpath(rootDir, targetPath, "atomicWrite");
    AssertSafeWorkspaceSubpath(rootDir, tmpPath, "atomicWriteTmp");
    byte[] bytes = new UTF8Encoding(false).GetBytes(content);
    using (var fs = new FileStream(tmpPath, FileMode.Create, FileAccess.Write, FileShare.None)) {
      fs.Write(bytes, 0, bytes.Length);
      fs.Flush(true);
    }
    if (!MoveFileExW(tmpPath, targetPath, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
      int err = Marshal.GetLastWin32Error();
      try { File.Delete(tmpPath); } catch {}
      throw new Win32Exception(err, "MoveFileExW failed");
    }
  }

  public static bool IsNamedMutexHeld(string name) {
    IntPtr h = OpenMutexW(SYNCHRONIZE | MUTEX_MODIFY_STATE, false, name);
    if (h == IntPtr.Zero) {
      int err = Marshal.GetLastWin32Error();
      return err == 5;
    }
    try {
      uint w = WaitForSingleObject(h, 0);
      if (w == WAIT_OBJECT_0 || w == WAIT_ABANDONED) {
        ReleaseMutex(h);
        return false;
      }
      return true;
    } finally {
      CloseHandle(h);
    }
  }

  public static FileStream TryAcquireAliveLock(string rootDir, string lockPath) {
    AssertSafeWorkspaceSubpath(rootDir, lockPath, "aliveLock");
    try {
      return new FileStream(lockPath, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
    } catch (IOException) {
      return null;
    } catch (UnauthorizedAccessException) {
      return null;
    }
  }

  public static bool IsAliveLockHeld(string rootDir, string lockPath) {
    AssertSafeWorkspaceSubpath(rootDir, lockPath, "aliveLock");
    if (!File.Exists(lockPath)) return false;
    try {
      using (var fs = new FileStream(lockPath, FileMode.Open, FileAccess.ReadWrite, FileShare.None)) {
        return false;
      }
    } catch (IOException) {
      return true;
    } catch (UnauthorizedAccessException) {
      return true;
    }
  }

  public static Mutex TryAcquireLifetimeMutex(string name) {
    var m = new Mutex(false, name);
    try {
      bool acquired = false;
      try {
        acquired = m.WaitOne(0, false);
      } catch (AbandonedMutexException) {
        acquired = true;
      }
      if (!acquired) {
        m.Dispose();
        return null;
      }
      return m;
    } catch {
      m.Dispose();
      return null;
    }
  }
}

public sealed class StrictSupervisorState {
  public bool Paused;
  public long ConsecutiveFailures;
  public double NextRetryAtMs;
  public string ConfigFingerprint;
  public long ConsecutiveAuthFailures;
  public string CircuitOpenReason;
  public string StopRequestedInstance;
}

public sealed class StrictRuntimeChild {
  public string Role;
  public long Pid;
  public string CreationFileTime;
  public string ImagePath;
}

public sealed class StrictRuntimeChildren {
  public bool HasSupervisor;
  public long SupervisorPid;
  public string SupervisorCreationFileTime;
  public string SupervisorImagePath;
  public StrictRuntimeChild[] Children;
}

public sealed class StrictTunnelMeta {
  public string HealthUrl;
  public bool AllowLegacyEnvironmentFallback;
  public string ExpectedEnvironmentId;
  public bool HasMode;
  public string Mode;
  public bool HasRemotePort;
  public int RemotePort;
  public bool HasLocalPort;
  public int LocalPort;
  public bool HasSshTarget;
  public string SshTarget;
}

public static class StrictJson {
  private const long MAX_SAFE_INTEGER = 9007199254740991L;

  private sealed class Parser {
    private readonly string _src;
    private int _pos;

    public Parser(string src) {
      _src = src;
      _pos = 0;
    }

    public object ParseRoot() {
      SkipWs();
      if (_pos >= _src.Length) throw new FormatException("Empty JSON input.");
      object val = ParseValue();
      SkipWs();
      if (_pos != _src.Length) throw new FormatException("Unexpected trailing characters in JSON.");
      return val;
    }

    private void SkipWs() {
      while (_pos < _src.Length) {
        char c = _src[_pos];
        if (c == ' ' || c == (char)0x09 || c == (char)0x0A || c == (char)0x0D) {
          _pos++;
        } else {
          break;
        }
      }
    }

    private object ParseValue() {
      SkipWs();
      if (_pos >= _src.Length) throw new FormatException("Unexpected end of JSON.");
      char c = _src[_pos];
      if (c == '{') return ParseObject();
      if (c == '[') return ParseArray();
      if (c == (char)0x22) return ParseString();
      if (c == 't') return ParseLiteral("true", true);
      if (c == 'f') return ParseLiteral("false", false);
      if (c == 'n') return ParseLiteral("null", null);
      if (c == '-' || (c >= '0' && c <= '9')) return ParseNumber();
      throw new FormatException("Unexpected JSON token at position " + _pos);
    }

    private object ParseLiteral(string literal, object result) {
      if (_pos + literal.Length > _src.Length) throw new FormatException("Truncated JSON literal.");
      for (int i = 0; i < literal.Length; i++) {
        if (_src[_pos + i] != literal[i]) throw new FormatException("Invalid JSON literal.");
      }
      _pos += literal.Length;
      return result;
    }

    private Dictionary<string, object> ParseObject() {
      _pos++; // '{'
      var dict = new Dictionary<string, object>(StringComparer.Ordinal);
      SkipWs();
      if (_pos < _src.Length && _src[_pos] == '}') {
        _pos++;
        return dict;
      }
      while (true) {
        SkipWs();
        if (_pos >= _src.Length || _src[_pos] != (char)0x22) {
          throw new FormatException("Expected JSON string key.");
        }
        string key = ParseString();
        SkipWs();
        if (_pos >= _src.Length || _src[_pos] != ':') {
          throw new FormatException("Expected ':' after JSON object key.");
        }
        _pos++;
        object val = ParseValue();
        dict[key] = val;
        SkipWs();
        if (_pos >= _src.Length) throw new FormatException("Unterminated JSON object.");
        char next = _src[_pos];
        if (next == '}') {
          _pos++;
          return dict;
        }
        if (next != ',') throw new FormatException("Expected ',' or '}' in JSON object.");
        _pos++;
      }
    }

    private List<object> ParseArray() {
      _pos++; // '['
      var list = new List<object>();
      SkipWs();
      if (_pos < _src.Length && _src[_pos] == ']') {
        _pos++;
        return list;
      }
      while (true) {
        list.Add(ParseValue());
        SkipWs();
        if (_pos >= _src.Length) throw new FormatException("Unterminated JSON array.");
        char next = _src[_pos];
        if (next == ']') {
          _pos++;
          return list;
        }
        if (next != ',') throw new FormatException("Expected ',' or ']' in JSON array.");
        _pos++;
      }
    }

    private string ParseString() {
      _pos++; // '"'
      var sb = new StringBuilder();
      while (_pos < _src.Length) {
        char c = _src[_pos++];
        if (c == (char)0x22) return sb.ToString();
        if (c < (char)0x20) throw new FormatException("Unescaped control character in JSON string.");
        if (c == (char)0x5C) {
          if (_pos >= _src.Length) throw new FormatException("Unterminated escape in JSON string.");
          char esc = _src[_pos++];
          if (esc == (char)0x22) sb.Append((char)0x22);
          else if (esc == (char)0x5C) sb.Append((char)0x5C);
          else if (esc == '/') sb.Append('/');
          else if (esc == 'b') sb.Append((char)0x08);
          else if (esc == 'f') sb.Append((char)0x0C);
          else if (esc == 'n') sb.Append((char)0x0A);
          else if (esc == 'r') sb.Append((char)0x0D);
          else if (esc == 't') sb.Append((char)0x09);
          else if (esc == 'u') {
            if (_pos + 4 > _src.Length) throw new FormatException("Invalid unicode escape in JSON string.");
            int code = 0;
            for (int i = 0; i < 4; i++) {
              char h = _src[_pos++];
              int v;
              if (h >= '0' && h <= '9') v = h - '0';
              else if (h >= 'a' && h <= 'f') v = 10 + (h - 'a');
              else if (h >= 'A' && h <= 'F') v = 10 + (h - 'A');
              else throw new FormatException("Invalid hex digit in unicode escape.");
              code = (code << 4) | v;
            }
            sb.Append((char)code);
          } else {
            throw new FormatException("Invalid escape character in JSON string.");
          }
        } else {
          sb.Append(c);
        }
      }
      throw new FormatException("Unterminated JSON string.");
    }

    private object ParseNumber() {
      int start = _pos;
      bool isFloat = false;
      if (_src[_pos] == '-') _pos++;
      if (_pos >= _src.Length) throw new FormatException("Invalid JSON number.");
      if (_src[_pos] == '0') {
        _pos++;
        if (_pos < _src.Length && _src[_pos] >= '0' && _src[_pos] <= '9') {
          throw new FormatException("Leading zero in JSON number.");
        }
      } else if (_src[_pos] >= '1' && _src[_pos] <= '9') {
        while (_pos < _src.Length && _src[_pos] >= '0' && _src[_pos] <= '9') _pos++;
      } else {
        throw new FormatException("Invalid JSON number.");
      }
      if (_pos < _src.Length && _src[_pos] == '.') {
        isFloat = true;
        _pos++;
        if (_pos >= _src.Length || _src[_pos] < '0' || _src[_pos] > '9') {
          throw new FormatException("Invalid fractional JSON number.");
        }
        while (_pos < _src.Length && _src[_pos] >= '0' && _src[_pos] <= '9') _pos++;
      }
      if (_pos < _src.Length && (_src[_pos] == 'e' || _src[_pos] == 'E')) {
        isFloat = true;
        _pos++;
        if (_pos < _src.Length && (_src[_pos] == '+' || _src[_pos] == '-')) _pos++;
        if (_pos >= _src.Length || _src[_pos] < '0' || _src[_pos] > '9') {
          throw new FormatException("Invalid exponent in JSON number.");
        }
        while (_pos < _src.Length && _src[_pos] >= '0' && _src[_pos] <= '9') _pos++;
      }
      string token = _src.Substring(start, _pos - start);
      if (!isFloat) {
        long lval;
        if (long.TryParse(token, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out lval)) {
          return lval;
        }
      }
      double dval;
      if (!double.TryParse(token, NumberStyles.Float, CultureInfo.InvariantCulture, out dval) || double.IsNaN(dval) || double.IsInfinity(dval)) {
        throw new FormatException("JSON number out of range.");
      }
      return dval;
    }
  }

  public static object Parse(string raw) {
    if (string.IsNullOrWhiteSpace(raw)) throw new FormatException("Empty JSON input.");
    return new Parser(raw).ParseRoot();
  }

  public static Dictionary<string, object> ParseObject(string raw) {
    object parsed = Parse(raw);
    var dict = parsed as Dictionary<string, object>;
    if (dict == null) throw new FormatException("JSON root must be an object.");
    return dict;
  }

  public static bool TryGetNonNegSafeInt64(object val, out long result) {
    result = 0;
    if (val is long) {
      long l = (long)val;
      if (l >= 0 && l <= MAX_SAFE_INTEGER) { result = l; return true; }
      return false;
    }
    if (val is double) {
      double d = (double)val;
      if (!double.IsNaN(d) && !double.IsInfinity(d) && d >= 0.0 && d <= (double)MAX_SAFE_INTEGER && Math.Floor(d) == d) {
        result = (long)d;
        return true;
      }
    }
    return false;
  }

  public static bool TryGetNonNegFiniteDouble(object val, out double result) {
    result = 0;
    if (val is long) {
      long l = (long)val;
      if (l >= 0) { result = (double)l; return true; }
      return false;
    }
    if (val is double) {
      double d = (double)val;
      if (!double.IsNaN(d) && !double.IsInfinity(d) && d >= 0.0) { result = d; return true; }
    }
    return false;
  }

  private static string EscapeJsonString(string s) {
    if (s == null) return "null";
    var sb = new StringBuilder(s.Length + 2);
    sb.Append((char)0x22);
    for (int i = 0; i < s.Length; i++) {
      char c = s[i];
      if (c == (char)0x22) { sb.Append((char)0x5C); sb.Append((char)0x22); }
      else if (c == (char)0x5C) { sb.Append((char)0x5C); sb.Append((char)0x5C); }
      else if (c == (char)0x08) { sb.Append((char)0x5C); sb.Append('b'); }
      else if (c == (char)0x0C) { sb.Append((char)0x5C); sb.Append('f'); }
      else if (c == (char)0x0A) { sb.Append((char)0x5C); sb.Append('n'); }
      else if (c == (char)0x0D) { sb.Append((char)0x5C); sb.Append('r'); }
      else if (c == (char)0x09) { sb.Append((char)0x5C); sb.Append('t'); }
      else if (c < (char)0x20) { sb.Append((char)0x5C); sb.Append('u'); sb.Append(((int)c).ToString("x4", CultureInfo.InvariantCulture)); }
      else sb.Append(c);
    }
    sb.Append((char)0x22);
    return sb.ToString();
  }

  public static bool IsValidEnvironmentHealthJson(string raw) {
    return IsValidEnvironmentHealthJson(raw, "", false);
  }

  public static bool IsValidEnvironmentHealthJson(string raw, string expectedEnvironmentId, bool isLegacyEndpoint) {
    try {
      var obj = ParseObject(raw);
      object okVal;
      if (obj.TryGetValue("ok", out okVal) && okVal is bool && !(bool)okVal) {
        return false;
      }
      object envVal;
      if (!obj.TryGetValue("environmentId", out envVal) || !(envVal is string)) {
        return false;
      }
      string envId = ((string)envVal).Trim();
      if (string.IsNullOrEmpty(envId)) {
        return false;
      }
      if (!isLegacyEndpoint) {
        object svVal;
        if (!obj.TryGetValue("serverVersion", out svVal) || !(svVal is string) || string.IsNullOrWhiteSpace((string)svVal)) {
          return false;
        }
        object platVal;
        var platObj = obj.TryGetValue("platform", out platVal) ? (platVal as Dictionary<string, object>) : null;
        if (platObj == null) {
          return false;
        }
        object osVal, archVal;
        if (!platObj.TryGetValue("os", out osVal) || !(osVal is string) || string.IsNullOrWhiteSpace((string)osVal)) {
          return false;
        }
        if (!platObj.TryGetValue("arch", out archVal) || !(archVal is string) || string.IsNullOrWhiteSpace((string)archVal)) {
          return false;
        }
      }
      if (!string.IsNullOrWhiteSpace(expectedEnvironmentId)) {
        if (!string.Equals(envId, expectedEnvironmentId.Trim(), StringComparison.Ordinal)) {
          return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  public static StrictSupervisorState ValidateSupervisorState(string raw) {
    var obj = ParseObject(raw);
    object vPaused, vFail, vNext, vFp, vAuth, vCircuit;
    if (!obj.TryGetValue("paused", out vPaused) || !(vPaused is bool)) throw new FormatException("Invalid paused");
    long failures;
    if (!obj.TryGetValue("consecutiveFailures", out vFail) || !TryGetNonNegSafeInt64(vFail, out failures)) throw new FormatException("Invalid consecutiveFailures");
    double nextRetry;
    if (!obj.TryGetValue("nextRetryAtMs", out vNext) || !TryGetNonNegFiniteDouble(vNext, out nextRetry)) throw new FormatException("Invalid nextRetryAtMs");
    if (!obj.TryGetValue("configFingerprint", out vFp) || !(vFp is string)) throw new FormatException("Invalid configFingerprint");
    long authFailures;
    if (!obj.TryGetValue("consecutiveAuthFailures", out vAuth) || !TryGetNonNegSafeInt64(vAuth, out authFailures)) throw new FormatException("Invalid consecutiveAuthFailures");
    if (!obj.TryGetValue("circuitOpenReason", out vCircuit)) throw new FormatException("Missing circuitOpenReason");
    string circuitReason = null;
    if (vCircuit != null) {
      if (!(vCircuit is string) || ((string)vCircuit).Length == 0) throw new FormatException("Invalid circuitOpenReason");
      circuitReason = (string)vCircuit;
    }
    string stopReq = null;
    object vStopReq;
    if (obj.TryGetValue("stopRequestedInstance", out vStopReq) && vStopReq != null) {
      if (!(vStopReq is string) || string.IsNullOrWhiteSpace((string)vStopReq)) throw new FormatException("Invalid stopRequestedInstance");
      stopReq = ((string)vStopReq).Trim();
    }
    return new StrictSupervisorState {
      Paused = (bool)vPaused,
      ConsecutiveFailures = failures,
      NextRetryAtMs = nextRetry,
      ConfigFingerprint = (string)vFp,
      ConsecutiveAuthFailures = authFailures,
      CircuitOpenReason = circuitReason,
      StopRequestedInstance = stopReq
    };
  }

  public static string SerializeSupervisorState(bool paused, long consecutiveFailures, double nextRetryAtMs, string configFingerprint, long consecutiveAuthFailures, string circuitOpenReason, string stopRequestedInstance) {
    string nextRetryStr = (Math.Floor(nextRetryAtMs) == nextRetryAtMs && nextRetryAtMs <= (double)MAX_SAFE_INTEGER)
      ? ((long)nextRetryAtMs).ToString(CultureInfo.InvariantCulture)
      : nextRetryAtMs.ToString("R", CultureInfo.InvariantCulture);
    string q = ((char)0x22).ToString();
    string nl = ((char)0x0A).ToString();
    return "{" + nl +
      "  " + q + "paused" + q + ": " + (paused ? "true" : "false") + "," + nl +
      "  " + q + "consecutiveFailures" + q + ": " + consecutiveFailures.ToString(CultureInfo.InvariantCulture) + "," + nl +
      "  " + q + "nextRetryAtMs" + q + ": " + nextRetryStr + "," + nl +
      "  " + q + "configFingerprint" + q + ": " + EscapeJsonString(configFingerprint ?? "") + "," + nl +
      "  " + q + "consecutiveAuthFailures" + q + ": " + consecutiveAuthFailures.ToString(CultureInfo.InvariantCulture) + "," + nl +
      "  " + q + "circuitOpenReason" + q + ": " + (string.IsNullOrEmpty(circuitOpenReason) ? "null" : EscapeJsonString(circuitOpenReason)) + "," + nl +
      "  " + q + "stopRequestedInstance" + q + ": " + (string.IsNullOrEmpty(stopRequestedInstance) ? "null" : EscapeJsonString(stopRequestedInstance)) + nl +
      "}";
  }

  private static bool IsValidRole(string role) {
    return string.Equals(role, "hysteria", StringComparison.Ordinal) ||
      string.Equals(role, "forwarder", StringComparison.Ordinal) ||
      string.Equals(role, "frpc", StringComparison.Ordinal) ||
      string.Equals(role, "ssh", StringComparison.Ordinal);
  }

  public static StrictRuntimeChildren ValidateRuntimeChildren(string raw) {
    var obj = ParseObject(raw);
    object vSupPid, vSupFt, vSupImg, vChildren;
    if (!obj.TryGetValue("supervisorPid", out vSupPid) ||
        !obj.TryGetValue("supervisorCreationFileTime", out vSupFt) ||
        !obj.TryGetValue("children", out vChildren)) {
      throw new FormatException("Missing required fields in runtime-children.json");
    }
    bool supBothNull = (vSupPid == null && vSupFt == null);
    long supPid = 0;
    bool supBothValid = TryGetNonNegSafeInt64(vSupPid, out supPid) && supPid > 0 && (vSupFt is string) && !string.IsNullOrWhiteSpace((string)vSupFt);
    if (!supBothNull && !supBothValid) throw new FormatException("Invalid supervisor identity");
    string supImg = null;
    if (obj.TryGetValue("supervisorImagePath", out vSupImg) && vSupImg != null) {
      if (!(vSupImg is string)) throw new FormatException("Invalid supervisorImagePath");
      supImg = (string)vSupImg;
    }
    var arr = vChildren as List<object>;
    if (arr == null) throw new FormatException("children must be an array");
    var list = new List<StrictRuntimeChild>(arr.Count);
    for (int i = 0; i < arr.Count; i++) {
      var item = arr[i] as Dictionary<string, object>;
      if (item == null) throw new FormatException("Child entry must be an object");
      object cRole, cPid, cFt, cImg;
      if (!item.TryGetValue("role", out cRole) || !(cRole is string) || !IsValidRole((string)cRole)) throw new FormatException("Invalid child role");
      long childPid;
      if (!item.TryGetValue("pid", out cPid) || !TryGetNonNegSafeInt64(cPid, out childPid) || childPid <= 0) throw new FormatException("Invalid child pid");
      if (!item.TryGetValue("creationFileTime", out cFt) || !(cFt is string) || string.IsNullOrWhiteSpace((string)cFt)) throw new FormatException("Invalid child creationFileTime");
      if (!item.TryGetValue("imagePath", out cImg) || !(cImg is string) || string.IsNullOrWhiteSpace((string)cImg)) throw new FormatException("Invalid child imagePath");
      list.Add(new StrictRuntimeChild {
        Role = (string)cRole,
        Pid = childPid,
        CreationFileTime = (string)cFt,
        ImagePath = (string)cImg
      });
    }
    return new StrictRuntimeChildren {
      HasSupervisor = supBothValid,
      SupervisorPid = supBothValid ? supPid : 0,
      SupervisorCreationFileTime = supBothValid ? (string)vSupFt : null,
      SupervisorImagePath = supImg,
      Children = list.ToArray()
    };
  }

  public static StrictTunnelMeta ParseTunnelMeta(string raw) {
    var obj = ParseObject(raw);
    var meta = new StrictTunnelMeta();
    object v;
    if (obj.TryGetValue("healthUrl", out v) && v is string) meta.HealthUrl = (string)v;
    if (obj.TryGetValue("allowLegacyEnvironmentFallback", out v) && v is bool) meta.AllowLegacyEnvironmentFallback = (bool)v;
    if (obj.TryGetValue("expectedEnvironmentId", out v) && v is string) meta.ExpectedEnvironmentId = ((string)v).Trim();
    if (obj.TryGetValue("mode", out v) && v is string) {
      string ms = ((string)v).Trim();
      if (string.Equals(ms, "auto", StringComparison.Ordinal) ||
          string.Equals(ms, "frp", StringComparison.Ordinal) ||
          string.Equals(ms, "ssh", StringComparison.Ordinal)) {
        meta.HasMode = true;
        meta.Mode = ms;
      }
    }
    long rp;
    if (obj.TryGetValue("remotePort", out v) && TryGetNonNegSafeInt64(v, out rp) && rp >= 1 && rp <= 65535) {
      meta.HasRemotePort = true;
      meta.RemotePort = (int)rp;
    }
    long lp;
    if (obj.TryGetValue("localPort", out v) && TryGetNonNegSafeInt64(v, out lp) && lp >= 1 && lp <= 65535) {
      meta.HasLocalPort = true;
      meta.LocalPort = (int)lp;
    }
    if (obj.TryGetValue("sshTarget", out v) && v is string) {
      string ss = (string)v;
      if (ss.IndexOf((char)0) < 0 && ss.IndexOf((char)0x0A) < 0 && ss.IndexOf((char)0x0D) < 0 && !string.IsNullOrWhiteSpace(ss)) {
        string trimmed = ss.Trim();
        bool hasWs = false;
        for (int i = 0; i < trimmed.Length; i++) {
          if (char.IsWhiteSpace(trimmed[i])) { hasWs = true; break; }
        }
        if (trimmed.Length > 0 && trimmed[0] != '-' && !hasWs) {
          meta.HasSshTarget = true;
          meta.SshTarget = trimmed;
        }
      }
    }
    return meta;
  }
}
'@
}

# Strict CLI parsing BEFORE touching any directory, log, or lock file.
try {
  $CliOverrides = [StrictCli]::ParseArgs($args)
} catch {
  [Console]::Error.WriteLine("[error] Invalid CLI arguments: $($_.Exception.Message)")
  exit 1
}

# Full root-to-leaf reparse-point & legacy-realpath workspace guard BEFORE creating logs/ or opening any file.
try {
  [CoByteTunnelNative]::AssertSafeWorkspace($RootDir)
} catch {
  [Console]::Error.WriteLine("[error] Unsafe tunnel workspace rejected: $($_.Exception.Message)")
  exit 1
}

function Write-Log([string]$Message) {
  $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $Message"
  try {
    [CoByteTunnelNative]::AssertSafeWorkspaceSubpath($RootDir, $LogFile, "logFile")
    Add-Content -Path $LogFile -Value $line -Encoding UTF8
  } catch {}
  Write-Output $line
}

function Get-NowMs() {
  return [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
}

function Get-DirHash([string]$Dir) {
  $norm = [CoByteTunnelNative]::NormalizePath($Dir)
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($norm)
    $hash = $sha.ComputeHash($bytes)
    $hex = -join ($hash | ForEach-Object { $_.ToString("x2") })
    return $hex.Substring(0, 16)
  } finally {
    $sha.Dispose()
  }
}

function Get-FileSha256OrMissing([string]$FilePath) {
  if (-not (Test-Path -LiteralPath $FilePath -PathType Leaf)) { return "missing" }
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $fBytes = [System.IO.File]::ReadAllBytes($FilePath)
    $fHash = $sha.ComputeHash($fBytes)
    return (-join ($fHash | ForEach-Object { $_.ToString("x2") }))
  } catch {
    return "missing"
  } finally {
    $sha.Dispose()
  }
}

function Resolve-EffectiveConfig() {
  $effMode = [string]$DefaultMode
  $effRemotePort = [int]$DefaultRemotePort
  $effLocalPort = [int]$DefaultLocalPort
  $effSshTarget = [string]$DefaultSshTarget

  if (Test-Path -LiteralPath $TunnelMetaPath -PathType Leaf) {
    try {
      [CoByteTunnelNative]::AssertSafeWorkspaceSubpath($RootDir, $TunnelMetaPath, "tunnelMeta")
      $metaRaw = [System.IO.File]::ReadAllText($TunnelMetaPath, [System.Text.Encoding]::UTF8)
      $meta = [StrictJson]::ParseTunnelMeta($metaRaw)
      if ($meta.HasMode) { $effMode = $meta.Mode }
      if ($meta.HasRemotePort) { $effRemotePort = $meta.RemotePort }
      if ($meta.HasLocalPort) { $effLocalPort = $meta.LocalPort }
      if ($meta.HasSshTarget) { $effSshTarget = $meta.SshTarget }
    } catch {}
  }

  if ($CliOverrides.HasMode) { $effMode = $CliOverrides.Mode }
  if ($CliOverrides.HasRemotePort) { $effRemotePort = $CliOverrides.RemotePort }
  if ($CliOverrides.HasLocalPort) { $effLocalPort = $CliOverrides.LocalPort }
  if ($CliOverrides.HasSshTarget) { $effSshTarget = $CliOverrides.SshTarget }

  $hy2Hex = Get-FileSha256OrMissing $Hy2Config
  $frpHex = Get-FileSha256OrMissing $FrpcConfig
  $canonical = "v1\`nmode=$effMode\`nremotePort=$effRemotePort\`nlocalPort=$effLocalPort\`nsshTarget=$effSshTarget\`nhysteria=$hy2Hex\`nfrpc=$frpHex"
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $finalBytes = [System.Text.Encoding]::UTF8.GetBytes($canonical)
    $finalHash = $sha.ComputeHash($finalBytes)
    $fp = (-join ($finalHash | ForEach-Object { $_.ToString("x2") }))
  } finally {
    $sha.Dispose()
  }

  return [pscustomobject]@{
    Mode = $effMode
    RemotePort = $effRemotePort
    LocalPort = $effLocalPort
    SshTarget = $effSshTarget
    ConfigFingerprint = $fp
  }
}

function Compute-ConfigFingerprint() {
  return (Resolve-EffectiveConfig).ConfigFingerprint
}

if ($env:COBYTE_TUNNEL_PRINT_EFFECTIVE -eq "1") {
  $effOut = Resolve-EffectiveConfig
  $payload = [ordered]@{
    rootDir = $RootDir
    mode = $effOut.Mode
    remotePort = $effOut.RemotePort
    localPort = $effOut.LocalPort
    sshTarget = $effOut.SshTarget
    force = [bool]$CliOverrides.Force
    configFingerprint = $effOut.ConfigFingerprint
  }
  Write-Output (ConvertTo-Json -InputObject $payload -Compress)
  exit 0
}

[CoByteTunnelNative]::AssertSafeWorkspaceSubpath($RootDir, $LogDir, "logDir")
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

$DirHash = Get-DirHash $RootDir
$SupervisorMutexName = "Local\\CoByteExternalTunnelSupervisor_$DirHash"
$InitEffective = Resolve-EffectiveConfig
$LegacyMutexName = "Local\\T3CodeHy2Tunnel_$($InitEffective.RemotePort)"

function Acquire-ControlLock([int]$TimeoutMs = 15000) {
  [CoByteTunnelNative]::AssertSafeWorkspaceSubpath($RootDir, $ControlLockPath, "controlLock")
  $deadline = (Get-NowMs) + $TimeoutMs
  while ($true) {
    try {
      return [System.IO.File]::Open(
        $ControlLockPath,
        [System.IO.FileMode]::OpenOrCreate,
        [System.IO.FileAccess]::ReadWrite,
        [System.IO.FileShare]::None
      )
    } catch {
      if ((Get-NowMs) -ge $deadline) {
        throw "Timed out waiting for $ControlLockPath"
      }
      Start-Sleep -Milliseconds 25
    }
  }
}

function Release-ControlLock($LockStream) {
  if ($null -ne $LockStream) {
    try { $LockStream.Close() } catch {}
    try { $LockStream.Dispose() } catch {}
  }
}

function Read-SupervisorStateLocked([bool]$AllowMigrate = $false) {
  try {
    [CoByteTunnelNative]::AssertSafeWorkspaceSubpath($RootDir, $SupervisorStatePath, "supervisorState")
    [CoByteTunnelNative]::AssertSafeWorkspaceSubpath($RootDir, $LegacySupervisorStatePath, "legacySupervisorState")
  } catch {
    return [pscustomobject]@{
      Corrupted = $true
      State = [pscustomobject]@{
        paused = $true
        consecutiveFailures = [int64]0
        nextRetryAtMs = [double]0
        configFingerprint = ""
        consecutiveAuthFailures = [int64]0
        circuitOpenReason = "state_corrupted"
        stopRequestedInstance = $null
      }
    }
  }
  $initExists = Test-Path -LiteralPath $SupervisorInitPath
  $canonicalExists = Test-Path -LiteralPath $SupervisorStatePath
  $legacyExists = (-not $canonicalExists) -and (Test-Path -LiteralPath $LegacySupervisorStatePath)
  $activePath = if ($canonicalExists) { $SupervisorStatePath } elseif ($legacyExists) { $LegacySupervisorStatePath } else { $null }
  if ($null -eq $activePath) {
    if ($initExists) {
      return [pscustomobject]@{
        Corrupted = $true
        State = [pscustomobject]@{
          paused = $true
          consecutiveFailures = [int64]0
          nextRetryAtMs = [double]0
          configFingerprint = ""
          consecutiveAuthFailures = [int64]0
          circuitOpenReason = "state_corrupted"
          stopRequestedInstance = $null
        }
      }
    }
    return [pscustomobject]@{
      Corrupted = $false
      State = [pscustomobject]@{
        paused = $false
        consecutiveFailures = [int64]0
        nextRetryAtMs = [double]0
        configFingerprint = ""
        consecutiveAuthFailures = [int64]0
        circuitOpenReason = $null
        stopRequestedInstance = $null
      }
    }
  }
  try {
    $raw = [System.IO.File]::ReadAllText($activePath, [System.Text.Encoding]::UTF8)
    $parsed = [StrictJson]::ValidateSupervisorState($raw)
    $stateObj = [pscustomobject]@{
      paused = [bool]$parsed.Paused
      consecutiveFailures = [int64]$parsed.ConsecutiveFailures
      nextRetryAtMs = [double]$parsed.NextRetryAtMs
      configFingerprint = [string]$parsed.ConfigFingerprint
      consecutiveAuthFailures = [int64]$parsed.ConsecutiveAuthFailures
      circuitOpenReason = $parsed.CircuitOpenReason
      stopRequestedInstance = $parsed.StopRequestedInstance
    }
    if ($legacyExists -and $AllowMigrate) {
      try { Write-SupervisorStateLocked $stateObj } catch {}
    }
    return [pscustomobject]@{
      Corrupted = $false
      State = $stateObj
    }
  } catch {
    return [pscustomobject]@{
      Corrupted = $true
      State = [pscustomobject]@{
        paused = $true
        consecutiveFailures = [int64]0
        nextRetryAtMs = [double]0
        configFingerprint = ""
        consecutiveAuthFailures = [int64]0
        circuitOpenReason = "state_corrupted"
        stopRequestedInstance = $null
      }
    }
  }
}

function Write-SupervisorStateLocked($StateObj) {
  if (-not (Test-Path -LiteralPath $SupervisorInitPath)) {
    [CoByteTunnelNative]::AtomicWriteAllText($RootDir, $SupervisorInitPath, "1")
  }
  $stopReq = if ($null -eq $StateObj.stopRequestedInstance) { $null } else { [string]$StateObj.stopRequestedInstance }
  $json = [StrictJson]::SerializeSupervisorState(
    [bool]$StateObj.paused,
    [int64]$StateObj.consecutiveFailures,
    [double]$StateObj.nextRetryAtMs,
    [string]$StateObj.configFingerprint,
    [int64]$StateObj.consecutiveAuthFailures,
    $(if ($null -eq $StateObj.circuitOpenReason) { $null } else { [string]$StateObj.circuitOpenReason }),
    $stopReq
  )
  [CoByteTunnelNative]::AtomicWriteAllText($RootDir, $SupervisorStatePath, $json)
  if (Test-Path -LiteralPath $LegacySupervisorStatePath) {
    try {
      [CoByteTunnelNative]::AssertSafeWorkspaceSubpath($RootDir, $LegacySupervisorStatePath, "legacySupervisorState")
      [System.IO.File]::Delete($LegacySupervisorStatePath)
    } catch {}
  }
}

function Read-RuntimeChildrenLocked() {
  if (-not (Test-Path -LiteralPath $RuntimeChildrenPath)) {
    return [pscustomobject]@{ Exists = $false; Corrupted = $false; Record = $null }
  }
  try {
    [CoByteTunnelNative]::AssertSafeWorkspaceSubpath($RootDir, $RuntimeChildrenPath, "runtimeChildren")
    $raw = [System.IO.File]::ReadAllText($RuntimeChildrenPath, [System.Text.Encoding]::UTF8)
    $parsed = [StrictJson]::ValidateRuntimeChildren($raw)
    $validatedChildren = New-Object System.Collections.Generic.List[object]
    foreach ($c in $parsed.Children) {
      $validatedChildren.Add([pscustomobject]@{
        role = [string]$c.Role
        pid = [int64]$c.Pid
        creationFileTime = [string]$c.CreationFileTime
        imagePath = [string]$c.ImagePath
      })
    }
    return [pscustomobject]@{
      Exists = $true
      Corrupted = $false
      Record = [pscustomobject]@{
        supervisorPid = if ($parsed.HasSupervisor) { [int64]$parsed.SupervisorPid } else { $null }
        supervisorCreationFileTime = if ($parsed.HasSupervisor) { [string]$parsed.SupervisorCreationFileTime } else { $null }
        supervisorImagePath = $parsed.SupervisorImagePath
        children = $validatedChildren.ToArray()
      }
    }
  } catch {
    return [pscustomobject]@{ Exists = $true; Corrupted = $true; Record = $null }
  }
}

function Test-RuntimeOwnershipLocked() {
  $rc = Read-RuntimeChildrenLocked
  if (-not $rc.Exists -or $rc.Corrupted -or $null -eq $rc.Record) { return $false }
  if ($null -eq $rc.Record.supervisorPid -or $null -eq $rc.Record.supervisorCreationFileTime) { return $false }
  if ([int64]$rc.Record.supervisorPid -ne [int64]$SupervisorPid) { return $false }
  return [string]::Equals([string]$rc.Record.supervisorCreationFileTime, $SupervisorFt, [System.StringComparison]::Ordinal)
}

function Write-RuntimeChildrenLocked($SupervisorPid, $SupervisorFt, $SupervisorImg, $ChildrenList) {
  $payload = [ordered]@{
    supervisorPid = $SupervisorPid
    supervisorCreationFileTime = $SupervisorFt
    supervisorImagePath = $SupervisorImg
    children = @($ChildrenList)
  }
  $json = ConvertTo-Json -InputObject $payload -Depth 5
  [CoByteTunnelNative]::AtomicWriteAllText($RootDir, $RuntimeChildrenPath, $json)
}

function Test-HealthEndpoint([string]$Url, [bool]$AllowLegacyFallback = $false, [string]$ExpectedEnvironmentId = "") {
  if ([string]::IsNullOrWhiteSpace($Url)) { return $false }
  $effectiveExpectedEnvId = if (-not [string]::IsNullOrWhiteSpace($env:COBYTE_EXPECTED_ENVIRONMENT_ID)) {
    $env:COBYTE_EXPECTED_ENVIRONMENT_ID.Trim()
  } elseif (-not [string]::IsNullOrWhiteSpace($ExpectedEnvironmentId)) {
    $ExpectedEnvironmentId.Trim()
  } else {
    ""
  }
  $trimmed = $Url.Trim()
  $parsedUri = $null
  if (-not [System.Uri]::TryCreate($trimmed, [System.UriKind]::Absolute, [ref]$parsedUri)) {
    return $false
  }
  $normPath = $parsedUri.AbsolutePath.TrimEnd('/')
  $isEnvEndpoint = $normPath -match '(?i)/\\.well-known/(cobyte|t3)/environment$'
  $candidates = @($trimmed)
  if ($normPath -match '(?i)/\\.well-known/t3/environment$') {
    $upgradedPath = $normPath -replace '(?i)/\\.well-known/t3/environment$', '/.well-known/cobyte/environment'
    $upgraded = $parsedUri.GetLeftPart([System.UriPartial]::Authority) + $upgradedPath + $parsedUri.Query
    $candidates = @($upgraded, $trimmed)
  } elseif ($AllowLegacyFallback -and ($normPath -match '(?i)/\\.well-known/cobyte/environment$')) {
    $legacyPath = $normPath -replace '(?i)/\\.well-known/cobyte/environment$', '/.well-known/t3/environment'
    $legacyUrl = $parsedUri.GetLeftPart([System.UriPartial]::Authority) + $legacyPath + $parsedUri.Query
    $candidates = @($trimmed, $legacyUrl)
  }
  for ($idx = 0; $idx -lt $candidates.Count; $idx++) {
    $target = $candidates[$idx]
    $targetUri = [System.Uri]$target
    $targetNormPath = $targetUri.AbsolutePath.TrimEnd('/')
    $isLegacyTarget = $targetNormPath -match '(?i)/\\.well-known/t3/environment$'
    try {
      $req = [System.Net.HttpWebRequest]::Create($target)
      $req.Method = "GET"
      $req.Timeout = 5000
      $req.ReadWriteTimeout = 5000
      $req.AllowAutoRedirect = $false
      if ($targetUri.Host -eq "127.0.0.1" -or $targetUri.Host -eq "localhost" -or $targetUri.Host -eq "::1" -or $targetUri.Host -eq "[::1]") {
        $req.Proxy = $null
      }
      $resp = [System.Net.HttpWebResponse]$req.GetResponse()
      try {
        $code = [int]$resp.StatusCode
        $ct = [string]$resp.ContentType
        $mime = ($ct -split ';')[0].Trim().ToLowerInvariant()
        $sr = New-Object System.IO.StreamReader($resp.GetResponseStream())
        $body = $sr.ReadToEnd()
        $sr.Close()
        if ($isEnvEndpoint) {
          if ($code -ge 200 -and $code -lt 300 -and $mime -eq "application/json") {
            return [StrictJson]::IsValidEnvironmentHealthJson($body, $effectiveExpectedEnvId, $isLegacyTarget)
          }
          return $false
        }
        return ($code -ge 200 -and $code -lt 400)
      } finally {
        $resp.Close()
      }
    } catch [System.Net.WebException] {
      $errResp = $_.Exception.Response
      if ($null -ne $errResp) {
        $statusCode = [int]$errResp.StatusCode
        $errResp.Close()
        if ($statusCode -eq 404 -and $idx -lt ($candidates.Count - 1)) {
          continue
        }
        if (-not $isEnvEndpoint -and $statusCode -ge 300 -and $statusCode -lt 400) {
          return $true
        }
      }
      return $false
    } catch {
      return $false
    }
  }
  return $false
}

function Get-Hy2LocalPorts() {
  if ($env:COBYTE_TUNNEL_HY2_PORTS) {
    $parsed = @()
    foreach ($part in ($env:COBYTE_TUNNEL_HY2_PORTS -split ',')) {
      $p = 0
      if ([int]::TryParse($part.Trim(), [ref]$p) -and $p -gt 0) { $parsed += $p }
    }
    if ($parsed.Count -gt 0) { return $parsed }
  }
  $ports = New-Object System.Collections.Generic.List[int]
  if (Test-Path $Hy2Config) {
    try {
      $content = Get-Content -Path $Hy2Config -Raw -ErrorAction SilentlyContinue
      foreach ($m in [regex]::Matches($content, 'listen:\\s*127\\.0\\.0\\.1:(\\d+)')) {
        $p = [int]$m.Groups[1].Value
        if ($p -gt 0 -and -not $ports.Contains($p)) { $ports.Add($p) }
      }
    } catch {}
  }
  if ($ports.Count -eq 0) {
    $ports.Add(10873)
    $ports.Add(10222)
  }
  return $ports.ToArray()
}

function Test-LocalPort([int]$Port) {
  try {
    $client = New-Object System.Net.Sockets.TcpClient
    $ar = $client.BeginConnect("127.0.0.1", $Port, $null, $null)
    $ok = $ar.AsyncWaitHandle.WaitOne(500, $false)
    if ($ok -and $client.Connected) {
      $client.EndConnect($ar)
      $client.Close()
      return $true
    }
    $client.Close()
    return $false
  } catch {
    return $false
  }
}

function Get-BackoffMs([int64]$Failures) {
  $schedule = @(5000, 15000, 30000, 60000, 180000, 300000)
  $idx64 = $Failures - 1
  if ($idx64 -lt 0) { $idx64 = 0 }
  if ($idx64 -ge $schedule.Length) { $idx64 = $schedule.Length - 1 }
  return [int64]$schedule[[int]$idx64]
}

function Get-FileLengthSafe([string]$Path) {
  if (Test-Path $Path) {
    try { return (Get-Item $Path).Length } catch { return [int64]0 }
  }
  return [int64]0
}

function Read-AppendedLogBytes([string]$Path, [int64]$StartOffset) {
  if (-not (Test-Path $Path)) { return "" }
  try {
    $fs = New-Object System.IO.FileStream($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
    try {
      $len = $fs.Length
      if ($len -le $StartOffset) { return "" }
      $toRead = [int][Math]::Min($len - $StartOffset, 65536)
      $fs.Seek($StartOffset, [System.IO.SeekOrigin]::Begin) | Out-Null
      $buf = New-Object byte[] $toRead
      $read = $fs.Read($buf, 0, $toRead)
      return [System.Text.Encoding]::UTF8.GetString($buf, 0, $read)
    } finally {
      $fs.Close()
    }
  } catch {
    return ""
  }
}

function Format-Win32Arg([string]$Arg) {
  if ($null -eq $Arg -or $Arg.Length -eq 0) { return '""' }
  if ($Arg -notmatch '[\\s"]') { return $Arg }
  $escaped = $Arg -replace '(\\\\+)"', '$1$1\\"' -replace '(\\\\+)$', '$1$1' -replace '"', '\\"'
  return '"' + $escaped + '"'
}

function Join-Win32Args([string[]]$ArgsList) {
  return (($ArgsList | ForEach-Object { Format-Win32Arg $_ }) -join ' ')
}

function Test-IsStopRequestedForSelf($StateObj) {
  if ($null -eq $StateObj -or [string]::IsNullOrEmpty($StateObj.stopRequestedInstance)) { return $false }
  return [string]::Equals([string]$StateObj.stopRequestedInstance, $SupervisorInstanceKey, [System.StringComparison]::Ordinal)
}

function Read-SupervisorStateSafe() {
  $lock = Acquire-ControlLock
  try {
    return Read-SupervisorStateLocked $true
  } finally {
    Release-ControlLock $lock
  }
}

function Sleep-CheckingPause([int64]$DurationMs) {
  $deadline = (Get-NowMs) + $DurationMs
  while ((Get-NowMs) -lt $deadline) {
    $remaining = $deadline - (Get-NowMs)
    $slice = [int][Math]::Min(200, [Math]::Max(50, $remaining))
    Start-Sleep -Milliseconds $slice
    # Lock-free atomic snapshot read so paused:true or stopRequestedInstance stops cooperatively even while stopTunnel holds .control.lock.
    $st = Read-SupervisorStateLocked $false
    if ($st.Corrupted -or $st.State.paused -or $st.State.circuitOpenReason) {
      return $true
    }
    if (Test-IsStopRequestedForSelf $st.State) {
      $script:CooperativeStopRequested = $true
      return $true
    }
  }
  return $false
}

function Record-AttemptFailure([string]$DeltaText, [bool]$IsAvBlocked, [string]$AttemptFingerprint = "") {
  $lock = Acquire-ControlLock
  try {
    $read = Read-SupervisorStateLocked $true
    if ($read.Corrupted) { return $read.State }
    $st = $read.State
    $fp = Compute-ConfigFingerprint
    $now = Get-NowMs
    if (-not [string]::IsNullOrEmpty($AttemptFingerprint) -and $fp -ne $AttemptFingerprint) {
      $st.consecutiveFailures = [int64]0
      $st.consecutiveAuthFailures = [int64]0
      $st.nextRetryAtMs = [double]0
      $st.circuitOpenReason = $null
      $st.configFingerprint = $fp
      Write-SupervisorStateLocked $st
      return $st
    }
    if ($IsAvBlocked) {
      $st.consecutiveFailures = [int64]$st.consecutiveFailures + 1
      $st.circuitOpenReason = "av_blocked"
      $st.configFingerprint = $fp
      Write-SupervisorStateLocked $st
      return $st
    }
    $isAuth = $DeltaText -match '(?i)(authentication failed|invalid password|Permission denied \\(publickey|token in login doesn''t match|status code 40[13]|\\bHTTP\\s*40[13]\\b)'
    $isTransient = (-not $isAuth) -and ($DeltaText -match '(?i)(no recent network activity|handshake timeout|closed by remote host|i/o timeout|connection refused|connection reset)')
    $st.consecutiveFailures = [int64]$st.consecutiveFailures + 1
    if ($isAuth) {
      $st.consecutiveAuthFailures = [int64]$st.consecutiveAuthFailures + 1
      if ($st.consecutiveAuthFailures -ge 2) {
        $st.circuitOpenReason = "auth_failed"
      } else {
        $st.nextRetryAtMs = [double]($now + (Get-BackoffMs $st.consecutiveFailures))
      }
    } elseif ($isTransient) {
      $st.consecutiveAuthFailures = [int64]0
      $st.nextRetryAtMs = [double]($now + (Get-BackoffMs $st.consecutiveFailures))
    } else {
      $st.nextRetryAtMs = [double]($now + (Get-BackoffMs $st.consecutiveFailures))
    }
    $st.configFingerprint = $fp
    Write-SupervisorStateLocked $st
    return $st
  } finally {
    Release-ControlLock $lock
  }
}

function Reset-FailureCounters() {
  $lock = Acquire-ControlLock
  try {
    $read = Read-SupervisorStateLocked $true
    if ($read.Corrupted) { return }
    $st = $read.State
    if ($st.consecutiveFailures -eq 0 -and $st.consecutiveAuthFailures -eq 0 -and $st.nextRetryAtMs -eq 0 -and $null -eq $st.circuitOpenReason) {
      return
    }
    $st.consecutiveFailures = [int64]0
    $st.consecutiveAuthFailures = [int64]0
    $st.nextRetryAtMs = [double]0
    $st.circuitOpenReason = $null
    $st.configFingerprint = Compute-ConfigFingerprint
    Write-SupervisorStateLocked $st
  } finally {
    Release-ControlLock $lock
  }
}

# --- Step 1: Acquire .control.lock FIRST before claiming ownership or spawning any child ---
$SupervisorPid = $PID
$SupervisorFt = [CoByteTunnelNative]::GetCurrentCreationFileTime()
$SupervisorImg = [CoByteTunnelNative]::GetCurrentImagePath()
$SupervisorInstanceKey = "$($SupervisorPid):$($SupervisorFt)"
$script:CooperativeStopRequested = $false
$SupervisorMutex = $null
$AliveLockStream = $null
$JobHandle = [IntPtr]::Zero
$ActiveChildren = @{}
$PriorOrphanRecord = $null
$CanReclaimOrphans = $false
$script:LastAttemptFingerprint = ""
$script:LastAttemptMode = $InitEffective.Mode

$initLock = Acquire-ControlLock
try {
  if ([CoByteTunnelNative]::IsAliveLockHeld($RootDir, $AliveLockPath) -or [CoByteTunnelNative]::IsNamedMutexHeld($SupervisorMutexName)) {
    Write-Log "[info] Another CoByte tunnel supervisor holds lifetime lock ($AliveLockPath / $SupervisorMutexName); exiting."
    exit 0
  }

  $stateRead = Read-SupervisorStateLocked $true
  if ($stateRead.Corrupted) {
    Write-Log "[error] Supervisor state corrupted or missing after init; failing closed until manual Start."
    exit 0
  }
  $state = $stateRead.State
  $initEff = Resolve-EffectiveConfig
  $currentFp = $initEff.ConfigFingerprint
  $LegacyMutexName = "Local\\T3CodeHy2Tunnel_$($initEff.RemotePort)"
  if (-not [string]::IsNullOrEmpty($state.configFingerprint) -and $state.configFingerprint -ne $currentFp) {
    $state.consecutiveFailures = [int64]0
    $state.consecutiveAuthFailures = [int64]0
    $state.nextRetryAtMs = [double]0
    $state.circuitOpenReason = $null
    $state.configFingerprint = $currentFp
    Write-SupervisorStateLocked $state
  } elseif ([string]::IsNullOrEmpty($state.configFingerprint)) {
    $state.configFingerprint = $currentFp
  }

  if ($state.paused) {
    Write-Log "[info] External tunnel auto-start is paused; exiting without spawning children."
    exit 0
  }
  if (-not [string]::IsNullOrEmpty($state.circuitOpenReason)) {
    Write-Log "[warn] External tunnel circuit breaker is open ($($state.circuitOpenReason)); exiting until config changes or manual Start."
    exit 0
  }
  $nowMs = Get-NowMs
  if ($state.nextRetryAtMs -gt $nowMs) {
    Write-Log "[info] External tunnel backoff active until $($state.nextRetryAtMs) (now=$nowMs); exiting."
    exit 0
  }

  $childrenRead = Read-RuntimeChildrenLocked
  if ($childrenRead.Corrupted) {
    Write-Log "[error] .runtime-children.json is corrupted; failing closed until manual Start."
    exit 0
  }
  if ($childrenRead.Exists -and $null -ne $childrenRead.Record) {
    $rec = $childrenRead.Record
    if ($null -ne $rec.supervisorPid -and -not [string]::IsNullOrEmpty([string]$rec.supervisorCreationFileTime)) {
      $supState = [CoByteTunnelNative]::CheckProcessAliveIdentity([int]$rec.supervisorPid, [string]$rec.supervisorCreationFileTime, [string]$rec.supervisorImagePath)
      if ($supState -eq "alive_match") {
        Write-Log "[info] Existing verified supervisor PID=$($rec.supervisorPid) is still alive; exiting."
        exit 0
      }
      if ($supState -eq "unknown") {
        Write-Log "[warn] supervisor_identity_unknown: could not verify prior supervisor PID=$($rec.supervisorPid); refusing to reclaim orphans or spawn."
        exit 0
      }
      if ($supState -eq "exited_or_reused") {
        $CanReclaimOrphans = $true
      }
    }
    $PriorOrphanRecord = $rec
  }

  # Standby check: if tunnel-meta.json healthUrl is already healthy, or legacy mutex is held, exit cleanly.
  if (Test-Path -LiteralPath $TunnelMetaPath) {
    try {
      [CoByteTunnelNative]::AssertSafeWorkspaceSubpath($RootDir, $TunnelMetaPath, "tunnelMeta")
      $metaRaw = [System.IO.File]::ReadAllText($TunnelMetaPath, [System.Text.Encoding]::UTF8)
      $meta = [StrictJson]::ParseTunnelMeta($metaRaw)
      if ($meta -and (-not [string]::IsNullOrWhiteSpace($meta.HealthUrl)) -and (Test-HealthEndpoint $meta.HealthUrl $meta.AllowLegacyEnvironmentFallback $meta.ExpectedEnvironmentId)) {
        Write-Log "[info] Standby: configured healthUrl ($($meta.HealthUrl)) is already healthy; exiting without touching processes."
        exit 0
      }
    } catch {}
  }
  if ([CoByteTunnelNative]::IsNamedMutexHeld($LegacyMutexName)) {
    Write-Log "[info] Standby: legacy tunnel mutex ($LegacyMutexName) is held; exiting without touching processes."
    exit 0
  }

  # Single-handle zero-tolerance orphan reclamation ONLY when prior supervisor is strictly "exited_or_reused"
  # and listener matches full 3-tuple (pid, creationFileTime, imagePath).
  $hy2Ports = Get-Hy2LocalPorts
  $orphanPids = New-Object System.Collections.Generic.List[int]
  $orphanFts = New-Object System.Collections.Generic.List[string]
  $orphanImgs = New-Object System.Collections.Generic.List[string]
  if ($CanReclaimOrphans -and $null -ne $PriorOrphanRecord -and $null -ne $PriorOrphanRecord.children) {
    foreach ($c in $PriorOrphanRecord.children) {
      if ($c.pid -gt 0 -and $c.creationFileTime -and $c.imagePath) {
        $orphanPids.Add([int]$c.pid)
        $orphanFts.Add([string]$c.creationFileTime)
        $orphanImgs.Add([string]$c.imagePath)
      }
    }
  }
  foreach ($port in $hy2Ports) {
    $pids = [CoByteTunnelNative]::GetListeningPidsForPort($port)
    foreach ($lpid in $pids) {
      if ($lpid -eq $SupervisorPid) { continue }
      if (-not $CanReclaimOrphans -or $orphanPids.Count -eq 0) {
        Write-Log "[warn] port_conflict: unverified listener PID=$lpid occupies 127.0.0.1:$port; entering standby."
        exit 0
      }
      $reclaimRes = [CoByteTunnelNative]::ReclaimVerifiedListener($lpid, $orphanPids.ToArray(), $orphanFts.ToArray(), $orphanImgs.ToArray(), 3000)
      if ($reclaimRes -eq 1) {
        Write-Log "[info] Reclaimed verified orphan listener PID=$lpid on 127.0.0.1:$port."
      } elseif ($reclaimRes -eq 0) {
        continue
      } else {
        Write-Log "[warn] port_conflict: listener PID=$lpid on 127.0.0.1:$port failed exact (pid, FILETIME, image) verification (code=$reclaimRes); leaving untouched and exiting."
        exit 0
      }
    }
  }

  $SupervisorMutex = [CoByteTunnelNative]::TryAcquireLifetimeMutex($SupervisorMutexName)
  if ($null -eq $SupervisorMutex) {
    Write-Log "[info] Lost lifetime mutex race ($SupervisorMutexName); exiting."
    exit 0
  }
  $AliveLockStream = [CoByteTunnelNative]::TryAcquireAliveLock($RootDir, $AliveLockPath)
  if ($null -eq $AliveLockStream) {
    try { $SupervisorMutex.ReleaseMutex() } catch {}
    try { $SupervisorMutex.Dispose() } catch {}
    $SupervisorMutex = $null
    Write-Log "[info] Lost lifetime file lock race ($AliveLockPath); exiting."
    exit 0
  }
  $JobHandle = [CoByteTunnelNative]::CreateKillOnCloseJob()
  if (-not [string]::IsNullOrEmpty($state.stopRequestedInstance) -and (-not (Test-IsStopRequestedForSelf $state))) {
    $state.stopRequestedInstance = $null
    Write-SupervisorStateLocked $state
  }
  Write-RuntimeChildrenLocked $SupervisorPid $SupervisorFt $SupervisorImg @()
} finally {
  Release-ControlLock $initLock
}

function Persist-ChildrenUnderLock() {
  $list = @()
  foreach ($entry in $ActiveChildren.Values) {
    $list += [ordered]@{
      role = $entry.role
      pid = $entry.pid
      creationFileTime = $entry.creationFileTime
      imagePath = $entry.imagePath
    }
  }
  Write-RuntimeChildrenLocked $SupervisorPid $SupervisorFt $SupervisorImg $list
}

function Test-IsAvOrAccessException($Exception) {
  $cur = $Exception
  while ($null -ne $cur) {
    if ($cur -is [System.ComponentModel.Win32Exception]) {
      $code = $cur.NativeErrorCode
      if ($code -eq 5 -or $code -eq 193 -or $code -eq 216 -or $code -eq 225 -or $code -eq 226 -or $code -eq 1260) {
        return $true
      }
    }
    if ($cur.Message -match '(?i)(access is denied|virus|unwanted|pua|bad exe|not a valid win32|eacces|\u62D2\u7EDD\u8BBF\u95EE|\u5305\u542B\u75C5\u6BD2|\u6F5C\u5728\u4E0D\u9700\u8981\u7684\u8F6F\u4EF6)') {
      return $true
    }
    $cur = $cur.InnerException
  }
  return $false
}

function Spawn-ChildInCurrentLock([string]$Role, [string]$ExePath, [string]$ArgsString, [string]$OutLog, [string]$ErrLog, $EffectiveCfg) {
  [CoByteTunnelNative]::AssertSafeWorkspaceSubpath($RootDir, $OutLog, "stdoutLog")
  [CoByteTunnelNative]::AssertSafeWorkspaceSubpath($RootDir, $ErrLog, "stderrLog")
  $spawned = [CoByteTunnelNative]::SpawnInJobSuspended($JobHandle, $ExePath, $ArgsString, $RootDir, $OutLog, $ErrLog)
  try {
    $ActiveChildren[$Role] = [pscustomobject]@{
      role = $Role
      pid = $spawned.Pid
      creationFileTime = $spawned.CreationFileTime
      imagePath = $spawned.ImagePath
      spawnedInfo = $spawned
      startedAtMs = (Get-NowMs)
      outLog = $OutLog
      errLog = $ErrLog
      outOffset = (Get-FileLengthSafe $OutLog)
      errOffset = (Get-FileLengthSafe $ErrLog)
      stableResetDone = $false
      attemptConfigFingerprint = $EffectiveCfg.ConfigFingerprint
      attemptMode = $EffectiveCfg.Mode
    }
    Persist-ChildrenUnderLock
    $spawned.ResumeAndCloseThreadOnce()
    return $ActiveChildren[$Role]
  } catch {
    $spawned.TerminateAndCloseAll(2000)
    $ActiveChildren.Remove($Role)
    try { Persist-ChildrenUnderLock } catch {}
    throw
  }
}

function Check-SpawnGateLocked() {
  $stRead = Read-SupervisorStateLocked $true
  if ($stRead.Corrupted) {
    Write-Log "[error] Supervisor state corrupted or missing before spawn; failing closed."
    return [pscustomobject]@{ Status = "stop"; WaitMs = [int64]0; Effective = $null }
  }
  if (-not (Test-RuntimeOwnershipLocked)) {
    Write-Log "[error] .runtime-children.json corrupted or supervisor ownership lost before spawn; failing closed."
    return [pscustomobject]@{ Status = "stop"; WaitMs = [int64]0; Effective = $null }
  }
  $st = $stRead.State
  $eff = Resolve-EffectiveConfig
  $fp = $eff.ConfigFingerprint
  $script:LastAttemptFingerprint = $fp
  $script:LastAttemptMode = $eff.Mode
  if (-not [string]::IsNullOrEmpty($st.configFingerprint) -and $st.configFingerprint -ne $fp) {
    $st.consecutiveFailures = [int64]0
    $st.consecutiveAuthFailures = [int64]0
    $st.nextRetryAtMs = [double]0
    $st.circuitOpenReason = $null
    $st.configFingerprint = $fp
    Write-SupervisorStateLocked $st
  }
  if (Test-IsStopRequestedForSelf $st) {
    $script:CooperativeStopRequested = $true
    return [pscustomobject]@{ Status = "stop"; WaitMs = [int64]0; Effective = $eff }
  }
  if ($st.paused -or (-not [string]::IsNullOrEmpty($st.circuitOpenReason))) {
    return [pscustomobject]@{ Status = "stop"; WaitMs = [int64]0; Effective = $eff }
  }
  $nowMs = Get-NowMs
  if ($st.nextRetryAtMs -gt $nowMs) {
    return [pscustomobject]@{ Status = "backoff"; WaitMs = [int64][Math]::Ceiling($st.nextRetryAtMs - $nowMs); Effective = $eff }
  }
  return [pscustomobject]@{ Status = "ok"; WaitMs = [int64]0; Effective = $eff }
}

function Spawn-SupervisedChild([string]$Role, [string]$ExePath, [string]$ArgsString, [string]$OutLog, [string]$ErrLog) {
  $lock = Acquire-ControlLock
  try {
    $gate = Check-SpawnGateLocked
    if ($gate.Status -ne "ok") {
      return [pscustomobject]@{ Status = $gate.Status; Child = $null; WaitMs = $gate.WaitMs; Effective = $gate.Effective }
    }
    $child = Spawn-ChildInCurrentLock $Role $ExePath $ArgsString $OutLog $ErrLog $gate.Effective
    return [pscustomobject]@{ Status = "spawned"; Child = $child; WaitMs = [int64]0; Effective = $gate.Effective }
  } finally {
    Release-ControlLock $lock
  }
}

function Spawn-SupervisedForwarder([bool]$FrpcBlockedFlag, [int[]]$Hy2PortsList) {
  $lock = Acquire-ControlLock
  try {
    $gate = Check-SpawnGateLocked
    if ($gate.Status -ne "ok") {
      return [pscustomobject]@{ Status = $gate.Status; Role = $null; Child = $null; WaitMs = $gate.WaitMs; Effective = $gate.Effective; FrpcBlocked = $FrpcBlockedFlag }
    }
    $eff = $gate.Effective
    $tryFrp = $false
    if ($eff.Mode -eq "frp") {
      $tryFrp = $true
    } elseif ($eff.Mode -eq "auto" -and (-not $FrpcBlockedFlag) -and (Test-Path -LiteralPath $FrpcBin) -and (($env:COBYTE_TUNNEL_FRPC_ARGS) -or (Test-Path -LiteralPath $FrpcConfig))) {
      $tryFrp = $true
    }

    $needSshFallback = (-not $tryFrp)
    $nextFrpcBlocked = $FrpcBlockedFlag

    if ($tryFrp) {
      $resolvedFrpc = Resolve-ExecutablePath $FrpcBin
      $frpOut = Join-Path $LogDir 'frpc.log'
      $frpErr = Join-Path $LogDir 'frpc.err.log'
      $frpArgsStr = if ($env:COBYTE_TUNNEL_FRPC_ARGS) { $env:COBYTE_TUNNEL_FRPC_ARGS } else { Join-Win32Args @('-c', $FrpcConfig) }
      Write-Log "[info] Starting frpc ($resolvedFrpc)"
      try {
        $child = Spawn-ChildInCurrentLock "frpc" $resolvedFrpc $frpArgsStr $frpOut $frpErr $eff
        return [pscustomobject]@{ Status = "spawned"; Role = "frpc"; Child = $child; WaitMs = [int64]0; Effective = $eff; FrpcBlocked = $nextFrpcBlocked }
      } catch {
        $msg = $_.Exception.Message
        $isAv = Test-IsAvOrAccessException $_.Exception
        if ($eff.Mode -eq "auto" -and $isAv) {
          $nextFrpcBlocked = $true
          Write-Log "[warn] frpc.exe could not run ($msg); falling back to SSH-over-Hysteria2"
          $needSshFallback = $true
        } else {
          throw
        }
      }
    }

    if ($needSshFallback) {
      $resolvedSsh = Resolve-ExecutablePath $SshBin
      $sshOut = Join-Path $LogDir 'ssh-fwd.log'
      $sshErr = Join-Path $LogDir 'ssh-fwd.err.log'
      $sshPort = if ($Hy2PortsList.Count -gt 1) { $Hy2PortsList[1] } else { 10222 }
      $safeSshTarget = [string]$eff.SshTarget
      if ([string]::IsNullOrWhiteSpace($safeSshTarget) -or $safeSshTarget.StartsWith("-") -or ($safeSshTarget -match '\\s')) {
        throw "Invalid sshTarget rejected before ssh spawn."
      }
      $sshArgsArr = @(
        '-N',
        '-o', 'HostName=127.0.0.1',
        '-o', "Port=$sshPort",
        '-o', 'Compression=no',
        '-o', 'Ciphers=aes128-gcm@openssh.com,chacha20-poly1305@openssh.com',
        '-o', 'StrictHostKeyChecking=no',
        '-o', 'UserKnownHostsFile=NUL',
        '-o', 'ExitOnForwardFailure=yes',
        '-o', 'ServerAliveInterval=15',
        '-o', 'ServerAliveCountMax=3',
        '-o', 'TCPKeepAlive=yes',
        '-R', "127.0.0.1:$($eff.RemotePort):127.0.0.1:$($eff.LocalPort)",
        '--',
        $safeSshTarget
      )
      $sshArgsStr = if ($env:COBYTE_TUNNEL_SSH_ARGS) { $env:COBYTE_TUNNEL_SSH_ARGS } else { Join-Win32Args $sshArgsArr }
      Write-Log "[info] Starting ssh reverse tunnel ($resolvedSsh)"
      $child = Spawn-ChildInCurrentLock "ssh" $resolvedSsh $sshArgsStr $sshOut $sshErr $eff
      return [pscustomobject]@{ Status = "spawned"; Role = "ssh"; Child = $child; WaitMs = [int64]0; Effective = $eff; FrpcBlocked = $nextFrpcBlocked }
    }

    return [pscustomobject]@{ Status = "stop"; Role = $null; Child = $null; WaitMs = [int64]0; Effective = $eff; FrpcBlocked = $nextFrpcBlocked }
  } finally {
    Release-ControlLock $lock
  }
}

function Cleanup-AllChildren() {
  foreach ($key in @($ActiveChildren.Keys)) {
    $c = $ActiveChildren[$key]
    if ($null -ne $c -and $null -ne $c.spawnedInfo) {
      $c.spawnedInfo.TerminateAndCloseAll(2000)
    }
    $ActiveChildren.Remove($key)
  }
  if ($script:CooperativeStopRequested) {
    $cLock = $null
    try {
      $cLock = Acquire-ControlLock 2000
      if (Test-RuntimeOwnershipLocked) {
        Write-RuntimeChildrenLocked $null $null $null @()
      }
      $sr = Read-SupervisorStateLocked $false
      if (-not $sr.Corrupted -and (Test-IsStopRequestedForSelf $sr.State)) {
        $sr.State.stopRequestedInstance = $null
        Write-SupervisorStateLocked $sr.State
      }
    } catch {} finally {
      Release-ControlLock $cLock
    }
  }
  if ($JobHandle -ne [IntPtr]::Zero) {
    [CoByteTunnelNative]::CloseHandleSafe($JobHandle)
    $JobHandle = [IntPtr]::Zero
  }
  if ($null -ne $AliveLockStream) {
    try { $AliveLockStream.Dispose() } catch {}
    $AliveLockStream = $null
  }
  if ($null -ne $SupervisorMutex) {
    try { $SupervisorMutex.ReleaseMutex() } catch {}
    try { $SupervisorMutex.Dispose() } catch {}
    $SupervisorMutex = $null
  }
}

function Resolve-ExecutablePath([string]$Exe) {
  if ([System.IO.Path]::IsPathRooted($Exe) -and (Test-Path $Exe)) { return $Exe }
  $cmd = Get-Command $Exe -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) { return $cmd.Source }
  return $Exe
}

try {
  $startEff = Resolve-EffectiveConfig
  Write-Log "[info] CoByte external tunnel starting (mode=$($startEff.Mode), remotePort=$($startEff.RemotePort), localPort=$($startEff.LocalPort), pid=$SupervisorPid)"
  $hy2Ports = Get-Hy2LocalPorts
  $skipFwd = ($env:COBYTE_TUNNEL_SKIP_FWD -eq "1")
  $frpcBlocked = $false

  while ($true) {
    $stCheck = Read-SupervisorStateSafe
    if ($stCheck.Corrupted -or $stCheck.State.paused -or (-not [string]::IsNullOrEmpty($stCheck.State.circuitOpenReason))) {
      Write-Log "[info] Stopping supervisor loop (paused=$($stCheck.State.paused), corrupted=$($stCheck.Corrupted), circuit=$($stCheck.State.circuitOpenReason))."
      break
    }
    if (Test-IsStopRequestedForSelf $stCheck.State) {
      $script:CooperativeStopRequested = $true
      Write-Log "[info] Cooperative restart requested for instance $SupervisorInstanceKey; stopping cleanly without pausing."
      break
    }

    # --- Supervise Hysteria2 ---
    $hy2 = $ActiveChildren["hysteria"]
    $hy2Exited = $true
    if ($null -ne $hy2) {
      $exitCode = 0
      $hy2Exited = $hy2.spawnedInfo.IsExited([ref]$exitCode)
      if ($hy2Exited) {
        $delta = (Read-AppendedLogBytes $hy2.errLog $hy2.errOffset) + "\`n" + (Read-AppendedLogBytes $hy2.outLog $hy2.outOffset)
        $hy2AttemptFp = [string]$hy2.attemptConfigFingerprint
        $hy2.spawnedInfo.CloseProcessOnce() | Out-Null
        $ActiveChildren.Remove("hysteria")
        $uLock = Acquire-ControlLock
        $hy2PersistOk = $false
        try {
          if (Test-RuntimeOwnershipLocked) {
            Persist-ChildrenUnderLock
            $hy2PersistOk = $true
          }
        } finally { Release-ControlLock $uLock }
        if (-not $hy2PersistOk) {
          Write-Log "[error] .runtime-children.json corrupted or ownership lost on hysteria exit; failing closed."
          break
        }
        Write-Log "[error] hysteria exited (code=$exitCode): $($delta.Trim().Substring(0, [Math]::Min($delta.Trim().Length, 240)))"
        $nextSt = Record-AttemptFailure $delta $false $hy2AttemptFp
        if ($nextSt.circuitOpenReason) {
          Write-Log "[error] Circuit opened ($($nextSt.circuitOpenReason)); halting retries."
          break
        }
        if ($nextSt.nextRetryAtMs -gt (Get-NowMs)) {
          $waitMs = [int64][Math]::Max(200, [Math]::Ceiling($nextSt.nextRetryAtMs - (Get-NowMs)))
          if (Sleep-CheckingPause $waitMs) { break }
        }
        continue
      }
    }

    if ($hy2Exited) {
      $resolvedHy2 = Resolve-ExecutablePath $Hy2Bin
      if (-not (Test-Path $resolvedHy2) -or ((-not $env:COBYTE_TUNNEL_HY2_ARGS) -and (-not (Test-Path $Hy2Config)))) {
        Write-Log "[error] Missing hysteria binary or config/hysteria.yaml in $RootDir"
        if (Sleep-CheckingPause 10000) { break }
        continue
      }
      $hy2Out = Join-Path $LogDir 'hysteria.log'
      $hy2Err = Join-Path $LogDir 'hysteria.err.log'
      $hy2ArgsStr = if ($env:COBYTE_TUNNEL_HY2_ARGS) { $env:COBYTE_TUNNEL_HY2_ARGS } else { Join-Win32Args @('-c', $Hy2Config) }
      Write-Log "[info] Starting hysteria ($resolvedHy2)"
      try {
        $spawnRes = Spawn-SupervisedChild "hysteria" $resolvedHy2 $hy2ArgsStr $hy2Out $hy2Err
        if ($spawnRes.Status -eq "stop") { break }
        if ($spawnRes.Status -eq "backoff") {
          if (Sleep-CheckingPause ([Math]::Max(200, $spawnRes.WaitMs))) { break }
          continue
        }
        $hy2 = $spawnRes.Child
      } catch {
        $msg = $_.Exception.Message
        $isAv = Test-IsAvOrAccessException $_.Exception
        Write-Log "[error] hysteria launch failed: $msg"
        $nextSt = Record-AttemptFailure $msg $isAv $script:LastAttemptFingerprint
        if ($nextSt.circuitOpenReason) { break }
        if ($nextSt.nextRetryAtMs -gt (Get-NowMs)) {
          $waitMs = [int64][Math]::Max(200, [Math]::Ceiling($nextSt.nextRetryAtMs - (Get-NowMs)))
          if (Sleep-CheckingPause $waitMs) { break }
        }
        continue
      }

      $ready = $false
      for ($i = 0; $i -lt 15; $i++) {
        if (Sleep-CheckingPause 500) { $ready = $false; break }
        $ec = 0
        if ($hy2.spawnedInfo.IsExited([ref]$ec)) { break }
        foreach ($p in $hy2Ports) {
          if (Test-LocalPort $p) { $ready = $true; break }
        }
        if ($ready) { break }
      }
      $ecCheck = 0
      if ($hy2.spawnedInfo.IsExited([ref]$ecCheck)) {
        continue
      }
      if ($ready) {
        Write-Log "[info] hy2 connected (local forwarders ready, pid=$($hy2.pid))"
      }
    }

    # --- Supervise Forwarder (frpc or ssh) ---
    if (-not $skipFwd) {
      $fwdKey = if ($ActiveChildren.ContainsKey("frpc")) { "frpc" } elseif ($ActiveChildren.ContainsKey("ssh")) { "ssh" } else { $null }
      $fwd = if ($null -ne $fwdKey) { $ActiveChildren[$fwdKey] } else { $null }
      $fwdExited = $true
      if ($null -ne $fwd) {
        $fCode = 0
        $fwdExited = $fwd.spawnedInfo.IsExited([ref]$fCode)
        if ($fwdExited) {
          $fDelta = (Read-AppendedLogBytes $fwd.errLog $fwd.errOffset) + "\`n" + (Read-AppendedLogBytes $fwd.outLog $fwd.outOffset)
          $fwdAttemptFp = [string]$fwd.attemptConfigFingerprint
          $fwd.spawnedInfo.CloseProcessOnce() | Out-Null
          $ActiveChildren.Remove($fwdKey)
          $uLock = Acquire-ControlLock
          $fwdPersistOk = $false
          try {
            if (Test-RuntimeOwnershipLocked) {
              Persist-ChildrenUnderLock
              $fwdPersistOk = $true
            }
          } finally { Release-ControlLock $uLock }
          if (-not $fwdPersistOk) {
            Write-Log "[error] .runtime-children.json corrupted or ownership lost on $fwdKey exit; failing closed."
            break
          }
          Write-Log "[error] $fwdKey exited (code=$fCode): $($fDelta.Trim().Substring(0, [Math]::Min($fDelta.Trim().Length, 240)))"
          $nextSt = Record-AttemptFailure $fDelta $false $fwdAttemptFp
          if ($nextSt.circuitOpenReason) {
            Write-Log "[error] Circuit opened ($($nextSt.circuitOpenReason)); halting retries."
            break
          }
          if ($nextSt.nextRetryAtMs -gt (Get-NowMs)) {
            $waitMs = [int64][Math]::Max(200, [Math]::Ceiling($nextSt.nextRetryAtMs - (Get-NowMs)))
            if (Sleep-CheckingPause $waitMs) { break }
          }
          continue
        } elseif (-not $fwd.stableResetDone -and ((Get-NowMs) - $fwd.startedAtMs) -ge 60000) {
          $fwd.stableResetDone = $true
          Reset-FailureCounters
        }
      }

      if ($fwdExited) {
        try {
          $spawnRes = Spawn-SupervisedForwarder $frpcBlocked $hy2Ports
          $frpcBlocked = [bool]$spawnRes.FrpcBlocked
          if ($spawnRes.Status -eq "stop") { break }
          if ($spawnRes.Status -eq "backoff") {
            if (Sleep-CheckingPause ([Math]::Max(200, $spawnRes.WaitMs))) { break }
            continue
          }
          if ($spawnRes.Role -eq "frpc") {
            Write-Log "[info] start proxy success (frpc pid=$($spawnRes.Child.pid))"
          } elseif ($spawnRes.Role -eq "ssh") {
            Write-Log "[info] tunnel healthy (ssh-over-hy2 pid=$($spawnRes.Child.pid), 127.0.0.1:$($spawnRes.Effective.RemotePort) -> 127.0.0.1:$($spawnRes.Effective.LocalPort))"
          }
        } catch {
          $msg = $_.Exception.Message
          $isAv = Test-IsAvOrAccessException $_.Exception
          Write-Log "[error] forwarder launch failed: $msg"
          $nextSt = Record-AttemptFailure $msg ($isAv -and ($script:LastAttemptMode -eq "frp")) $script:LastAttemptFingerprint
          if ($nextSt.circuitOpenReason) { break }
          if ($nextSt.nextRetryAtMs -gt (Get-NowMs)) {
            $waitMs = [int64][Math]::Max(200, [Math]::Ceiling($nextSt.nextRetryAtMs - (Get-NowMs)))
            if (Sleep-CheckingPause $waitMs) { break }
          }
          continue
        }
      }
    } else {
      $hy2Now = $ActiveChildren["hysteria"]
      if ($null -ne $hy2Now -and (-not $hy2Now.stableResetDone) -and ((Get-NowMs) - $hy2Now.startedAtMs) -ge 60000) {
        $hy2Now.stableResetDone = $true
        Reset-FailureCounters
      }
    }

    if (Sleep-CheckingPause 3000) { break }
  }
} finally {
  Cleanup-AllChildren
}
`;
}
function generatePosixLauncherScript(options) {
  assertSafeLauncherOptions(options);
  const shRootDir = encodePosixSingleQuotedLiteral(options.installDir);
  const shMode = encodePosixSingleQuotedLiteral(options.mode);
  const shRemotePort = encodePosixSingleQuotedLiteral(String(options.remotePort));
  const shLocalPort = encodePosixSingleQuotedLiteral(String(options.localPort));
  const shSshTarget = encodePosixSingleQuotedLiteral(options.sshTarget.trim());
  const shDefaultNodeBin = encodePosixSingleQuotedLiteral("node");
  return `#!/bin/sh
set -eu
ROOT_DIR=${shRootDir}
BIN_DIR="$ROOT_DIR/bin"
CONFIG_DIR="$ROOT_DIR/config"
LOG_DIR="$ROOT_DIR/logs"
LOG_FILE="$LOG_DIR/cobyte-tunnel.log"
CONTROL_LOCK="$ROOT_DIR/.control.lock"
ALIVE_LOCK="$ROOT_DIR/.supervisor.alive.lock"
STATE_FILE="$ROOT_DIR/.supervisor.json"
LEGACY_STATE_FILE="$ROOT_DIR/.supervisor-state.json"
INIT_MARKER="$ROOT_DIR/.supervisor.initialized"
CHILDREN_FILE="$ROOT_DIR/.runtime-children.json"
META_FILE="$ROOT_DIR/tunnel-meta.json"
HY2_BIN="\${COBYTE_TUNNEL_HY2_BIN:-$BIN_DIR/hysteria}"
HY2_CONFIG="$CONFIG_DIR/hysteria.yaml"
FRPC_BIN="\${COBYTE_TUNNEL_FRPC_BIN:-$BIN_DIR/frpc}"
FRPC_CONFIG="$CONFIG_DIR/frpc.toml"
SSH_BIN="\${COBYTE_TUNNEL_SSH_BIN:-ssh}"
DEFAULT_NODE_BIN=${shDefaultNodeBin}
NODE_BIN="\${COBYTE_NODE_BIN:-$DEFAULT_NODE_BIN}"
DEFAULT_MODE=${shMode}
DEFAULT_REMOTE_PORT=${shRemotePort}
DEFAULT_LOCAL_PORT=${shLocalPort}
DEFAULT_SSH_TARGET=${shSshTarget}
MODE="$DEFAULT_MODE"
MODE_BOUND=""
REMOTE_PORT="$DEFAULT_REMOTE_PORT"
REMOTE_PORT_BOUND=""
LOCAL_PORT="$DEFAULT_LOCAL_PORT"
LOCAL_PORT_BOUND=""
SSH_TARGET="$DEFAULT_SSH_TARGET"
SSH_TARGET_BOUND=""
FORCE_MODE="0"

# Fail closed BEFORE creating logs/ or opening any file if Node helper is unavailable.
if ! [ -x "$NODE_BIN" ] && ! command -v "$NODE_BIN" >/dev/null 2>&1; then
  printf '%s\\n' "[error] Node binary ($NODE_BIN) unavailable; failing closed with 0 spawns." >&2
  exit 1
fi

run_state_helper() {
  # Close lock FDs 8 and 9 so helper subprocess never inherits kernel lock handles.
  COBYTE_ROOT_DIR="$ROOT_DIR" \\
  COBYTE_DEFAULT_MODE="$DEFAULT_MODE" \\
  COBYTE_DEFAULT_REMOTE_PORT="$DEFAULT_REMOTE_PORT" \\
  COBYTE_DEFAULT_LOCAL_PORT="$DEFAULT_LOCAL_PORT" \\
  COBYTE_DEFAULT_SSH_TARGET="$DEFAULT_SSH_TARGET" \\
  COBYTE_MODE="$MODE" \\
  COBYTE_MODE_BOUND="\${MODE_BOUND:-}" \\
  COBYTE_REMOTE_PORT="$REMOTE_PORT" \\
  COBYTE_REMOTE_PORT_BOUND="\${REMOTE_PORT_BOUND:-}" \\
  COBYTE_LOCAL_PORT="$LOCAL_PORT" \\
  COBYTE_LOCAL_PORT_BOUND="\${LOCAL_PORT_BOUND:-}" \\
  COBYTE_SSH_TARGET="$SSH_TARGET" \\
  COBYTE_SSH_TARGET_BOUND="\${SSH_TARGET_BOUND:-}" \\
  "$NODE_BIN" -- - \${1+"$@"} 8>&- 9>&- <<'__COBYTE_NODE_HELPER__'
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const cp = require("node:child_process");

const _argOffset = process.argv[1] === "-" ? 2 : 1;
const cmd = process.argv[_argOffset];
const cmdArgs = process.argv.slice(_argOffset + 1);
const root = process.env.COBYTE_ROOT_DIR;
const statePath = path.join(root, ".supervisor.json");
const legacyStatePath = path.join(root, ".supervisor-state.json");
const initPath = path.join(root, ".supervisor.initialized");
const childrenPath = path.join(root, ".runtime-children.json");
const metaPath = path.join(root, "tunnel-meta.json");
const backoffSchedule = [5000, 15000, 30000, 60000, 180000, 300000];
const validRoles = new Set(["hysteria", "forwarder", "frpc", "ssh"]);
const validModes = new Set(["auto", "frp", "ssh"]);

function normPath(p) {
  if (!p) return "";
  if (process.platform === "win32") {
    const stripped = p.startsWith("\\\\\\\\?\\\\") ? p.slice(4) : p;
    return path.resolve(stripped).replace(/[\\\\/]+$/, "").toLowerCase();
  }
  const resolved = path.posix.resolve(p);
  return resolved.length > 1 ? resolved.replace(/\\/+$/, "") : resolved;
}

function normPosixImage(p) {
  if (!p) return "";
  let s = p.trim();
  if (s.endsWith(" (deleted)")) s = s.slice(0, -" (deleted)".length);
  const n = path.posix.normalize(s);
  return n.length > 1 ? n.replace(/\\/+$/, "") : n;
}

function fsyncParentDir(p) {
  if (process.platform === "win32") return;
  let dirFd = null;
  try {
    dirFd = fs.openSync(path.dirname(p), fs.constants.O_RDONLY);
    fs.fsyncSync(dirFd);
  } catch {
    // ignore on filesystems that reject dir fsync
  } finally {
    if (dirFd !== null) {
      try { fs.closeSync(dirFd); } catch {}
    }
  }
}

function isWithinRoot(childNorm, rootNorm) {
  if (!childNorm || !rootNorm) return false;
  if (childNorm === rootNorm) return true;
  return childNorm.startsWith(rootNorm + path.sep.toLowerCase()) || childNorm.startsWith(rootNorm + "/") || childNorm.startsWith(rootNorm + "\\\\");
}

function getCandidateHomeDirs() {
  const out = new Set();
  for (const cand of [process.env.COBYTE_TUNNEL_HOME_DIR, process.env.HOME, process.env.USERPROFILE, os.homedir()]) {
    if (typeof cand === "string" && cand.trim()) {
      out.add(normPath(cand.trim()));
    }
  }
  return Array.from(out);
}

function isLegacyPath(targetNorm) {
  const homes = getCandidateHomeDirs();
  for (const h of homes) {
    for (const seg of [".t3", ".t3-plus", ".bytedock"]) {
      if (isWithinRoot(targetNorm, normPath(path.join(h, seg)))) return true;
    }
  }
  return false;
}

function resolveLongestRealpath(targetPath) {
  let cur = path.resolve(targetPath);
  const suffix = [];
  while (true) {
    try {
      const base = fs.realpathSync(cur);
      return suffix.length > 0 ? path.join(base, ...suffix.reverse()) : base;
    } catch (err) {
      if (!err || (err.code !== "ENOENT" && err.code !== "ENOTDIR")) {
        return path.resolve(targetPath);
      }
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(targetPath);
      suffix.push(path.basename(cur));
      cur = parent;
    }
  }
}

function isMacSystemTopSymlink(cursor) {
  if (process.platform !== "darwin") return false;
  return cursor === "/var" || cursor === "/tmp" || cursor === "/etc";
}

function assertSafeNoSymlinkChain(targetPath, field) {
  if (!targetPath || !targetPath.trim()) throw new Error("Empty tunnel path (" + field + ")");
  const resolved = path.resolve(targetPath);
  if (isLegacyPath(normPath(resolved))) {
    throw new Error("Refusing legacy directory path (" + field + "): " + targetPath);
  }
  const parsed = path.parse(resolved);
  const tail = resolved.slice(parsed.root.length);
  const segments = tail.split(/[\\\\/]+/).filter(Boolean);
  let cursor = parsed.root;
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    try {
      const st = fs.lstatSync(cursor);
      if (st.isSymbolicLink() && !isMacSystemTopSymlink(cursor)) {
        throw new Error("Refusing symlink/reparse point (" + field + "): " + cursor);
      }
    } catch (err) {
      if (err && err.code === "ENOENT") break;
      throw err;
    }
  }
  const realNorm = normPath(resolveLongestRealpath(resolved));
  if (isLegacyPath(realNorm)) {
    throw new Error("Refusing legacy realpath target (" + field + "): " + targetPath);
  }
}

function assertSafeSubpath(rootDir, targetPath, field) {
  assertSafeNoSymlinkChain(rootDir, field);
  assertSafeNoSymlinkChain(targetPath, field);
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!isWithinRoot(normPath(resolvedTarget), normPath(resolvedRoot))) {
    throw new Error("Tunnel subpath escapes root (" + field + "): " + targetPath);
  }
  const realRoot = normPath(resolveLongestRealpath(resolvedRoot));
  const realTarget = normPath(resolveLongestRealpath(resolvedTarget));
  if (!isWithinRoot(realTarget, realRoot)) {
    throw new Error("Tunnel subpath realpath escapes root (" + field + "): " + targetPath);
  }
}

function assertSafeWorkspace(rootDir) {
  const subs = [
    rootDir,
    path.join(rootDir, "bin"),
    path.join(rootDir, "config"),
    path.join(rootDir, "logs"),
    path.join(rootDir, "config", "hysteria.yaml"),
    path.join(rootDir, "config", "frpc.toml"),
    path.join(rootDir, "tunnel-meta.json"),
    path.join(rootDir, "tunnel-meta.json.tmp"),
    path.join(rootDir, ".control.lock"),
    path.join(rootDir, ".supervisor.alive.lock"),
    path.join(rootDir, ".supervisor.json"),
    path.join(rootDir, ".supervisor.json.tmp"),
    path.join(rootDir, ".supervisor-state.json"),
    path.join(rootDir, ".supervisor-state.json.tmp"),
    path.join(rootDir, ".runtime-children.json"),
    path.join(rootDir, ".runtime-children.json.tmp"),
    path.join(rootDir, ".supervisor.initialized"),
    path.join(rootDir, ".supervisor.initialized.tmp"),
    path.join(rootDir, "cobyte-tunnel.ps1"),
    path.join(rootDir, "cobyte-tunnel.cmd"),
    path.join(rootDir, "cobyte-tunnel.sh"),
    path.join(rootDir, "logs", "cobyte-tunnel.log"),
    path.join(rootDir, "logs", "t3-tunnel.log"),
    path.join(rootDir, "logs", "hysteria.log"),
    path.join(rootDir, "logs", "hysteria.err.log"),
    path.join(rootDir, "logs", "frpc.log"),
    path.join(rootDir, "logs", "frpc.err.log"),
    path.join(rootDir, "logs", "ssh-fwd.log"),
    path.join(rootDir, "logs", "ssh-fwd.err.log"),
  ];
  for (const s of subs) {
    assertSafeSubpath(rootDir, s, "workspace");
  }
}

function parseStrictPort(raw, label) {
  if (typeof raw !== "string" || !/^[0-9]+$/.test(raw)) {
    throw new Error("Invalid " + label + ": " + String(raw));
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > 65535) {
    throw new Error("Invalid " + label + " out of range 1..65535: " + raw);
  }
  return n;
}

function validateSshTarget(raw) {
  if (typeof raw !== "string" || /[\\0\\r\\n]/.test(raw)) {
    throw new Error("Invalid sshTarget");
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.startsWith("-") || /\\s/.test(trimmed)) {
    throw new Error("Invalid sshTarget");
  }
  return trimmed;
}

function parseStrictCliArgs(tokens) {
  let mode = null;
  let remotePort = null;
  let localPort = null;
  let sshTarget = null;
  let force = false;
  let posIdx = 0;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.startsWith("-")) {
      const eqIdx = tok.indexOf("=");
      const flagPart = eqIdx > 0 ? tok.slice(0, eqIdx) : tok;
      const hasInline = eqIdx > 0;
      const inlineVal = hasInline ? tok.slice(eqIdx + 1) : undefined;
      const lower = flagPart.toLowerCase();
      if (lower === "-force" || lower === "--force") {
        if (hasInline) {
          if (inlineVal === "true") force = true;
          else if (inlineVal === "false") force = false;
          else throw new Error("Invalid value for " + flagPart + ": " + inlineVal);
        } else {
          force = true;
        }
        continue;
      }
      const readVal = () => {
        if (hasInline) return inlineVal;
        if (i + 1 >= tokens.length) throw new Error("Missing value for " + flagPart);
        i += 1;
        return tokens[i];
      };
      if (lower === "-mode" || lower === "--mode") {
        const v = readVal();
        if (!validModes.has(v)) throw new Error("Invalid mode: " + v);
        mode = v;
        continue;
      }
      if (lower === "-remoteport" || lower === "--remote-port") {
        remotePort = parseStrictPort(readVal(), "remotePort");
        continue;
      }
      if (lower === "-localport" || lower === "--local-port") {
        localPort = parseStrictPort(readVal(), "localPort");
        continue;
      }
      if (lower === "-sshtarget" || lower === "--ssh-target") {
        sshTarget = validateSshTarget(readVal());
        continue;
      }
      throw new Error("Unknown flag: " + tok);
    }
    if (posIdx === 0) {
      if (!validModes.has(tok)) throw new Error("Invalid positional mode: " + tok);
      mode = tok;
    } else if (posIdx === 1) {
      remotePort = parseStrictPort(tok, "remotePort");
    } else if (posIdx === 2) {
      localPort = parseStrictPort(tok, "localPort");
    } else if (posIdx === 3) {
      sshTarget = validateSshTarget(tok);
    } else {
      throw new Error("Unexpected positional argument: " + tok);
    }
    posIdx += 1;
  }
  return { mode, remotePort, localPort, sshTarget, force };
}

function atomicWrite(p, text) {
  const tmp = p + ".tmp";
  assertSafeSubpath(root, p, "atomicWrite");
  assertSafeSubpath(root, tmp, "atomicWriteTmp");
  const fd = fs.openSync(tmp, "w");
  try { fs.writeSync(fd, text, 0, "utf8"); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, p);
  fsyncParentDir(p);
}

function shaOrMissing(p) {
  try { return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex"); } catch { return "missing"; }
}

function resolveEffectiveConfig() {
  let mode = process.env.COBYTE_DEFAULT_MODE || "auto";
  let remotePort = parseInt(process.env.COBYTE_DEFAULT_REMOTE_PORT || "3773", 10) || 3773;
  let localPort = parseInt(process.env.COBYTE_DEFAULT_LOCAL_PORT || "3773", 10) || 3773;
  let sshTarget = (process.env.COBYTE_DEFAULT_SSH_TARGET || "my-vps").trim();
  const modeBound = process.env.COBYTE_MODE_BOUND === "1";
  const remoteBound = process.env.COBYTE_REMOTE_PORT_BOUND === "1";
  const localBound = process.env.COBYTE_LOCAL_PORT_BOUND === "1";
  const sshBound = process.env.COBYTE_SSH_TARGET_BOUND === "1";
  try {
    if (fs.existsSync(metaPath)) {
      assertSafeSubpath(root, metaPath, "tunnelMeta");
      const m = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      if (m && typeof m === "object" && !Array.isArray(m)) {
        if (typeof m.mode === "string" && validModes.has(m.mode.trim())) mode = m.mode.trim();
        if (typeof m.remotePort === "number" && Number.isInteger(m.remotePort) && m.remotePort >= 1 && m.remotePort <= 65535) remotePort = m.remotePort;
        if (typeof m.localPort === "number" && Number.isInteger(m.localPort) && m.localPort >= 1 && m.localPort <= 65535) localPort = m.localPort;
        if (typeof m.sshTarget === "string") {
          try { sshTarget = validateSshTarget(m.sshTarget); } catch {}
        }
      }
    }
  } catch {}
  if (modeBound) mode = process.env.COBYTE_MODE || mode;
  if (remoteBound) remotePort = parseInt(process.env.COBYTE_REMOTE_PORT || String(remotePort), 10) || remotePort;
  if (localBound) localPort = parseInt(process.env.COBYTE_LOCAL_PORT || String(localPort), 10) || localPort;
  if (sshBound) sshTarget = process.env.COBYTE_SSH_TARGET || sshTarget;

  const hy2 = shaOrMissing(path.join(root, "config", "hysteria.yaml"));
  const frp = shaOrMissing(path.join(root, "config", "frpc.toml"));
  const canonical = "v1\\nmode=" + mode + "\\nremotePort=" + remotePort + "\\nlocalPort=" + localPort + "\\nsshTarget=" + sshTarget + "\\nhysteria=" + hy2 + "\\nfrpc=" + frp;
  const configFingerprint = crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
  return { mode, remotePort, localPort, sshTarget, configFingerprint };
}

function readState(allowMigrate = false) {
  try {
    assertSafeSubpath(root, statePath, "supervisorState");
    assertSafeSubpath(root, legacyStatePath, "legacySupervisorState");
  } catch {
    return { corrupted: true, state: { paused: true, consecutiveFailures: 0, nextRetryAtMs: 0, configFingerprint: "", consecutiveAuthFailures: 0, circuitOpenReason: "state_corrupted", stopRequestedInstance: null } };
  }
  const init = fs.existsSync(initPath);
  const canonicalExists = fs.existsSync(statePath);
  const legacyExists = !canonicalExists && fs.existsSync(legacyStatePath);
  const activePath = canonicalExists ? statePath : (legacyExists ? legacyStatePath : null);
  if (!activePath) {
    if (init) return { corrupted: true, state: { paused: true, consecutiveFailures: 0, nextRetryAtMs: 0, configFingerprint: "", consecutiveAuthFailures: 0, circuitOpenReason: "state_corrupted", stopRequestedInstance: null } };
    return { corrupted: false, state: { paused: false, consecutiveFailures: 0, nextRetryAtMs: 0, configFingerprint: "", consecutiveAuthFailures: 0, circuitOpenReason: null, stopRequestedInstance: null } };
  }
  try {
    const raw = fs.readFileSync(activePath, "utf8");
    if (!raw.trim()) throw new Error("empty");
    const o = JSON.parse(raw);
    if (!o || typeof o !== "object" || Array.isArray(o)) throw new Error("not object");
    if (typeof o.paused !== "boolean") throw new Error("paused");
    if (typeof o.consecutiveFailures !== "number" || !Number.isSafeInteger(o.consecutiveFailures) || o.consecutiveFailures < 0) throw new Error("cf");
    if (typeof o.nextRetryAtMs !== "number" || !Number.isFinite(o.nextRetryAtMs) || o.nextRetryAtMs < 0) throw new Error("nrm");
    if (typeof o.configFingerprint !== "string") throw new Error("fp");
    if (typeof o.consecutiveAuthFailures !== "number" || !Number.isSafeInteger(o.consecutiveAuthFailures) || o.consecutiveAuthFailures < 0) throw new Error("caf");
    if (o.circuitOpenReason !== null && (typeof o.circuitOpenReason !== "string" || o.circuitOpenReason.length === 0)) throw new Error("cor");
    let stopRequestedInstance = null;
    if (o.stopRequestedInstance !== undefined && o.stopRequestedInstance !== null) {
      if (typeof o.stopRequestedInstance !== "string" || !o.stopRequestedInstance.trim()) throw new Error("sri");
      stopRequestedInstance = o.stopRequestedInstance.trim();
    }
    const state = { paused: o.paused, consecutiveFailures: o.consecutiveFailures, nextRetryAtMs: o.nextRetryAtMs, configFingerprint: o.configFingerprint, consecutiveAuthFailures: o.consecutiveAuthFailures, circuitOpenReason: o.circuitOpenReason, stopRequestedInstance };
    if (legacyExists && allowMigrate) {
      try { writeState(state); } catch {}
    }
    return { corrupted: false, state };
  } catch {
    return { corrupted: true, state: { paused: true, consecutiveFailures: 0, nextRetryAtMs: 0, configFingerprint: "", consecutiveAuthFailures: 0, circuitOpenReason: "state_corrupted", stopRequestedInstance: null } };
  }
}

function writeState(st) {
  if (!fs.existsSync(initPath)) atomicWrite(initPath, "1");
  const normalized = {
    paused: Boolean(st.paused),
    consecutiveFailures: st.consecutiveFailures,
    nextRetryAtMs: st.nextRetryAtMs,
    configFingerprint: st.configFingerprint,
    consecutiveAuthFailures: st.consecutiveAuthFailures,
    circuitOpenReason: st.circuitOpenReason ?? null,
    stopRequestedInstance: st.stopRequestedInstance ?? null,
  };
  atomicWrite(statePath, JSON.stringify(normalized, null, 2));
  try {
    const lst = fs.lstatSync(legacyStatePath);
    if (!lst.isSymbolicLink() && lst.isFile()) {
      fs.unlinkSync(legacyStatePath);
      fsyncParentDir(legacyStatePath);
    }
  } catch {}
}

function validateChildren(expectedSupPid, expectedSupFt) {
  const requireOwner = expectedSupPid !== undefined && expectedSupFt !== undefined;
  if (!fs.existsSync(childrenPath)) return { ok: !requireOwner };
  try {
    assertSafeSubpath(root, childrenPath, "runtimeChildren");
    const raw = fs.readFileSync(childrenPath, "utf8");
    if (!raw.trim()) return { ok: false };
    const o = JSON.parse(raw);
    if (!o || typeof o !== "object" || Array.isArray(o)) return { ok: false };
    const bothNull = o.supervisorPid === null && o.supervisorCreationFileTime === null;
    const bothValid = typeof o.supervisorPid === "number" && Number.isSafeInteger(o.supervisorPid) && o.supervisorPid > 0 && typeof o.supervisorCreationFileTime === "string" && o.supervisorCreationFileTime.trim().length > 0;
    if (!bothNull && !bothValid) return { ok: false };
    if (o.supervisorImagePath !== undefined && o.supervisorImagePath !== null && typeof o.supervisorImagePath !== "string") return { ok: false };
    if (!Array.isArray(o.children)) return { ok: false };
    for (const c of o.children) {
      if (!c || typeof c !== "object" || Array.isArray(c)) return { ok: false };
      if (!validRoles.has(c.role)) return { ok: false };
      if (typeof c.pid !== "number" || !Number.isSafeInteger(c.pid) || c.pid <= 0) return { ok: false };
      if (typeof c.creationFileTime !== "string" || !c.creationFileTime.trim()) return { ok: false };
      if (typeof c.imagePath !== "string" || !c.imagePath.trim()) return { ok: false };
    }
    if (requireOwner) {
      if (!bothValid || o.supervisorPid !== expectedSupPid || o.supervisorCreationFileTime !== expectedSupFt) {
        return { ok: false };
      }
    }
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

function readMsysPsRow(pid) {
  const r = cp.spawnSync("ps", ["-p", String(pid)], { encoding: "utf8" });
  const lines = (r.stdout || "").split(/\\r?\\n/).slice(1);
  for (const line of lines) {
    const m = line.trim().match(/^(\\d+)\\s+(\\d+)\\s+(\\d+)\\s+(\\d+)\\s+(.*)$/);
    if (m && parseInt(m[1], 10) === pid) {
      const rest = m[5] || "";
      if (rest.includes("<defunct>")) return { alive: false, ppid: 0, winPid: 0, stime: "", cmd: "" };
      const parts = rest.split(/\\s+/);
      return { alive: true, ppid: parseInt(m[2], 10) || 0, winPid: parseInt(m[4], 10) || 0, stime: parts[2] || "", cmd: parts.slice(3).join(" ") };
    }
  }
  return { alive: false, ppid: 0, winPid: 0, stime: "", cmd: "" };
}

function readMacOsRealImage(pid) {
  const py = cp.spawnSync(
    "python3",
    [
      "-c",
      [
        "import ctypes, sys",
        "pid = int(sys.argv[1])",
        "lib = ctypes.CDLL(\\x27/usr/lib/libSystem.B.dylib\\x27)",
        "buf = ctypes.create_string_buffer(4096)",
        "n = lib.proc_pidpath(ctypes.c_int(pid), buf, ctypes.c_uint32(4096))",
        "if n > 0: sys.stdout.write(buf.value.decode(\\x27utf-8\\x27, \\x27ignore\\x27))",
      ].join("\\n"),
      String(pid),
    ],
    { encoding: "utf8" },
  );
  if (!py.error && py.status === 0) {
    const p = (py.stdout || "").trim();
    if (p.startsWith("/")) return p;
  }
  const cr = cp.spawnSync("ps", ["-p", String(pid), "-o", "comm="], { encoding: "utf8" });
  const comm = (cr.stdout || "").trim();
  if (comm.startsWith("/") && fs.existsSync(comm)) return comm;
  return "";
}

function readProcIdentity(pid) {
  if (process.platform === "win32") {
    const row = readMsysPsRow(pid);
    if (!row.alive) return { state: "exited", ft: "", img: "", ppid: null };
    return { state: "ok", ft: "msys:" + row.winPid + ":" + row.stime, img: row.cmd || "", ppid: row.ppid || null };
  }
  try {
    if (fs.existsSync("/proc/" + pid + "/stat")) {
      const s = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
      const i = s.lastIndexOf(")");
      if (i > 0) {
        const fields = s.slice(i + 1).trim().split(/\\s+/);
        if (fields[0] === "Z" || fields[0] === "X") return { state: "exited", ft: "", img: "", ppid: null };
        const ppid = parseInt(fields[1] || "0", 10);
        const ticks = fields[19];
        let img = "";
        try {
          img = fs.readlinkSync("/proc/" + pid + "/exe");
          if (img.endsWith(" (deleted)")) img = img.slice(0, -" (deleted)".length);
        } catch {}
        if (ticks && /^\\d+$/.test(ticks)) {
          return { state: "ok", ft: "proc:" + ticks, img, ppid: Number.isSafeInteger(ppid) && ppid > 0 ? ppid : null };
        }
      }
      return { state: "unknown", ft: "", img: "", ppid: null };
    }
  } catch (e) {
    if (e && (e.code === "ENOENT" || e.code === "ESRCH")) return { state: "exited", ft: "", img: "", ppid: null };
    return { state: "unknown", ft: "", img: "", ppid: null };
  }
  try {
    process.kill(pid, 0);
  } catch (e) {
    if (e && e.code === "ESRCH") return { state: "exited", ft: "", img: "", ppid: null };
    return { state: "unknown", ft: "", img: "", ppid: null };
  }
  const r = cp.spawnSync("ps", ["-p", String(pid), "-o", "stat=,ppid=,lstart="], { encoding: "utf8" });
  const line = (r.stdout || "").trim();
  if (!line) return { state: "unknown", ft: "", img: "", ppid: null };
  const m = line.match(/^(\\S+)\\s+(\\d+)\\s+(.*)$/);
  if (!m) return { state: "unknown", ft: "", img: "", ppid: null };
  if (m[1].startsWith("Z")) return { state: "exited", ft: "", img: "", ppid: null };
  const ppid = parseInt(m[2], 10);
  const lstart = (m[3] || "").trim();
  if (!lstart) return { state: "unknown", ft: "", img: "", ppid: null };
  const realImg = readMacOsRealImage(pid);
  return { state: "ok", ft: "lstart:" + lstart, img: realImg, ppid: Number.isSafeInteger(ppid) && ppid > 0 ? ppid : null };
}

function normMsysWinImage(p) {
  let s = (p || "").trim().replace(/\\\\/g, "/");
  const m = s.match(/^\\/([a-zA-Z])\\/(.*)$/);
  if (m) s = m[1].toLowerCase() + ":/" + m[2];
  s = s.replace(/\\/+$/, "").toLowerCase();
  if (s.endsWith(".exe")) s = s.slice(0, -4);
  return s;
}

function resolveExecutableOnDisk(rawBin) {
  if (!rawBin || !rawBin.trim()) throw new Error("Empty executable path");
  let candidate = rawBin.trim();
  if (process.platform === "win32") {
    const m = candidate.match(/^\\/([a-zA-Z])\\/(.*)$/);
    if (m) candidate = m[1] + ":/" + m[2];
  }
  const st = fs.statSync(candidate);
  if (!st.isFile()) throw new Error("Executable path is not a regular file: " + rawBin);
  if (process.platform !== "win32") {
    fs.accessSync(candidate, fs.constants.X_OK);
  }
  const realBin = fs.realpathSync(candidate);
  let expectedImg = realBin;
  try {
    const fd = fs.openSync(realBin, "r");
    try {
      const buf = Buffer.alloc(256);
      const n = fs.readSync(fd, buf, 0, 256, 0);
      if (n >= 2 && buf[0] === 0x23 && buf[1] === 0x21) {
        const firstLine = buf.toString("utf8", 2, n).split(/\\r?\\n/)[0].trim();
        const parts = firstLine.split(/[ \\t]+/).filter(Boolean);
        const interp = parts[0] || "";
        if (interp) {
          if (process.platform === "win32") {
            const base = path.posix.basename(interp);
            if (base === "sh" || base === "bash" || base === "dash") {
              expectedImg = "/usr/bin/sh";
            }
          } else if (path.posix.basename(interp) === "env" && parts[1]) {
            const which = cp.spawnSync("sh", ["-c", "command -v -- \\"$1\\"", "--", parts[1]], { encoding: "utf8" });
            const resolvedArg = (which.stdout || "").trim();
            if (resolvedArg && fs.existsSync(resolvedArg)) {
              expectedImg = fs.realpathSync(resolvedArg);
            } else if (fs.existsSync(interp)) {
              expectedImg = fs.realpathSync(interp);
            }
          } else if (fs.existsSync(interp)) {
            expectedImg = fs.realpathSync(interp);
          }
        }
      }
    } finally { fs.closeSync(fd); }
  } catch {}
  return { realBin, expectedImg };
}

function posixImgMatches(actual, expected) {
  if (!expected) return true;
  if (!actual) return false;
  if (process.platform === "win32") {
    const na = normMsysWinImage(actual);
    const ne = normMsysWinImage(expected);
    if (na === ne) return true;
    if (ne.startsWith("/usr/bin/") && na.endsWith(ne)) return true;
    if (na.startsWith("/usr/bin/") && ne.endsWith(na)) return true;
    return false;
  }
  const na = normPosixImage(actual);
  const ne = normPosixImage(expected);
  if (expected.includes("/")) {
    return na === ne;
  }
  if (na === ne) return true;
  return path.posix.basename(na) === path.posix.basename(ne);
}

function terminateWin32OpenProcessSync(winPid, waitMs) {
  const ps = [
    "Add-Type -TypeDefinition @\\x27",
    "using System;",
    "using System.Runtime.InteropServices;",
    "public static class CoByteMsysTerm {",
    "  [DllImport(\\"kernel32.dll\\", SetLastError = true)] static extern IntPtr OpenProcess(uint a, bool i, int p);",
    "  [DllImport(\\"kernel32.dll\\", SetLastError = true)] static extern bool TerminateProcess(IntPtr h, uint c);",
    "  [DllImport(\\"kernel32.dll\\", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr h, uint ms);",
    "  [DllImport(\\"kernel32.dll\\", SetLastError = true)] static extern bool CloseHandle(IntPtr h);",
    "  public static string Kill(int pid, int wMs) {",
    "    IntPtr h = OpenProcess(0x1000 | 0x0001 | 0x00100000, false, pid);",
    "    if (h == IntPtr.Zero) return Marshal.GetLastWin32Error() == 87 ? \\"EXITED\\" : \\"UNVERIFIED\\";",
    "    try {",
    "      if (WaitForSingleObject(h, 0) == 0) return \\"EXITED\\";",
    "      if (!TerminateProcess(h, 1)) return WaitForSingleObject(h, 0) == 0 ? \\"EXITED\\" : \\"UNVERIFIED\\";",
    "      return WaitForSingleObject(h, (uint)Math.Max(0, wMs)) == 0 ? \\"TERMINATED\\" : \\"TIMEOUT\\";",
    "    } finally { CloseHandle(h); }",
    "  }",
    "}",
    "\\x27@",
    "Write-Output ([CoByteMsysTerm]::Kill([int]$env:COBYTE_WIN_PID, [int]$env:COBYTE_WAIT_MS))",
  ].join("\\n");
  const encoded = Buffer.from(ps, "utf16le").toString("base64");
  const res = cp.spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, COBYTE_WIN_PID: String(winPid), COBYTE_WAIT_MS: String(waitMs) },
  });
  const out = (res.stdout || "").trim().split(/\\r?\\n/).pop();
  if (out === "TERMINATED" || out === "EXITED" || out === "TIMEOUT" || out === "UNVERIFIED") return out;
  return "UNVERIFIED";
}

function isDirectChildAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform === "win32") {
    return readMsysPsRow(pid).alive;
  }
  try {
    if (fs.existsSync("/proc/" + pid + "/stat")) {
      const s = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
      const i = s.lastIndexOf(")");
      if (i > 0) {
        const stateCh = s.slice(i + 1).trim().split(/\\s+/)[0];
        if (stateCh === "Z" || stateCh === "X") return false;
        return true;
      }
    }
  } catch (e) {
    if (e && (e.code === "ENOENT" || e.code === "ESRCH")) return false;
  }
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (!fs.existsSync("/proc")) {
    const r = cp.spawnSync("ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8" });
    const st = (r.stdout || "").trim();
    if (!st || st.startsWith("Z")) return false;
  }
  return true;
}

async function terminateVerifiedChild(pid, expectedFt, expectedImg, waitMs) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !expectedFt) return "UNVERIFIED";
  const id = readProcIdentity(pid);
  if (id.state === "exited") return "EXITED";
  if (id.state !== "ok" || !id.ft || (expectedImg && !id.img)) return "UNVERIFIED";
  if (id.ft !== expectedFt || !posixImgMatches(id.img, expectedImg)) {
    return "REUSED";
  }

  if (process.platform === "linux" && fs.existsSync("/proc")) {
    const pyCheck = cp.spawnSync("python3", ["--version"], { stdio: "ignore" });
    if (!pyCheck.error && pyCheck.status === 0) {
      const pyCode = [
        "import ctypes, ctypes.util, errno, os, select, signal, sys, time",
        "pid, exp_ft, exp_img, w_ms = int(sys.argv[1]), sys.argv[2], sys.argv[3], int(sys.argv[4])",
        "libc = ctypes.CDLL(ctypes.util.find_library(\\x27c\\x27) or \\x27libc.so.6\\x27, use_errno=True)",
        "def img_matches(actual, expected):",
        "  if not expected: return True",
        "  if not actual: return False",
        "  if actual.endswith(\\x27 (deleted)\\x27): actual = actual[:-10]",
        "  na, ne = os.path.normpath(actual), os.path.normpath(expected)",
        "  if len(na) > 1: na = na.rstrip(\\x27/\\x27)",
        "  if len(ne) > 1: ne = ne.rstrip(\\x27/\\x27)",
        "  if \\x27/\\x27 in expected: return na == ne",
        "  return na == ne or os.path.basename(na) == os.path.basename(ne)",
        "pidfd = -1",
        "try:",
        "  if hasattr(os, \\x27pidfd_open\\x27):",
        "    pidfd = os.pidfd_open(pid, 0)",
        "  else:",
        "    pidfd = libc.syscall(434, ctypes.c_int(pid), ctypes.c_uint(0))",
        "    if pidfd < 0:",
        "      err = ctypes.get_errno()",
        "      raise OSError(err, os.strerror(err))",
        "except OSError as e:",
        "  print(\\x27EXITED\\x27 if e.errno == errno.ESRCH else \\x27UNVERIFIED\\x27); sys.exit(0)",
        "try:",
        "  with open(f\\x27/proc/{pid}/stat\\x27) as f: raw = f.read()",
        "  idx = raw.rfind(\\x27)\\x27)",
        "  fields = raw[idx+1:].strip().split()",
        "  if fields[0] in (\\x27Z\\x27,\\x27X\\x27): print(\\x27EXITED\\x27); sys.exit(0)",
        "  ft = f\\x27proc:{fields[19]}\\x27",
        "  try: real_img = os.readlink(f\\x27/proc/{pid}/exe\\x27)",
        "  except OSError: print(\\x27UNVERIFIED\\x27); sys.exit(0)",
        "  if real_img.endswith(\\x27 (deleted)\\x27): real_img = real_img[:-10]",
        "  if ft != exp_ft or not img_matches(real_img, exp_img): print(\\x27REUSED\\x27); sys.exit(0)",
        "  rc = libc.syscall(424, ctypes.c_int(pidfd), ctypes.c_int(signal.SIGTERM), ctypes.c_void_p(0), ctypes.c_uint(0))",
        "  if rc < 0: print(\\x27EXITED\\x27 if ctypes.get_errno() == errno.ESRCH else \\x27UNVERIFIED\\x27); sys.exit(0)",
        "  dl = time.monotonic() + max(0.0, w_ms / 1000.0)",
        "  ks = False",
        "  while time.monotonic() < dl:",
        "    r,_,_ = select.select([pidfd],[],[],0.05)",
        "    if r: print(\\x27TERMINATED\\x27); sys.exit(0)",
        "    if not ks and (dl - time.monotonic()) <= (w_ms / 2000.0):",
        "      ks = True",
        "      libc.syscall(424, ctypes.c_int(pidfd), ctypes.c_int(signal.SIGKILL), ctypes.c_void_p(0), ctypes.c_uint(0))",
        "  r,_,_ = select.select([pidfd],[],[],0)",
        "  print(\\x27TERMINATED\\x27 if r else \\x27TIMEOUT\\x27)",
        "finally: os.close(pidfd)",
      ].join("\\n");
      const r = cp.spawnSync("python3", ["-c", pyCode, String(pid), expectedFt, expectedImg || "", String(waitMs)], { encoding: "utf8" });
      const out = (r.stdout || "").trim().split(/\\r?\\n/).pop();
      if (out === "TERMINATED" || out === "EXITED" || out === "REUSED" || out === "TIMEOUT") return out;
      return "UNVERIFIED";
    }
    return "UNVERIFIED";
  }

  if (process.platform === "win32") {
    const row = readMsysPsRow(pid);
    if (!row.alive || row.winPid <= 0) return "EXITED";
    if (("msys:" + row.winPid + ":" + row.stime) !== expectedFt || !posixImgMatches(row.cmd || "", expectedImg)) {
      return "REUSED";
    }
    return terminateWin32OpenProcessSync(row.winPid, waitMs);
  }

  // Kernel instance binding (pidfd on Linux / Win32 handle on win32) unavailable: fail closed with 0 signals.
  return "UNVERIFIED";
}

function readDelta(logFile, offset) {
  try {
    if (!fs.existsSync(logFile)) return "";
    const st = fs.statSync(logFile);
    if (st.size <= offset) return "";
    const len = Math.min(st.size - offset, 65536);
    const fd = fs.openSync(logFile, "r");
    try {
      const buf = Buffer.alloc(len);
      const n = fs.readSync(fd, buf, 0, len, offset);
      return buf.toString("utf8", 0, n);
    } finally { fs.closeSync(fd); }
  } catch { return ""; }
}

async function probeHealth() {
  if (!fs.existsSync(metaPath)) return false;
  let url = "";
  let allowLegacyFallback = false;
  let metaExpectedEnvId = "";
  try {
    assertSafeSubpath(root, metaPath, "tunnelMeta");
    const m = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    if (m && typeof m === "object" && !Array.isArray(m)) {
      if (typeof m.healthUrl === "string") url = m.healthUrl.trim();
      if (m.allowLegacyEnvironmentFallback === true) allowLegacyFallback = true;
      if (typeof m.expectedEnvironmentId === "string") metaExpectedEnvId = m.expectedEnvironmentId.trim();
    }
  } catch { return false; }
  if (!url) return false;
  const expectedEnvId = (process.env.COBYTE_EXPECTED_ENVIRONMENT_ID || "").trim() || metaExpectedEnvId;
  let parsed;
  try { parsed = new URL(url); } catch { return false; }
  const normPath = parsed.pathname.replace(/\\/+$/, "");
  const isEnv = /\\/\\.well-known\\/(?:cobyte|t3)\\/environment$/i.test(normPath);
  const candidates = [url];
  if (/\\/\\.well-known\\/t3\\/environment$/i.test(normPath)) {
    const u2 = new URL(parsed.toString());
    u2.pathname = normPath.replace(/\\/\\.well-known\\/t3\\/environment$/i, "/.well-known/cobyte/environment");
    candidates.unshift(u2.toString());
  } else if (allowLegacyFallback && /\\/\\.well-known\\/cobyte\\/environment$/i.test(normPath)) {
    const u2 = new URL(parsed.toString());
    u2.pathname = normPath.replace(/\\/\\.well-known\\/cobyte\\/environment$/i, "/.well-known/t3/environment");
    candidates.push(u2.toString());
  }
  for (let idx = 0; idx < candidates.length; idx++) {
    const targetUrl = candidates[idx];
    const targetNormPath = new URL(targetUrl).pathname.replace(/\\/+$/, "");
    const isLegacyTarget = /\\/\\.well-known\\/t3\\/environment$/i.test(targetNormPath);
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 5000);
    try {
      const resp = await fetch(targetUrl, { method: "GET", redirect: "manual", signal: ctrl.signal });
      if (resp.status === 404 && idx < candidates.length - 1) continue;
      if (isEnv) {
        if (resp.status < 200 || resp.status >= 300) return false;
        const mime = (resp.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
        if (mime !== "application/json") return false;
        const body = await resp.json();
        if (!body || typeof body !== "object" || Array.isArray(body)) return false;
        if (body.ok === false) return false;
        const gotEnvId = typeof body.environmentId === "string" ? body.environmentId.trim() : "";
        if (!gotEnvId) return false;
        if (!isLegacyTarget) {
          const sv = typeof body.serverVersion === "string" ? body.serverVersion.trim() : "";
          const plat = body.platform && typeof body.platform === "object" && !Array.isArray(body.platform) ? body.platform : null;
          const platOs = plat && typeof plat.os === "string" ? plat.os.trim() : "";
          const platArch = plat && typeof plat.arch === "string" ? plat.arch.trim() : "";
          if (!sv || !platOs || !platArch) return false;
        }
        if (expectedEnvId && gotEnvId !== expectedEnvId) return false;
        return true;
      }
      return resp.status >= 200 && resp.status < 400;
    } catch { return false; } finally { clearTimeout(t); }
  }
  return false;
}

(async () => {
  if (cmd === "parse_cli_args") {
    try {
      const p = parseStrictCliArgs(cmdArgs);
      const boundMask = (p.mode !== null ? "1" : "0") + (p.remotePort !== null ? "1" : "0") + (p.localPort !== null ? "1" : "0") + (p.sshTarget !== null ? "1" : "0");
      console.log("M:" + (p.mode !== null ? p.mode : process.env.COBYTE_DEFAULT_MODE));
      console.log("RP:" + (p.remotePort !== null ? String(p.remotePort) : process.env.COBYTE_DEFAULT_REMOTE_PORT));
      console.log("LP:" + (p.localPort !== null ? String(p.localPort) : process.env.COBYTE_DEFAULT_LOCAL_PORT));
      console.log("ST:" + (p.sshTarget !== null ? p.sshTarget : process.env.COBYTE_DEFAULT_SSH_TARGET));
      console.log("B:" + boundMask);
      console.log("F:" + (p.force ? "1" : "0"));
    } catch (err) {
      console.error("[error] Invalid CLI arguments: " + (err && err.message ? err.message : String(err)));
      process.exit(1);
    }
  } else if (cmd === "check_safe_workspace") {
    try {
      assertSafeWorkspace(root);
      console.log("SAFE");
    } catch (err) {
      console.error("[error] Unsafe tunnel workspace rejected: " + (err && err.message ? err.message : String(err)));
      process.exit(1);
    }
  } else if (cmd === "check_safe_path") {
    try {
      for (const target of cmdArgs) {
        if (target) assertSafeSubpath(root, target, "path");
      }
      console.log("SAFE");
    } catch (err) {
      console.error("[error] Unsafe tunnel path rejected: " + (err && err.message ? err.message : String(err)));
      process.exit(1);
    }
  } else if (cmd === "prepare_ready_file") {
    try {
      const readyFile = cmdArgs[0] || "";
      const lockFile = cmdArgs[1] || "";
      if (lockFile) assertSafeSubpath(root, lockFile, "lockFile");
      assertSafeSubpath(root, readyFile, "readyFile");
      const fd = fs.openSync(
        readyFile,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
        0o600,
      );
      fs.closeSync(fd);
      console.log("OK");
    } catch (err) {
      console.error("[error] Unsafe or pre-existing readiness file rejected: " + (err && err.message ? err.message : String(err)));
      process.exit(1);
    }
  } else if (cmd === "reclaim_prior_children") {
    if (!fs.existsSync(childrenPath)) {
      console.log("OK");
      return;
    }
    if (!validateChildren().ok) {
      console.log("ERROR:corrupted");
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(childrenPath, "utf8"));
    } catch {
      console.log("ERROR:corrupted");
      return;
    }
    const priorChildren = Array.isArray(parsed.children) ? parsed.children : [];
    if (priorChildren.length === 0) {
      console.log("OK");
      return;
    }
    const surviving = [];
    for (const c of priorChildren) {
      const res = await terminateVerifiedChild(c.pid, c.creationFileTime, c.imagePath, 2000);
      if (res !== "EXITED" && res !== "TERMINATED" && res !== "REUSED") {
        surviving.push(c);
      }
    }
    if (surviving.length > 0) {
      atomicWrite(
        childrenPath,
        JSON.stringify(
          {
            supervisorPid: null,
            supervisorCreationFileTime: null,
            supervisorImagePath: null,
            children: surviving,
          },
          null,
          2,
        ),
      );
      console.log("FAILED:" + surviving.map((s) => s.pid).join(","));
      return;
    }
    console.log("OK");
  } else if (cmd === "wait_holder") {
    const holderPid = parseInt(cmdArgs[0] || "0", 10);
    const readyFile = cmdArgs[1] || "";
    const budgetMs = Math.max(100, parseInt(cmdArgs[2] || "3000", 10) || 3000);
    const deadline = Date.now() + budgetMs;
    const readStatus = () => {
      try {
        if (!fs.existsSync(readyFile)) return "";
        const txt = fs.readFileSync(readyFile, "utf8").trim().split(/\\r?\\n/)[0] || "";
        return txt.trim();
      } catch { return ""; }
    };
    while (true) {
      const st = readStatus();
      if (st === "READY" || st === "BUSY" || st === "ERROR") {
        console.log(st);
        return;
      }
      if (!isDirectChildAlive(holderPid)) {
        const finalSt = readStatus();
        console.log(finalSt === "READY" || finalSt === "BUSY" || finalSt === "ERROR" ? finalSt : "EXITED");
        return;
      }
      if (Date.now() >= deadline) {
        console.log("TIMEOUT");
        return;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  } else if (cmd === "check") {
    const modeArg = cmdArgs[0] || "";
    const sr = readState(true);
    if (sr.corrupted) { console.log("STOP:corrupted"); return; }
    const st = sr.state;
    const eff = resolveEffectiveConfig();
    const fp = eff.configFingerprint;
    if (st.configFingerprint && st.configFingerprint !== fp) {
      st.consecutiveFailures = 0;
      st.consecutiveAuthFailures = 0;
      st.nextRetryAtMs = 0;
      st.circuitOpenReason = null;
      st.configFingerprint = fp;
      writeState(st);
    }
    if (st.paused) { console.log("STOP:paused"); return; }
    if (st.circuitOpenReason) { console.log("STOP:circuit:" + st.circuitOpenReason); return; }
    if (modeArg === "with_children") {
      if (!validateChildren().ok) { console.log("STOP:children_corrupted"); return; }
    } else if (modeArg === "with_owner") {
      const supPid = parseInt(cmdArgs[1] || "0", 10);
      const supFt = cmdArgs[2] || "";
      const selfKey = supPid > 0 && supFt ? (String(supPid) + ":" + supFt) : "";
      if (selfKey && st.stopRequestedInstance === selfKey) { console.log("STOP:coop_restart"); return; }
      if (!validateChildren(supPid, supFt).ok) { console.log("STOP:children_corrupted"); return; }
    }
    const now = Date.now();
    if (st.nextRetryAtMs > now) { console.log("BACKOFF:" + Math.max(100, Math.ceil(st.nextRetryAtMs - now))); return; }
    console.log("OK:" + fp);
  } else if (cmd === "effective_lines") {
    const eff = resolveEffectiveConfig();
    console.log("M:" + eff.mode);
    console.log("RP:" + eff.remotePort);
    console.log("LP:" + eff.localPort);
    console.log("ST:" + eff.sshTarget);
    console.log("FP:" + eff.configFingerprint);
  } else if (cmd === "check_owner") {
    const supPid = parseInt(cmdArgs[0] || "0", 10);
    const supFt = cmdArgs[1] || "";
    const sr = readState(true);
    if (sr.corrupted || !validateChildren(supPid, supFt).ok) { console.log("INVALID"); return; }
    console.log("OK");
  } else if (cmd === "record_fail") {
    const outLog = cmdArgs[0] || "";
    const outOff = parseInt(cmdArgs[1] || "0", 10) || 0;
    const errLog = cmdArgs[2] || "";
    const errOff = parseInt(cmdArgs[3] || "0", 10) || 0;
    const isAv = cmdArgs[4] === "1";
    const attemptFp = cmdArgs[5] || "";
    const sr = readState(true);
    if (sr.corrupted) { console.log("STOP:corrupted"); return; }
    const st = sr.state;
    const fp = resolveEffectiveConfig().configFingerprint;
    if (attemptFp && fp !== attemptFp) {
      st.consecutiveFailures = 0;
      st.consecutiveAuthFailures = 0;
      st.nextRetryAtMs = 0;
      st.circuitOpenReason = null;
      st.configFingerprint = fp;
      writeState(st);
      console.log("RESET");
      return;
    }
    const now = Date.now();
    const delta = readDelta(errLog, errOff) + "\\n" + readDelta(outLog, outOff);
    st.consecutiveFailures += 1;
    st.configFingerprint = fp;
    if (isAv) {
      st.circuitOpenReason = "av_blocked";
      writeState(st);
      console.log("STOP:av_blocked");
      return;
    }
    const isAuth = /(authentication failed|invalid password|Permission denied \\(publickey|token in login doesn\\x27t match|status code 40[13]|\\bHTTP\\s*40[13]\\b)/i.test(delta);
    const isTransient = !isAuth && /(no recent network activity|handshake timeout|closed by remote host|i\\/o timeout|connection refused|connection reset)/i.test(delta);
    const delay = backoffSchedule[Math.min(st.consecutiveFailures - 1, backoffSchedule.length - 1)];
    if (isAuth) {
      st.consecutiveAuthFailures += 1;
      if (st.consecutiveAuthFailures >= 2) {
        st.circuitOpenReason = "auth_failed";
      } else {
        st.nextRetryAtMs = now + delay;
      }
    } else if (isTransient) {
      st.consecutiveAuthFailures = 0;
      st.nextRetryAtMs = now + delay;
    } else {
      st.nextRetryAtMs = now + delay;
    }
    writeState(st);
    if (st.circuitOpenReason) { console.log("STOP:" + st.circuitOpenReason); }
    else { console.log("WAIT:" + Math.max(200, Math.ceil(st.nextRetryAtMs - Date.now()))); }
  } else if (cmd === "reset_counters") {
    const sr = readState(true);
    if (sr.corrupted) return;
    const st = sr.state;
    if (st.consecutiveFailures === 0 && st.consecutiveAuthFailures === 0 && st.nextRetryAtMs === 0 && st.circuitOpenReason === null) return;
    st.consecutiveFailures = 0;
    st.consecutiveAuthFailures = 0;
    st.nextRetryAtMs = 0;
    st.circuitOpenReason = null;
    st.configFingerprint = resolveEffectiveConfig().configFingerprint;
    writeState(st);
  } else if (cmd === "clear_stale_stop_req") {
    const selfKey = cmdArgs[0] || "";
    const sr = readState(true);
    if (!sr.corrupted && sr.state.stopRequestedInstance && sr.state.stopRequestedInstance !== selfKey) {
      sr.state.stopRequestedInstance = null;
      writeState(sr.state);
    }
  } else if (cmd === "complete_coop_stop") {
    const supPid = parseInt(cmdArgs[0] || "0", 10);
    const supFt = cmdArgs[1] || "";
    const selfKey = supPid > 0 && supFt ? (String(supPid) + ":" + supFt) : "";
    if (validateChildren(supPid, supFt).ok) {
      atomicWrite(childrenPath, JSON.stringify({
        supervisorPid: null,
        supervisorCreationFileTime: null,
        supervisorImagePath: null,
        children: [],
      }, null, 2));
    }
    const sr = readState(false);
    if (!sr.corrupted && selfKey && sr.state.stopRequestedInstance === selfKey) {
      sr.state.stopRequestedInstance = null;
      writeState(sr.state);
    }
  } else if (cmd === "self_id") {
    const supPid = parseInt(cmdArgs[0], 10);
    const id = readProcIdentity(supPid);
    if (id.state !== "ok" || !id.ft || !id.img) {
      console.error("[error] Failed to read OS identity for supervisor pid=" + supPid);
      process.exit(1);
    }
    console.log(id.ft + "|" + id.img);
  } else if (cmd === "resolve_bin") {
    try {
      const res = resolveExecutableOnDisk(cmdArgs[0] || "");
      console.log(res.realBin);
      console.log(res.expectedImg);
    } catch (err) {
      console.error("[error] Failed to resolve tunnel binary: " + (err && err.message ? err.message : String(err)));
      process.exit(1);
    }
  } else if (cmd === "proc_ft") {
    const pid = parseInt(cmdArgs[0] || "0", 10);
    const deadline = Date.now() + 250;
    while (true) {
      const id = readProcIdentity(pid);
      if (id.state === "ok" && id.ft) {
        console.log(id.ft);
        return;
      }
      if (id.state === "exited" || Date.now() >= deadline) {
        console.error("[error] Failed to read OS creation time for child pid=" + pid);
        process.exit(1);
      }
      await new Promise((r) => setTimeout(r, 15));
    }
  } else if (cmd === "wait_exec") {
    const pid = parseInt(cmdArgs[0] || "0", 10);
    const expFt = cmdArgs[1] || "";
    const expImg = cmdArgs[2] || "";
    const gateGoFile = cmdArgs[3] || "";
    const budgetMs = Math.max(100, parseInt(cmdArgs[4] || "1000", 10) || 1000);
    const ownerSupPid = parseInt(cmdArgs[5] || "0", 10) || 0;
    const deadline = Date.now() + budgetMs;
    while (true) {
      const id = readProcIdentity(pid);
      if (id.state === "exited") {
        console.log("EXITED");
        return;
      }
      const gateConsumed = !gateGoFile || !fs.existsSync(gateGoFile);
      if (id.state === "ok") {
        const ftMatches = id.ft === expFt || (process.platform === "win32" && ownerSupPid > 0 && id.ppid === ownerSupPid);
        if (!ftMatches) {
          console.log("MISMATCH");
          return;
        }
        if (gateConsumed && id.img && posixImgMatches(id.img, expImg)) {
          console.log("OK:" + id.ft + "|" + id.img);
          return;
        }
      }
      if (Date.now() >= deadline) {
        if (id.state === "exited") {
          console.log("EXITED");
          return;
        }
        if (id.state === "ok" && id.img && posixImgMatches(id.img, expImg) && (id.ft === expFt || (process.platform === "win32" && ownerSupPid > 0 && id.ppid === ownerSupPid))) {
          console.log("OK:" + id.ft + "|" + id.img);
          return;
        }
        console.log("MISMATCH");
        return;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  } else if (cmd === "verify_own_child") {
    const pid = parseInt(cmdArgs[0] || "0", 10);
    const ownerSupPid = parseInt(cmdArgs[1] || "0", 10);
    const expFt = cmdArgs[2] || "";
    const expImg = cmdArgs[3] || "";
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(ownerSupPid) || ownerSupPid <= 0 || !expFt) {
      console.log("NO");
      return;
    }
    const id = readProcIdentity(pid);
    if (id.state === "exited") {
      console.log("EXITED");
      return;
    }
    if (id.state === "ok" && id.ppid === ownerSupPid && id.ft === expFt && id.img && posixImgMatches(id.img, expImg)) {
      console.log("MATCH");
      return;
    }
    console.log("NO");
  } else if (cmd === "terminate_child") {
    const pid = parseInt(cmdArgs[0] || "0", 10);
    const expFt = cmdArgs[1] || "";
    const expImg = cmdArgs[2] || "";
    const waitMs = parseInt(cmdArgs[3] || "2000", 10) || 2000;
    console.log(await terminateVerifiedChild(pid, expFt, expImg, waitMs));
  } else if (cmd === "write_children") {
    const supPid = parseInt(cmdArgs[0], 10);
    const supFt = cmdArgs[1];
    const supImg = cmdArgs[2];
    const children = [];
    for (let i = 3; i + 3 < cmdArgs.length; i += 4) {
      const role = cmdArgs[i];
      const pid = parseInt(cmdArgs[i + 1], 10);
      const ft = cmdArgs[i + 2];
      const img = cmdArgs[i + 3];
      if (validRoles.has(role) && Number.isSafeInteger(pid) && pid > 0 && ft && img) {
        children.push({ role, pid, creationFileTime: ft, imagePath: img });
      }
    }
    atomicWrite(childrenPath, JSON.stringify({
      supervisorPid: supPid,
      supervisorCreationFileTime: supFt,
      supervisorImagePath: supImg,
      children,
    }, null, 2));
  } else if (cmd === "is_alive") {
    const pid = parseInt(cmdArgs[0] || "0", 10);
    console.log(isDirectChildAlive(pid) ? "ALIVE" : "DEAD");
  } else if (cmd === "wait_pause") {
    const durMs = Math.max(0, parseInt(cmdArgs[0] || "0", 10) || 0);
    const hy2Pid = parseInt(cmdArgs[1] || "0", 10) || 0;
    const fwdPid = parseInt(cmdArgs[2] || "0", 10) || 0;
    const selfKey = cmdArgs[3] || "";
    const deadline = Date.now() + durMs;
    while (true) {
      const sr = readState(false);
      if (sr.corrupted || sr.state.paused || sr.state.circuitOpenReason) {
        console.log("STOP");
        return;
      }
      if (selfKey && sr.state.stopRequestedInstance === selfKey) {
        console.log("COOP_STOP");
        return;
      }
      if ((hy2Pid > 0 && !isDirectChildAlive(hy2Pid)) || (fwdPid > 0 && !isDirectChildAlive(fwdPid))) {
        console.log("CHILD_EXITED");
        return;
      }
      const rem = deadline - Date.now();
      if (rem <= 0) {
        console.log("CONTINUE");
        return;
      }
      await new Promise((r) => setTimeout(r, Math.min(200, rem)));
    }
  } else if (cmd === "file_size") {
    try { console.log(fs.statSync(cmdArgs[0]).size); } catch { console.log(0); }
  } else if (cmd === "now_ms") {
    console.log(Date.now());
  } else if (cmd === "probe_health") {
    console.log((await probeHealth()) ? "HEALTHY" : "UNHEALTHY");
  } else if (cmd === "effective_fp") {
    const eff = resolveEffectiveConfig();
    console.log(JSON.stringify({
      rootDir: root,
      mode: eff.mode,
      remotePort: eff.remotePort,
      localPort: eff.localPort,
      sshTarget: eff.sshTarget,
      configFingerprint: eff.configFingerprint,
    }));
  }
})();
__COBYTE_NODE_HELPER__
}

# Strict CLI parsing BEFORE creating any directory, log, or lock file.
_CLI_OUT="$(run_state_helper parse_cli_args \${1+"$@"})" || exit 1
_CLI_LINE_NO=0
_CLI_BOUND_MASK="0000"
while IFS= read -r _cli_line; do
  _CLI_LINE_NO=$((_CLI_LINE_NO + 1))
  case "$_CLI_LINE_NO" in
    1) MODE="\${_cli_line#M:}" ;;
    2) REMOTE_PORT="\${_cli_line#RP:}" ;;
    3) LOCAL_PORT="\${_cli_line#LP:}" ;;
    4) SSH_TARGET="\${_cli_line#ST:}" ;;
    5) _CLI_BOUND_MASK="\${_cli_line#B:}" ;;
    6) FORCE_MODE="\${_cli_line#F:}" ;;
  esac
done <<EOF
$_CLI_OUT
EOF
case "$_CLI_BOUND_MASK" in
  1???) MODE_BOUND="1" ;;
esac
case "$_CLI_BOUND_MASK" in
  ?1??) REMOTE_PORT_BOUND="1" ;;
esac
case "$_CLI_BOUND_MASK" in
  ??1?) LOCAL_PORT_BOUND="1" ;;
esac
case "$_CLI_BOUND_MASK" in
  ???1) SSH_TARGET_BOUND="1" ;;
esac

# Full root-to-leaf symlink/reparse-point & legacy-realpath workspace guard BEFORE mkdir/log/lock!
run_state_helper check_safe_workspace >/dev/null || exit 1

if [ "\${COBYTE_TUNNEL_PRINT_EFFECTIVE:-0}" = "1" ]; then
  run_state_helper effective_fp
  exit 0
fi

mkdir -p "$LOG_DIR"

log() {
  if run_state_helper check_safe_path "$LOG_FILE" >/dev/null 2>&1; then
    printf '%s %s\\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$1" >>"$LOG_FILE"
  fi
}

# Detect kernel flock(2) provider; fail closed with 0 spawns if none exists.
FLOCK_PROVIDER=""
if [ -n "\${COBYTE_TUNNEL_FLOCK_PROVIDER:-}" ]; then
  case "$COBYTE_TUNNEL_FLOCK_PROVIDER" in
    flock|python3|perl)
      if command -v "$COBYTE_TUNNEL_FLOCK_PROVIDER" >/dev/null 2>&1; then
        FLOCK_PROVIDER="$COBYTE_TUNNEL_FLOCK_PROVIDER"
      fi
      ;;
  esac
fi
if [ -z "$FLOCK_PROVIDER" ]; then
  if command -v flock >/dev/null 2>&1; then
    FLOCK_PROVIDER="flock"
  elif command -v python3 >/dev/null 2>&1; then
    FLOCK_PROVIDER="python3"
  elif command -v perl >/dev/null 2>&1; then
    FLOCK_PROVIDER="perl"
  else
    log "[error] No kernel flock(2) provider (flock, python3, or perl) found on PATH; failing closed with 0 spawns."
    exit 1
  fi
fi

CTRL_LOCK_PID=""
ALIVE_LOCK_PID=""
FLOCK_HOLDER_PID=""
FLOCK_HOLDER_RESULT=""
_READY_SEQ=0
CTRL_LOCK_TIMEOUT_MS="\${COBYTE_TUNNEL_CONTROL_LOCK_TIMEOUT_MS:-15000}"

# Starts a non-blocking, bounded kernel flock(2) holder without mkfifo.
# Sets FLOCK_HOLDER_PID and FLOCK_HOLDER_RESULT in the current shell.
# Returns: 0 = READY (locked), 2 = BUSY, 1 = ERROR/EXITED/TIMEOUT.
_start_flock_holder() {
  _lock_file="$1"
  _timeout_ms="$2"
  _wait_budget_ms="$3"
  _ready_file="$4"
  FLOCK_HOLDER_PID=""
  FLOCK_HOLDER_RESULT=""
  run_state_helper prepare_ready_file "$_ready_file" "$_lock_file" >/dev/null 2>&1 || return 1
  if [ "$FLOCK_PROVIDER" = "python3" ]; then
    (
      exec 8>&- 9>&-
      exec python3 -c '
import fcntl, os, signal, sys, time
def _close_extra_fds():
  for d in ("/proc/self/fd", "/dev/fd"):
    if os.path.isdir(d):
      for n in os.listdir(d):
        try:
          fd_n = int(n)
          if fd_n >= 3: os.close(fd_n)
        except OSError:
          pass
      return
  os.closerange(3, 1024)
_close_extra_fds()
stop_flag = [False]
def _on_sig(signum, frame):
  stop_flag[0] = True
signal.signal(signal.SIGTERM, _on_sig)
signal.signal(signal.SIGINT, _on_sig)
path, tout_ms, ready_p = sys.argv[1], int(sys.argv[2]), sys.argv[3]
initial_ppid = os.getppid()
deadline = time.monotonic() + max(0.0, tout_ms / 1000.0)
try:
  fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
  os.set_inheritable(fd, False)
except OSError:
  try:
    with open(ready_p, "w") as w: w.write("ERROR\\n")
  except OSError:
    pass
  sys.exit(3)
while True:
  try:
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    break
  except BlockingIOError:
    if time.monotonic() >= deadline:
      try:
        with open(ready_p, "w") as w: w.write("BUSY\\n")
      except OSError:
        pass
      sys.exit(2)
    time.sleep(0.025)
with open(ready_p, "w") as w:
  w.write("READY\\n")
  w.flush()
while not stop_flag[0]:
  cur_ppid = os.getppid()
  if cur_ppid != initial_ppid or cur_ppid <= 1:
    break
  time.sleep(0.05)
' "$_lock_file" "$_timeout_ms" "$_ready_file"
    ) </dev/null >/dev/null 2>&1 &
    _holder_pid=$!
  else
    (
      exec 8>&- 9>&-
      exec perl -MPOSIX= -MFcntl=:flock -MTime::HiRes=time,sleep -e '
$^F = 2;
if (opendir(my $dh, "/proc/self/fd") || opendir($dh, "/dev/fd")) {
  my @fds = grep { /^\\d+$/ && $_ >= 3 } readdir($dh);
  closedir($dh);
  for my $n (@fds) { POSIX::close($n); }
} else {
  POSIX::close($_) for 3..1023;
}
my $stop = 0;
$SIG{TERM} = sub { $stop = 1; };
$SIG{INT} = sub { $stop = 1; };
my ($path, $tout_ms, $ready_p) = @ARGV;
my $initial_ppid = getppid();
my $deadline = time() + ($tout_ms / 1000.0);
my $fh;
if (!open($fh, "+>>", $path)) {
  if (open(my $w, ">", $ready_p)) { print $w "ERROR\\n"; CORE::close($w); }
  exit 3;
}
while (!flock($fh, LOCK_EX | LOCK_NB)) {
  if (time() >= $deadline) {
    if (open(my $w, ">", $ready_p)) { print $w "BUSY\\n"; CORE::close($w); }
    exit 2;
  }
  sleep 0.025;
}
open(my $w, ">", $ready_p) or exit 3;
print $w "READY\\n";
CORE::close($w);
while (!$stop) {
  my $cur_ppid = getppid();
  last if $cur_ppid != $initial_ppid || $cur_ppid <= 1;
  sleep 0.05;
}
' "$_lock_file" "$_timeout_ms" "$_ready_file"
    ) </dev/null >/dev/null 2>&1 &
    _holder_pid=$!
  fi
  _wait_res="$(run_state_helper wait_holder "$_holder_pid" "$_ready_file" "$_wait_budget_ms" 2>/dev/null || echo "ERROR")"
  rm -f "$_ready_file" 2>/dev/null || true
  FLOCK_HOLDER_RESULT="$_wait_res"
  if [ "$_wait_res" = "READY" ]; then
    FLOCK_HOLDER_PID="$_holder_pid"
    return 0
  fi
  kill -TERM "$_holder_pid" 2>/dev/null || true
  wait "$_holder_pid" 2>/dev/null || true
  if [ "$_wait_res" = "BUSY" ]; then
    return 2
  fi
  return 1
}

acquire_control_lock() {
  if [ "$FLOCK_PROVIDER" = "flock" ]; then
    run_state_helper check_safe_path "$CONTROL_LOCK" >/dev/null 2>&1 || return 1
    exec 8>>"$CONTROL_LOCK" || return 1
    _ctrl_sec=$(( (CTRL_LOCK_TIMEOUT_MS + 999) / 1000 ))
    if [ "$_ctrl_sec" -lt 1 ]; then _ctrl_sec=1; fi
    if ! flock -w "$_ctrl_sec" 8 9>&-; then
      exec 8>&- 2>/dev/null || true
      return 1
    fi
    return 0
  fi
  _READY_SEQ=$((_READY_SEQ + 1))
  _ctrl_ready="$ROOT_DIR/.ctrl-lock-$$-\${_READY_SEQ}.ready"
  if _start_flock_holder "$CONTROL_LOCK" "$CTRL_LOCK_TIMEOUT_MS" "$((CTRL_LOCK_TIMEOUT_MS + 3000))" "$_ctrl_ready"; then
    CTRL_LOCK_PID="$FLOCK_HOLDER_PID"
    return 0
  fi
  return 1
}

release_control_lock() {
  if [ "$FLOCK_PROVIDER" = "flock" ]; then
    flock -u 8 2>/dev/null || true
    exec 8>&- 2>/dev/null || true
    return 0
  fi
  if [ -n "\${CTRL_LOCK_PID:-}" ]; then
    _cp="$CTRL_LOCK_PID"
    CTRL_LOCK_PID=""
    kill -TERM "$_cp" 2>/dev/null || true
    wait "$_cp" 2>/dev/null || true
  fi
}

# Returns: 0 = acquired, 2 = BUSY (another live supervisor), 1 = error/timeout (fail-closed)
acquire_alive_lock() {
  if [ "$FLOCK_PROVIDER" = "flock" ]; then
    run_state_helper check_safe_path "$ALIVE_LOCK" >/dev/null 2>&1 || return 1
    exec 9>>"$ALIVE_LOCK" || return 1
    if ! flock -n 9 8>&-; then
      exec 9>&- 2>/dev/null || true
      return 2
    fi
    return 0
  fi
  _READY_SEQ=$((_READY_SEQ + 1))
  _alive_ready="$ROOT_DIR/.alive-lock-$$-\${_READY_SEQ}.ready"
  _rc=0
  _start_flock_holder "$ALIVE_LOCK" "0" "3000" "$_alive_ready" || _rc=$?
  if [ "$_rc" -eq 0 ]; then
    ALIVE_LOCK_PID="$FLOCK_HOLDER_PID"
    return 0
  fi
  return "$_rc"
}

release_alive_lock() {
  if [ "$FLOCK_PROVIDER" = "flock" ]; then
    flock -u 9 2>/dev/null || true
    exec 9>&- 2>/dev/null || true
    return 0
  fi
  if [ -n "\${ALIVE_LOCK_PID:-}" ]; then
    _ap="$ALIVE_LOCK_PID"
    ALIVE_LOCK_PID=""
    kill -TERM "$_ap" 2>/dev/null || true
    wait "$_ap" 2>/dev/null || true
  fi
}

load_effective_config() {
  _eff_out="$(run_state_helper effective_lines)"
  _eff_no=0
  while IFS= read -r _eff_line; do
    _eff_no=$((_eff_no + 1))
    case "$_eff_no" in
      1) EFF_MODE="\${_eff_line#M:}" ;;
      2) EFF_REMOTE_PORT="\${_eff_line#RP:}" ;;
      3) EFF_LOCAL_PORT="\${_eff_line#LP:}" ;;
      4) EFF_SSH_TARGET="\${_eff_line#ST:}" ;;
      5) EFF_FP="\${_eff_line#FP:}" ;;
    esac
  done <<EOF
$_eff_out
EOF
}

SUP_ID_LINE="$(run_state_helper self_id "$$")" || exit 1
SUP_FT="\${SUP_ID_LINE%%|*}"
SUP_IMG="\${SUP_ID_LINE#*|}"
if [ -z "$SUP_FT" ] || [ -z "$SUP_IMG" ]; then
  log "[error] Failed to resolve supervisor OS identity; failing closed."
  exit 1
fi
SUP_INSTANCE_KEY="$$:$SUP_FT"

write_children_locked() {
  if [ -n "\${HY2_PID:-}" ] && [ -n "\${FWD_PID:-}" ]; then
    run_state_helper write_children "$$" "$SUP_FT" "$SUP_IMG" "hysteria" "$HY2_PID" "$HY2_FT" "$HY2_IMG" "\${FWD_ROLE:-ssh}" "$FWD_PID" "$FWD_FT" "$FWD_IMG"
  elif [ -n "\${HY2_PID:-}" ]; then
    run_state_helper write_children "$$" "$SUP_FT" "$SUP_IMG" "hysteria" "$HY2_PID" "$HY2_FT" "$HY2_IMG"
  elif [ -n "\${FWD_PID:-}" ]; then
    run_state_helper write_children "$$" "$SUP_FT" "$SUP_IMG" "\${FWD_ROLE:-ssh}" "$FWD_PID" "$FWD_FT" "$FWD_IMG"
  else
    run_state_helper write_children "$$" "$SUP_FT" "$SUP_IMG"
  fi
}

sleep_checking_pause() {
  _dur_ms="$1"
  if [ "$STOPPING" -ne 0 ]; then return 0; fi
  _wp="$(run_state_helper wait_pause "$_dur_ms" "\${HY2_PID:-0}" "\${FWD_PID:-0}" "$SUP_INSTANCE_KEY")"
  if [ "$_wp" = "COOP_STOP" ]; then
    COOP_STOP_REQUESTED=1
    return 0
  fi
  if [ "$STOPPING" -ne 0 ] || [ "$_wp" = "STOP" ]; then
    return 0
  fi
  return 1
}

STOPPING=0
COOP_STOP_REQUESTED=0
CLEANED_UP=0
_GATE_SEQ=0
SPAWNED_PID=""
SPAWNED_FT=""
SPAWNED_IMG=""
HY2_PID=""
HY2_FT=""
HY2_IMG=""
HY2_STARTED_MS=0
HY2_STABLE_RESET=0
HY2_OUT_OFF=0
HY2_ERR_OFF=0
HY2_ATTEMPT_FP=""
FWD_PID=""
FWD_FT=""
FWD_IMG=""
FWD_ROLE=""
FWD_BIN=""
FWD_STARTED_MS=0
FWD_STABLE_RESET=0
FWD_OUT_OFF=0
FWD_ERR_OFF=0
FWD_ATTEMPT_FP=""
FWD_ATTEMPT_MODE=""
FRPC_BLOCKED=0
EFF_MODE="$MODE"
EFF_REMOTE_PORT="$REMOTE_PORT"
EFF_LOCAL_PORT="$LOCAL_PORT"
EFF_SSH_TARGET="$SSH_TARGET"
EFF_FP=""

stop_owned_child() {
  _p="$1"
  _ft="$2"
  _img="$3"
  _term_res="$(run_state_helper terminate_child "$_p" "$_ft" "$_img" "2000" 2>/dev/null || echo "UNVERIFIED")"
  case "$_term_res" in
    TERMINATED|EXITED)
      wait "$_p" 2>/dev/null || true
      return 0
      ;;
    UNVERIFIED)
      # Only the owning parent shell ($$) that has not reaped $_p yet may signal its own verified direct child.
      _own_chk="$(run_state_helper verify_own_child "$_p" "$$" "$_ft" "$_img" 2>/dev/null || echo "NO")"
      if [ "$_own_chk" = "EXITED" ]; then
        wait "$_p" 2>/dev/null || true
        return 0
      fi
      if [ "$_own_chk" = "MATCH" ]; then
        kill -TERM "$_p" 2>/dev/null || true
        _poll_i=0
        while [ "$_poll_i" -lt 25 ]; do
          if [ "$(run_state_helper is_alive "$_p" 2>/dev/null || echo "DEAD")" != "ALIVE" ]; then
            wait "$_p" 2>/dev/null || true
            return 0
          fi
          sleep 0.04 2>/dev/null || sleep 1
          _poll_i=$((_poll_i + 1))
        done
        _own_recheck="$(run_state_helper verify_own_child "$_p" "$$" "$_ft" "$_img" 2>/dev/null || echo "NO")"
        if [ "$_own_recheck" = "EXITED" ]; then
          wait "$_p" 2>/dev/null || true
          return 0
        fi
        if [ "$_own_recheck" = "MATCH" ]; then
          kill -KILL "$_p" 2>/dev/null || true
          _poll_k=0
          while [ "$_poll_k" -lt 25 ]; do
            if [ "$(run_state_helper is_alive "$_p" 2>/dev/null || echo "DEAD")" != "ALIVE" ]; then
              wait "$_p" 2>/dev/null || true
              return 0
            fi
            sleep 0.04 2>/dev/null || sleep 1
            _poll_k=$((_poll_k + 1))
          done
        fi
      fi
      return 1
      ;;
    *)
      # Identity mismatch (REUSED) or timeout: send 0 signals and retain entry.
      return 1
      ;;
  esac
}

spawn_gated_child() {
  _role="$1"
  _raw_bin="$2"
  _out_log="$3"
  _err_log="$4"
  shift 4
  SPAWNED_PID=""
  SPAWNED_FT=""
  SPAWNED_IMG=""

  _cand_bin="$_raw_bin"
  case "$_cand_bin" in
    */*) ;;
    *)
      _cand_bin="$(command -v "$_raw_bin" 2>/dev/null || true)"
      ;;
  esac
  if [ -z "$_cand_bin" ]; then
    log "[error] Executable not found for $_role: $_raw_bin"
    return 1
  fi
  _res_out="$(run_state_helper resolve_bin "$_cand_bin")" || return 1
  _resolved_bin=""
  _expected_img=""
  _rl_no=0
  while IFS= read -r _rl_line; do
    _rl_no=$((_rl_no + 1))
    case "$_rl_no" in
      1) _resolved_bin="$_rl_line" ;;
      2) _expected_img="$_rl_line" ;;
    esac
  done <<EOF
$_res_out
EOF
  if [ -z "$_resolved_bin" ] || [ -z "$_expected_img" ]; then
    log "[error] Failed to resolve executable path for $_role: $_raw_bin"
    return 1
  fi

  _GATE_SEQ=$((_GATE_SEQ + 1))
  _gate_go="$ROOT_DIR/.spawn-gate-$$-\${_GATE_SEQ}.go"
  _gate_abort="$ROOT_DIR/.spawn-gate-$$-\${_GATE_SEQ}.abort"
  if ! run_state_helper check_safe_path "$_gate_go" "$_gate_abort" >/dev/null 2>&1; then
    log "[error] Unsafe spawn gate path rejected for $_role."
    return 1
  fi
  if [ -e "$_gate_go" ] || [ -e "$_gate_abort" ]; then
    log "[error] Pre-existing spawn gate file rejected for $_role."
    return 1
  fi

  _sup_pid="$$"
  (
    exec 8>&- 9>&-
    while [ ! -f "$_gate_go" ]; do
      [ -f "$_gate_abort" ] && exit 1
      kill -0 "$_sup_pid" 2>/dev/null || exit 1
      sleep 0.02 2>/dev/null || sleep 1
    done
    rm -f "$_gate_go" 2>/dev/null || true
    exec "$_resolved_bin" "$@"
  ) >>"$_out_log" 2>>"$_err_log" &
  _cpid=$!

  _cft="$(run_state_helper proc_ft "$_cpid" 2>/dev/null || true)"
  if [ -z "$_cft" ]; then
    run_state_helper prepare_ready_file "$_gate_abort" >/dev/null 2>&1 || true
    kill -KILL "$_cpid" 2>/dev/null || true
    wait "$_cpid" 2>/dev/null || true
    rm -f "$_gate_go" "$_gate_abort" 2>/dev/null || true
    log "[error] Failed to read OS creation time for $_role pid=$_cpid; failing closed before exec."
    return 1
  fi

  if [ "$_role" = "hysteria" ]; then
    HY2_PID="$_cpid"; HY2_FT="$_cft"; HY2_IMG="$_expected_img"
  else
    FWD_ROLE="$_role"; FWD_PID="$_cpid"; FWD_FT="$_cft"; FWD_IMG="$_expected_img"
  fi

  if ! write_children_locked; then
    run_state_helper prepare_ready_file "$_gate_abort" >/dev/null 2>&1 || true
    kill -KILL "$_cpid" 2>/dev/null || true
    wait "$_cpid" 2>/dev/null || true
    rm -f "$_gate_go" "$_gate_abort" 2>/dev/null || true
    if [ "$_role" = "hysteria" ]; then
      HY2_PID=""; HY2_FT=""; HY2_IMG=""
    else
      FWD_PID=""; FWD_FT=""; FWD_IMG=""
    fi
    log "[error] Failed to persist .runtime-children.json for $_role pid=$_cpid; aborted before exec."
    return 1
  fi

  if ! run_state_helper prepare_ready_file "$_gate_go" >/dev/null 2>&1; then
    run_state_helper prepare_ready_file "$_gate_abort" >/dev/null 2>&1 || true
    kill -KILL "$_cpid" 2>/dev/null || true
    wait "$_cpid" 2>/dev/null || true
    rm -f "$_gate_go" "$_gate_abort" 2>/dev/null || true
    if [ "$_role" = "hysteria" ]; then
      HY2_PID=""; HY2_FT=""; HY2_IMG=""
    else
      FWD_PID=""; FWD_FT=""; FWD_IMG=""
    fi
    write_children_locked || true
    log "[error] Failed to open spawn gate for $_role pid=$_cpid; aborted before exec."
    return 1
  fi

  _exec_res="$(run_state_helper wait_exec "$_cpid" "$_cft" "$_expected_img" "$_gate_go" "10000" "$$" 2>/dev/null || echo "MISMATCH")"
  rm -f "$_gate_go" "$_gate_abort" 2>/dev/null || true
  case "$_exec_res" in
    OK:*)
      _exec_pair="\${_exec_res#OK:}"
      _actual_ft="\${_exec_pair%%|*}"
      _actual_img="\${_exec_pair#*|}"
      if [ -n "$_actual_ft" ] && [ -n "$_actual_img" ]; then
        if [ "$_actual_ft" != "$_cft" ] || [ "$_actual_img" != "$_expected_img" ]; then
          _cft="$_actual_ft"
          _expected_img="$_actual_img"
          if [ "$_role" = "hysteria" ]; then
            HY2_FT="$_cft"; HY2_IMG="$_expected_img"
          else
            FWD_FT="$_cft"; FWD_IMG="$_expected_img"
          fi
          write_children_locked || true
        fi
      fi
      SPAWNED_PID="$_cpid"
      SPAWNED_FT="$_cft"
      SPAWNED_IMG="$_expected_img"
      return 0
      ;;
    EXITED)
      SPAWNED_PID="$_cpid"
      SPAWNED_FT="$_cft"
      SPAWNED_IMG="$_expected_img"
      return 0
      ;;
    *)
      stop_owned_child "$_cpid" "$_cft" "$_expected_img" || true
      if [ "$_role" = "hysteria" ]; then
        HY2_PID=""; HY2_FT=""; HY2_IMG=""
      else
        FWD_PID=""; FWD_FT=""; FWD_IMG=""
      fi
      write_children_locked || true
      log "[error] Post-exec OS image verification failed for $_role pid=$_cpid ($_exec_res); terminated and failed closed."
      return 1
      ;;
  esac
}

cleanup() {
  if [ "$CLEANED_UP" -eq 1 ]; then
    return 0
  fi
  CLEANED_UP=1
  trap '' INT TERM HUP
  if [ -n "\${FWD_PID:-}" ]; then
    stop_owned_child "$FWD_PID" "\${FWD_FT:-}" "\${FWD_IMG:-}" || true
    FWD_PID=""; FWD_FT=""; FWD_IMG=""
  fi
  if [ -n "\${HY2_PID:-}" ]; then
    stop_owned_child "$HY2_PID" "\${HY2_FT:-}" "\${HY2_IMG:-}" || true
    HY2_PID=""; HY2_FT=""; HY2_IMG=""
  fi
  if [ "$COOP_STOP_REQUESTED" -eq 1 ]; then
    release_control_lock
    _saved_ctrl_timeout="$CTRL_LOCK_TIMEOUT_MS"
    CTRL_LOCK_TIMEOUT_MS="5000"
    if acquire_control_lock; then
      run_state_helper complete_coop_stop "$$" "$SUP_FT" >/dev/null 2>&1 || true
      release_control_lock
    fi
    CTRL_LOCK_TIMEOUT_MS="$_saved_ctrl_timeout"
  else
    release_control_lock
  fi
  release_alive_lock
}

on_signal() {
  STOPPING=1
  cleanup
  trap - EXIT
  exit 0
}
trap on_signal INT TERM HUP
trap cleanup EXIT

# --- Step 1: Acquire .control.lock FIRST before claiming ownership or spawning any child ---
acquire_control_lock || exit 1
INIT_CHK="$(run_state_helper check with_children)"
case "$INIT_CHK" in
  STOP:children_corrupted)
    log "[error] .runtime-children.json is corrupted; refusing to overwrite or spawn children."
    release_control_lock
    exit 1
    ;;
  STOP:*)
    log "[info] External tunnel startup blocked ($INIT_CHK); exiting with 0 spawns."
    release_control_lock
    exit 0
    ;;
  BACKOFF:*)
    log "[info] External tunnel backoff active ($INIT_CHK); exiting with 0 spawns."
    release_control_lock
    exit 0
    ;;
esac

if [ "$(run_state_helper probe_health)" = "HEALTHY" ]; then
  log "[info] Standby: configured healthUrl is already healthy; exiting."
  release_control_lock
  exit 0
fi

_alive_rc=0
acquire_alive_lock || _alive_rc=$?
if [ "$_alive_rc" -eq 2 ]; then
  log "[info] Another supervisor holds $ALIVE_LOCK; exiting."
  release_control_lock
  exit 0
elif [ "$_alive_rc" -ne 0 ]; then
  log "[error] Failed to acquire lifetime lock $ALIVE_LOCK (code=$_alive_rc, result=$FLOCK_HOLDER_RESULT); failing closed."
  release_control_lock
  exit 1
fi
_reclaim_res="$(run_state_helper reclaim_prior_children)"
if [ "$_reclaim_res" != "OK" ]; then
  log "[error] Failed to reclaim prior .runtime-children.json entries ($_reclaim_res); preserving surviving entries and exiting non-zero."
  release_control_lock
  release_alive_lock
  exit 1
fi
run_state_helper clear_stale_stop_req "$SUP_INSTANCE_KEY" >/dev/null 2>&1 || true
write_children_locked
load_effective_config
release_control_lock

log "[info] CoByte external tunnel starting (mode=$EFF_MODE, remotePort=$EFF_REMOTE_PORT, localPort=$EFF_LOCAL_PORT, pid=$$)"
SKIP_FWD="\${COBYTE_TUNNEL_SKIP_FWD:-0}"
HY2_OUT="$LOG_DIR/hysteria.log"
HY2_ERR="$LOG_DIR/hysteria.err.log"
FRPC_OUT="$LOG_DIR/frpc.log"
FRPC_ERR="$LOG_DIR/frpc.err.log"
SSH_OUT="$LOG_DIR/ssh-fwd.log"
SSH_ERR="$LOG_DIR/ssh-fwd.err.log"

while [ "$STOPPING" -eq 0 ]; do
  # --- Supervise Hysteria2 ---
  if [ -n "$HY2_PID" ] && [ "$(run_state_helper is_alive "$HY2_PID")" != "ALIVE" ]; then
    _reap_pid="$HY2_PID"
    HY2_PID=""
    HY2_FT=""
    HY2_IMG=""
    HY2_EXIT=0
    wait "$_reap_pid" 2>/dev/null || HY2_EXIT=$?
    acquire_control_lock || break
    if [ "$(run_state_helper check_owner "$$" "$SUP_FT")" != "OK" ]; then
      release_control_lock
      log "[error] .runtime-children.json or state corrupted on hysteria exit; failing closed."
      break
    fi
    write_children_locked
    FAIL_RES="$(run_state_helper record_fail "$HY2_OUT" "$HY2_OUT_OFF" "$HY2_ERR" "$HY2_ERR_OFF" "0" "$HY2_ATTEMPT_FP")"
    release_control_lock
    log "[error] hysteria exited (code=$HY2_EXIT, outcome=$FAIL_RES)"
    case "$FAIL_RES" in
      STOP:*) break ;;
      RESET) continue ;;
      WAIT:*)
        WAIT_MS="\${FAIL_RES#WAIT:}"
        if sleep_checking_pause "$WAIT_MS"; then break; fi
        continue
        ;;
    esac
  fi

  if [ -z "$HY2_PID" ] && [ "$STOPPING" -eq 0 ]; then
    acquire_control_lock || break
    CHK="$(run_state_helper check with_owner "$$" "$SUP_FT")"
    case "$CHK" in
      STOP:coop_restart)
        COOP_STOP_REQUESTED=1
        release_control_lock
        break
        ;;
      STOP:*)
        release_control_lock
        break
        ;;
      BACKOFF:*)
        WAIT_MS="\${CHK#BACKOFF:}"
        release_control_lock
        if sleep_checking_pause "$WAIT_MS"; then break; fi
        continue
        ;;
    esac
    load_effective_config
    HY2_ATTEMPT_FP="$EFF_FP"
    if [ ! -e "$HY2_BIN" ] || { [ -z "\${COBYTE_TUNNEL_HY2_ARGS:-}" ] && [ ! -f "$HY2_CONFIG" ]; }; then
      release_control_lock
      log "[error] Missing hysteria binary or config/hysteria.yaml in $ROOT_DIR"
      if sleep_checking_pause 10000; then break; fi
      continue
    fi
    if ! run_state_helper check_safe_path "$HY2_OUT" "$HY2_ERR" >/dev/null 2>&1; then
      release_control_lock
      log "[error] Unsafe hysteria log path rejected; failing closed."
      exit 1
    fi
    HY2_OUT_OFF="$(run_state_helper file_size "$HY2_OUT")"
    HY2_ERR_OFF="$(run_state_helper file_size "$HY2_ERR")"
    _hy2_spawn_ok=0
    if [ -n "\${COBYTE_TUNNEL_HY2_ARGS:-}" ]; then
      # shellcheck disable=SC2086
      spawn_gated_child "hysteria" "$HY2_BIN" "$HY2_OUT" "$HY2_ERR" $COBYTE_TUNNEL_HY2_ARGS && _hy2_spawn_ok=1
    else
      spawn_gated_child "hysteria" "$HY2_BIN" "$HY2_OUT" "$HY2_ERR" -c "$HY2_CONFIG" && _hy2_spawn_ok=1
    fi
    if [ "$_hy2_spawn_ok" -ne 1 ]; then
      release_control_lock
      break
    fi
    HY2_STARTED_MS="$(run_state_helper now_ms)"
    HY2_STABLE_RESET=0
    release_control_lock
    log "[info] Starting hysteria (pid=$HY2_PID)"
    if sleep_checking_pause 1000; then break; fi
    if [ "$(run_state_helper is_alive "$HY2_PID")" != "ALIVE" ]; then
      continue
    fi
    log "[info] hy2 connected (pid=$HY2_PID)"
  fi

  # --- Supervise Forwarder (frpc or ssh) ---
  if [ "$SKIP_FWD" != "1" ] && [ "$STOPPING" -eq 0 ]; then
    if [ -n "$FWD_PID" ] && [ "$(run_state_helper is_alive "$FWD_PID")" != "ALIVE" ]; then
      _reap_pid="$FWD_PID"
      FWD_PID=""
      FWD_FT=""
      FWD_IMG=""
      FWD_EXIT=0
      wait "$_reap_pid" 2>/dev/null || FWD_EXIT=$?
      PREV_ROLE="$FWD_ROLE"
      if [ "$PREV_ROLE" = "frpc" ] && [ "$FWD_ATTEMPT_MODE" = "auto" ] && [ "$FWD_EXIT" -eq 126 ]; then
        FRPC_BLOCKED=1
        log "[warn] frpc could not run (exit=$FWD_EXIT); falling back to SSH-over-Hysteria2"
      else
        acquire_control_lock || break
        if [ "$(run_state_helper check_owner "$$" "$SUP_FT")" != "OK" ]; then
          release_control_lock
          log "[error] .runtime-children.json or state corrupted on $PREV_ROLE exit; failing closed."
          break
        fi
        write_children_locked
        if [ "$PREV_ROLE" = "frpc" ]; then
          FAIL_RES="$(run_state_helper record_fail "$FRPC_OUT" "$FWD_OUT_OFF" "$FRPC_ERR" "$FWD_ERR_OFF" "$([ "$FWD_ATTEMPT_MODE" = "frp" ] && [ "$FWD_EXIT" -eq 126 ] && echo 1 || echo 0)" "$FWD_ATTEMPT_FP")"
        else
          FAIL_RES="$(run_state_helper record_fail "$SSH_OUT" "$FWD_OUT_OFF" "$SSH_ERR" "$FWD_ERR_OFF" "0" "$FWD_ATTEMPT_FP")"
        fi
        release_control_lock
        log "[error] $PREV_ROLE exited (code=$FWD_EXIT, outcome=$FAIL_RES)"
        case "$FAIL_RES" in
          STOP:*) break ;;
          RESET) continue ;;
          WAIT:*)
            WAIT_MS="\${FAIL_RES#WAIT:}"
            if sleep_checking_pause "$WAIT_MS"; then break; fi
            continue
            ;;
        esac
      fi
    elif [ -n "$FWD_PID" ] && [ "$FWD_STABLE_RESET" -eq 0 ]; then
      NOW_MS="$(run_state_helper now_ms)"
      if [ $((NOW_MS - FWD_STARTED_MS)) -ge 60000 ]; then
        FWD_STABLE_RESET=1
        acquire_control_lock || break
        run_state_helper reset_counters
        release_control_lock
      fi
    fi

    if [ -z "$FWD_PID" ] && [ "$STOPPING" -eq 0 ]; then
      acquire_control_lock || break
      CHK="$(run_state_helper check with_owner "$$" "$SUP_FT")"
      case "$CHK" in
        STOP:coop_restart)
          COOP_STOP_REQUESTED=1
          release_control_lock
          break
          ;;
        STOP:*)
          release_control_lock
          break
          ;;
        BACKOFF:*)
          WAIT_MS="\${CHK#BACKOFF:}"
          release_control_lock
          if sleep_checking_pause "$WAIT_MS"; then break; fi
          continue
          ;;
      esac
      load_effective_config
      FWD_ATTEMPT_FP="$EFF_FP"
      FWD_ATTEMPT_MODE="$EFF_MODE"

      TRY_FRP=0
      if [ "$EFF_MODE" = "frp" ]; then
        TRY_FRP=1
      elif [ "$EFF_MODE" = "auto" ] && [ "$FRPC_BLOCKED" -eq 0 ] && [ -e "$FRPC_BIN" ] && { [ -n "\${COBYTE_TUNNEL_FRPC_ARGS:-}" ] || [ -f "$FRPC_CONFIG" ]; }; then
        if [ ! -x "$FRPC_BIN" ]; then
          FRPC_BLOCKED=1
          log "[warn] frpc binary is not executable (EACCES); falling back to SSH-over-Hysteria2"
        else
          TRY_FRP=1
        fi
      fi

      _fwd_spawn_ok=0
      if [ "$TRY_FRP" -eq 1 ]; then
        if ! run_state_helper check_safe_path "$FRPC_OUT" "$FRPC_ERR" >/dev/null 2>&1; then
          release_control_lock
          log "[error] Unsafe frpc log path rejected; failing closed."
          exit 1
        fi
        FWD_ROLE="frpc"
        FWD_BIN="$FRPC_BIN"
        FWD_OUT_OFF="$(run_state_helper file_size "$FRPC_OUT")"
        FWD_ERR_OFF="$(run_state_helper file_size "$FRPC_ERR")"
        if [ -n "\${COBYTE_TUNNEL_FRPC_ARGS:-}" ]; then
          # shellcheck disable=SC2086
          spawn_gated_child "frpc" "$FRPC_BIN" "$FRPC_OUT" "$FRPC_ERR" $COBYTE_TUNNEL_FRPC_ARGS && _fwd_spawn_ok=1
        else
          spawn_gated_child "frpc" "$FRPC_BIN" "$FRPC_OUT" "$FRPC_ERR" -c "$FRPC_CONFIG" && _fwd_spawn_ok=1
        fi
      else
        if ! run_state_helper check_safe_path "$SSH_OUT" "$SSH_ERR" >/dev/null 2>&1; then
          release_control_lock
          log "[error] Unsafe ssh log path rejected; failing closed."
          exit 1
        fi
        case "$EFF_SSH_TARGET" in
          ""|-*|*[[:space:]]*)
            release_control_lock
            log "[error] Invalid sshTarget rejected before ssh spawn."
            exit 1
            ;;
        esac
        FWD_ROLE="ssh"
        FWD_BIN="$SSH_BIN"
        FWD_OUT_OFF="$(run_state_helper file_size "$SSH_OUT")"
        FWD_ERR_OFF="$(run_state_helper file_size "$SSH_ERR")"
        if [ -n "\${COBYTE_TUNNEL_SSH_ARGS:-}" ]; then
          # shellcheck disable=SC2086
          spawn_gated_child "ssh" "$SSH_BIN" "$SSH_OUT" "$SSH_ERR" $COBYTE_TUNNEL_SSH_ARGS && _fwd_spawn_ok=1
        else
          spawn_gated_child "ssh" "$SSH_BIN" "$SSH_OUT" "$SSH_ERR" \\
            -N -o HostName=127.0.0.1 -o Port=10222 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \\
            -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \\
            -R "127.0.0.1:\${EFF_REMOTE_PORT}:127.0.0.1:\${EFF_LOCAL_PORT}" -- "$EFF_SSH_TARGET" && _fwd_spawn_ok=1
        fi
      fi
      if [ "$_fwd_spawn_ok" -ne 1 ]; then
        release_control_lock
        break
      fi
      FWD_STARTED_MS="$(run_state_helper now_ms)"
      FWD_STABLE_RESET=0
      release_control_lock
      log "[info] tunnel healthy ($FWD_ROLE pid=$FWD_PID)"
    fi
  else
    if [ -n "$HY2_PID" ] && [ "$HY2_STABLE_RESET" -eq 0 ]; then
      NOW_MS="$(run_state_helper now_ms)"
      if [ $((NOW_MS - HY2_STARTED_MS)) -ge 60000 ]; then
        HY2_STABLE_RESET=1
        acquire_control_lock || break
        run_state_helper reset_counters
        release_control_lock
      fi
    fi
  fi

  if sleep_checking_pause 3000; then break; fi
done
`;
}

// packages/shared/src/externalTunnelLauncher.ts
function currentPlatform() {
  return NodeOS.platform();
}
var TUNNEL_META_FILENAME = "tunnel-meta.json";
var UV_FS_O_EXLOCK = 268435456;
var inProcessLockQueues = /* @__PURE__ */ new Map();
function normalizeTunnelPath(filePath, platform3 = currentPlatform()) {
  const trimmed = filePath.trim();
  if (!trimmed) return "";
  if (platform3 === "win32") {
    const stripped = trimmed.startsWith("\\\\?\\") ? trimmed.slice(4) : trimmed;
    const resolved2 = NodePath.resolve(stripped);
    return resolved2.replace(/[\\/]+$/, "").toLowerCase();
  }
  const resolved = NodePath.posix.resolve(trimmed);
  return resolved.length > 1 ? resolved.replace(/\/+$/, "") : resolved;
}
function isLegacyT3EnvironmentHealthUrl(url) {
  const trimmed = url.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    const normPath = parsed.pathname.replace(/\/+$/, "");
    return /\/\.well-known\/t3\/environment$/i.test(normPath);
  } catch {
    const withoutQuery = trimmed.split(/[?#]/, 1)[0] ?? "";
    const normPath = withoutQuery.replace(/\/+$/, "");
    return /\/\.well-known\/t3\/environment$/i.test(normPath);
  }
}
function upgradeLegacyTunnelHealthUrl(url) {
  const trimmed = url.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    const normPath = parsed.pathname.replace(/\/+$/, "");
    if (/\/\.well-known\/t3\/environment$/i.test(normPath)) {
      parsed.pathname = normPath.replace(
        /\/\.well-known\/t3\/environment$/i,
        "/.well-known/cobyte/environment"
      );
      return parsed.toString();
    }
    return trimmed;
  } catch {
    return trimmed.replace(
      /\/\.well-known\/t3\/environment\/?(?=[?#]|$)/i,
      "/.well-known/cobyte/environment"
    );
  }
}
function decodePowerShellSingleQuotedLiteral(rawInner) {
  return rawInner.replace(/''/g, "'");
}
function decodePosixSingleQuotedLiteral(rawInner) {
  return rawInner.replace(/'\\''/g, "'");
}
function parseLegacyTunnelLauncherDefaults(scriptText) {
  let mode = "auto";
  const psMode = scriptText.match(/\$(?:Default)?Mode\s*=\s*["'](auto|frp|ssh)["']/i);
  const shMode = scriptText.match(
    /(?:DEFAULT_)?MODE=(?:'(auto|frp|ssh)'|"(?:\$\{1:-)?(auto|frp|ssh)\}?")/i
  );
  const rawMode = (psMode?.[1] ?? shMode?.[1] ?? shMode?.[2] ?? "auto").toLowerCase();
  if (rawMode === "auto" || rawMode === "frp" || rawMode === "ssh") {
    mode = rawMode;
  }
  const psRemote = scriptText.match(/\$(?:Default)?RemotePort\s*=\s*(\d+)/);
  const shRemote = scriptText.match(/(?:DEFAULT_)?REMOTE_PORT=(?:'(\d+)'|"(?:\$\{[^}]+:-)?(\d+)")/);
  const parsedRemote = Number.parseInt(
    psRemote?.[1] ?? shRemote?.[1] ?? shRemote?.[2] ?? "3773",
    10
  );
  const remotePort = Number.isInteger(parsedRemote) && parsedRemote >= 1 && parsedRemote <= 65535 ? parsedRemote : 3773;
  const psLocal = scriptText.match(/\$(?:Default)?LocalPort\s*=\s*(\d+)/);
  const shLocal = scriptText.match(/(?:DEFAULT_)?LOCAL_PORT=(?:'(\d+)'|"(?:\$\{[^}]+:-)?(\d+)")/);
  const parsedLocal = Number.parseInt(psLocal?.[1] ?? shLocal?.[1] ?? shLocal?.[2] ?? "3773", 10);
  const localPort = Number.isInteger(parsedLocal) && parsedLocal >= 1 && parsedLocal <= 65535 ? parsedLocal : 3773;
  const psSshSingle = scriptText.match(/\$(?:Default)?SshTarget\s*=\s*'((?:''|[^'])*)'/);
  const psSshDouble = scriptText.match(/\$(?:Default)?SshTarget\s*=\s*"([^"]*)"/);
  const shSshSingle = scriptText.match(/(?:DEFAULT_)?SSH_TARGET='((?:'\\''|[^'])*)'/);
  const shSshDouble = scriptText.match(/(?:DEFAULT_)?SSH_TARGET="([^"]*)"/);
  const rawSsh = psSshSingle?.[1] !== void 0 ? decodePowerShellSingleQuotedLiteral(psSshSingle[1]) : psSshDouble?.[1] !== void 0 ? psSshDouble[1] : shSshSingle?.[1] !== void 0 ? decodePosixSingleQuotedLiteral(shSshSingle[1]) : shSshDouble?.[1] ?? "my-vps";
  const sshTarget = rawSsh.trim() || "my-vps";
  return { mode, remotePort, localPort, sshTarget };
}
function validateTunnelSshTarget(raw) {
  if (/[\0\r\n]/.test(raw)) {
    throw new Error("Invalid sshTarget: NUL, CR, and LF control characters are forbidden.");
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error("Invalid sshTarget: value cannot be empty.");
  }
  if (trimmed.startsWith("-")) {
    throw new Error("Invalid sshTarget: leading '-' option prefix is forbidden.");
  }
  if (/\s/.test(trimmed)) {
    throw new Error("Invalid sshTarget: whitespace characters are forbidden.");
  }
  return trimmed;
}
function sleepMs(ms) {
  return new Promise((resolve3) => setTimeout(resolve3, ms));
}
function fsyncParentDirPosix(targetPath, platform3 = currentPlatform()) {
  if (platform3 === "win32") return;
  const dirPath = NodePath.dirname(targetPath);
  let dirFd = null;
  try {
    dirFd = NodeFS.openSync(dirPath, NodeFS.constants.O_RDONLY);
    NodeFS.fsyncSync(dirFd);
  } catch {
  } finally {
    if (dirFd !== null) {
      try {
        NodeFS.closeSync(dirFd);
      } catch {
      }
    }
  }
}
function verifyExistingDirectoryIdentity(dirPath, expectedDirStat) {
  let st;
  try {
    st = NodeFS.statSync(dirPath);
  } catch (error) {
    const err = new Error(`Directory does not exist: ${dirPath}`);
    err.code = "ENOENT";
    err.cause = error;
    throw err;
  }
  if (!st.isDirectory()) {
    const err = new Error(`Path is not a directory: ${dirPath}`);
    err.code = "ENOENT";
    throw err;
  }
  if (expectedDirStat && expectedDirStat.ino !== 0 && st.ino !== 0 && (st.dev !== expectedDirStat.dev || st.ino !== expectedDirStat.ino)) {
    const err = new Error(`Directory identity changed: ${dirPath}`);
    err.code = "ENOENT";
    throw err;
  }
}
function detectPosixFlockProvider(preferred, env) {
  const candidates = preferred ? [preferred] : ["python3", "perl", "flock"];
  for (const candidate of candidates) {
    const check = NodeChildProcess.spawnSync(candidate, ["--version"], {
      stdio: "ignore",
      ...env ? { env } : {}
    });
    if (!check.error) return candidate;
  }
  return null;
}
var PYTHON_CLOSE_EXTRA_FDS_SNIPPET = [
  "def _close_extra_fds():",
  "  for _d in ('/proc/self/fd', '/dev/fd'):",
  "    if os.path.isdir(_d):",
  "      for _n in os.listdir(_d):",
  "        try:",
  "          _fd = int(_n)",
  "          if _fd >= 3: os.close(_fd)",
  "        except OSError:",
  "          pass",
  "      return",
  "  os.closerange(3, 1024)",
  "_close_extra_fds()"
].join("\n");
var PERL_CLOSE_EXTRA_FDS_SNIPPET = [
  "$^F = 2;",
  "if (opendir(my $dh, '/proc/self/fd') || opendir($dh, '/dev/fd')) {",
  "  my @fds = grep { /^\\d+$/ && $_ >= 3 } readdir($dh);",
  "  closedir($dh);",
  "  for my $n (@fds) { POSIX::close($n); }",
  "} else {",
  "  POSIX::close($_) for 3..1023;",
  "}"
].join(" ");
async function acquirePosixFlockHolder(lockPath, timeoutMs, options) {
  const provider = detectPosixFlockProvider(options?.provider, options?.env);
  if (provider === null) {
    throw new Error(
      "No kernel flock(2) provider (python3, perl, or flock) available on PATH; failing closed."
    );
  }
  let command;
  let args;
  const timeoutSec = Math.max(0.05, timeoutMs / 1e3);
  if (provider === "python3") {
    command = "python3";
    args = [
      "-c",
      [
        "import fcntl, os, sys, time",
        PYTHON_CLOSE_EXTRA_FDS_SNIPPET,
        "path = sys.argv[1]",
        "deadline = time.monotonic() + float(sys.argv[2])",
        "fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)",
        "os.set_inheritable(fd, False)",
        "while True:",
        "  try:",
        "    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)",
        "    break",
        "  except BlockingIOError:",
        "    if time.monotonic() >= deadline:",
        "      sys.exit(2)",
        "    time.sleep(0.025)",
        "sys.stdout.write('LOCKED\\n')",
        "sys.stdout.flush()",
        "sys.stdin.read()"
      ].join("\n"),
      lockPath,
      String(timeoutSec)
    ];
  } else if (provider === "perl") {
    command = "perl";
    args = [
      "-MPOSIX=close",
      "-MFcntl=:flock",
      "-MTime::HiRes=time,sleep",
      "-e",
      [
        PERL_CLOSE_EXTRA_FDS_SNIPPET,
        "my ($path, $timeout) = @ARGV;",
        "my $deadline = time() + $timeout;",
        "open(my $fh, '+>>', $path) or exit 3;",
        "while (!flock($fh, LOCK_EX | LOCK_NB)) {",
        "  exit 2 if time() >= $deadline;",
        "  sleep 0.025;",
        "}",
        "select((select(STDOUT), $| = 1)[0]);",
        'print "LOCKED\\n";',
        "local $/; my $eof = <STDIN>;"
      ].join(" "),
      lockPath,
      String(timeoutSec)
    ];
  } else {
    command = "flock";
    args = [
      "-w",
      String(Math.ceil(timeoutSec)),
      lockPath,
      process.execPath,
      "-e",
      'process.stdout.write("LOCKED\\n"); process.stdin.resume(); process.stdin.on("end", () => process.exit(0));'
    ];
  }
  return new Promise((resolve3, reject) => {
    const child = NodeChildProcess.spawn(command, args, {
      stdio: ["pipe", "pipe", "ignore"],
      ...options?.env ? { env: options.env } : {}
    });
    let settled = false;
    let outBuf = "";
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGKILL");
      } catch {
      }
      reject(new Error(`Timed out waiting for external tunnel control lock: ${lockPath}`));
    }, timeoutMs + 1e3);
    const release = async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise((done) => {
        let closed = false;
        const finish = () => {
          if (closed) return;
          closed = true;
          done();
        };
        const killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
          }
          finish();
        }, 1500);
        child.once("exit", () => {
          clearTimeout(killTimer);
          finish();
        });
        try {
          child.stdin?.end();
        } catch {
        }
      });
    };
    child.stdout?.on("data", (chunk) => {
      outBuf += chunk.toString("utf8");
      if (!settled && outBuf.includes("LOCKED")) {
        settled = true;
        clearTimeout(timer);
        resolve3({ release });
      }
    });
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.once("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        new Error(
          code === 2 ? `Timed out waiting for external tunnel control lock: ${lockPath}` : `Failed to acquire POSIX flock control lock (${code}): ${lockPath}`
        )
      );
    });
  });
}
async function acquireKernelExclusiveFileLock(lockPath, options) {
  const platform3 = options?.platform ?? currentPlatform();
  const timeoutMs = options?.timeoutMs ?? 15e3;
  const createDirIfMissing = options?.createDirIfMissing ?? true;
  const parentDir = NodePath.dirname(lockPath);
  if (createDirIfMissing) {
    NodeFS.mkdirSync(parentDir, { recursive: true });
  } else {
    verifyExistingDirectoryIdentity(parentDir);
  }
  const queueKey = normalizeTunnelPath(lockPath, platform3);
  const prev = inProcessLockQueues.get(queueKey) ?? Promise.resolve();
  let releaseQueue;
  const next = new Promise((resolve3) => {
    releaseQueue = resolve3;
  });
  const chained = prev.then(() => next);
  inProcessLockQueues.set(queueKey, chained);
  await prev;
  const releaseInProcess = () => {
    releaseQueue();
    if (inProcessLockQueues.get(queueKey) === chained) {
      inProcessLockQueues.delete(queueKey);
    }
  };
  const deadline = Date.now() + timeoutMs;
  if (platform3 === "win32") {
    const winExLockFlags = NodeFS.constants.O_CREAT | NodeFS.constants.O_RDWR | UV_FS_O_EXLOCK;
    while (true) {
      try {
        const lockFd = NodeFS.openSync(lockPath, winExLockFlags);
        let released = false;
        return {
          lockPath,
          release: async () => {
            if (released) return;
            released = true;
            try {
              NodeFS.closeSync(lockFd);
            } finally {
              releaseInProcess();
            }
          }
        };
      } catch (error) {
        const code = error?.code;
        if (code !== "EBUSY" && code !== "EACCES" && code !== "EPERM" && code !== "EAGAIN") {
          releaseInProcess();
          throw error;
        }
        if (Date.now() >= deadline) {
          releaseInProcess();
          throw new Error(`Timed out waiting for exclusive file lock: ${lockPath}`);
        }
        await sleepMs(25);
      }
    }
  }
  try {
    const holder = await acquirePosixFlockHolder(lockPath, timeoutMs, {
      ...options?.posixProvider ? { provider: options.posixProvider } : {},
      ...options?.env ? { env: options.env } : {}
    });
    let released = false;
    return {
      lockPath,
      release: async () => {
        if (released) return;
        released = true;
        try {
          await holder.release();
        } finally {
          releaseInProcess();
        }
      }
    };
  } catch (error) {
    releaseInProcess();
    throw error;
  }
}
var LINUX_PIDFD_TERMINATE_PY = [
  "import ctypes, ctypes.util, errno, os, select, signal, sys, time",
  "pid = int(sys.argv[1])",
  "expected_ft = sys.argv[2]",
  "expected_img = sys.argv[3]",
  "wait_ms = int(sys.argv[4])",
  "libc = ctypes.CDLL(ctypes.util.find_library('c') or 'libc.so.6', use_errno=True)",
  "SYS_pidfd_open = 434",
  "SYS_pidfd_send_signal = 424",
  "def read_identity(p):",
  "  try:",
  "    with open(f'/proc/{p}/stat', 'r') as f: raw = f.read()",
  "    idx = raw.rfind(')')",
  "    if idx < 0: return ('unknown', '', '')",
  "    fields = raw[idx+1:].strip().split()",
  "    if len(fields) <= 19: return ('unknown', '', '')",
  "    if fields[0] in ('Z', 'X'): return ('exited', '', '')",
  "    ticks = fields[19]",
  "    try: img = os.readlink(f'/proc/{p}/exe')",
  "    except OSError: return ('unknown', '', '')",
  "    if img.endswith(' (deleted)'): img = img[:-10]",
  "    if not img: return ('unknown', '', '')",
  "    return ('ok', f'proc:{ticks}', img)",
  "  except (FileNotFoundError, ProcessLookupError): return ('exited', '', '')",
  "  except OSError: return ('unknown', '', '')",
  "def img_matches(actual, expected):",
  "  if not expected: return True",
  "  if not actual: return False",
  "  if actual.endswith(' (deleted)'): actual = actual[:-10]",
  "  na = os.path.normpath(actual)",
  "  ne = os.path.normpath(expected)",
  "  if len(na) > 1: na = na.rstrip('/')",
  "  if len(ne) > 1: ne = ne.rstrip('/')",
  "  if '/' in expected: return na == ne",
  "  return na == ne or os.path.basename(na) == os.path.basename(ne)",
  "pidfd = -1",
  "try:",
  "  if hasattr(os, 'pidfd_open'):",
  "    pidfd = os.pidfd_open(pid, 0)",
  "  else:",
  "    pidfd = libc.syscall(SYS_pidfd_open, ctypes.c_int(pid), ctypes.c_uint(0))",
  "    if pidfd < 0:",
  "      err = ctypes.get_errno()",
  "      raise OSError(err, os.strerror(err))",
  "except OSError as e:",
  "  if e.errno == errno.ESRCH: print('exited')",
  "  elif e.errno == errno.ENOSYS: print('unverified_alive')",
  "  else: print('access_denied')",
  "  sys.exit(0)",
  "try:",
  "  st, ft, img = read_identity(pid)",
  "  if st == 'exited': print('exited'); sys.exit(0)",
  "  if st == 'unknown': print('unverified_alive'); sys.exit(0)",
  "  if ft != expected_ft or not img_matches(img, expected_img): print('reused'); sys.exit(0)",
  "  rc = libc.syscall(SYS_pidfd_send_signal, ctypes.c_int(pidfd), ctypes.c_int(signal.SIGTERM), ctypes.c_void_p(0), ctypes.c_uint(0))",
  "  if rc < 0:",
  "    err = ctypes.get_errno()",
  "    print('exited' if err == errno.ESRCH else 'access_denied')",
  "    sys.exit(0)",
  "  deadline = time.monotonic() + max(0.0, wait_ms / 1000.0)",
  "  kill_sent = False",
  "  while time.monotonic() < deadline:",
  "    r, _, _ = select.select([pidfd], [], [], 0.05)",
  "    if r: print('terminated'); sys.exit(0)",
  "    if not kill_sent and (deadline - time.monotonic()) <= (wait_ms / 2000.0):",
  "      kill_sent = True",
  "      libc.syscall(SYS_pidfd_send_signal, ctypes.c_int(pidfd), ctypes.c_int(signal.SIGKILL), ctypes.c_void_p(0), ctypes.c_uint(0))",
  "  r, _, _ = select.select([pidfd], [], [], 0)",
  "  print('terminated' if r else 'timeout')",
  "finally:",
  "  os.close(pidfd)"
].join("\n");

// plugins/plugin-legacy-importer/importer.ts
function inferLegacySourceBrand(baseDir) {
  const rootName = NodePath2.basename(resolveLegacyRootDir(baseDir)).toLowerCase();
  if (rootName === ".bytedock") return "bytedock";
  if (rootName === ".t3-plus") return "t3-plus";
  if (rootName === ".t3") return "t3";
  return "custom";
}
var LEGACY_IMPORT_DENYLIST = /* @__PURE__ */ new Set([
  "clerk",
  "anonymous-id",
  "usage-host-id",
  "server-runtime.json",
  "server-owner.sqlite",
  "server-owner.sqlite-journal",
  "logs",
  "antigravity-tmp",
  "caches",
  "backups"
]);
var SETTINGS_FILES = ["settings.json", "client-settings.json", "desktop-settings.json"];
var PENDING_STATE_DB_FILENAME = "statev2.sqlite.pending-import";
var PENDING_USAGE_DB_FILENAME = "usage-estimates.sqlite.pending-import";
var LEGACY_IMPORT_RECEIPT_FILENAME = "legacy-import-receipt.json";
var ACP_RELEASE_ID_PATTERN = /^[a-f0-9]{64}$/u;
var ANTIGRAVITY_TOKEN_FILENAMES = ["antigravity-oauth-token", "acp_token.json"];
var ANTIGRAVITY_PROFILE_METADATA_FILES = [
  "settings.json",
  "installation_id",
  "jetski_state.pbtxt"
];
var ANTIGRAVITY_PROFILE_ROOT_FILES = ["t3-runtime-modes.json"];
var ANTIGRAVITY_SESSION_SUBDIRS = ["conversations", "brain"];
var ANTIGRAVITY_SESSION_DB_FILENAME = "conversation_summaries.db";
var ANTIGRAVITY_SESSION_EXTRA_FILES = ["jetbox_summaries_proto.pb"];
var CODEX_SHADOW_AUTH_FILENAME = "auth.json";
function resolveUserdataDir(baseDir) {
  const nested = NodePath2.join(baseDir, "userdata");
  if (NodeFS2.existsSync(nested) && NodeFS2.statSync(nested).isDirectory()) {
    return nested;
  }
  return baseDir;
}
function resolveLegacyRootDir(baseDir) {
  const normalized = NodePath2.resolve(baseDir);
  if (NodePath2.basename(normalized).toLowerCase() === "userdata") {
    return NodePath2.dirname(normalized);
  }
  return normalized;
}
function resolveTargetBaseDir(targetStateDir, explicitTargetBaseDir) {
  if (explicitTargetBaseDir && explicitTargetBaseDir.trim().length > 0) {
    return NodePath2.resolve(explicitTargetBaseDir);
  }
  const normalized = NodePath2.resolve(targetStateDir);
  if (NodePath2.basename(normalized).toLowerCase() === "userdata") {
    return NodePath2.dirname(normalized);
  }
  return normalized;
}
function resolveAcpPlatformArch() {
  return `${NodeOS2.platform()}-${NodeOS2.arch()}`;
}
function isSymbolicLinkSafe(targetPath) {
  try {
    return NodeFS2.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}
function inspectAcpRuntimeReadOnly(rootDir, platformArch = resolveAcpPlatformArch()) {
  const toolsDir = NodePath2.join(rootDir, "tools");
  const acpDir = NodePath2.join(toolsDir, "antigravity-acp");
  const managedDir = NodePath2.join(acpDir, platformArch);
  const empty = {
    available: false,
    platformArch,
    releaseId: null,
    version: null,
    sourceManagedDir: managedDir,
    sourceVersionDir: null,
    fileCount: 0,
    totalBytes: 0
  };
  if (!NodeFS2.existsSync(managedDir) || isSymbolicLinkSafe(toolsDir) || isSymbolicLinkSafe(acpDir) || isSymbolicLinkSafe(managedDir)) {
    return empty;
  }
  const activePath = NodePath2.join(managedDir, "active.json");
  const versionsDir = NodePath2.join(managedDir, "versions");
  if (!NodeFS2.existsSync(activePath) || isSymbolicLinkSafe(activePath) || isSymbolicLinkSafe(versionsDir)) {
    return empty;
  }
  let releaseId = null;
  try {
    const parsed = JSON.parse(NodeFS2.readFileSync(activePath, "utf8"));
    if (typeof parsed.releaseId === "string" && ACP_RELEASE_ID_PATTERN.test(parsed.releaseId)) {
      releaseId = parsed.releaseId;
    }
  } catch {
    return empty;
  }
  if (!releaseId) return empty;
  const versionDir = NodePath2.join(versionsDir, releaseId);
  if (!NodeFS2.existsSync(versionDir) || isSymbolicLinkSafe(versionDir) || !NodeFS2.statSync(versionDir).isDirectory()) {
    return empty;
  }
  const recordPath = NodePath2.join(versionDir, ".install-complete.json");
  if (!NodeFS2.existsSync(recordPath) || isSymbolicLinkSafe(recordPath)) {
    return empty;
  }
  let version = null;
  let executableName = null;
  try {
    const parsed = JSON.parse(NodeFS2.readFileSync(recordPath, "utf8"));
    if (parsed.releaseId !== releaseId) return empty;
    if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
      version = parsed.version.trim();
    }
    if (typeof parsed.executable?.name === "string" && parsed.executable.name.length > 0 && !parsed.executable.name.includes("/") && !parsed.executable.name.includes("\\")) {
      executableName = parsed.executable.name;
    }
  } catch {
    return empty;
  }
  if (!executableName) return empty;
  const executablePath = NodePath2.join(versionDir, executableName);
  if (!NodeFS2.existsSync(executablePath) || isSymbolicLinkSafe(executablePath) || !NodeFS2.statSync(executablePath).isFile()) {
    return empty;
  }
  const versionStats = measurePathStats(versionDir);
  const activeStats = measurePathStats(activePath);
  return {
    available: versionStats.fileCount > 0,
    platformArch,
    releaseId,
    version,
    sourceManagedDir: managedDir,
    sourceVersionDir: versionDir,
    fileCount: versionStats.fileCount + activeStats.fileCount,
    totalBytes: versionStats.totalBytes + activeStats.totalBytes
  };
}
function legacyBrandDisplayName(brand) {
  switch (brand) {
    case "bytedock":
      return "ByteDock";
    case "t3-plus":
      return "T3 Code Plus";
    case "t3":
      return "T3 Code";
    case "custom":
      return "custom source";
  }
}
function resolveSupplementarySources(primaryBaseDir, explicitDirs) {
  const primaryRoot = resolveLegacyRootDir(primaryBaseDir);
  const primaryUserdata = NodePath2.resolve(resolveUserdataDir(primaryBaseDir));
  const candidates = [];
  if (explicitDirs !== void 0) {
    for (const dir of explicitDirs) {
      const trimmed = dir.trim();
      if (!trimmed) continue;
      candidates.push({ baseDir: trimmed, brand: inferLegacySourceBrand(trimmed) });
    }
  } else if (inferLegacySourceBrand(primaryBaseDir) !== "custom") {
    const parentHome = NodePath2.dirname(primaryRoot);
    for (const candidate of resolveLegacyReadOnlyImportCandidates(parentHome, NodePath2.join)) {
      candidates.push({ baseDir: candidate.baseDir, brand: candidate.sourceBrand });
    }
  }
  const seen = /* @__PURE__ */ new Set([primaryUserdata.toLowerCase()]);
  const result = [];
  for (const candidate of candidates) {
    if (!NodeFS2.existsSync(candidate.baseDir) || isSymbolicLinkSafe(candidate.baseDir)) continue;
    const userdataDir = NodePath2.resolve(resolveUserdataDir(candidate.baseDir));
    const key = userdataDir.toLowerCase();
    if (seen.has(key) || !NodeFS2.existsSync(userdataDir) || isSymbolicLinkSafe(userdataDir)) {
      continue;
    }
    seen.add(key);
    result.push({
      brand: candidate.brand,
      baseDir: candidate.baseDir,
      userdataDir
    });
  }
  return result;
}
function readSafeFileStat(filePath) {
  if (!NodeFS2.existsSync(filePath) || isSymbolicLinkSafe(filePath)) return null;
  try {
    const stat = NodeFS2.statSync(filePath);
    return stat.isFile() ? stat : null;
  } catch {
    return null;
  }
}
function readSafeDirExists(dirPath) {
  if (!NodeFS2.existsSync(dirPath) || isSymbolicLinkSafe(dirPath)) return false;
  try {
    return NodeFS2.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}
function hasAntigravityTokenFile(acpDir) {
  return ANTIGRAVITY_TOKEN_FILENAMES.some(
    (filename) => readSafeFileStat(NodePath2.join(acpDir, filename)) !== null
  );
}
function collectExpectedAntigravityProfileHashes(userdataDir) {
  const hashes = /* @__PURE__ */ new Set();
  const antigravityRoot = NodePath2.join(userdataDir, "providers", "antigravity");
  if (readSafeDirExists(antigravityRoot)) {
    try {
      for (const entry of NodeFS2.readdirSync(antigravityRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        hashes.add(entry.name);
      }
    } catch {
    }
  }
  const settingsPath = NodePath2.join(userdataDir, "settings.json");
  if (readSafeFileStat(settingsPath) !== null) {
    try {
      const parsed = JSON.parse(NodeFS2.readFileSync(settingsPath, "utf8"));
      if (parsed.providerInstances && typeof parsed.providerInstances === "object") {
        for (const [instanceId, cfg] of Object.entries(parsed.providerInstances)) {
          if (cfg?.driver === "antigravity" && instanceId.trim().length > 0) {
            const hash = NodeCrypto.createHash("sha256").update(instanceId).digest("hex");
            hashes.add(hash);
          }
        }
      }
    } catch {
    }
  }
  return [...hashes].sort();
}
function inspectProviderAuthReadOnly(userdataDir, supplementarySources = []) {
  const files = [];
  let antigravityAccounts = 0;
  let supplementedAntigravityAccounts = 0;
  const supplementedBrands = /* @__PURE__ */ new Set();
  let codexAccounts = 0;
  const antigravityRoot = NodePath2.join(userdataDir, "providers", "antigravity");
  const expectedHashes = collectExpectedAntigravityProfileHashes(userdataDir);
  for (const profileHash of expectedHashes) {
    const primaryProfileDir = NodePath2.join(antigravityRoot, profileHash);
    const primaryAcpDir = NodePath2.join(primaryProfileDir, "antigravity-acp");
    const primaryHasToken = readSafeDirExists(primaryAcpDir) && hasAntigravityTokenFile(primaryAcpDir);
    let tokenSource = null;
    let supplementedBrand = null;
    if (primaryHasToken) {
      tokenSource = { profileDir: primaryProfileDir, acpDir: primaryAcpDir };
    } else {
      for (const sup of supplementarySources) {
        const supProfileDir = NodePath2.join(
          sup.userdataDir,
          "providers",
          "antigravity",
          profileHash
        );
        const supAcpDir = NodePath2.join(supProfileDir, "antigravity-acp");
        if (readSafeDirExists(supAcpDir) && hasAntigravityTokenFile(supAcpDir)) {
          tokenSource = { profileDir: supProfileDir, acpDir: supAcpDir };
          supplementedBrand = sup.brand;
          break;
        }
      }
    }
    if (!tokenSource) continue;
    let accountHasFiles = false;
    for (const filename of ANTIGRAVITY_TOKEN_FILENAMES) {
      const candidate = NodePath2.join(tokenSource.acpDir, filename);
      const stat = readSafeFileStat(candidate);
      if (!stat) continue;
      files.push({
        relSegments: ["providers", "antigravity", profileHash, "antigravity-acp", filename],
        sourcePath: candidate,
        bytes: stat.size
      });
      accountHasFiles = true;
    }
    for (const filename of ANTIGRAVITY_PROFILE_METADATA_FILES) {
      const primaryCandidate = NodePath2.join(primaryAcpDir, filename);
      const fallbackCandidate = NodePath2.join(tokenSource.acpDir, filename);
      const primaryStat = readSafeFileStat(primaryCandidate);
      const stat = primaryStat ?? readSafeFileStat(fallbackCandidate);
      const chosenPath = primaryStat ? primaryCandidate : fallbackCandidate;
      if (!stat) continue;
      files.push({
        relSegments: ["providers", "antigravity", profileHash, "antigravity-acp", filename],
        sourcePath: chosenPath,
        bytes: stat.size
      });
      accountHasFiles = true;
    }
    for (const filename of ANTIGRAVITY_PROFILE_ROOT_FILES) {
      const primaryCandidate = NodePath2.join(primaryProfileDir, filename);
      const fallbackCandidate = NodePath2.join(tokenSource.profileDir, filename);
      const primaryStat = readSafeFileStat(primaryCandidate);
      const stat = primaryStat ?? readSafeFileStat(fallbackCandidate);
      const chosenPath = primaryStat ? primaryCandidate : fallbackCandidate;
      if (!stat) continue;
      files.push({
        relSegments: ["providers", "antigravity", profileHash, filename],
        sourcePath: chosenPath,
        bytes: stat.size
      });
      accountHasFiles = true;
    }
    if (accountHasFiles) {
      antigravityAccounts += 1;
      if (supplementedBrand !== null) {
        supplementedAntigravityAccounts += 1;
        supplementedBrands.add(supplementedBrand);
      }
    }
  }
  const codexRoot = NodePath2.join(userdataDir, "providers", "codex");
  if (readSafeDirExists(codexRoot)) {
    let instanceEntries = [];
    try {
      instanceEntries = NodeFS2.readdirSync(codexRoot, { withFileTypes: true });
    } catch {
      instanceEntries = [];
    }
    for (const instanceEntry of instanceEntries) {
      if (!instanceEntry.isDirectory() || instanceEntry.isSymbolicLink()) continue;
      const shadowDir = NodePath2.join(codexRoot, instanceEntry.name, "shadow");
      if (!readSafeDirExists(shadowDir)) continue;
      const authFile = NodePath2.join(shadowDir, CODEX_SHADOW_AUTH_FILENAME);
      const stat = readSafeFileStat(authFile);
      if (!stat) continue;
      files.push({
        relSegments: [
          "providers",
          "codex",
          instanceEntry.name,
          "shadow",
          CODEX_SHADOW_AUTH_FILENAME
        ],
        sourcePath: authFile,
        bytes: stat.size
      });
      codexAccounts += 1;
    }
  }
  const totalBytes = files.reduce((acc, entry) => acc + entry.bytes, 0);
  return {
    available: files.length > 0,
    antigravityAccounts,
    supplementedAntigravityAccounts,
    supplementedFromBrands: [...supplementedBrands],
    codexAccounts,
    files,
    fileCount: files.length,
    totalBytes
  };
}
function formatProviderAuthDetail(meta) {
  const parts = [];
  if (meta.antigravityAccounts > 0) {
    const base = `${meta.antigravityAccounts} Antigravity ${meta.antigravityAccounts === 1 ? "account" : "accounts"}`;
    if (meta.supplementedAntigravityAccounts > 0) {
      const fromLabels = meta.supplementedFromBrands.map(legacyBrandDisplayName).join("/");
      parts.push(
        `${base} (${meta.supplementedAntigravityAccounts} supplemented from ${fromLabels})`
      );
    } else {
      parts.push(base);
    }
  }
  if (meta.codexAccounts > 0) {
    parts.push(`${meta.codexAccounts} Codex ${meta.codexAccounts === 1 ? "account" : "accounts"}`);
  }
  return parts.length > 0 ? parts.join(" \xB7 ") : "Antigravity / Codex account sign-in tokens";
}
function inspectAntigravitySessionsReadOnly(userdataDir) {
  const antigravityRoot = NodePath2.join(userdataDir, "providers", "antigravity");
  if (!readSafeDirExists(antigravityRoot)) {
    return { available: false, profileCount: 0, profiles: [], fileCount: 0, totalBytes: 0 };
  }
  let profileEntries = [];
  try {
    profileEntries = NodeFS2.readdirSync(antigravityRoot, { withFileTypes: true });
  } catch {
    profileEntries = [];
  }
  const profiles = [];
  let totalFiles = 0;
  let totalBytes = 0;
  for (const profileEntry of profileEntries) {
    if (!profileEntry.isDirectory() || profileEntry.isSymbolicLink()) continue;
    const acpDir = NodePath2.join(antigravityRoot, profileEntry.name, "antigravity-acp");
    if (!readSafeDirExists(acpDir)) continue;
    let profileFiles = 0;
    let profileBytes = 0;
    let hasConversations = false;
    let hasBrain = false;
    for (const subDirName of ANTIGRAVITY_SESSION_SUBDIRS) {
      const subDirPath = NodePath2.join(acpDir, subDirName);
      if (!readSafeDirExists(subDirPath)) continue;
      const stat = measurePathStats(subDirPath);
      if (stat.fileCount > 0) {
        if (subDirName === "conversations") hasConversations = true;
        if (subDirName === "brain") hasBrain = true;
        profileFiles += stat.fileCount;
        profileBytes += stat.totalBytes;
      }
    }
    const summaryDbStat = readSafeFileStat(NodePath2.join(acpDir, ANTIGRAVITY_SESSION_DB_FILENAME));
    const hasSummaryDb = summaryDbStat !== null;
    if (summaryDbStat) {
      profileFiles += 1;
      profileBytes += summaryDbStat.size;
    }
    const extraFiles = [];
    for (const filename of ANTIGRAVITY_SESSION_EXTRA_FILES) {
      const stat = readSafeFileStat(NodePath2.join(acpDir, filename));
      if (!stat) continue;
      extraFiles.push(filename);
      profileFiles += 1;
      profileBytes += stat.size;
    }
    if (profileFiles > 0) {
      profiles.push({
        profileHash: profileEntry.name,
        sourceAcpDir: acpDir,
        hasConversations,
        hasBrain,
        hasSummaryDb,
        extraFiles,
        fileCount: profileFiles,
        totalBytes: profileBytes
      });
      totalFiles += profileFiles;
      totalBytes += profileBytes;
    }
  }
  return {
    available: profiles.length > 0,
    profileCount: profiles.length,
    profiles,
    fileCount: totalFiles,
    totalBytes
  };
}
function hasLegacyImportReceipt(targetStateDir) {
  return NodeFS2.existsSync(NodePath2.join(targetStateDir, LEGACY_IMPORT_RECEIPT_FILENAME));
}
function measurePathStats(targetPath) {
  if (!NodeFS2.existsSync(targetPath)) return { fileCount: 0, totalBytes: 0 };
  const stat = NodeFS2.statSync(targetPath);
  if (stat.isFile()) {
    return { fileCount: 1, totalBytes: stat.size };
  }
  if (!stat.isDirectory()) return { fileCount: 0, totalBytes: 0 };
  let fileCount = 0;
  let totalBytes = 0;
  const stack = [targetPath];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = NodeFS2.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (LEGACY_IMPORT_DENYLIST.has(entry.name)) continue;
      const full = NodePath2.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        fileCount += 1;
        try {
          totalBytes += NodeFS2.statSync(full).size;
        } catch {
        }
      }
    }
  }
  return { fileCount, totalBytes };
}
function inspectSqliteCountsReadOnly(dbPath) {
  if (!NodeFS2.existsSync(dbPath)) {
    return { compatible: false, projectCount: null, threadCount: null };
  }
  let db;
  try {
    db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    const tableSet = new Set(tables.map((t) => t.name));
    const projectTable = tableSet.has("projection_projects") ? "projection_projects" : tableSet.has("projects") ? "projects" : null;
    const threadTable = tableSet.has("orchestration_v2_projection_threads") ? "orchestration_v2_projection_threads" : tableSet.has("projection_threads") ? "projection_threads" : tableSet.has("threads") ? "threads" : null;
    const projectCount = projectTable ? Number(
      db.prepare(`SELECT COUNT(*) AS cnt FROM ${projectTable}`).get()?.cnt ?? 0
    ) : null;
    const threadCount = threadTable ? Number(
      db.prepare(`SELECT COUNT(*) AS cnt FROM ${threadTable}`).get()?.cnt ?? 0
    ) : null;
    return {
      compatible: tableSet.size > 0,
      projectCount,
      threadCount
    };
  } catch {
    return { compatible: false, projectCount: null, threadCount: null };
  } finally {
    db?.close();
  }
}
function scanLegacySourceReadOnly(input) {
  const brand = input.brand ?? inferLegacySourceBrand(input.baseDir);
  if (!NodeFS2.existsSync(input.baseDir)) {
    return {
      brand,
      baseDir: input.baseDir,
      userdataDir: NodePath2.join(input.baseDir, "userdata"),
      exists: false,
      schemaCompatible: false,
      projectCount: null,
      threadCount: null,
      categories: [],
      excludedTelemetryItems: []
    };
  }
  const userdataDir = resolveUserdataDir(input.baseDir);
  const supplementarySources = resolveSupplementarySources(
    input.baseDir,
    input.supplementarySourceDirs
  );
  const excludedTelemetryItems = [];
  for (const name of LEGACY_IMPORT_DENYLIST) {
    if (NodeFS2.existsSync(NodePath2.join(userdataDir, name))) {
      excludedTelemetryItems.push(name);
    }
  }
  let settingsFiles = 0;
  let settingsBytes = 0;
  for (const file of SETTINGS_FILES) {
    const stat = measurePathStats(NodePath2.join(userdataDir, file));
    settingsFiles += stat.fileCount;
    settingsBytes += stat.totalBytes;
  }
  const keybindingsStat = measurePathStats(NodePath2.join(userdataDir, "keybindings.json"));
  const themesStat = measurePathStats(NodePath2.join(userdataDir, "themes"));
  const stateDbPath = NodePath2.join(userdataDir, "statev2.sqlite");
  const stateDbStat = measurePathStats(stateDbPath);
  const sqliteMeta = inspectSqliteCountsReadOnly(stateDbPath);
  const attachmentsStat = measurePathStats(NodePath2.join(userdataDir, "attachments"));
  const usageDbStat = measurePathStats(NodePath2.join(userdataDir, "usage-estimates.sqlite"));
  const secretsStat = measurePathStats(NodePath2.join(userdataDir, "secrets"));
  const providerAuthMeta = inspectProviderAuthReadOnly(userdataDir, supplementarySources);
  const acpMeta = inspectAcpRuntimeReadOnly(resolveLegacyRootDir(input.baseDir));
  const antigravitySessionsMeta = inspectAntigravitySessionsReadOnly(userdataDir);
  const categories = [
    {
      category: "settings",
      available: settingsFiles > 0,
      fileCount: settingsFiles,
      totalBytes: settingsBytes,
      detail: "settings.json / client-settings.json / desktop-settings.json"
    },
    {
      category: "keybindings",
      available: keybindingsStat.fileCount > 0,
      fileCount: keybindingsStat.fileCount,
      totalBytes: keybindingsStat.totalBytes,
      detail: "keybindings.json"
    },
    {
      category: "themes",
      available: themesStat.fileCount > 0,
      fileCount: themesStat.fileCount,
      totalBytes: themesStat.totalBytes,
      detail: "themes/"
    },
    {
      category: "stateDb",
      available: stateDbStat.fileCount > 0,
      fileCount: stateDbStat.fileCount,
      totalBytes: stateDbStat.totalBytes,
      detail: sqliteMeta.projectCount !== null || sqliteMeta.threadCount !== null ? `statev2.sqlite (${sqliteMeta.projectCount ?? 0} projects, ${sqliteMeta.threadCount ?? 0} threads)` : "statev2.sqlite"
    },
    {
      category: "attachments",
      available: attachmentsStat.fileCount > 0,
      fileCount: attachmentsStat.fileCount,
      totalBytes: attachmentsStat.totalBytes,
      detail: "attachments/"
    },
    {
      category: "usageDb",
      available: usageDbStat.fileCount > 0,
      fileCount: usageDbStat.fileCount,
      totalBytes: usageDbStat.totalBytes,
      detail: "usage-estimates.sqlite"
    },
    {
      category: "secrets",
      available: secretsStat.fileCount > 0,
      fileCount: secretsStat.fileCount,
      totalBytes: secretsStat.totalBytes,
      detail: "secrets/ (provider keys only, excludes clerk & telemetry)"
    },
    {
      category: "providerAuth",
      available: providerAuthMeta.available,
      fileCount: providerAuthMeta.fileCount,
      totalBytes: providerAuthMeta.totalBytes,
      detail: formatProviderAuthDetail(providerAuthMeta)
    },
    {
      category: "acpRuntime",
      available: acpMeta.available,
      fileCount: acpMeta.fileCount,
      totalBytes: acpMeta.totalBytes,
      detail: acpMeta.available ? `Antigravity ACP${acpMeta.version ? ` v${acpMeta.version}` : ""} (${acpMeta.platformArch})` : `Antigravity ACP (${acpMeta.platformArch})`
    },
    {
      category: "antigravitySessions",
      available: antigravitySessionsMeta.available,
      fileCount: antigravitySessionsMeta.fileCount,
      totalBytes: antigravitySessionsMeta.totalBytes,
      detail: antigravitySessionsMeta.available ? `${antigravitySessionsMeta.profileCount} Antigravity ${antigravitySessionsMeta.profileCount === 1 ? "profile" : "profiles"} (conversations + brain)` : "Antigravity conversations/ & brain/"
    }
  ];
  return {
    brand,
    baseDir: input.baseDir,
    userdataDir,
    exists: true,
    schemaCompatible: sqliteMeta.compatible || settingsFiles > 0 || keybindingsStat.fileCount > 0 || providerAuthMeta.available || acpMeta.available || antigravitySessionsMeta.available,
    projectCount: sqliteMeta.projectCount,
    threadCount: sqliteMeta.threadCount,
    categories,
    excludedTelemetryItems
  };
}
function discoverLegacySourcesReadOnly(homeDir = NodeOS2.homedir()) {
  const candidates = resolveLegacyReadOnlyImportCandidates(homeDir, NodePath2.join);
  return candidates.map(
    (c) => scanLegacySourceReadOnly({ baseDir: c.baseDir, brand: c.sourceBrand })
  );
}
var IMPORTER_FORBIDDEN_LEGACY_NAMES = [".t3", ".t3-plus", ".bytedock"];
function resolveLongestExistingRealpath(inputPath) {
  const resolved = NodePath2.resolve(inputPath);
  const trailing = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = NodeFS2.realpathSync(cursor);
      return trailing.length > 0 ? NodePath2.join(real, ...trailing.reverse()) : real;
    } catch {
      const parent = NodePath2.dirname(cursor);
      if (parent === cursor) return resolved;
      trailing.push(NodePath2.basename(cursor));
      cursor = parent;
    }
  }
}
function isLexicallyInsideLegacyRoot(candidatePath, sourceRootDir) {
  const homeDir = NodeOS2.homedir();
  const lexical = NodePath2.resolve(candidatePath);
  const resolvedHome = NodePath2.resolve(homeDir);
  for (const name of IMPORTER_FORBIDDEN_LEGACY_NAMES) {
    if (isPathWithinDir(lexical, NodePath2.join(resolvedHome, name))) {
      return true;
    }
  }
  if (sourceRootDir && isPathWithinDir(lexical, NodePath2.resolve(sourceRootDir))) {
    return true;
  }
  return false;
}
function isInsideLegacyRoot(candidatePath, sourceRootDir) {
  if (isLexicallyInsideLegacyRoot(candidatePath, sourceRootDir)) {
    return true;
  }
  const homeDir = NodeOS2.homedir();
  const homeBases = /* @__PURE__ */ new Set([NodePath2.resolve(homeDir)]);
  try {
    homeBases.add(NodeFS2.realpathSync(homeDir));
  } catch {
  }
  const forbiddenRoots = [];
  for (const base of homeBases) {
    for (const name of IMPORTER_FORBIDDEN_LEGACY_NAMES) {
      const leg = NodePath2.join(base, name);
      forbiddenRoots.push(leg);
      try {
        forbiddenRoots.push(NodeFS2.realpathSync(leg));
      } catch {
      }
    }
  }
  if (sourceRootDir) {
    forbiddenRoots.push(NodePath2.resolve(sourceRootDir));
    try {
      forbiddenRoots.push(NodeFS2.realpathSync(sourceRootDir));
    } catch {
    }
  }
  const real = resolveLongestExistingRealpath(NodePath2.resolve(candidatePath));
  return forbiddenRoots.some((root) => isPathWithinDir(real, root));
}
function assertNoReparsePointAncestors(candidatePath, sourceRootDir) {
  const resolved = NodePath2.resolve(candidatePath);
  if (isInsideLegacyRoot(resolved, sourceRootDir)) {
    throw new Error(`Refusing to write inside legacy profile directory: ${resolved}`);
  }
  const parsed = NodePath2.parse(resolved);
  const rootPrefix = parsed.root;
  const remainder = resolved.slice(rootPrefix.length);
  const parts = remainder.split(/[\\/]+/).filter((s) => s.length > 0 && s !== ".");
  const isDarwin = NodeOS2.platform() === "darwin";
  let cursor = rootPrefix;
  for (let i = 0; i < parts.length; i += 1) {
    cursor = NodePath2.join(cursor, parts[i]);
    if (isDarwin && i === 0 && (parts[0] === "var" || parts[0] === "tmp" || parts[0] === "etc")) {
      continue;
    }
    try {
      const st = NodeFS2.lstatSync(cursor);
      if (st.isSymbolicLink()) {
        throw new Error(
          `Refusing to write through symbolic link or directory junction ancestor: ${cursor}`
        );
      }
    } catch (error) {
      if (error?.code !== "ENOENT") {
        throw error;
      }
      break;
    }
  }
}
function assertSafeTargetWritePath(targetPath, guard) {
  const resolvedRoot = NodePath2.resolve(guard.targetRootDir);
  assertNoReparsePointAncestors(resolvedRoot, guard.sourceRootDir);
  if (isSymbolicLinkSafe(resolvedRoot)) {
    throw new Error(
      `Refusing to write into symbolic link or directory junction root: ${resolvedRoot}`
    );
  }
  const realRoot = resolveLongestExistingRealpath(resolvedRoot);
  if (isInsideLegacyRoot(realRoot, guard.sourceRootDir)) {
    throw new Error(`Refusing to write inside legacy profile directory: ${realRoot}`);
  }
  const resolvedTarget = NodePath2.resolve(targetPath);
  if (!isPathWithinDir(resolvedTarget, resolvedRoot)) {
    throw new Error(
      `Refusing to write outside target profile root (${resolvedRoot}): ${resolvedTarget}`
    );
  }
  const rel = NodePath2.relative(resolvedRoot, resolvedTarget);
  const segments = rel.split(/[\\/]+/).filter((s) => s.length > 0 && s !== ".");
  let cursor = resolvedRoot;
  for (const segment of segments) {
    cursor = NodePath2.join(cursor, segment);
    try {
      const st = NodeFS2.lstatSync(cursor);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to write through symbolic link or directory junction: ${cursor}`);
      }
    } catch (error) {
      if (error?.code !== "ENOENT") {
        throw error;
      }
      break;
    }
  }
  const realTarget = resolveLongestExistingRealpath(resolvedTarget);
  if (!isPathWithinDir(realTarget, realRoot)) {
    throw new Error(
      `Target path escapes real target profile root (${realRoot}): ${resolvedTarget} -> ${realTarget}`
    );
  }
  if (isInsideLegacyRoot(realTarget, guard.sourceRootDir)) {
    throw new Error(
      `Refusing to write into legacy profile path: ${resolvedTarget} -> ${realTarget}`
    );
  }
}
async function publishStagedFileNonOverwriting(tmpDest, dest) {
  try {
    await NodeFS2.promises.link(tmpDest, dest);
    return true;
  } catch (error) {
    const code = error?.code;
    if (code === "EEXIST") {
      return false;
    }
    try {
      await NodeFS2.promises.copyFile(tmpDest, dest, NodeFS2.constants.COPYFILE_EXCL);
      return true;
    } catch (copyErr) {
      if (copyErr?.code === "EEXIST") {
        return false;
      }
      throw copyErr;
    }
  }
}
async function copyFileSafe(src, dest, overwrite, guard) {
  if (!NodeFS2.existsSync(src)) return { copied: false, bytes: 0 };
  if (guard) {
    assertSafeTargetWritePath(dest, guard);
  }
  if (NodeFS2.existsSync(dest) && !overwrite) {
    return { copied: false, bytes: 0 };
  }
  const tmpDest = `${dest}.cobyte-import-tmp`;
  const bakDest = `${dest}.pre-import.bak`;
  if (guard) {
    assertSafeTargetWritePath(tmpDest, guard);
    if (overwrite) {
      assertSafeTargetWritePath(bakDest, guard);
    }
  }
  await NodeFS2.promises.mkdir(NodePath2.dirname(dest), { recursive: true });
  if (NodeFS2.existsSync(dest) && overwrite) {
    await NodeFS2.promises.copyFile(dest, bakDest);
  }
  await NodeFS2.promises.copyFile(src, tmpDest);
  try {
    if (!overwrite) {
      const published = await publishStagedFileNonOverwriting(tmpDest, dest);
      if (!published) {
        return { copied: false, bytes: 0 };
      }
      fsyncParentDirPosix(dest);
    } else {
      await NodeFS2.promises.rename(tmpDest, dest);
      fsyncParentDirPosix(dest);
    }
  } finally {
    await NodeFS2.promises.rm(tmpDest, { force: true }).catch(() => {
    });
  }
  return { copied: true, bytes: NodeFS2.statSync(dest).size };
}
async function copyDirectorySafe(srcDir, destDir, overwrite, guard) {
  if (!NodeFS2.existsSync(srcDir)) return { filesCopied: 0, bytesCopied: 0 };
  if (guard) {
    assertSafeTargetWritePath(destDir, guard);
  }
  let filesCopied = 0;
  let bytesCopied = 0;
  const walk = async (currentSrc, currentDest) => {
    if (guard) {
      assertSafeTargetWritePath(currentDest, guard);
    }
    await NodeFS2.promises.mkdir(currentDest, { recursive: true });
    for (const entry of await NodeFS2.promises.readdir(currentSrc, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      if (LEGACY_IMPORT_DENYLIST.has(entry.name)) continue;
      if (entry.name.toLowerCase().includes("clerk")) continue;
      const srcPath = NodePath2.join(currentSrc, entry.name);
      const destPath = NodePath2.join(currentDest, entry.name);
      if (entry.isDirectory()) {
        await walk(srcPath, destPath);
      } else if (entry.isFile()) {
        const res = await copyFileSafe(srcPath, destPath, overwrite, guard);
        if (res.copied) {
          filesCopied += 1;
          bytesCopied += res.bytes;
        }
      }
    }
  };
  await walk(srcDir, destDir);
  return { filesCopied, bytesCopied };
}
var snapshotBatchWorkerSource = `
const { workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
for (const item of workerData.items) {
  const db = new DatabaseSync(item.sourceDbPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.prepare("VACUUM INTO ?").run(item.tmpPath);
  } finally {
    db.close();
  }
}
`;
var SQLITE_HEADER_MAGIC = Buffer.from("SQLite format 3\0", "ascii");
function isSqliteDatabaseFile(filePath) {
  let fd;
  try {
    fd = NodeFS2.openSync(filePath, "r");
    const header = Buffer.alloc(16);
    const bytesRead = NodeFS2.readSync(fd, header, 0, 16, 0);
    return bytesRead === 16 && header.equals(SQLITE_HEADER_MAGIC);
  } catch {
    return false;
  } finally {
    if (fd !== void 0) {
      try {
        NodeFS2.closeSync(fd);
      } catch {
      }
    }
  }
}
async function snapshotSqliteBatchReadOnly(pairs) {
  if (pairs.length === 0) return { filesCopied: 0, bytesCopied: 0 };
  const items = pairs.map((pair) => {
    NodeFS2.mkdirSync(NodePath2.dirname(pair.destinationPath), { recursive: true });
    const tmpPath = `${pair.destinationPath}.vacuum-tmp`;
    if (NodeFS2.existsSync(tmpPath)) {
      NodeFS2.rmSync(tmpPath, { force: true });
    }
    return { ...pair, tmpPath };
  });
  try {
    await new Promise((resolve3, reject) => {
      const worker = new NodeWorkerThreads.Worker(snapshotBatchWorkerSource, {
        eval: true,
        workerData: { items }
      });
      worker.once("error", reject);
      worker.once("exit", (code) => {
        if (code === 0) resolve3();
        else reject(new Error(`Legacy SQLite snapshot worker exited with code ${code}.`));
      });
    });
    let bytesCopied = 0;
    for (const item of items) {
      await NodeFS2.promises.rename(item.tmpPath, item.destinationPath);
      bytesCopied += NodeFS2.statSync(item.destinationPath).size;
    }
    return { filesCopied: items.length, bytesCopied };
  } finally {
    for (const item of items) {
      await NodeFS2.promises.rm(item.tmpPath, { force: true });
    }
  }
}
async function snapshotSqliteReadOnly(sourceDbPath, destinationPath) {
  const res = await snapshotSqliteBatchReadOnly([{ sourceDbPath, destinationPath }]);
  return res.bytesCopied;
}
var activeImportTargets = /* @__PURE__ */ new Set();
var DERIVED_TUNNEL_LOG_FILENAMES = [
  "cobyte-tunnel.log",
  "t3-tunnel.log",
  "hysteria.log",
  "hysteria.err.log",
  "frpc.log",
  "frpc.err.log",
  "ssh-fwd.log",
  "ssh-fwd.err.log"
];
var IMPORT_LOCK_FILENAME = ".import.lock";
var TUNNEL_IMPORT_PENDING_JOURNAL_FILENAME = ".tunnel-import-pending.json";
async function runLegacyReadOnlyImport(options) {
  const target = NodePath2.resolve(options.targetStateDir);
  if (activeImportTargets.has(target))
    throw new Error("A legacy import is already running for this CoByte profile.");
  activeImportTargets.add(target);
  try {
    return await copyLegacyCategories(options);
  } finally {
    activeImportTargets.delete(target);
  }
}
function isPathWithinDir(candidatePath, rootDir) {
  const expanded = candidatePath.trim();
  if (!expanded) return false;
  const resolvedCandidate = NodePath2.resolve(expanded).toLowerCase();
  const resolvedRoot = NodePath2.resolve(rootDir).toLowerCase();
  const sep2 = NodePath2.sep.toLowerCase();
  return resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(
    resolvedRoot.endsWith(sep2) ? resolvedRoot : `${resolvedRoot}${sep2}`
  );
}
function expandTildePath(inputPath) {
  const trimmed = inputPath.trim();
  if (!trimmed) return "";
  if (trimmed === "~") return NodeOS2.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return NodePath2.join(NodeOS2.homedir(), trimmed.slice(2));
  }
  return trimmed;
}
function sanitizeLegacySettingsForTunnelConflict(rawText, sourceRootDir) {
  try {
    const parsed = JSON.parse(rawText);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return rawText;
    }
    const obj = parsed;
    const ext = obj.externalTunnel;
    if (typeof ext === "object" && ext !== null && !Array.isArray(ext)) {
      const extObj = ext;
      const entryPath = typeof extObj.entryPath === "string" ? expandTildePath(extObj.entryPath) : "";
      const logPath = typeof extObj.logPath === "string" ? expandTildePath(extObj.logPath) : "";
      const hasLegacyPath = entryPath.length > 0 && isInsideLegacyRoot(entryPath, sourceRootDir) || logPath.length > 0 && isInsideLegacyRoot(logPath, sourceRootDir);
      if (hasLegacyPath) {
        delete obj.externalTunnel;
        return JSON.stringify(obj, null, 2);
      }
    }
    return rawText;
  } catch {
    return rawText;
  }
}
function hasNonEmptyTunnelTarget(targetTunnelDir) {
  try {
    const st = NodeFS2.lstatSync(targetTunnelDir);
    if (st.isSymbolicLink()) return true;
    if (!st.isDirectory()) return true;
    return NodeFS2.readdirSync(targetTunnelDir).length > 0;
  } catch {
    return false;
  }
}
function preflightValidateCopyDestinations(srcDir, destDir, guard) {
  assertSafeTargetWritePath(destDir, guard);
  if (!readSafeDirExists(srcDir)) return;
  for (const entry of NodeFS2.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    if (LEGACY_IMPORT_DENYLIST.has(entry.name)) continue;
    if (entry.name.toLowerCase().includes("clerk")) continue;
    const srcPath = NodePath2.join(srcDir, entry.name);
    const destPath = NodePath2.join(destDir, entry.name);
    assertSafeTargetWritePath(destPath, guard);
    if (entry.isDirectory()) {
      preflightValidateCopyDestinations(srcPath, destPath, guard);
    }
  }
}
function preflightValidateSettingsAndTunnelTargets(input) {
  const targetTunnelDir = NodePath2.join(input.targetBaseDir, "tunnel");
  const settingsGuard = {
    targetRootDir: isPathWithinDir(input.targetStateDir, input.targetBaseDir) ? input.targetBaseDir : input.targetStateDir,
    sourceRootDir: input.sourceRootDir
  };
  const tunnelGuard = {
    targetRootDir: input.targetBaseDir,
    sourceRootDir: input.sourceRootDir
  };
  assertSafeTargetWritePath(input.targetBaseDir, tunnelGuard);
  assertSafeTargetWritePath(input.targetStateDir, settingsGuard);
  for (const filename of SETTINGS_FILES) {
    const dest = NodePath2.join(input.targetStateDir, filename);
    assertSafeTargetWritePath(dest, settingsGuard);
    assertSafeTargetWritePath(`${dest}.cobyte-import-tmp`, settingsGuard);
  }
  assertSafeTargetWritePath(
    NodePath2.join(input.targetStateDir, "settings.json.pre-import.bak"),
    settingsGuard
  );
  assertSafeTargetWritePath(
    NodePath2.join(input.targetStateDir, IMPORT_LOCK_FILENAME),
    settingsGuard
  );
  assertSafeTargetWritePath(
    NodePath2.join(input.targetStateDir, TUNNEL_IMPORT_PENDING_JOURNAL_FILENAME),
    settingsGuard
  );
  assertSafeTargetWritePath(
    NodePath2.join(input.targetStateDir, `${TUNNEL_IMPORT_PENDING_JOURNAL_FILENAME}.tmp`),
    settingsGuard
  );
  assertSafeTargetWritePath(targetTunnelDir, tunnelGuard);
  assertSafeTargetWritePath(NodePath2.join(targetTunnelDir, "bin"), tunnelGuard);
  assertSafeTargetWritePath(NodePath2.join(targetTunnelDir, "config"), tunnelGuard);
  assertSafeTargetWritePath(NodePath2.join(targetTunnelDir, "logs"), tunnelGuard);
  for (const logFile of DERIVED_TUNNEL_LOG_FILENAMES) {
    assertSafeTargetWritePath(NodePath2.join(targetTunnelDir, "logs", logFile), tunnelGuard);
  }
  assertSafeTargetWritePath(NodePath2.join(targetTunnelDir, "cobyte-tunnel.ps1"), tunnelGuard);
  assertSafeTargetWritePath(NodePath2.join(targetTunnelDir, "cobyte-tunnel.cmd"), tunnelGuard);
  assertSafeTargetWritePath(NodePath2.join(targetTunnelDir, "cobyte-tunnel.sh"), tunnelGuard);
  assertSafeTargetWritePath(NodePath2.join(targetTunnelDir, TUNNEL_META_FILENAME), tunnelGuard);
  assertSafeTargetWritePath(
    NodePath2.join(targetTunnelDir, `${TUNNEL_META_FILENAME}.cobyte-import-tmp`),
    tunnelGuard
  );
  const sourceTunnelDir = NodePath2.join(input.sourceRootDir, "tunnel");
  if (!isSymbolicLinkSafe(sourceTunnelDir)) {
    const sourceLogsDir = NodePath2.join(sourceTunnelDir, "logs");
    if (isSymbolicLinkSafe(sourceLogsDir)) {
      throw new Error(
        `Refusing legacy tunnel import: source logs directory is a symlink/reparse point (${sourceLogsDir}).`
      );
    }
    for (const logFile of DERIVED_TUNNEL_LOG_FILENAMES) {
      const srcLogPath = NodePath2.join(sourceLogsDir, logFile);
      if (isSymbolicLinkSafe(srcLogPath)) {
        throw new Error(
          `Refusing legacy tunnel import: source log file is a symlink/reparse point (${srcLogPath}).`
        );
      }
    }
    if (readSafeDirExists(sourceLogsDir)) {
      for (const entry of NodeFS2.readdirSync(sourceLogsDir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) {
          throw new Error(
            `Refusing legacy tunnel import: source log entry is a symlink/reparse point (${NodePath2.join(sourceLogsDir, entry.name)}).`
          );
        }
      }
    }
    preflightValidateCopyDestinations(
      NodePath2.join(sourceTunnelDir, "bin"),
      NodePath2.join(targetTunnelDir, "bin"),
      tunnelGuard
    );
    preflightValidateCopyDestinations(
      NodePath2.join(sourceTunnelDir, "config"),
      NodePath2.join(targetTunnelDir, "config"),
      tunnelGuard
    );
  }
  return { settingsGuard, tunnelGuard };
}
function writeExclusiveFileFsync(targetPath, data, mode) {
  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  const fd = NodeFS2.openSync(
    targetPath,
    NodeFS2.constants.O_CREAT | NodeFS2.constants.O_EXCL | NodeFS2.constants.O_WRONLY,
    mode ?? 384
  );
  try {
    NodeFS2.writeSync(fd, bytes, 0, bytes.length);
    NodeFS2.fsyncSync(fd);
  } finally {
    NodeFS2.closeSync(fd);
  }
  if (mode !== void 0 && NodeOS2.platform() !== "win32") {
    NodeFS2.chmodSync(targetPath, mode);
  }
  return bytes.length;
}
function writeAtomicJsonFsync(targetPath, payload) {
  const tmpPath = `${targetPath}.tmp.${process.pid}.${NodeCrypto.randomBytes(6).toString("hex")}`;
  try {
    writeExclusiveFileFsync(tmpPath, JSON.stringify(payload, null, 2));
    NodeFS2.renameSync(tmpPath, targetPath);
    fsyncParentDirPosix(targetPath);
  } catch (error) {
    try {
      NodeFS2.unlinkSync(tmpPath);
    } catch {
    }
    throw error;
  }
}
var SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/u;
function sha256Bytes(data) {
  return NodeCrypto.createHash("sha256").update(data).digest("hex");
}
function readRegularFileSha256(filePath) {
  try {
    const st = NodeFS2.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return sha256Bytes(NodeFS2.readFileSync(filePath));
  } catch {
    return null;
  }
}
function normalizeCanonicalSourceRoot(sourceRootDir) {
  const resolved = NodePath2.resolve(sourceRootDir);
  let real = resolved;
  try {
    real = NodeFS2.realpathSync(resolved);
  } catch {
    real = resolved;
  }
  if (NodeOS2.platform() === "win32") {
    const stripped = real.startsWith("\\\\?\\") ? real.slice(4) : real;
    return NodePath2.win32.normalize(stripped).replace(/[\\/]+$/, "").toLowerCase();
  }
  const normalized = NodePath2.posix.normalize(real);
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
}
function isValidRelativeAssetPath(relPath) {
  if (typeof relPath !== "string" || relPath.length === 0 || relPath.startsWith("/") || relPath.startsWith("\\") || relPath.includes("\0") || relPath.includes("\\")) {
    return false;
  }
  const parts = relPath.split("/");
  return parts.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}
function parseTunnelImportPendingJournal(raw) {
  if (!raw.trim()) {
    throw new Error("Corrupted tunnel import pending journal: file is empty.");
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Corrupted tunnel import pending journal: invalid JSON (${error instanceof Error ? error.message : String(error)}).`
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Corrupted tunnel import pending journal: root must be a JSON object.");
  }
  const obj = parsed;
  if (obj.version !== 1) {
    throw new Error("Corrupted tunnel import pending journal: unsupported version.");
  }
  if (typeof obj.transactionId !== "string" || obj.transactionId.trim().length === 0) {
    throw new Error("Corrupted tunnel import pending journal: missing transactionId.");
  }
  if (typeof obj.canonicalSourceRoot !== "string" || obj.canonicalSourceRoot.trim().length === 0) {
    throw new Error("Corrupted tunnel import pending journal: missing canonicalSourceRoot.");
  }
  if (typeof obj.expectedAssets !== "object" || obj.expectedAssets === null || Array.isArray(obj.expectedAssets)) {
    throw new Error("Corrupted tunnel import pending journal: expectedAssets must be an object.");
  }
  const expectedAssets = {};
  for (const [relPath, meta] of Object.entries(obj.expectedAssets)) {
    if (!isValidRelativeAssetPath(relPath)) {
      throw new Error(`Corrupted tunnel import pending journal: invalid asset key (${relPath}).`);
    }
    if (typeof meta !== "object" || meta === null || Array.isArray(meta)) {
      throw new Error(`Corrupted tunnel import pending journal: invalid asset entry (${relPath}).`);
    }
    const sha = meta.sha256;
    if (typeof sha !== "string" || !SHA256_HEX_PATTERN.test(sha)) {
      throw new Error(`Corrupted tunnel import pending journal: invalid sha256 (${relPath}).`);
    }
    expectedAssets[relPath] = { sha256: sha };
  }
  if (!Array.isArray(obj.createdAssets)) {
    throw new Error("Corrupted tunnel import pending journal: createdAssets must be an array.");
  }
  const seenCreated = /* @__PURE__ */ new Set();
  const createdAssets = [];
  for (const item of obj.createdAssets) {
    if (typeof item !== "string" || !(item in expectedAssets) || seenCreated.has(item)) {
      throw new Error(
        `Corrupted tunnel import pending journal: invalid createdAssets entry (${String(item)}).`
      );
    }
    seenCreated.add(item);
    createdAssets.push(item);
  }
  return {
    version: 1,
    transactionId: obj.transactionId.trim(),
    canonicalSourceRoot: obj.canonicalSourceRoot.trim(),
    expectedAssets,
    createdAssets
  };
}
function stageSourceDirectoryFiles(srcDir, stagedSubDir, destSubDir, relPrefix, entriesOut) {
  if (!readSafeDirExists(srcDir)) return;
  NodeFS2.mkdirSync(stagedSubDir, { recursive: true });
  for (const entry of NodeFS2.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    if (LEGACY_IMPORT_DENYLIST.has(entry.name)) continue;
    if (entry.name.toLowerCase().includes("clerk")) continue;
    const srcPath = NodePath2.join(srcDir, entry.name);
    const stagedPath = NodePath2.join(stagedSubDir, entry.name);
    const destPath = NodePath2.join(destSubDir, entry.name);
    const relPath = `${relPrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      stageSourceDirectoryFiles(srcPath, stagedPath, destPath, relPath, entriesOut);
    } else if (entry.isFile()) {
      const srcStat = readSafeFileStat(srcPath);
      if (srcStat === null) continue;
      const buf = NodeFS2.readFileSync(srcPath);
      const bytes = writeExclusiveFileFsync(stagedPath, buf, srcStat.mode & 511);
      entriesOut.push({
        relPath,
        stagedPath,
        destPath,
        bytes,
        sha256: sha256Bytes(buf),
        mode: srcStat.mode & 511
      });
    }
  }
}
function ensureDirTrackingCreated(dirPath, guard, createdDirs) {
  assertSafeTargetWritePath(dirPath, guard);
  if (NodeFS2.existsSync(dirPath)) return;
  const toCreate = [];
  let cur = NodePath2.resolve(dirPath);
  while (!NodeFS2.existsSync(cur)) {
    toCreate.push(cur);
    const parent = NodePath2.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  toCreate.reverse();
  for (const d of toCreate) {
    assertSafeTargetWritePath(d, guard);
    NodeFS2.mkdirSync(d);
    createdDirs.push(d);
  }
}
async function importSettingsAndTunnelAtomically(input) {
  const targetSettingsPath = NodePath2.join(input.targetStateDir, "settings.json");
  const sourceSettingsPath = NodePath2.join(input.sourceUserdataDir, "settings.json");
  const targetTunnelDir = NodePath2.join(input.targetBaseDir, "tunnel");
  const sourceTunnelDir = NodePath2.join(input.sourceRootDir, "tunnel");
  const sourceBinDir = NodePath2.join(sourceTunnelDir, "bin");
  const sourceConfigDir = NodePath2.join(sourceTunnelDir, "config");
  const importLockPath = NodePath2.join(input.targetStateDir, IMPORT_LOCK_FILENAME);
  const pendingJournalPath = NodePath2.join(
    input.targetStateDir,
    TUNNEL_IMPORT_PENDING_JOURNAL_FILENAME
  );
  assertSafeTargetWritePath(importLockPath, input.settingsGuard);
  assertSafeTargetWritePath(pendingJournalPath, input.settingsGuard);
  await NodeFS2.promises.mkdir(input.targetStateDir, { recursive: true });
  const importLock = await acquireKernelExclusiveFileLock(importLockPath, {
    timeoutMs: 15e3,
    createDirIfMissing: false
  });
  let stagingDir = null;
  try {
    const currentCanonicalSourceRoot = normalizeCanonicalSourceRoot(input.sourceRootDir);
    const pendingJournalExists = NodeFS2.existsSync(pendingJournalPath);
    const settingsPreExisted = NodeFS2.existsSync(targetSettingsPath);
    let priorJournal = null;
    if (pendingJournalExists) {
      assertSafeTargetWritePath(pendingJournalPath, input.settingsGuard);
      const journalRaw = NodeFS2.readFileSync(pendingJournalPath, "utf8");
      priorJournal = parseTunnelImportPendingJournal(journalRaw);
      if (priorJournal.canonicalSourceRoot !== currentCanonicalSourceRoot) {
        throw new Error(
          `Pending tunnel import journal conflict: journal belongs to source root "${priorJournal.canonicalSourceRoot}", not "${currentCanonicalSourceRoot}".`
        );
      }
      if (!input.overwrite && settingsPreExisted) {
        throw new Error(
          "Pending tunnel import journal conflict: target settings.json already exists while .tunnel-import-pending.json is present."
        );
      }
    }
    const sourceSettingsExists = NodeFS2.existsSync(sourceSettingsPath);
    const rawSourceSettings = sourceSettingsExists ? NodeFS2.readFileSync(sourceSettingsPath, "utf8") : null;
    let parsedSettings = null;
    let extTunnel = null;
    if (rawSourceSettings !== null) {
      try {
        const raw = JSON.parse(rawSourceSettings);
        if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
          parsedSettings = raw;
          if (typeof parsedSettings.externalTunnel === "object" && parsedSettings.externalTunnel !== null && !Array.isArray(parsedSettings.externalTunnel)) {
            extTunnel = parsedSettings.externalTunnel;
          }
        }
      } catch {
        parsedSettings = null;
      }
    }
    const hasSourceTunnelAssets = !isSymbolicLinkSafe(sourceTunnelDir) && (readSafeDirExists(sourceBinDir) || readSafeDirExists(sourceConfigDir));
    const existingEntryPath = typeof extTunnel?.entryPath === "string" ? extTunnel.entryPath : "";
    const existingLogPath = typeof extTunnel?.logPath === "string" ? extTunnel.logPath : "";
    const existingHealthUrl = typeof extTunnel?.healthUrl === "string" ? extTunnel.healthUrl : "";
    const pointsIntoLegacySource = isPathWithinDir(expandTildePath(existingEntryPath), input.sourceRootDir) || isPathWithinDir(expandTildePath(existingLogPath), input.sourceRootDir);
    const upgradedHealthUrl = existingHealthUrl ? upgradeLegacyTunnelHealthUrl(existingHealthUrl) : "";
    const allowLegacyEnvironmentFallback = existingHealthUrl ? isLegacyT3EnvironmentHealthUrl(existingHealthUrl) : false;
    const needTunnelAssetMigration = hasSourceTunnelAssets || pointsIntoLegacySource;
    const tunnelPreExisted = hasNonEmptyTunnelTarget(targetTunnelDir);
    const isRetryRecovery = !input.overwrite && priorJournal !== null && !settingsPreExisted;
    let foundAny = sourceSettingsExists || needTunnelAssetMigration || existingHealthUrl.length > 0;
    let filesCopied = 0;
    let bytesCopied = 0;
    if (!input.overwrite && settingsPreExisted && priorJournal === null) {
      for (const filename of SETTINGS_FILES) {
        if (filename === "settings.json") continue;
        const src = NodePath2.join(input.sourceUserdataDir, filename);
        if (!NodeFS2.existsSync(src)) continue;
        foundAny = true;
        const dest = NodePath2.join(input.targetStateDir, filename);
        const res = await copyFileSafe(src, dest, input.overwrite, input.settingsGuard);
        if (res.copied) {
          filesCopied += 1;
          bytesCopied += res.bytes;
        }
      }
      return { foundAny, filesCopied, bytesCopied };
    }
    const isWin = NodeOS2.platform() === "win32";
    const targetEntryPath = NodePath2.join(
      targetTunnelDir,
      isWin ? "cobyte-tunnel.ps1" : "cobyte-tunnel.sh"
    );
    const targetLogPath = NodePath2.join(targetTunnelDir, "logs", "cobyte-tunnel.log");
    const shouldCommitTunnelAssets = needTunnelAssetMigration && (input.overwrite || isRetryRecovery || !settingsPreExisted && !tunnelPreExisted);
    let finalSettingsContent = rawSourceSettings;
    if (rawSourceSettings !== null) {
      if (!input.overwrite && !isRetryRecovery && tunnelPreExisted) {
        finalSettingsContent = sanitizeLegacySettingsForTunnelConflict(
          rawSourceSettings,
          input.sourceRootDir
        );
      } else if (shouldCommitTunnelAssets && parsedSettings !== null) {
        parsedSettings.externalTunnel = {
          ...extTunnel,
          entryPath: targetEntryPath,
          logPath: targetLogPath,
          ...upgradedHealthUrl ? { healthUrl: upgradedHealthUrl } : {},
          ...allowLegacyEnvironmentFallback ? { allowLegacyHealthFallback: true } : {}
        };
        finalSettingsContent = JSON.stringify(parsedSettings, null, 2);
      } else if (parsedSettings !== null && extTunnel !== null && upgradedHealthUrl && (upgradedHealthUrl !== existingHealthUrl || allowLegacyEnvironmentFallback)) {
        parsedSettings.externalTunnel = {
          ...extTunnel,
          healthUrl: upgradedHealthUrl,
          ...allowLegacyEnvironmentFallback ? { allowLegacyHealthFallback: true } : {}
        };
        finalSettingsContent = JSON.stringify(parsedSettings, null, 2);
      }
    }
    const nonce = NodeCrypto.randomBytes(6).toString("hex");
    stagingDir = NodePath2.join(input.targetStateDir, `.import-staging-${process.pid}-${nonce}`);
    assertSafeTargetWritePath(stagingDir, input.settingsGuard);
    NodeFS2.mkdirSync(stagingDir, { mode: 448 });
    const stagedSettingsPath = NodePath2.join(stagingDir, "settings.json");
    let stagedSettingsBytes = 0;
    if (finalSettingsContent !== null) {
      input.failureInjection?.("before_settings_stage", stagedSettingsPath);
      stagedSettingsBytes = writeExclusiveFileFsync(stagedSettingsPath, finalSettingsContent);
    }
    const stagedTunnelAssets = [];
    if (shouldCommitTunnelAssets) {
      if (NodePath2.resolve(sourceTunnelDir) === NodePath2.resolve(targetTunnelDir) || isSymbolicLinkSafe(targetTunnelDir)) {
        throw new Error(
          "Source and target external tunnel directories must be distinct non-symlinks."
        );
      }
      const stagingTunnelDir = NodePath2.join(stagingDir, "tunnel");
      input.failureInjection?.("before_asset_stage", stagingTunnelDir);
      NodeFS2.mkdirSync(stagingTunnelDir, { recursive: true });
      stageSourceDirectoryFiles(
        sourceBinDir,
        NodePath2.join(stagingTunnelDir, "bin"),
        NodePath2.join(targetTunnelDir, "bin"),
        "bin",
        stagedTunnelAssets
      );
      stageSourceDirectoryFiles(
        sourceConfigDir,
        NodePath2.join(stagingTunnelDir, "config"),
        NodePath2.join(targetTunnelDir, "config"),
        "config",
        stagedTunnelAssets
      );
      let legacyScriptText = "";
      for (const candidateName of [
        "t3-tunnel.ps1",
        "t3-tunnel.sh",
        "cobyte-tunnel.ps1",
        "cobyte-tunnel.sh"
      ]) {
        const candidatePath = NodePath2.join(sourceTunnelDir, candidateName);
        if (readSafeFileStat(candidatePath) !== null) {
          try {
            legacyScriptText = NodeFS2.readFileSync(candidatePath, "utf8");
            break;
          } catch {
          }
        }
      }
      const defaults = parseLegacyTunnelLauncherDefaults(legacyScriptText);
      const validatedSshTarget = validateTunnelSshTarget(defaults.sshTarget);
      if (isWin) {
        const psScript = generateWindowsLauncherScript({
          installDir: targetTunnelDir,
          mode: defaults.mode,
          sshTarget: validatedSshTarget,
          remotePort: defaults.remotePort,
          localPort: defaults.localPort
        });
        const stagedPs = NodePath2.join(stagingTunnelDir, "cobyte-tunnel.ps1");
        stagedTunnelAssets.push({
          relPath: "cobyte-tunnel.ps1",
          stagedPath: stagedPs,
          destPath: targetEntryPath,
          bytes: writeExclusiveFileFsync(stagedPs, psScript),
          sha256: sha256Bytes(psScript)
        });
        const cmdContent = `@echo off\r
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0cobyte-tunnel.ps1" %*\r
`;
        const stagedCmd = NodePath2.join(stagingTunnelDir, "cobyte-tunnel.cmd");
        stagedTunnelAssets.push({
          relPath: "cobyte-tunnel.cmd",
          stagedPath: stagedCmd,
          destPath: NodePath2.join(targetTunnelDir, "cobyte-tunnel.cmd"),
          bytes: writeExclusiveFileFsync(stagedCmd, cmdContent),
          sha256: sha256Bytes(cmdContent)
        });
      } else {
        const shScript = generatePosixLauncherScript({
          installDir: targetTunnelDir,
          mode: defaults.mode,
          sshTarget: validatedSshTarget,
          remotePort: defaults.remotePort,
          localPort: defaults.localPort
        });
        const stagedSh = NodePath2.join(stagingTunnelDir, "cobyte-tunnel.sh");
        stagedTunnelAssets.push({
          relPath: "cobyte-tunnel.sh",
          stagedPath: stagedSh,
          destPath: targetEntryPath,
          bytes: writeExclusiveFileFsync(stagedSh, shScript, 493),
          sha256: sha256Bytes(shScript),
          mode: 493
        });
      }
      const metaBody = JSON.stringify(
        {
          healthUrl: upgradedHealthUrl,
          allowLegacyEnvironmentFallback,
          mode: defaults.mode,
          remotePort: defaults.remotePort,
          localPort: defaults.localPort,
          sshTarget: validatedSshTarget
        },
        null,
        2
      );
      const stagedMeta = NodePath2.join(stagingTunnelDir, TUNNEL_META_FILENAME);
      stagedTunnelAssets.push({
        relPath: TUNNEL_META_FILENAME,
        stagedPath: stagedMeta,
        destPath: NodePath2.join(targetTunnelDir, TUNNEL_META_FILENAME),
        bytes: writeExclusiveFileFsync(stagedMeta, metaBody),
        sha256: sha256Bytes(metaBody)
      });
      for (const entry of stagedTunnelAssets) {
        const st = readSafeFileStat(entry.stagedPath);
        if (st === null) {
          throw new Error(`Staged tunnel asset validation failed: ${entry.relPath}`);
        }
        assertSafeTargetWritePath(entry.destPath, input.tunnelGuard);
      }
    }
    const newlyCreatedTunnelDirs = [];
    const expectedAssetsMap = {};
    for (const entry of stagedTunnelAssets) {
      expectedAssetsMap[entry.relPath] = { sha256: entry.sha256 };
    }
    const transactionId = priorJournal?.transactionId ?? NodeCrypto.randomUUID();
    const journalExpectedAssets = priorJournal ? { ...priorJournal.expectedAssets, ...expectedAssetsMap } : expectedAssetsMap;
    const journalCreatedAssets = priorJournal ? [...priorJournal.createdAssets] : [];
    const journalCreatedSet = new Set(journalCreatedAssets);
    const persistPendingJournal = () => {
      writeAtomicJsonFsync(pendingJournalPath, {
        version: 1,
        transactionId,
        canonicalSourceRoot: currentCanonicalSourceRoot,
        expectedAssets: journalExpectedAssets,
        createdAssets: journalCreatedAssets
      });
    };
    const removePendingJournalBestEffort = () => {
      try {
        if (NodeFS2.existsSync(pendingJournalPath)) {
          NodeFS2.unlinkSync(pendingJournalPath);
          fsyncParentDirPosix(pendingJournalPath);
        }
      } catch {
      }
    };
    const rollbackDigestVerifiedCreatedAssets = () => {
      for (const relPath of [...journalCreatedAssets].reverse()) {
        const expectedSha = journalExpectedAssets[relPath]?.sha256;
        if (!expectedSha) continue;
        const targetPath = NodePath2.join(targetTunnelDir, ...relPath.split("/"));
        const actualSha = readRegularFileSha256(targetPath);
        if (actualSha !== expectedSha) continue;
        try {
          NodeFS2.unlinkSync(targetPath);
          fsyncParentDirPosix(targetPath);
        } catch {
        }
      }
      for (const createdDir of [...newlyCreatedTunnelDirs].reverse()) {
        try {
          NodeFS2.rmdirSync(createdDir);
        } catch {
        }
      }
      for (const relDir of ["bin", "config", "logs", ""]) {
        const dirPath = relDir ? NodePath2.join(targetTunnelDir, relDir) : targetTunnelDir;
        try {
          NodeFS2.rmdirSync(dirPath);
        } catch {
        }
      }
    };
    const verifyExistingAssetOwnedByJournal = (entry) => {
      if (!isRetryRecovery || priorJournal === null) return false;
      if (!journalCreatedSet.has(entry.relPath)) return false;
      const recordedSha = priorJournal.expectedAssets[entry.relPath]?.sha256;
      if (!recordedSha || recordedSha !== entry.sha256) return false;
      const onDiskSha = readRegularFileSha256(entry.destPath);
      return onDiskSha !== null && onDiskSha === recordedSha;
    };
    let tunnelFilesCommitted = 0;
    let tunnelBytesCommitted = 0;
    if (shouldCommitTunnelAssets) {
      if (!input.overwrite && !isRetryRecovery) {
        if (NodeFS2.existsSync(targetSettingsPath)) {
          throw new Error(
            "Tunnel import conflict: target settings.json already exists before commit."
          );
        }
        for (const entry of stagedTunnelAssets) {
          if (NodeFS2.existsSync(entry.destPath)) {
            throw new Error(
              `Tunnel import conflict: target tunnel file already exists (${entry.relPath}).`
            );
          }
        }
      }
      if (!input.overwrite && isRetryRecovery) {
        for (const entry of stagedTunnelAssets) {
          if (NodeFS2.existsSync(entry.destPath) && !verifyExistingAssetOwnedByJournal(entry)) {
            rollbackDigestVerifiedCreatedAssets();
            removePendingJournalBestEffort();
            throw new Error(
              `Tunnel import recovery conflict: existing target file "${entry.relPath}" does not match transaction journal digest.`
            );
          }
        }
      }
      persistPendingJournal();
      input.failureInjection?.("before_asset_commit", pendingJournalPath);
      ensureDirTrackingCreated(targetTunnelDir, input.tunnelGuard, newlyCreatedTunnelDirs);
      ensureDirTrackingCreated(
        NodePath2.join(targetTunnelDir, "logs"),
        input.tunnelGuard,
        newlyCreatedTunnelDirs
      );
      for (let i = 0; i < stagedTunnelAssets.length; i += 1) {
        const entry = stagedTunnelAssets[i];
        if (i > 0) {
          input.failureInjection?.("mid_asset_commit", entry.relPath);
        }
        assertSafeTargetWritePath(entry.destPath, input.tunnelGuard);
        ensureDirTrackingCreated(
          NodePath2.dirname(entry.destPath),
          input.tunnelGuard,
          newlyCreatedTunnelDirs
        );
        if (!input.overwrite && isRetryRecovery && NodeFS2.existsSync(entry.destPath)) {
          if (verifyExistingAssetOwnedByJournal(entry)) {
            continue;
          }
          rollbackDigestVerifiedCreatedAssets();
          removePendingJournalBestEffort();
          throw new Error(
            `Tunnel import recovery conflict: target file "${entry.relPath}" was modified or unrelated.`
          );
        }
        const tmpDest = `${entry.destPath}.cobyte-import-tmp.${process.pid}.${NodeCrypto.randomBytes(4).toString("hex")}`;
        assertSafeTargetWritePath(tmpDest, input.tunnelGuard);
        const bytes = NodeFS2.readFileSync(entry.stagedPath);
        writeExclusiveFileFsync(tmpDest, bytes, entry.mode);
        try {
          if (!input.overwrite) {
            try {
              NodeFS2.linkSync(tmpDest, entry.destPath);
              NodeFS2.unlinkSync(tmpDest);
              fsyncParentDirPosix(entry.destPath);
              if (!journalCreatedSet.has(entry.relPath)) {
                journalCreatedSet.add(entry.relPath);
                journalCreatedAssets.push(entry.relPath);
                persistPendingJournal();
              }
              tunnelFilesCommitted += 1;
              tunnelBytesCommitted += entry.bytes;
            } catch (err) {
              try {
                NodeFS2.unlinkSync(tmpDest);
              } catch {
              }
              if (err?.code === "EEXIST") {
                if (isRetryRecovery && verifyExistingAssetOwnedByJournal(entry)) {
                  continue;
                }
                rollbackDigestVerifiedCreatedAssets();
                removePendingJournalBestEffort();
                throw new Error(
                  `Tunnel import conflict: target tunnel file already exists (${entry.relPath}).`
                );
              }
              throw err;
            }
          } else {
            const existedBefore = NodeFS2.existsSync(entry.destPath);
            NodeFS2.renameSync(tmpDest, entry.destPath);
            fsyncParentDirPosix(entry.destPath);
            if (!existedBefore && !journalCreatedSet.has(entry.relPath)) {
              journalCreatedSet.add(entry.relPath);
              journalCreatedAssets.push(entry.relPath);
              persistPendingJournal();
            }
            tunnelFilesCommitted += 1;
            tunnelBytesCommitted += entry.bytes;
          }
        } catch (error) {
          try {
            if (NodeFS2.existsSync(tmpDest)) NodeFS2.unlinkSync(tmpDest);
          } catch {
          }
          throw error;
        }
      }
    }
    let settingsConflictAborted = false;
    if (finalSettingsContent !== null) {
      assertSafeTargetWritePath(targetSettingsPath, input.settingsGuard);
      input.beforeSettingsPublish?.(targetSettingsPath);
      input.failureInjection?.("before_settings_publish", targetSettingsPath);
      if (!input.overwrite) {
        try {
          NodeFS2.linkSync(stagedSettingsPath, targetSettingsPath);
          NodeFS2.unlinkSync(stagedSettingsPath);
          fsyncParentDirPosix(targetSettingsPath);
          filesCopied += 1;
          bytesCopied += stagedSettingsBytes;
        } catch (err) {
          if (err?.code === "EEXIST") {
            settingsConflictAborted = true;
            rollbackDigestVerifiedCreatedAssets();
            tunnelFilesCommitted = 0;
            tunnelBytesCommitted = 0;
          } else {
            throw err;
          }
        }
      } else {
        NodeFS2.renameSync(stagedSettingsPath, targetSettingsPath);
        fsyncParentDirPosix(targetSettingsPath);
        filesCopied += 1;
        bytesCopied += stagedSettingsBytes;
      }
    }
    if (!settingsConflictAborted) {
      filesCopied += tunnelFilesCommitted;
      bytesCopied += tunnelBytesCommitted;
    }
    removePendingJournalBestEffort();
    for (const filename of SETTINGS_FILES) {
      if (filename === "settings.json") continue;
      const src = NodePath2.join(input.sourceUserdataDir, filename);
      if (!NodeFS2.existsSync(src)) continue;
      foundAny = true;
      const dest = NodePath2.join(input.targetStateDir, filename);
      const res = await copyFileSafe(src, dest, input.overwrite, input.settingsGuard);
      if (res.copied) {
        filesCopied += 1;
        bytesCopied += res.bytes;
      }
    }
    return { foundAny, filesCopied, bytesCopied };
  } finally {
    if (stagingDir !== null) {
      try {
        NodeFS2.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
      }
    }
    try {
      await importLock.release();
    } catch {
    }
  }
}
async function copyLegacyCategories(options) {
  const sourceUserdataDir = resolveUserdataDir(options.sourceBaseDir);
  const sourceBrand = options.sourceBrand ?? inferLegacySourceBrand(options.sourceBaseDir);
  if (NodePath2.resolve(sourceUserdataDir) === NodePath2.resolve(options.targetStateDir)) {
    throw new Error("Source and target CoByte userdata directories must be distinct.");
  }
  const sourceRootDirEarly = resolveLegacyRootDir(options.sourceBaseDir);
  const targetBaseDirEarly = resolveTargetBaseDir(options.targetStateDir, options.targetBaseDir);
  const targetTunnelDirEarly = NodePath2.join(targetBaseDirEarly, "tunnel");
  assertNoReparsePointAncestors(targetBaseDirEarly, sourceRootDirEarly);
  assertNoReparsePointAncestors(options.targetStateDir, sourceRootDirEarly);
  assertNoReparsePointAncestors(targetTunnelDirEarly, sourceRootDirEarly);
  const preflightGuards = options.categories.includes("settings") ? preflightValidateSettingsAndTunnelTargets({
    sourceRootDir: sourceRootDirEarly,
    targetBaseDir: targetBaseDirEarly,
    targetStateDir: options.targetStateDir
  }) : null;
  NodeFS2.mkdirSync(options.targetStateDir, { recursive: true });
  const overwrite = options.overwrite ?? false;
  const deferLockedStateDb = options.deferLockedStateDb ?? false;
  const outcomes = [];
  let restartRequired = false;
  for (const category of options.categories) {
    switch (category) {
      case "settings": {
        const guards = preflightGuards ?? preflightValidateSettingsAndTunnelTargets({
          sourceRootDir: sourceRootDirEarly,
          targetBaseDir: targetBaseDirEarly,
          targetStateDir: options.targetStateDir
        });
        const settingsOutcome = await importSettingsAndTunnelAtomically({
          sourceRootDir: sourceRootDirEarly,
          sourceUserdataDir,
          targetBaseDir: targetBaseDirEarly,
          targetStateDir: options.targetStateDir,
          overwrite,
          settingsGuard: guards.settingsGuard,
          tunnelGuard: guards.tunnelGuard,
          ...options.beforeSettingsPublish !== void 0 ? { beforeSettingsPublish: options.beforeSettingsPublish } : {},
          ...options.failureInjection !== void 0 ? { failureInjection: options.failureInjection } : {}
        });
        outcomes.push({
          category,
          status: !settingsOutcome.foundAny ? "skipped-missing" : settingsOutcome.filesCopied > 0 ? "imported" : "skipped-exists",
          filesCopied: settingsOutcome.filesCopied,
          bytesCopied: settingsOutcome.bytesCopied,
          targetPath: options.targetStateDir
        });
        break;
      }
      case "keybindings": {
        const src = NodePath2.join(sourceUserdataDir, "keybindings.json");
        const dest = NodePath2.join(options.targetStateDir, "keybindings.json");
        if (!NodeFS2.existsSync(src)) {
          outcomes.push({ category, status: "skipped-missing", filesCopied: 0, bytesCopied: 0 });
        } else {
          const res = await copyFileSafe(src, dest, overwrite);
          outcomes.push({
            category,
            status: res.copied ? "imported" : "skipped-exists",
            filesCopied: res.copied ? 1 : 0,
            bytesCopied: res.bytes,
            targetPath: dest
          });
        }
        break;
      }
      case "themes":
      case "attachments":
      case "secrets": {
        const srcDir = NodePath2.join(sourceUserdataDir, category);
        const destDir = NodePath2.join(options.targetStateDir, category);
        if (!NodeFS2.existsSync(srcDir)) {
          outcomes.push({ category, status: "skipped-missing", filesCopied: 0, bytesCopied: 0 });
        } else {
          const res = await copyDirectorySafe(srcDir, destDir, overwrite);
          outcomes.push({
            category,
            status: res.filesCopied > 0 ? "imported" : "skipped-exists",
            filesCopied: res.filesCopied,
            bytesCopied: res.bytesCopied,
            targetPath: destDir
          });
        }
        break;
      }
      case "stateDb": {
        const srcDb = NodePath2.join(sourceUserdataDir, "statev2.sqlite");
        const targetDb = NodePath2.join(options.targetStateDir, "statev2.sqlite");
        if (!NodeFS2.existsSync(srcDb)) {
          outcomes.push({ category, status: "skipped-missing", filesCopied: 0, bytesCopied: 0 });
          break;
        }
        if (NodeFS2.existsSync(targetDb) && !overwrite && !deferLockedStateDb) {
          outcomes.push({
            category,
            status: "skipped-exists",
            filesCopied: 0,
            bytesCopied: 0,
            targetPath: targetDb
          });
          break;
        }
        if (deferLockedStateDb) {
          const stagedPath = NodePath2.join(options.targetStateDir, PENDING_STATE_DB_FILENAME);
          const bytes = await snapshotSqliteReadOnly(srcDb, stagedPath);
          restartRequired = true;
          outcomes.push({
            category,
            status: "staged-for-restart",
            filesCopied: 1,
            bytesCopied: bytes,
            targetPath: stagedPath
          });
        } else {
          if (NodeFS2.existsSync(targetDb)) {
            await NodeFS2.promises.copyFile(targetDb, `${targetDb}.pre-import.bak`);
          }
          const bytes = await snapshotSqliteReadOnly(srcDb, targetDb);
          outcomes.push({
            category,
            status: "imported",
            filesCopied: 1,
            bytesCopied: bytes,
            targetPath: targetDb
          });
        }
        break;
      }
      case "usageDb": {
        const srcDb = NodePath2.join(sourceUserdataDir, "usage-estimates.sqlite");
        const targetDb = NodePath2.join(options.targetStateDir, "usage-estimates.sqlite");
        if (!NodeFS2.existsSync(srcDb)) {
          outcomes.push({ category, status: "skipped-missing", filesCopied: 0, bytesCopied: 0 });
          break;
        }
        if (NodeFS2.existsSync(targetDb) && !overwrite && !deferLockedStateDb) {
          outcomes.push({
            category,
            status: "skipped-exists",
            filesCopied: 0,
            bytesCopied: 0,
            targetPath: targetDb
          });
          break;
        }
        if (deferLockedStateDb) {
          const stagedPath = NodePath2.join(options.targetStateDir, PENDING_USAGE_DB_FILENAME);
          const bytes = await snapshotSqliteReadOnly(srcDb, stagedPath);
          restartRequired = true;
          outcomes.push({
            category,
            status: "staged-for-restart",
            filesCopied: 1,
            bytesCopied: bytes,
            targetPath: stagedPath
          });
        } else {
          if (NodeFS2.existsSync(targetDb)) {
            await NodeFS2.promises.copyFile(targetDb, `${targetDb}.pre-import.bak`);
          }
          const bytes = await snapshotSqliteReadOnly(srcDb, targetDb);
          outcomes.push({
            category,
            status: "imported",
            filesCopied: 1,
            bytesCopied: bytes,
            targetPath: targetDb
          });
        }
        break;
      }
      case "providerAuth": {
        const supplementarySources = resolveSupplementarySources(
          options.sourceBaseDir,
          options.supplementarySourceDirs
        );
        const authMeta = inspectProviderAuthReadOnly(sourceUserdataDir, supplementarySources);
        if (!authMeta.available) {
          outcomes.push({ category, status: "skipped-missing", filesCopied: 0, bytesCopied: 0 });
          break;
        }
        const targetProvidersDir = NodePath2.join(options.targetStateDir, "providers");
        if (isSymbolicLinkSafe(targetProvidersDir)) {
          throw new Error("Target provider auth directory must not be a symbolic link.");
        }
        let filesCopied = 0;
        let bytesCopied = 0;
        for (const entry of authMeta.files) {
          const destPath = NodePath2.join(options.targetStateDir, ...entry.relSegments);
          if (isSymbolicLinkSafe(destPath) || isSymbolicLinkSafe(NodePath2.dirname(destPath))) {
            continue;
          }
          const res = await copyFileSafe(entry.sourcePath, destPath, overwrite);
          if (res.copied) {
            filesCopied += 1;
            bytesCopied += res.bytes;
          }
        }
        if (filesCopied > 0 && deferLockedStateDb) {
          restartRequired = true;
        }
        outcomes.push({
          category,
          status: filesCopied > 0 ? "imported" : "skipped-exists",
          filesCopied,
          bytesCopied,
          targetPath: targetProvidersDir
        });
        break;
      }
      case "antigravitySessions": {
        const sessionsMeta = inspectAntigravitySessionsReadOnly(sourceUserdataDir);
        if (!sessionsMeta.available) {
          outcomes.push({ category, status: "skipped-missing", filesCopied: 0, bytesCopied: 0 });
          break;
        }
        const targetAntigravityDir = NodePath2.join(
          options.targetStateDir,
          "providers",
          "antigravity"
        );
        if (isSymbolicLinkSafe(targetAntigravityDir)) {
          throw new Error("Target Antigravity directory must not be a symbolic link.");
        }
        let filesCopied = 0;
        let bytesCopied = 0;
        const sqlitePairs = [];
        const prepareSqliteDestination = async (destDb) => {
          if (isSymbolicLinkSafe(destDb)) return false;
          if (NodeFS2.existsSync(destDb) && !overwrite) return false;
          if (NodeFS2.existsSync(destDb)) {
            await NodeFS2.promises.copyFile(destDb, `${destDb}.pre-import.bak`);
            for (const suffix of ["-wal", "-shm"]) {
              const sidecar = `${destDb}${suffix}`;
              if (NodeFS2.existsSync(sidecar)) {
                await NodeFS2.promises.rm(sidecar, { force: true });
              }
            }
          }
          return true;
        };
        for (const profile of sessionsMeta.profiles) {
          const targetAcpDir = NodePath2.join(
            targetAntigravityDir,
            profile.profileHash,
            "antigravity-acp"
          );
          if (isSymbolicLinkSafe(targetAcpDir) || isSymbolicLinkSafe(NodePath2.dirname(targetAcpDir))) {
            continue;
          }
          if (profile.hasConversations) {
            const srcConvDir = NodePath2.join(profile.sourceAcpDir, "conversations");
            const destConvDir = NodePath2.join(targetAcpDir, "conversations");
            if (!isSymbolicLinkSafe(destConvDir)) {
              await NodeFS2.promises.mkdir(destConvDir, { recursive: true });
              for (const entry of await NodeFS2.promises.readdir(srcConvDir, {
                withFileTypes: true
              })) {
                if (entry.isSymbolicLink() || LEGACY_IMPORT_DENYLIST.has(entry.name)) continue;
                if (entry.name.endsWith("-wal") || entry.name.endsWith("-shm")) continue;
                const srcEntry = NodePath2.join(srcConvDir, entry.name);
                const destEntry = NodePath2.join(destConvDir, entry.name);
                if (entry.isDirectory()) {
                  const res = await copyDirectorySafe(srcEntry, destEntry, overwrite);
                  filesCopied += res.filesCopied;
                  bytesCopied += res.bytesCopied;
                } else if (entry.isFile()) {
                  if (entry.name.endsWith(".db") && isSqliteDatabaseFile(srcEntry)) {
                    if (await prepareSqliteDestination(destEntry)) {
                      sqlitePairs.push({ sourceDbPath: srcEntry, destinationPath: destEntry });
                    }
                  } else {
                    const res = await copyFileSafe(srcEntry, destEntry, overwrite);
                    if (res.copied) {
                      filesCopied += 1;
                      bytesCopied += res.bytes;
                    }
                  }
                }
              }
            }
          }
          if (profile.hasBrain) {
            const srcBrainDir = NodePath2.join(profile.sourceAcpDir, "brain");
            const destBrainDir = NodePath2.join(targetAcpDir, "brain");
            if (!isSymbolicLinkSafe(destBrainDir)) {
              const res = await copyDirectorySafe(srcBrainDir, destBrainDir, overwrite);
              filesCopied += res.filesCopied;
              bytesCopied += res.bytesCopied;
            }
          }
          if (profile.hasSummaryDb) {
            const srcDb = NodePath2.join(profile.sourceAcpDir, ANTIGRAVITY_SESSION_DB_FILENAME);
            const destDb = NodePath2.join(targetAcpDir, ANTIGRAVITY_SESSION_DB_FILENAME);
            if (isSqliteDatabaseFile(srcDb) && await prepareSqliteDestination(destDb)) {
              sqlitePairs.push({ sourceDbPath: srcDb, destinationPath: destDb });
            }
          }
          for (const filename of profile.extraFiles) {
            const srcFile = NodePath2.join(profile.sourceAcpDir, filename);
            const destFile = NodePath2.join(targetAcpDir, filename);
            if (isSymbolicLinkSafe(destFile)) continue;
            const res = await copyFileSafe(srcFile, destFile, overwrite);
            if (res.copied) {
              filesCopied += 1;
              bytesCopied += res.bytes;
            }
          }
        }
        const sqliteRes = await snapshotSqliteBatchReadOnly(sqlitePairs);
        filesCopied += sqliteRes.filesCopied;
        bytesCopied += sqliteRes.bytesCopied;
        if (filesCopied > 0 && deferLockedStateDb) {
          restartRequired = true;
        }
        outcomes.push({
          category,
          status: filesCopied > 0 ? "imported" : "skipped-exists",
          filesCopied,
          bytesCopied,
          targetPath: targetAntigravityDir
        });
        break;
      }
      case "acpRuntime": {
        const acpMeta = inspectAcpRuntimeReadOnly(resolveLegacyRootDir(options.sourceBaseDir));
        if (!acpMeta.available || !acpMeta.releaseId || !acpMeta.sourceVersionDir) {
          outcomes.push({ category, status: "skipped-missing", filesCopied: 0, bytesCopied: 0 });
          break;
        }
        const targetBaseDir = resolveTargetBaseDir(options.targetStateDir, options.targetBaseDir);
        const targetManagedDir = NodePath2.join(
          targetBaseDir,
          "tools",
          "antigravity-acp",
          acpMeta.platformArch
        );
        if (NodePath2.resolve(acpMeta.sourceManagedDir) === NodePath2.resolve(targetManagedDir)) {
          throw new Error(
            "Source and target Antigravity ACP runtime directories must be distinct."
          );
        }
        const targetVersionsDir = NodePath2.join(targetManagedDir, "versions");
        const targetVersionDir = NodePath2.join(targetVersionsDir, acpMeta.releaseId);
        const targetActivePath = NodePath2.join(targetManagedDir, "active.json");
        if (isSymbolicLinkSafe(targetManagedDir) || isSymbolicLinkSafe(targetVersionsDir) || isSymbolicLinkSafe(targetVersionDir) || isSymbolicLinkSafe(targetActivePath)) {
          throw new Error("Target Antigravity ACP runtime path must not be a symbolic link.");
        }
        const versionRes = await copyDirectorySafe(
          acpMeta.sourceVersionDir,
          targetVersionDir,
          overwrite
        );
        const activeRes = await copyFileSafe(
          NodePath2.join(acpMeta.sourceManagedDir, "active.json"),
          targetActivePath,
          overwrite
        );
        const filesCopied = versionRes.filesCopied + (activeRes.copied ? 1 : 0);
        const bytesCopied = versionRes.bytesCopied + activeRes.bytes;
        if (filesCopied > 0 && deferLockedStateDb) {
          restartRequired = true;
        }
        outcomes.push({
          category,
          status: filesCopied > 0 ? "imported" : "skipped-exists",
          filesCopied,
          bytesCopied,
          targetPath: targetManagedDir
        });
        break;
      }
    }
  }
  const report = {
    sourceBrand,
    sourceBaseDir: options.sourceBaseDir,
    sourceUserdataDir,
    targetStateDir: options.targetStateDir,
    importedAt: (/* @__PURE__ */ new Date()).toISOString(),
    sourceReadOnlyVerified: true,
    restartRequired,
    outcomes
  };
  const receiptPath = NodePath2.join(options.targetStateDir, LEGACY_IMPORT_RECEIPT_FILENAME);
  NodeFS2.writeFileSync(receiptPath, JSON.stringify(report, null, 2), "utf8");
  return report;
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  discoverLegacySourcesReadOnly,
  hasLegacyImportReceipt,
  inferLegacySourceBrand,
  resolveAcpPlatformArch,
  runLegacyReadOnlyImport,
  scanLegacySourceReadOnly
});
