# Disables selected Windows startup entries and trims safe background services.
# Idempotent and safe on clean machines: missing apps and services are skipped.
# Keep this file ASCII: Windows PowerShell 5.1 misreads UTF-8 without a BOM.
#
#   powershell -ExecutionPolicy Bypass -File provision\windows-optimize.ps1
#   powershell -ExecutionPolicy Bypass -File provision\windows-optimize.ps1 -DryRun
#   powershell -ExecutionPolicy Bypass -File provision\windows-optimize.ps1 -Revert
[CmdletBinding()]
param(
    [switch]$Revert,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

function Test-IsAdministrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-DefaultStartupTargets {
    $commonStartup = Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs\StartUp'
    return @(
        @{
            Scope = 'HKCU'
            Name = 'Adobe Acrobat Synchronizer'
            SourceKind = 'RegistryValue'
            SourcePath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
            ApprovedPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run'
        },
        @{
            Scope = 'HKCU'
            Name = 'electron.app.BlueStacks Services'
            SourceKind = 'RegistryValue'
            SourcePath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
            ApprovedPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run'
        },
        @{
            Scope = 'HKLM'
            Name = 'iTunesHelper'
            SourceKind = 'RegistryValue'
            SourcePath = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Run'
            ApprovedPath = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run'
        },
        @{
            Scope = 'HKLM'
            Name = 'SunJavaUpdateSched'
            SourceKind = 'RegistryValue'
            SourcePath = 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Run'
            ApprovedPath = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run32'
        },
        @{
            Scope = 'HKLM'
            Name = 'BrStsMon00'
            SourceKind = 'RegistryValue'
            SourcePath = 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Run'
            ApprovedPath = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run32'
        },
        @{
            Scope = 'HKLM'
            Name = 'IJNetworkScannerSelectorEX'
            SourceKind = 'RegistryValue'
            SourcePath = 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Run'
            ApprovedPath = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run32'
        },
        @{
            Scope = 'HKLM'
            Name = 'BrotherSoftwareUpdateNotification'
            SourceKind = 'RegistryValue'
            SourcePath = 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Run'
            ApprovedPath = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run32'
        },
        @{
            Scope = 'HKLM'
            Name = 'Brother iPSMonitor.lnk'
            SourceKind = 'File'
            SourcePath = $commonStartup
            ApprovedPath = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\StartupFolder'
        }
    )
}

function Get-DefaultServiceTargets {
    return @(
        @{ Name = 'DiagTrack'; OptimizeType = 'Disabled'; StopOnOptimize = $true; RevertType = 'Automatic'; StartOnRevert = $true },
        @{ Name = 'MapsBroker'; OptimizeType = 'Disabled'; StopOnOptimize = $true; RevertType = 'Automatic'; StartOnRevert = $false },
        @{ Name = 'AdobeARMservice'; OptimizeType = 'Manual'; StopOnOptimize = $true; RevertType = 'Automatic'; StartOnRevert = $true },
        @{ Name = 'AsusUpdateCheck'; OptimizeType = 'Disabled'; StopOnOptimize = $true; RevertType = 'Automatic'; StartOnRevert = $false }
    )
}

function Test-RegistryValueExists {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Name
    )
    if (-not (Test-Path -LiteralPath $Path)) { return $false }
    $props = Get-ItemProperty -LiteralPath $Path -ErrorAction SilentlyContinue
    if ($null -eq $props) { return $false }
    return $null -ne $props.PSObject.Properties[$Name]
}

function Get-StartupApprovedBytes {
    param([switch]$Enable)
    if ($Enable) {
        return ,([byte[]](0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00))
    }
    # Task Manager records 0x03 followed by 3 zero bytes and the UTC FILETIME of when it was disabled.
    $ft = [BitConverter]::GetBytes([DateTime]::UtcNow.ToFileTimeUtc())
    return ,([byte[]](@(0x03, 0x00, 0x00, 0x00) + $ft))
}

function Test-StartupTargetPresent {
    param(
        [Parameter(Mandatory = $true)][hashtable]$Target,
        [switch]$Revert
    )
    $hasSource = if ($Target.SourceKind -eq 'File') {
        Test-Path -LiteralPath (Join-Path $Target.SourcePath $Target.Name)
    } else {
        Test-RegistryValueExists -Path $Target.SourcePath -Name $Target.Name
    }
    if ($hasSource) { return $true }
    # Allow reverting an orphaned StartupApproved entry, but avoid disabling uninstalled leftovers.
    if ($Revert) {
        return Test-RegistryValueExists -Path $Target.ApprovedPath -Name $Target.Name
    }
    return $false
}

function Set-StartupOptimization {
    param(
        [Parameter(Mandatory = $true)][hashtable[]]$Targets,
        [Parameter(Mandatory = $true)][bool]$IsAdmin,
        [switch]$Revert,
        [switch]$DryRun
    )

    $results = @()
    foreach ($t in $Targets) {
        if (-not (Test-StartupTargetPresent -Target $t -Revert:$Revert)) {
            Write-Host ("SKIP startup [{0}] {1} (not installed)" -f $t.Scope, $t.Name)
            $results += [PSCustomObject]@{ Kind = 'Startup'; Name = $t.Name; Action = 'NotInstalled' }
            continue
        }

        $hasApproved = Test-RegistryValueExists -Path $t.ApprovedPath -Name $t.Name
        $currentlyDisabled = $false
        if ($hasApproved) {
            $raw = (Get-ItemProperty -LiteralPath $t.ApprovedPath -Name $t.Name).($t.Name)
            if ($raw -is [byte[]] -and $raw.Length -ge 1) {
                # Windows StartupApproved uses an odd first byte (e.g. 0x03) for disabled and even (0x02/0x06) for enabled.
                $currentlyDisabled = (($raw[0] -band 1) -eq 1)
            }
        }

        $wantDisabled = -not $Revert
        if (($currentlyDisabled -eq $wantDisabled) -and ($hasApproved -or -not $wantDisabled)) {
            $stateText = if ($wantDisabled) { 'disabled' } else { 'enabled' }
            Write-Host ("OK   startup [{0}] {1} (already {2})" -f $t.Scope, $t.Name, $stateText)
            $results += [PSCustomObject]@{ Kind = 'Startup'; Name = $t.Name; Action = 'Unchanged' }
            continue
        }

        $verb = if ($wantDisabled) { 'disable' } else { 'enable' }
        $needsAdmin = ($t.Scope -eq 'HKLM' -and -not $IsAdmin)
        if ($DryRun) {
            $suffix = if ($needsAdmin) { ' (requires administrator)' } else { '' }
            Write-Host ("PLAN startup [{0}] {1} -> {2}{3}" -f $t.Scope, $t.Name, $verb, $suffix)
            $results += [PSCustomObject]@{ Kind = 'Startup'; Name = $t.Name; Action = 'Planned' }
            continue
        }

        if ($needsAdmin) {
            Write-Host ("SKIP startup [{0}] {1} (requires administrator)" -f $t.Scope, $t.Name)
            $results += [PSCustomObject]@{ Kind = 'Startup'; Name = $t.Name; Action = 'SkippedAdmin' }
            continue
        }

        if (-not (Test-Path -LiteralPath $t.ApprovedPath)) {
            New-Item -Path $t.ApprovedPath -Force | Out-Null
        }
        $bytes = Get-StartupApprovedBytes -Enable:(-not $wantDisabled)
        Set-ItemProperty -LiteralPath $t.ApprovedPath -Name $t.Name -Value $bytes -Type Binary
        Write-Host ("DONE startup [{0}] {1} -> {2}" -f $t.Scope, $t.Name, $verb)
        $results += [PSCustomObject]@{ Kind = 'Startup'; Name = $t.Name; Action = 'Changed' }
    }
    return $results
}

function Set-ServiceOptimization {
    param(
        [Parameter(Mandatory = $true)][hashtable[]]$Targets,
        [Parameter(Mandatory = $true)][bool]$IsAdmin,
        [switch]$Revert,
        [switch]$DryRun,
        [scriptblock]$GetServiceFn = { param($n) Get-Service -Name $n -ErrorAction SilentlyContinue },
        [scriptblock]$SetStartTypeFn = { param($n, $st) Set-Service -Name $n -StartupType $st },
        [scriptblock]$StopServiceFn = { param($n) Stop-Service -Name $n -Force },
        [scriptblock]$StartServiceFn = { param($n) Start-Service -Name $n }
    )

    $results = @()
    foreach ($svc in $Targets) {
        $current = & $GetServiceFn $svc.Name
        if ($null -eq $current) {
            Write-Host ("SKIP service {0} (not installed)" -f $svc.Name)
            $results += [PSCustomObject]@{ Kind = 'Service'; Name = $svc.Name; Action = 'NotInstalled' }
            continue
        }

        $targetType = if ($Revert) { $svc.RevertType } else { $svc.OptimizeType }
        $needStop = (-not $Revert) -and $svc.StopOnOptimize -and ($current.Status.ToString() -eq 'Running')
        $needStart = $Revert -and $svc.StartOnRevert -and ($current.Status.ToString() -ne 'Running')
        $needTypeChange = ($current.StartType.ToString() -ne $targetType)

        if (-not $needStop -and -not $needStart -and -not $needTypeChange) {
            Write-Host ("OK   service {0} (already {1}, {2})" -f $svc.Name, $current.StartType, $current.Status)
            $results += [PSCustomObject]@{ Kind = 'Service'; Name = $svc.Name; Action = 'Unchanged' }
            continue
        }

        $ops = @()
        if ($needTypeChange) { $ops += "StartType=$targetType" }
        if ($needStop) { $ops += 'stop' }
        if ($needStart) { $ops += 'start' }
        $summary = $ops -join ', '

        if ($DryRun) {
            $suffix = if (-not $IsAdmin) { ' (requires administrator)' } else { '' }
            Write-Host ("PLAN service {0} -> {1}{2}" -f $svc.Name, $summary, $suffix)
            $results += [PSCustomObject]@{ Kind = 'Service'; Name = $svc.Name; Action = 'Planned' }
            continue
        }

        if (-not $IsAdmin) {
            Write-Host ("SKIP service {0} -> {1} (requires administrator)" -f $svc.Name, $summary)
            $results += [PSCustomObject]@{ Kind = 'Service'; Name = $svc.Name; Action = 'SkippedAdmin' }
            continue
        }

        # Change StartType first: prevents trigger/recovery restarts when stopping, and allows starting on revert.
        if ($needTypeChange) { & $SetStartTypeFn $svc.Name $targetType }
        if ($needStop) { & $StopServiceFn $svc.Name }
        if ($needStart) { & $StartServiceFn $svc.Name }
        Write-Host ("DONE service {0} -> {1}" -f $svc.Name, $summary)
        $results += [PSCustomObject]@{ Kind = 'Service'; Name = $svc.Name; Action = 'Changed' }
    }
    return $results
}

function Invoke-WindowsOptimize {
    param(
        [switch]$Revert,
        [switch]$DryRun
    )

    $isAdmin = Test-IsAdministrator
    $mode = if ($Revert) { 'revert' } else { 'optimize' }
    if ($DryRun) { $mode = "$mode (dry-run)" }
    Write-Host "==> Windows optimization: $mode (admin=$isAdmin)"

    $startupResults = @(Set-StartupOptimization -Targets (Get-DefaultStartupTargets) -IsAdmin $isAdmin -Revert:$Revert -DryRun:$DryRun)
    $serviceResults = @(Set-ServiceOptimization -Targets (Get-DefaultServiceTargets) -IsAdmin $isAdmin -Revert:$Revert -DryRun:$DryRun)

    if (-not $isAdmin) {
        $skippedAdmin = @($startupResults + $serviceResults | Where-Object { $_.Action -eq 'SkippedAdmin' }).Count
        if ($skippedAdmin -gt 0) {
            Write-Host ''
            Write-Host "NOTE: $skippedAdmin item(s) require an elevated PowerShell window. Re-run this script as Administrator to apply HKLM startup and service changes."
        }
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    Invoke-WindowsOptimize -Revert:$Revert -DryRun:$DryRun
}
