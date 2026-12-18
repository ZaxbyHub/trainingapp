# scripts/qualify-portable-guest-job-wrapper.ps1 — job-object launch wrapper
# for scripts/qualify-portable-guest.mjs --run (issue #436 AC2).
#
# Containment invariant (impl-review rounds 11-12, R15/R20): the target is
# created CREATE_SUSPENDED and assigned to a Job Object with
# JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE BEFORE any application code executes, so
# no descendant can escape the job (children inherit job membership at birth).
# Releasing the job handle in the finally makes the KERNEL terminate every
# member regardless of ancestry — the observed tree-termination guarantee.
#
# Protocol (read by the Node driver line-by-line):
#   JOB-PID:<pid>     target created (suspended→resumed) and contained
#   JOB-APP-EXIT      the target process exited (wait returned)
#   JOB-DONE          the job handle was released (kernel sweep complete)
#   JOB-CLOSE-ERR:<n> handle release failed (fail-closed signal on stdout)
#   JOB-WRAPPER-ERROR on stderr with exit 1 on any failure path
param(
  [Parameter(Mandatory = $true)][string]$Exe,
  [Parameter(Mandatory = $true)][AllowEmptyString()][string]$Arguments,
  [Parameter(Mandatory = $true)][string]$WorkingDirectory,
  [Parameter(Mandatory = $true)][string]$ProtocolFile
)

# Markers go to a sidecar file flushed per write — PowerShell pipes buffer
# stdout, so the Node driver cannot rely on timely line delivery (observed:
# all markers arrived only at wrapper exit).
function Write-Marker([string]$line) {
  Add-Content -LiteralPath $ProtocolFile -Value $line -Encoding utf8
}
$ErrorActionPreference = 'Stop'
try {
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
public struct STARTUPINFOW {
  public uint cb;
  public string lpReserved;
  public string lpDesktop;
  public string lpTitle;
  public uint dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars;
  public uint dwFillAttribute, dwFlags;
  public ushort wShowWindow, cbReserved2;
  public IntPtr lpReserved2;
  public IntPtr hStdInput, hStdOutput, hStdError;
}
[StructLayout(LayoutKind.Sequential)]
public struct PROCESS_INFORMATION {
  public IntPtr hProcess;
  public IntPtr hThread;
  public int dwProcessId;
  public int dwThreadId;
}
[StructLayout(LayoutKind.Sequential)]
public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
  public long PerProcessUserTimeLimit;
  public long PerJobUserTimeLimit;
  public uint LimitFlags;
  public UIntPtr MinimumWorkingSetSize;
  public UIntPtr MaximumWorkingSetSize;
  public uint ActiveProcessLimit;
  public UIntPtr Affinity;
  public uint PriorityClass;
  public UIntPtr SchedulingClass;
}
[StructLayout(LayoutKind.Sequential)]
public struct IO_COUNTERS {
  public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
  public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
}
[StructLayout(LayoutKind.Sequential)]
public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
  public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
  public IO_COUNTERS IoInfo;
  public UIntPtr ProcessMemoryLimit;
  public UIntPtr JobMemoryLimit;
  public UIntPtr PeakProcessMemoryUsed;
  public UIntPtr PeakJobMemoryUsed;
}
public static class QualifyJob {
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CreateProcessW(
    string applicationName, string commandLine, IntPtr processAttributes,
    IntPtr threadAttributes, bool inheritHandles, uint creationFlags,
    IntPtr environment, string currentDirectory, ref STARTUPINFOW startupInfo,
    out PROCESS_INFORMATION processInformation);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern IntPtr CreateJobObjectW(IntPtr attrs, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, int length);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool TerminateProcess(IntPtr process, uint exitCode);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
}
"@
  $job = [QualifyJob]::CreateJobObjectW([IntPtr]::Zero, $null)
  if ($job -eq [IntPtr]::Zero) { throw 'CreateJobObjectW failed' }
  $info = New-Object JOBOBJECT_EXTENDED_LIMIT_INFORMATION
  $info.BasicLimitInformation.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
  $size = [System.Runtime.InteropServices.Marshal]::SizeOf([type][JOBOBJECT_EXTENDED_LIMIT_INFORMATION])
  $ptr = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($size)
  $si = New-Object STARTUPINFOW
  $si.cb = [System.Runtime.InteropServices.Marshal]::SizeOf([type][STARTUPINFOW])
  $pi = New-Object PROCESS_INFORMATION
  $CREATE_SUSPENDED = 0x00000004
  # R21: the executable path and the caller-supplied argument string are laid
  # into ONE quoted Windows command line, so spaced paths stay single args
  # (embedded quotes are the CALLER's responsibility per Windows rules).
  $Exe = $Exe.Replace('/', '\\')
  $commandLine = ('"' + $Exe + '" ' + $Arguments).Trim()
  $ok = [QualifyJob]::CreateProcessW(
    $Exe, $commandLine, [IntPtr]::Zero, [IntPtr]::Zero, $false,
    $CREATE_SUSPENDED, [IntPtr]::Zero, $WorkingDirectory.Replace('/', '\\'), [ref]$si, [ref]$pi)
  if (-not $ok) { throw ('CreateProcessW failed: ' + [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()) }
  try {
    # R20: containment is established BEFORE the first application instruction
    # executes (the target is CREATE_SUSPENDED until ResumeThread below), so
    # no descendant can be born outside the job.
    if (-not [QualifyJob]::AssignProcessToJobObject($job, $pi.hProcess)) {
      # IA-7: a process that never joined the job is NOT covered by
      # kill-on-close — terminate the suspended target explicitly so the
      # assignment-failure path cannot leak it.
      [QualifyJob]::TerminateProcess($pi.hProcess, 1) | Out-Null
      throw ('AssignProcessToJobObject failed: ' + [System.Runtime.InteropServices.Marshal]::GetLastWin32Error())
    }
    [QualifyJob]::ResumeThread($pi.hThread) | Out-Null
    Write-Marker "JOB-PID:$($pi.dwProcessId)"
    # Wait for the target to exit (WAIT_OBJECT_0 = 0), 30-minute ceiling.
    $deadline = [DateTime]::UtcNow.AddMinutes(30)
    for (;;) {
      $code = [QualifyJob]::WaitForSingleObject($pi.hProcess, 1000)
      if ($code -eq 0) { break }
      if ([DateTime]::UtcNow -gt $deadline) { throw 'target did not exit within the 30-minute ceiling' }
    }
    Write-Marker 'JOB-APP-EXIT'
  } finally {
    # Releasing the last job handle makes the KERNEL terminate every member
    # (any ancestry, any depth) — the observed tree-termination guarantee.
    # Failure is signalled on stdout so the driver can fail closed (R17/R18).
    if (-not [QualifyJob]::CloseHandle($job)) {
      Write-Marker ('JOB-CLOSE-ERR:' + [System.Runtime.InteropServices.Marshal]::GetLastWin32Error())
    }
  }
  Write-Marker 'JOB-DONE'
} catch {
  Write-Error ("JOB-WRAPPER-ERROR: " + $_.Exception.Message)
  exit 1
}
