# Checks that Windows is set up as expected. Exits 1 if anything is wrong.
# TODO lines are manual steps still to do and do not count as failures.
# Keep this file ASCII: Windows PowerShell 5.1 misreads UTF-8 without a BOM.
$ErrorActionPreference = 'Continue'
Set-Location $HOME

$script:Failures = 0
$GitBash = 'C:\Program Files\Git\bin\bash.exe'
$GpgFingerprint = '7AF93B4735CF2AAC930EF5CD78324D99D34D3111'

function Pass([string]$Name) { Write-Host "PASS $Name" }
function Fail([string]$Name) { Write-Host "FAIL $Name"; $script:Failures++ }
function Todo([string]$Name) { Write-Host "TODO $Name" }
function Check([string]$Name, [scriptblock]$Test) {
    $ok = $false
    try { $ok = [bool](& $Test) } catch { $ok = $false }
    if ($ok) { Pass $Name } else { Fail $Name }
}

function Read-JsonObjectStrict([string]$FilePath) {
    $item = Get-Item -LiteralPath $FilePath -Force -ErrorAction Stop
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.PSIsContainer) { return $null }
    $raw = Get-Content -Raw -LiteralPath $FilePath -ErrorAction Stop
    if ($null -eq $raw) { return $null }
    $trimmed = $raw.TrimStart([char]0xFEFF).Trim()
    if (-not $trimmed.StartsWith('{') -or -not $trimmed.EndsWith('}')) { return $null }
    $parsed = @(ConvertFrom-Json -InputObject $trimmed -ErrorAction Stop)
    if ($parsed.Count -ne 1 -or $parsed[0] -isnot [System.Management.Automation.PSCustomObject]) { return $null }
    return $parsed[0]
}

function Test-NoModularity([string]$ClaudeDir) {
    try {
        $settingsPath = Join-Path $ClaudeDir 'settings.json'
        if (Test-Path -LiteralPath $settingsPath) {
            $cfg = Read-JsonObjectStrict $settingsPath
            if ($null -eq $cfg) { return $false }
            if ($null -ne $cfg.PSObject.Properties['enabledPlugins'] -and $null -ne $cfg.enabledPlugins) {
                if ($cfg.enabledPlugins -isnot [System.Management.Automation.PSCustomObject] -or $null -ne $cfg.enabledPlugins.PSObject.Properties['modularity@vladikk-modularity']) { return $false }
            }
            if ($null -ne $cfg.PSObject.Properties['extraKnownMarketplaces'] -and $null -ne $cfg.extraKnownMarketplaces) {
                if ($cfg.extraKnownMarketplaces -isnot [System.Management.Automation.PSCustomObject] -or $null -ne $cfg.extraKnownMarketplaces.PSObject.Properties['vladikk-modularity']) { return $false }
            }
        }
        $installedPath = Join-Path $ClaudeDir 'plugins\installed_plugins.json'
        if (Test-Path -LiteralPath $installedPath) {
            $inst = Read-JsonObjectStrict $installedPath
            if ($null -eq $inst) { return $false }
            if ($null -ne $inst.PSObject.Properties['plugins'] -and $null -ne $inst.plugins) {
                if ($inst.plugins -isnot [System.Management.Automation.PSCustomObject] -or $null -ne $inst.plugins.PSObject.Properties['modularity@vladikk-modularity']) { return $false }
            }
        }
        $knownPath = Join-Path $ClaudeDir 'plugins\known_marketplaces.json'
        if (Test-Path -LiteralPath $knownPath) {
            $known = Read-JsonObjectStrict $knownPath
            if ($null -eq $known) { return $false }
            if ($null -ne $known.PSObject.Properties['vladikk-modularity']) { return $false }
        }
        foreach ($rel in 'plugins\cache\vladikk-modularity', 'plugins\marketplaces\vladikk-modularity', 'plugins\data\modularity-vladikk-modularity', 'plugins\.install-manifests\modularity@vladikk-modularity.json') {
            if (Test-Path -LiteralPath (Join-Path $ClaudeDir $rel)) { return $false }
        }
        return $true
    } catch {
        return $false
    }
}

foreach ($tool in 'git', 'gpg', 'mise', 'winget', 'pwsh') {
    Check "command: $tool" { Get-Command $tool -ErrorAction Stop }
}
Check 'Git Bash' { Test-Path $GitBash }
Check 'aws (winget)' { Get-Command aws -ErrorAction Stop }
Check 'gcloud (winget)' { Get-Command gcloud -ErrorAction Stop }

$lockPath = Join-Path $HOME '.config\mise\mise.lock'
$locked = @{}
$name = $null
foreach ($line in Get-Content $lockPath) {
    if ($line -match '^\[\[tools\.(.+)\]\]$') { $name = $Matches[1].Trim('"') }
    elseif ($line -match '^version = "(.+)"$' -and $name) { $locked[$name] = $Matches[1]; $name = $null }
}
$current = @{}
foreach ($line in (& mise ls --current 2>$null)) {
    $fields = -split $line
    if ($fields.Count -ge 2) { $current[$fields[0]] = $fields[1] }
}
foreach ($tool in ($locked.Keys | Sort-Object)) {
    if ($tool -in 'aws-cli', 'codex') { continue }
    Check "mise: $tool $($locked[$tool])" { $current[$tool] -eq $locked[$tool] }
}

# Claude Code and Codex rewrite these files themselves. The hook registration is checked below.
# A failed status prints nothing, so the exit code is checked too.
Check 'chezmoi: no differences' {
    $status = & mise exec chezmoi -- chezmoi status --exclude=scripts 2>$null
    ($LASTEXITCODE -eq 0) -and -not ($status | Where-Object { $_ -notmatch '(\.claude/settings\.json|\.codex/config\.toml)$' })
}

Check 'gh extension: gh-stack' {
    & mise exec gh -- gh stack --version 2>$null | Out-Null
    $LASTEXITCODE -eq 0
}

Check 'git: commit signing on' { (& git config --global commit.gpgsign) -eq 'true' }
Check 'git: gpg.program has no path' { (& git config --global gpg.program) -eq 'gpg' }
Check 'git: signing key set' { (& git config --global user.signingkey) -eq $GpgFingerprint.Substring(24) }
Check 'git: old misspelled key removed' { -not (& git config --global user.signinkey) }
Check 'git: global hooksPath configured' { (& git config --global core.hooksPath) -eq '~/.config/git/hooks' }
Check 'git: global pre-push hook present' { Test-Path -LiteralPath (Join-Path $HOME '.config\git\hooks\pre-push') }

if (& gpg --list-secret-keys $GpgFingerprint 2>$null) {
    Pass 'GPG signing key'
} else {
    Todo 'GPG signing key: restore it, see docs/gpg.md'
}

$opTokens = @(Get-Item -Path (Join-Path $HOME '.config\op-run\token.gpg'), (Join-Path $HOME '.config\op-run\tokens\*.gpg') -ErrorAction SilentlyContinue)
if ($opTokens.Count -gt 0) {
    Pass '1Password service account token'
    foreach ($file in $opTokens) {
        if ($file.Length -eq 0) { Todo "1Password token is empty: $($file.FullName) (store it again with op-run --set-token)" }
    }
} else {
    Todo '1Password service account token: run op-run --set-token, see docs/secrets.md'
}
Check 'op-run on PATH' { Get-Command op-run.cmd -ErrorAction Stop }
Check 'jigu resolves to .local\bin\jigu.cmd in PowerShell' {
    $cmd = Get-Command jigu -ErrorAction Stop
    $cmd.Source -eq (Join-Path $HOME '.local\bin\jigu.cmd')
}
Check 'jigu resolves to .local\bin\jigu in Git Bash' {
    $hit = (& $GitBash -lc 'command -v jigu' 2>$null | Out-String).Trim()
    $hit -match '/\.local/bin/jigu$'
}
Check 'jigu.cmd propagates non-zero exit code' {
    & cmd.exe /c (Join-Path $HOME '.local\bin\jigu.cmd') __doctor_probe__ *> $null
    $LASTEXITCODE -eq 2
}

$settings = Get-Content -Raw (Join-Path $HOME '.claude\settings.json') | ConvertFrom-Json
$hookCommand = $settings.hooks.PreToolUse[0].hooks[0].command
Check 'Claude settings: hook registered' { $hookCommand -match 'block-signing-bypass' }
Check 'Claude settings: jigu-guard registered' {
    ($settings.hooks.SessionStart[1].hooks[0].command -match 'jigu-guard') -and
    ($settings.hooks.PreToolUse[1].hooks[0].command -match 'jigu-guard')
}

$codexHooks = Get-Content -Raw (Join-Path $HOME '.codex\hooks.json') | ConvertFrom-Json
Check 'Codex hooks: usage-log SessionStart registered' { $codexHooks.hooks.SessionStart[0].hooks[0].command -match 'usage-log' }
Check 'Codex hooks: jigu-guard registered' {
    ($codexHooks.hooks.SessionStart[1].hooks[0].command -match 'jigu-guard') -and
    ($codexHooks.hooks.PreToolUse[1].hooks[0].command -match 'jigu-guard')
}
Check 'Codex hooks: hook registered' { $codexHooks.hooks.PreToolUse[0].hooks[0].command -match 'block-signing-bypass' }
Check 'Codex hooks: ja-style hook registered' { $codexHooks.hooks.PostToolUse[0].hooks[0].command -match 'ja-style' }

$agyHooks = Get-Content -Raw (Join-Path $HOME '.gemini\config\hooks.json') | ConvertFrom-Json
Check 'Antigravity hooks: hook registered' { $agyHooks.'block-signing-bypass'.PreToolUse[0].hooks[0].command -match 'block-signing-bypass' }
Check 'Antigravity hooks: jigu-guard registered' {
    ($agyHooks.'jigu-guard'.PreToolUse[0].hooks[0].command -match 'jigu-guard') -and
    ($agyHooks.'jigu-guard'.PreInvocation[0].command -match 'jigu-guard')
}
Check 'Antigravity hooks: ja-style hook registered' {
    ($agyHooks.'ja-style'.PostToolUse[0].hooks[0].command -match 'ja-style') -and
    ($agyHooks.'ja-style'.PreInvocation[0].command -match 'ja-style')
}
$chezmoiData = (& chezmoi data --format json 2>$null | Out-String) | ConvertFrom-Json
$isWork = ($chezmoiData.work -eq $true)
if (-not $isWork) {
    $t3AgyBase = Join-Path $HOME '.t3\userdata\providers\antigravity'
    if (Test-Path -LiteralPath $t3AgyBase) {
        foreach ($profile in Get-ChildItem -LiteralPath $t3AgyBase -Directory -ErrorAction SilentlyContinue) {
            $dst = Join-Path $profile.FullName 'config\hooks.json'
            Check "T3 Antigravity hooks synced ($($profile.Name.Substring(0, [Math]::Min(8, $profile.Name.Length))))" {
                (Test-Path -LiteralPath $dst) -and ((Get-Content -Raw -LiteralPath $dst) -eq (Get-Content -Raw -LiteralPath (Join-Path $HOME '.gemini\config\hooks.json')))
            }
        }
    }
    $t3Toml = Get-Content -Raw (Join-Path $HOME 'dotfiles\home\.chezmoidata\t3code.toml')
    if ($t3Toml -match 'version = "([^"]+)"') {
        $t3Pinned = $Matches[1]
        Check "T3 Code ($t3Pinned)" {
            $out = (& (Join-Path $HOME '.local\bin\t3.cmd') --version 2>$null | Out-String).Trim()
            $out -match "v?$([regex]::Escape($t3Pinned))$"
        }
    }
    $cuaToml = Get-Content -Raw (Join-Path $HOME 'dotfiles\home\.chezmoidata\cua_driver.toml')
    if ($cuaToml -match 'version = "([^"]+)"') {
        $cuaPinned = $Matches[1]
        Check "Cua Driver ($cuaPinned)" {
            $cuaExe = Join-Path $env:LOCALAPPDATA 'Programs\Cua\cua-driver\bin\cua-driver.exe'
            $out = (& $cuaExe --version 2>$null | Out-String).Trim()
            $out -match "v?$([regex]::Escape($cuaPinned))$"
        }
    }
}

function Invoke-Hook([string]$Json) {
    $Json | & $GitBash -c $hookCommand
}
Check 'hook denies a bypass' {
    (Invoke-Hook '{"tool_name":"Bash","tool_input":{"command":"git commit --no-gpg-sign"}}') -match 'deny'
}
Check 'hook allows a normal command' {
    -not (Invoke-Hook '{"tool_name":"Bash","tool_input":{"command":"git status"}}')
}
Check 'hook denies an Antigravity bypass' {
    (Invoke-Hook '{"toolCall":{"name":"run_command","args":{"CommandLine":"git commit --no-gpg-sign"}}}') -match '"decision":"deny"'
}
Check 'hook allows a normal Antigravity command' {
    (Invoke-Hook '{"toolCall":{"name":"run_command","args":{"CommandLine":"git status"}}}') -eq '{"decision":"allow"}'
}
$jaStyleCommand = $settings.hooks.PostToolUse[0].hooks[0].command
Check 'Claude settings: ja-style hook registered' { $jaStyleCommand -match 'ja-style' }
Check 'ja-style hook runs' {
    '{"tool_input":{"file_path":"/dev/null"},"tool_response":{"structuredPatch":[]}}' | & $GitBash -c $jaStyleCommand
    $LASTEXITCODE -eq 0
}
$jiguGuardBin = Join-Path $HOME '.agents\hooks\jigu-guard.exe'
Check 'jigu-guard binary exists' { Test-Path -LiteralPath $jiguGuardBin }
Check 'jigu-guard allows a normal command' {
    $out = '{"tool_name":"Bash","tool_input":{"command":"git status"}}' | & $jiguGuardBin
    ($LASTEXITCODE -eq 0) -and (-not $out)
}
Check 'jigu-guard allows a normal Antigravity command' {
    $out = '{"toolCall":{"name":"run_command","args":{"CommandLine":"git status"}}}' | & $jiguGuardBin
    ($LASTEXITCODE -eq 0) -and ($out -eq '{"decision":"allow"}')
}

$expectedGo = $locked['go']
Check "Git Bash login shell uses Go $expectedGo" {
    (& $GitBash -lc 'go version') -match [regex]::Escape("go$expectedGo")
}
Check "pwsh uses Go $expectedGo" {
    (& pwsh -NoLogo -Command 'go version') -match [regex]::Escape("go$expectedGo")
}

if ($isWork) {
    $scopePath = Join-Path $HOME '.config\dotfiles\scope'
    Check 'work: scope is work' {
        (Test-Path -LiteralPath $scopePath) -and ((Get-Content -Raw -LiteralPath $scopePath).Trim() -eq 'work')
    }
    Check 'work: knowledge-capture and frontier-watch excluded' {
        -not (Test-Path -LiteralPath (Join-Path $HOME '.agents\skills\knowledge-capture')) -and
        -not (Test-Path -LiteralPath (Join-Path $HOME '.claude\skills\knowledge-capture')) -and
        -not (Test-Path -LiteralPath (Join-Path $HOME '.agents\skills\frontier-watch')) -and
        -not (Test-Path -LiteralPath (Join-Path $HOME '.claude\skills\frontier-watch'))
    }
    Check 'work: modularity plugin excluded' {
        Test-NoModularity (Join-Path $HOME '.claude')
    }
    Check 'work: dotfiles pushurl is no_push' {
        ((& git -C (Join-Path $HOME 'dotfiles') remote get-url --push origin 2>$null | Out-String).Trim()) -eq 'no_push'
    }
    Check 'work: personal repos absent' {
        -not (Test-Path -LiteralPath (Join-Path $HOME 'work\blog\marulabs-knowledge')) -and
        -not (Test-Path -LiteralPath (Join-Path $HOME '.local\state\harness\.git')) -and
        -not (Test-Path -LiteralPath (Join-Path $HOME '.local\state\harness-work\.git'))
    }
}

# A scheduled restore test has nobody watching it, so its result is reported here.
$restoreResult = Join-Path $env:LOCALAPPDATA 'dotfiles-lab\restore-test.json'
if (Test-Path -LiteralPath $restoreResult) {
    $restore = Get-Content -Raw -LiteralPath $restoreResult | ConvertFrom-Json
    $restoreAge = ((Get-Date) - [datetime]$restore.time).Days
    if (-not $restore.passed) {
        Todo "restore test failed $restoreAge day(s) ago: see $env:LOCALAPPDATA\dotfiles-lab\restore-test.log"
    } elseif ($restoreAge -gt 45) {
        Todo "restore test is $restoreAge days old: run lab\lab.ps1 restore-test"
    } else {
        Pass "restore test passed $restoreAge day(s) ago"
    }
} else {
    Todo 'restore test: run lab\lab.ps1 restore-test'
}

Write-Host ''
if ($script:Failures -gt 0) {
    Write-Host "$script:Failures problem(s) found"
    exit 1
}
Write-Host 'No problems found'
exit 0
