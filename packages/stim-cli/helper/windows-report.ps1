param(
    [string]$NodePath,
    [string]$EntryPath,
    [string]$CancelPath = '',
    [string]$DrainedPath = '',
    [string]$StartedPath = ''
)

$ErrorActionPreference = 'Stop'
$assembly = [AppDomain]::CurrentDomain.DefineDynamicAssembly(
    [Reflection.AssemblyName]::new('StimReportJob'), [Reflection.Emit.AssemblyBuilderAccess]::Run)
$module = $assembly.DefineDynamicModule('StimReportJob')
$builder = $module.DefineType('StimReportNative', [Reflection.TypeAttributes]'Public, Sealed, Abstract')
function Define-Native([string]$name, [type]$returns, [type[]]$parameters) {
    $method = $builder.DefinePInvokeMethod($name, 'kernel32.dll',
        [Reflection.MethodAttributes]'Public, Static, PinvokeImpl',
        [Reflection.CallingConventions]::Standard, $returns, $parameters,
        [Runtime.InteropServices.CallingConvention]::Winapi, [Runtime.InteropServices.CharSet]::Unicode)
    $method.SetImplementationFlags([Reflection.MethodImplAttributes]::PreserveSig)
}
Define-Native 'CreateJobObjectW' ([IntPtr]) ([type[]]@([IntPtr], [string]))
Define-Native 'SetInformationJobObject' ([bool]) ([type[]]@([IntPtr], [int], [IntPtr], [uint32]))
Define-Native 'AssignProcessToJobObject' ([bool]) ([type[]]@([IntPtr], [IntPtr]))
Define-Native 'QueryInformationJobObject' ([bool]) ([type[]]@([IntPtr], [int], [IntPtr], [uint32], [IntPtr]))
Define-Native 'IsProcessInJob' ([bool]) ([type[]]@([IntPtr], [IntPtr], [bool].MakeByRefType()))
Define-Native 'OpenProcess' ([IntPtr]) ([type[]]@([uint32], [bool], [uint32]))
Define-Native 'TerminateProcess' ([bool]) ([type[]]@([IntPtr], [uint32]))
Define-Native 'WaitForSingleObject' ([uint32]) ([type[]]@([IntPtr], [uint32]))
Define-Native 'CloseHandle' ([bool]) ([type[]]@([IntPtr]))
$native = $builder.CreateType()
$job = $native::CreateJobObjectW([IntPtr]::Zero, $null)
if ($job -eq [IntPtr]::Zero) { throw 'Could not create the report process job.' }
# Win32 JOBOBJECT_EXTENDED_LIMIT_INFORMATION is 144 bytes on 64-bit and 112 on 32-bit;
# its BasicLimitInformation.LimitFlags field is at offset 16 on both.
# https://learn.microsoft.com/windows/win32/api/winnt/ns-winnt-jobobject_extended_limit_information
$size = if ([IntPtr]::Size -eq 8) { 144 } else { 112 }
$limits = [Runtime.InteropServices.Marshal]::AllocHGlobal($size)
try {
    [Runtime.InteropServices.Marshal]::Copy([byte[]]::new($size), 0, $limits, $size)
    [Runtime.InteropServices.Marshal]::WriteInt32($limits, 16, 0x2000)
    if (!$native::SetInformationJobObject($job, 9, $limits, $size) -or
        !$native::AssignProcessToJobObject($job, [IntPtr](-1))) {
        throw 'Could not contain the report process job.'
    }
} finally {
    [Runtime.InteropServices.Marshal]::FreeHGlobal($limits)
}
# Child jobs inherit containment; closing the helper's sole job handle kills descendants.
# https://learn.microsoft.com/windows/win32/procthread/job-objects
$start = [System.Diagnostics.ProcessStartInfo]::new()
$start.FileName = $NodePath
$start.Arguments = '"' + $EntryPath + '"'
$start.UseShellExecute = $false
if ($StartedPath) { [IO.File]::WriteAllText($StartedPath, 'arming') }
try {
    $child = [System.Diagnostics.Process]::Start($start)
} catch {
    if ($StartedPath -and [IO.File]::Exists($StartedPath)) {
        try { [IO.File]::Delete($StartedPath) } catch {}
    }
    throw
}
if ($StartedPath) {
    try { [IO.File]::WriteAllText($StartedPath, [string]$child.Id) } catch {}
}
$cancelled = $false
if ($CancelPath) {
    while (-not $child.WaitForExit(50)) {
        if ([IO.File]::Exists($CancelPath)) {
            $cancelled = $true
            break
        }
    }
} else {
    $child.WaitForExit()
}
$exitCode = if ($cancelled) { 1 } else { $child.ExitCode }

if ($DrainedPath) {
    # Win32 JOBOBJECT_BASIC_PROCESS_ID_LIST: NumberOfAssignedProcesses (offset 0, uint32),
    # NumberOfProcessIdsInList (offset 4, uint32), ProcessIdList (offset 8, ULONG_PTR[]).
    # https://learn.microsoft.com/windows/win32/api/winnt/ns-winnt-jobobject_basic_process_id_list
    $selfPid = [System.Diagnostics.Process]::GetCurrentProcess().Id
    $maxPids = 256
    $bufSize = 8 + $maxPids * [IntPtr]::Size
    $pidBuf = [Runtime.InteropServices.Marshal]::AllocHGlobal($bufSize)
    try {
        if (-not $cancelled) {
            $graceUntil = [DateTime]::UtcNow.AddMilliseconds(200)
            while ([DateTime]::UtcNow -lt $graceUntil) {
                $ok = $native::QueryInformationJobObject($job, 3, $pidBuf, $bufSize, [IntPtr]::Zero)
                if ($ok -and [Runtime.InteropServices.Marshal]::ReadInt32($pidBuf, 0) -le 1) { break }
                [Threading.Thread]::Sleep(25)
            }
        }
        $deadline = [DateTime]::UtcNow.AddSeconds(10)
        while ([DateTime]::UtcNow -lt $deadline) {
            [Runtime.InteropServices.Marshal]::WriteInt32($pidBuf, 0, 0)
            [Runtime.InteropServices.Marshal]::WriteInt32($pidBuf, 4, 0)
            $ok = $native::QueryInformationJobObject($job, 3, $pidBuf, $bufSize, [IntPtr]::Zero)
            $assigned = [Runtime.InteropServices.Marshal]::ReadInt32($pidBuf, 0)
            $inList = [Runtime.InteropServices.Marshal]::ReadInt32($pidBuf, 4)
            if ($ok -and $assigned -le 1) {
                [IO.File]::WriteAllText($DrainedPath, 'ok')
                break
            }
            if ($inList -le 0) { break }
            $count = [Math]::Min($inList, $maxPids)
            $handles = [System.Collections.Generic.List[IntPtr]]::new()
            try {
                for ($i = 0; $i -lt $count; $i++) {
                    $p = [Runtime.InteropServices.Marshal]::ReadIntPtr($pidBuf, 8 + $i * [IntPtr]::Size).ToInt64()
                    if ($p -gt 0 -and $p -ne $selfPid) {
                        # SYNCHRONIZE (0x100000) | PROCESS_QUERY_LIMITED_INFORMATION (0x1000) | PROCESS_TERMINATE (0x1)
                        $h = $native::OpenProcess(0x00101001, $false, [uint32]$p)
                        if ($h -ne [IntPtr]::Zero) {
                            $inJob = $false
                            if ($native::IsProcessInJob($h, $job, [ref]$inJob) -and $inJob) {
                                [void]$native::TerminateProcess($h, 1)
                                $handles.Add($h)
                            } else {
                                [void]$native::CloseHandle($h)
                            }
                        }
                    }
                }
                foreach ($h in $handles) {
                    [void]$native::WaitForSingleObject($h, 200)
                }
            } finally {
                foreach ($h in $handles) {
                    [void]$native::CloseHandle($h)
                }
            }
            [Threading.Thread]::Sleep(25)
        }
    } finally {
        [Runtime.InteropServices.Marshal]::FreeHGlobal($pidBuf)
    }
}
exit $exitCode
