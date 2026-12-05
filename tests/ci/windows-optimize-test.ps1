# Tests provision/windows-optimize.ps1 with temporary HKCU keys, temp files, and fake services.
# Does not touch real system startup entries or real Windows services.
# Keep this file ASCII: Windows PowerShell 5.1 misreads UTF-8 without a BOM.
#
#   powershell -ExecutionPolicy Bypass -File tests\ci\windows-optimize-test.ps1
#   pwsh -File tests\ci\windows-optimize-test.ps1
$ErrorActionPreference = 'Stop'

$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).ProviderPath
$scriptPath = Join-Path $root 'provision\windows-optimize.ps1'
. $scriptPath

$failures = 0
function Pass([string]$Name) { Write-Host "PASS $Name" }
function Fail([string]$Name) { Write-Host "FAIL $Name"; $script:failures++ }
function Check([string]$Name, [bool]$Ok) { if ($Ok) { Pass $Name } else { Fail $Name } }

$testRegRoot = "HKCU:\Software\dotfiles-windows-optimize-test-$PID"
$testDir = Join-Path ([System.IO.Path]::GetTempPath()) "windows-optimize-test-$PID"

try {
    $runPath = Join-Path $testRegRoot 'Run'
    $approvedRunPath = Join-Path $testRegRoot 'ApprovedRun'
    $approvedHklmPath = Join-Path $testRegRoot 'ApprovedHklm'
    $approvedFolderPath = Join-Path $testRegRoot 'ApprovedFolder'

    New-Item -Path $runPath -Force | Out-Null
    New-Item -Path $testDir -ItemType Directory -Force | Out-Null
    Set-ItemProperty -LiteralPath $runPath -Name 'AppPresent' -Value '"C:\fake\app.exe"'
    Set-Content -LiteralPath (Join-Path $testDir 'LinkPresent.lnk') -Encoding Ascii -Value 'stub'

    # 0. Get-StartupApprovedBytes returns a real byte[] without pipeline unrolling
    $bDisable = Get-StartupApprovedBytes
    $bEnable = Get-StartupApprovedBytes -Enable
    Check 'Get-StartupApprovedBytes returns 12-byte byte[]' (
        ($bDisable -is [byte[]]) -and ($bDisable.Length -eq 12) -and ($bDisable[0] -eq 0x03) -and
        ($bEnable -is [byte[]]) -and ($bEnable.Length -eq 12) -and ($bEnable[0] -eq 0x02)
    )

    $startupTargets = @(
        @{
            Scope = 'HKCU'
            Name = 'AppPresent'
            SourceKind = 'RegistryValue'
            SourcePath = $runPath
            ApprovedPath = $approvedRunPath
        },
        @{
            Scope = 'HKCU'
            Name = 'AppMissing'
            SourceKind = 'RegistryValue'
            SourcePath = $runPath
            ApprovedPath = $approvedRunPath
        },
        @{
            Scope = 'HKLM'
            Name = 'LinkPresent.lnk'
            SourceKind = 'File'
            SourcePath = $testDir
            ApprovedPath = $approvedFolderPath
        },
        @{
            Scope = 'HKLM'
            Name = 'HklmMissing'
            SourceKind = 'RegistryValue'
            SourcePath = $runPath
            ApprovedPath = $approvedHklmPath
        }
    )

    # 1. Non-admin DryRun inspects both HKCU and HKLM without writing registry keys
    $res = @(Set-StartupOptimization -Targets $startupTargets -IsAdmin $false -DryRun)
    Check 'startup non-admin dry-run plans present items and skips missing' (
        ($res[0].Action -eq 'Planned') -and
        ($res[1].Action -eq 'NotInstalled') -and
        ($res[2].Action -eq 'Planned') -and
        ($res[3].Action -eq 'NotInstalled') -and
        (-not (Test-Path -LiteralPath $approvedRunPath)) -and
        (-not (Test-Path -LiteralPath $approvedFolderPath))
    )

    # 2. Non-admin applies HKCU, skips missing HKLM as NotInstalled, and skips present HKLM as SkippedAdmin
    $res = @(Set-StartupOptimization -Targets $startupTargets -IsAdmin $false)
    $rawCu = (Get-ItemProperty -LiteralPath $approvedRunPath -Name 'AppPresent').AppPresent
    Check 'startup non-admin disables HKCU, skips present HKLM for admin, skips missing HKLM' (
        ($res[0].Action -eq 'Changed') -and
        ($res[1].Action -eq 'NotInstalled') -and
        ($res[2].Action -eq 'SkippedAdmin') -and
        ($res[3].Action -eq 'NotInstalled') -and
        ($rawCu.Length -eq 12) -and
        ($rawCu[0] -eq 0x03) -and
        (-not (Test-Path -LiteralPath $approvedFolderPath))
    )

    # 3. Admin applies remaining HKLM file startup and leaves already-disabled HKCU unchanged
    $res = @(Set-StartupOptimization -Targets $startupTargets -IsAdmin $true)
    $rawFolder = (Get-ItemProperty -LiteralPath $approvedFolderPath -Name 'LinkPresent.lnk').'LinkPresent.lnk'
    Check 'startup admin is idempotent on HKCU and disables HKLM file entry' (
        ($res[0].Action -eq 'Unchanged') -and
        ($res[1].Action -eq 'NotInstalled') -and
        ($res[2].Action -eq 'Changed') -and
        ($res[3].Action -eq 'NotInstalled') -and
        ($rawFolder.Length -eq 12) -and
        ($rawFolder[0] -eq 0x03)
    )

    # 4. Non-admin sees already-disabled HKLM as Unchanged rather than SkippedAdmin
    $res = @(Set-StartupOptimization -Targets $startupTargets -IsAdmin $false)
    Check 'startup non-admin sees already-disabled HKLM as Unchanged' (
        ($res[0].Action -eq 'Unchanged') -and
        ($res[2].Action -eq 'Unchanged')
    )

    # 5. Revert -DryRun plans changes without modifying registry
    $res = @(Set-StartupOptimization -Targets $startupTargets -IsAdmin $true -Revert -DryRun)
    $rawCuStill = (Get-ItemProperty -LiteralPath $approvedRunPath -Name 'AppPresent').AppPresent
    Check 'startup revert dry-run plans changes without mutating' (
        ($res[0].Action -eq 'Planned') -and
        ($res[2].Action -eq 'Planned') -and
        ($rawCuStill[0] -eq 0x03)
    )

    # 6. Revert restores both disabled entries to 0x02, and second revert is unchanged
    $res = @(Set-StartupOptimization -Targets $startupTargets -IsAdmin $true -Revert)
    $rawCu2 = (Get-ItemProperty -LiteralPath $approvedRunPath -Name 'AppPresent').AppPresent
    $rawFolder2 = (Get-ItemProperty -LiteralPath $approvedFolderPath -Name 'LinkPresent.lnk').'LinkPresent.lnk'
    Check 'startup revert sets head byte to 0x02' (
        ($res[0].Action -eq 'Changed') -and
        ($res[2].Action -eq 'Changed') -and
        ($rawCu2[0] -eq 0x02) -and
        ($rawFolder2[0] -eq 0x02)
    )

    $res = @(Set-StartupOptimization -Targets $startupTargets -IsAdmin $true -Revert)
    Check 'startup revert is idempotent' (($res[0].Action -eq 'Unchanged') -and ($res[2].Action -eq 'Unchanged'))

    # 7. Even head byte 0x06 is treated as enabled (unchanged on revert, disabled on optimize)
    $enabled06 = [byte[]](0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00)
    Set-ItemProperty -LiteralPath $approvedRunPath -Name 'AppPresent' -Value $enabled06 -Type Binary
    $resRev06 = @(Set-StartupOptimization -Targets @($startupTargets[0]) -IsAdmin $true -Revert)
    $resOpt06 = @(Set-StartupOptimization -Targets @($startupTargets[0]) -IsAdmin $true)
    $rawAfter06 = (Get-ItemProperty -LiteralPath $approvedRunPath -Name 'AppPresent').AppPresent
    Check 'startup 0x06 head byte is treated as enabled' (
        ($resRev06[0].Action -eq 'Unchanged') -and
        ($resOpt06[0].Action -eq 'Changed') -and
        ($rawAfter06[0] -eq 0x03)
    )

    # 8. Orphaned StartupApproved entry (source missing): skipped on optimize, restored on revert
    $orphanTarget = @{
        Scope = 'HKCU'
        Name = 'OrphanApp'
        SourceKind = 'RegistryValue'
        SourcePath = $runPath
        ApprovedPath = $approvedRunPath
    }
    Set-ItemProperty -LiteralPath $approvedRunPath -Name 'OrphanApp' -Value (Get-StartupApprovedBytes) -Type Binary
    $resOrphanOpt = @(Set-StartupOptimization -Targets @($orphanTarget) -IsAdmin $true)
    $resOrphanRev = @(Set-StartupOptimization -Targets @($orphanTarget) -IsAdmin $true -Revert)
    $rawOrphan = (Get-ItemProperty -LiteralPath $approvedRunPath -Name 'OrphanApp').OrphanApp
    Check 'startup orphan skipped on optimize and restored on revert' (
        ($resOrphanOpt[0].Action -eq 'NotInstalled') -and
        ($resOrphanRev[0].Action -eq 'Changed') -and
        ($rawOrphan[0] -eq 0x02)
    )

    # 9. Revert on an item with no StartupApproved entry yet does not create one
    Remove-Item -LiteralPath $approvedRunPath -Recurse -Force
    $res = @(Set-StartupOptimization -Targets @($startupTargets[0]) -IsAdmin $true -Revert)
    Check 'startup revert leaves untouched entry unchanged without creating key' (
        ($res[0].Action -eq 'Unchanged') -and
        (-not (Test-Path -LiteralPath $approvedRunPath))
    )

    # 10. Service optimization tests with fake state
    $fakeServices = @{
        'SvcA' = @{ Name = 'SvcA'; StartType = 'Automatic'; Status = 'Running' }
        'SvcB' = @{ Name = 'SvcB'; StartType = 'Automatic'; Status = 'Stopped' }
    }
    $log = New-Object System.Collections.ArrayList
    $getFn = { param($n) if ($fakeServices.ContainsKey($n)) { [PSCustomObject]$fakeServices[$n] } else { $null } }
    $setFn = { param($n, $st) [void]$log.Add("set:$n=$st"); $fakeServices[$n].StartType = $st }
    $stopFn = { param($n) [void]$log.Add("stop:$n"); $fakeServices[$n].Status = 'Stopped' }
    $startFn = { param($n) [void]$log.Add("start:$n"); $fakeServices[$n].Status = 'Running' }

    $serviceTargets = @(
        @{ Name = 'SvcA'; OptimizeType = 'Disabled'; StopOnOptimize = $true; RevertType = 'Automatic'; StartOnRevert = $true },
        @{ Name = 'SvcB'; OptimizeType = 'Disabled'; StopOnOptimize = $true; RevertType = 'Automatic'; StartOnRevert = $false },
        @{ Name = 'SvcMissing'; OptimizeType = 'Manual'; StopOnOptimize = $true; RevertType = 'Automatic'; StartOnRevert = $true }
    )

    $res = @(Set-ServiceOptimization -Targets $serviceTargets -IsAdmin $false -GetServiceFn $getFn -SetStartTypeFn $setFn -StopServiceFn $stopFn -StartServiceFn $startFn)
    Check 'service non-admin skips present needing change for admin and skips missing as NotInstalled' (
        ($res[0].Action -eq 'SkippedAdmin') -and
        ($res[1].Action -eq 'SkippedAdmin') -and
        ($res[2].Action -eq 'NotInstalled') -and
        ($log.Count -eq 0)
    )

    $res = @(Set-ServiceOptimization -Targets $serviceTargets -IsAdmin $false -DryRun -GetServiceFn $getFn -SetStartTypeFn $setFn -StopServiceFn $stopFn -StartServiceFn $startFn)
    Check 'service non-admin dry-run plans changes without mutating' (
        ($res[0].Action -eq 'Planned') -and
        ($res[1].Action -eq 'Planned') -and
        ($res[2].Action -eq 'NotInstalled') -and
        ($log.Count -eq 0)
    )

    $res = @(Set-ServiceOptimization -Targets $serviceTargets -IsAdmin $true -GetServiceFn $getFn -SetStartTypeFn $setFn -StopServiceFn $stopFn -StartServiceFn $startFn)
    Check 'service optimize sets StartType before stopping, disables both, skips missing' (
        ($res[0].Action -eq 'Changed') -and
        ($res[1].Action -eq 'Changed') -and
        ($res[2].Action -eq 'NotInstalled') -and
        ($fakeServices['SvcA'].Status -eq 'Stopped') -and
        ($fakeServices['SvcA'].StartType -eq 'Disabled') -and
        ($fakeServices['SvcB'].StartType -eq 'Disabled') -and
        (($log -join ',') -eq 'set:SvcA=Disabled,stop:SvcA,set:SvcB=Disabled')
    )

    $log.Clear()
    $res = @(Set-ServiceOptimization -Targets $serviceTargets -IsAdmin $false -GetServiceFn $getFn -SetStartTypeFn $setFn -StopServiceFn $stopFn -StartServiceFn $startFn)
    Check 'service non-admin sees already-optimized services as Unchanged' (
        ($res[0].Action -eq 'Unchanged') -and
        ($res[1].Action -eq 'Unchanged') -and
        ($log.Count -eq 0)
    )

    $res = @(Set-ServiceOptimization -Targets $serviceTargets -IsAdmin $true -Revert -DryRun -GetServiceFn $getFn -SetStartTypeFn $setFn -StopServiceFn $stopFn -StartServiceFn $startFn)
    Check 'service revert dry-run plans changes without mutating' (
        ($res[0].Action -eq 'Planned') -and
        ($res[1].Action -eq 'Planned') -and
        ($log.Count -eq 0)
    )

    $res = @(Set-ServiceOptimization -Targets $serviceTargets -IsAdmin $true -Revert -GetServiceFn $getFn -SetStartTypeFn $setFn -StopServiceFn $stopFn -StartServiceFn $startFn)
    Check 'service revert sets StartType before starting SvcA and keeps SvcB stopped' (
        ($res[0].Action -eq 'Changed') -and
        ($res[1].Action -eq 'Changed') -and
        ($fakeServices['SvcA'].Status -eq 'Running') -and
        ($fakeServices['SvcA'].StartType -eq 'Automatic') -and
        ($fakeServices['SvcB'].Status -eq 'Stopped') -and
        ($fakeServices['SvcB'].StartType -eq 'Automatic') -and
        (($log -join ',') -eq 'set:SvcA=Automatic,start:SvcA,set:SvcB=Automatic')
    )

    $log.Clear()
    $res = @(Set-ServiceOptimization -Targets $serviceTargets -IsAdmin $true -Revert -GetServiceFn $getFn -SetStartTypeFn $setFn -StopServiceFn $stopFn -StartServiceFn $startFn)
    Check 'service revert is idempotent' (
        ($res[0].Action -eq 'Unchanged') -and
        ($res[1].Action -eq 'Unchanged') -and
        ($log.Count -eq 0)
    )

    # 11. Subprocess -DryRun and -Revert -DryRun smoke tests under current PowerShell host
    $hostExe = (Get-Process -Id $PID).Path
    # Windows PowerShell 5.1 turns stderr from an exe into an error record when ErrorActionPreference is Stop.
    $ErrorActionPreference = 'Continue'
    $outOpt = & $hostExe -NoProfile -ExecutionPolicy Bypass -File $scriptPath -DryRun 2>&1 | Out-String
    $codeOpt = $LASTEXITCODE
    $outRev = & $hostExe -NoProfile -ExecutionPolicy Bypass -File $scriptPath -Revert -DryRun 2>&1 | Out-String
    $codeRev = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'

    Check 'subprocess -DryRun exits 0 with header output' (($codeOpt -eq 0) -and ($outOpt -match 'Windows optimization: optimize \(dry-run\)'))
    Check 'subprocess -Revert -DryRun exits 0 with header output' (($codeRev -eq 0) -and ($outRev -match 'Windows optimization: revert \(dry-run\)'))
} finally {
    Remove-Item -LiteralPath $testRegRoot -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $testDir -Recurse -Force -ErrorAction SilentlyContinue
}

if ($failures -gt 0) {
    Write-Host "$failures failure(s)"
    exit 1
}
Write-Host 'All tests passed'
exit 0
