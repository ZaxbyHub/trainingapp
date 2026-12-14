# scripts/qualify-portable-guest-job-wrapper.ps1 — job-object launch wrapper
# for scripts/qualify-portable-guest.mjs --run (issue #436 AC2).
#
# The kernel terminates every process in a Job Object when the last handle
# closes with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE — ancestry-independent, so
# cleanup never depends on reconstructing a tree through exited intermediate
# processes (impl-review rounds 10-11, R15). The wrapper prints JOB-PID:<pid>
# so the Node driver can address the app over CDP, and JOB-DONE after the app
# exits and the handle is released.
param(
  [Parameter(Mandatory = $true)][string]$Exe,
  [Parameter(Mandatory = $true)][string]$Arguments,
  [Parameter(Mandatory = $true)][string]$WorkingDirectory
)
$ErrorActionPreference = 'Stop'
try {
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class QualifyJob {
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern IntPtr CreateJobObjectW(IntPtr attrs, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, int length);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr handle);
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
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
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
}
"@
  $job = [QualifyJob]::CreateJobObjectW([IntPtr]::Zero, $null)
  if ($job -eq [IntPtr]::Zero) { throw 'CreateJobObjectW failed' }
  $info = New-Object QualifyJob.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
  $info.BasicLimitInformation.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
  $size = [System.Runtime.InteropServices.Marshal]::SizeOf([type][QualifyJob.JOBOBJECT_EXTENDED_LIMIT_INFORMATION])
  $ptr = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($size)
  try {
    [System.Runtime.InteropServices.Marshal]::StructureToPtr($info, $ptr, $false)
    if (-not [QualifyJob]::SetInformationJobObject($job, 9, $ptr, $size)) { throw 'SetInformationJobObject failed' }
    $proc = Start-Process -FilePath $Exe -ArgumentList $Arguments -WorkingDirectory $WorkingDirectory -PassThru
    $handle = (Get-Process -Id $proc.Id).Handle
    if (-not [QualifyJob]::AssignProcessToJobObject($job, $handle)) { throw 'AssignProcessToJobObject failed' }
    Write-Output "JOB-PID:$($proc.Id)"
    try { Wait-Process -Id $proc.Id -ErrorAction Stop } catch { }
    Write-Output 'JOB-APP-EXIT'
  } finally {
    # Releasing the last job handle makes the KERNEL terminate every member
    # (any ancestry, any depth) — the observed tree-termination guarantee.
    [QualifyJob]::CloseHandle($job) | Out-Null
  }
  Write-Output 'JOB-DONE'
} catch {
  Write-Error ("JOB-WRAPPER-ERROR: " + $_.Exception.Message)
  exit 1
}
