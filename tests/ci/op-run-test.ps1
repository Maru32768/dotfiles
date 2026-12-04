# Tests op-run.ps1 and op-run.cmd (home/dot_local/bin) with fake gpg and op. No network, no keys.
# Keep this file ASCII: Windows PowerShell 5.1 misreads UTF-8 without a BOM.
#
#   pwsh -File tests\ci\op-run-test.ps1
$ErrorActionPreference = 'Stop'

$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).ProviderPath
$script = Join-Path $root 'home\dot_local\bin\op-run.ps1'
$shim = Join-Path $root 'home\dot_local\bin\op-run.cmd'
$work = Join-Path ([System.IO.Path]::GetTempPath()) "op-run-test-$PID"
$bin = Join-Path $work 'bin'
New-Item -ItemType Directory -Force -Path $bin | Out-Null
$failures = 0

function Pass([string]$Name) { Write-Host "PASS $Name" }
function Fail([string]$Name) { Write-Host "FAIL $Name"; $script:failures++ }
function Check([string]$Name, [bool]$Ok) { if ($Ok) { Pass $Name } else { Fail $Name } }

$token = "ops_eyJzaWduSW5BZGRyZXNzIjoibXkuMXBhc3N3b3JkLmNvbSJ9-_$PID"
$vaultToken = "ops_eyJ2YXVsdCI6InZhdWx0In0-_$PID"
New-Item -ItemType Directory -Force -Path (Join-Path $work 'tokens\sub') | Out-Null
Set-Content -LiteralPath (Join-Path $work 'token.gpg') -Value $token
Set-Content -LiteralPath (Join-Path $work 'tokens\noodlemap.gpg') -Value $vaultToken
# Token files outside tokens\ that a dangerous vault name could reach
Set-Content -LiteralPath (Join-Path $work 'x.gpg') -Value $vaultToken
Set-Content -LiteralPath (Join-Path $work 'tokens\sub\x.gpg') -Value $vaultToken
# Decrypting returns the content of the file, or FAKE_TOKEN when it is set
# Encrypting writes the input as is to --output
Set-Content -LiteralPath (Join-Path $bin 'gpg.cmd') -Encoding Ascii -Value @'
@echo off
if "%3"=="--encrypt" findstr "^" >"%~7" & exit /b 0
if defined FAKE_TOKEN (echo %FAKE_TOKEN%) else (type "%~3")
'@
# Fails when the token is wrong, and records the token. Each vault id has a directory of items; records the vault it was asked for.
# The real op also reads its standard input, so this one reads it all.
Set-Content -LiteralPath (Join-Path $bin 'op.cmd') -Encoding Ascii -Value @"
@echo off
rem The commands --create-token runs with your own account, recorded in order. They prompt on the console, so they do not read the standard input
if "%1 %2"=="account list" if defined FAKE_LIST_FAIL exit /b 1
if "%1 %2"=="account list" (if defined FAKE_ACCOUNTS (type "%FAKE_ACCOUNTS%") else (echo []))& exit /b 0
if "%1 %2"=="account add" >>"$work\op-log" echo account add& exit /b 0
rem Signing out and forgetting fail without a record while a service account token is set
if "%1 %2"=="account forget" if defined OP_SERVICE_ACCOUNT_TOKEN exit /b 5
if "%1"=="signout" if defined OP_SERVICE_ACCOUNT_TOKEN exit /b 5
if "%1 %2"=="account forget" >>"$work\op-log" echo account forget& exit /b 0
if "%1"=="signout" >>"$work\op-log" echo signout& exit /b 0
if "%1 %2"=="signin --raw" (
  >>"$work\op-log" echo signin
  if defined FAKE_SESSION (echo %FAKE_SESSION%) else (echo sess)
  exit /b 0
)
rem exit /b inside a parenthesized block can lose its code, so these checks stay on their own lines
if "%1 %2"=="service-account create" >>"$work\op-log" echo create
if "%1 %2"=="service-account create" if defined OP_SERVICE_ACCOUNT_TOKEN exit /b 5
if "%1 %2"=="service-account create" if not "%3 %5 %7"=="%COMPUTERNAME%-xai xai:read_items sess" if not "%3 %5 %7"=="%COMPUTERNAME%-grok grok:read_items sess" exit /b 5
rem grok gets another token, so a token stored for the wrong vault shows
if "%1 %2"=="service-account create" if "%5"=="grok:read_items" echo ${vaultToken}g& exit /b 0
if "%1 %2"=="service-account create" echo $vaultToken& exit /b 0
findstr "^" >nul
if not "%OP_SERVICE_ACCOUNT_TOKEN%"=="$token" if not "%OP_SERVICE_ACCOUNT_TOKEN%"=="$vaultToken" exit /b 1
>"$work\used-token" echo %OP_SERVICE_ACCOUNT_TOKEN%
if "%1 %2"=="vault list" type "%FAKE_VAULTS%" & exit /b 0
rem v-noodlemap is read with the token of the vault, the others with the token of the machine
if "%1 %2"=="item list" if "%4"=="v-noodlemap" if not "%OP_SERVICE_ACCOUNT_TOKEN%"=="$vaultToken" exit /b 1
if "%1 %2"=="item list" if not "%4"=="v-noodlemap" if not "%OP_SERVICE_ACCOUNT_TOKEN%"=="$token" exit /b 1
if "%1 %2"=="item list" (
  >"$work\requested-vault" echo %4
  type "$work\items\%4\list.json"
  exit /b 0
)
if "%1 %2"=="item get" if "%3"=="broken" exit /b 1
if "%1 %2"=="item get" type "$work\items\%5\%3.json" & exit /b 0
exit /b 4
"@
function Write-Json([string]$Path, $Value) {
    ConvertTo-Json -InputObject $Value -Depth 4 -EscapeHandling EscapeNonAscii | Set-Content -LiteralPath $Path -Encoding Ascii
    return $Path
}
# Each item is @(title, concealed values...)
function Write-Item([string]$VaultId, [object[]]$Items) {
    $dir = Join-Path $work "items\$VaultId"
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $list = @()
    for ($i = 0; $i -lt $Items.Count; $i++) {
        $title = $Items[$i][0]
        $fields = @(@{ id = 'username'; type = 'STRING'; value = 'someone' }) +
            @($Items[$i] | Select-Object -Skip 1 | ForEach-Object { @{ type = 'CONCEALED'; value = $_ } })
        Write-Json (Join-Path $dir "i$i.json") @{ id = "i$i"; title = $title; fields = $fields } | Out-Null
        $list += @{ id = "i$i"; title = $title }
    }
    Write-Json (Join-Path $dir 'list.json') $list | Out-Null
}
$vaults = Write-Json (Join-Path $work 'vaults.json') @(@{ id = 'v-noodlemap'; name = 'noodlemap' }, @{ id = 'v-lattice'; name = 'lattice' },
    @{ id = 'v-bad'; name = 'bad' }, @{ id = 'v-dupkey'; name = 'dupkey' }, @{ id = 'v-none'; name = 'none' }, @{ id = 'v-two'; name = 'two' },
    @{ id = 'v-broken'; name = 'broken' }, @{ id = 'v-optoken'; name = 'optoken' }, @{ id = 'v-nltitle'; name = 'nltitle' },
    @{ id = 'v-kelvin'; name = 'kelvin' })
$vaultsDup = Write-Json (Join-Path $work 'vaults-dup.json') @(@{ id = 'v-a'; name = 'dup' }, @{ id = 'v-b'; name = 'dup' })
Write-Item 'v-noodlemap' @(@('CLOUDFLARE_API_TOKEN', 'cf value'), @('MULTI', 'a b = c'), @('EMPTY_EXTRA', 'kept', ''))
Write-Item 'v-lattice' @(, @('LATTICE', 'l'))
Write-Item 'v-bad' @(, @('BAD=NAME', 'x'))
Write-Item 'v-dupkey' @(@('A', '1'), @('a', '2'))
Write-Item 'v-none' @(, @('NOTHING'))
Write-Item 'v-two' @(, @('TWO', 'a', 'b'))
# A vault may hold another service account token for the command itself
Write-Item 'v-optoken' @(, @('OP_SERVICE_ACCOUNT_TOKEN', 'token for the command'))
# A title that ends with a newline is not a valid name either
Write-Item 'v-nltitle' @(, @("FOO`n", 'x'))
# Ignoring case, [A-Za-z] in .NET also matches the Kelvin sign (U+212A)
Write-Item 'v-kelvin' @(, @("$([char]0x212A)EY", 'x'))
# The fake op fails to get the item with the id broken
Write-Item 'v-broken' @(, @('GOOD', 'g'))
Write-Json (Join-Path $work 'items\v-broken\list.json') @(@{ id = 'i0'; title = 'GOOD' }, @{ id = 'broken'; title = 'BROKEN' }) | Out-Null
$printEnv = Join-Path $work 'printenv.ps1'
Set-Content -LiteralPath $printEnv -Value @'
$caller = if ($null -eq $env:OP_SERVICE_ACCOUNT_TOKEN) { 'unset' } else { $env:OP_SERVICE_ACCOUNT_TOKEN }
Write-Output "$env:CLOUDFLARE_API_TOKEN|$env:MULTI|$env:EMPTY_EXTRA|$caller|$($args -join ',')"
'@
$marker = Join-Path $work 'ran'
$touch = @('pwsh', '-NoProfile', '-Command', "New-Item -ItemType File -Path '$marker' | Out-Null")

$savedPath = $env:Path
$env:Path = "$bin;$env:Path"
$env:OP_RUN_TOKEN_FILE = Join-Path $work 'token.gpg'
$env:FAKE_VAULTS = $vaults

function Invoke-OpRun([string[]]$Arguments) {
    $output = & pwsh -NoProfile -ExecutionPolicy Bypass -File $script @Arguments 2>$null
    return @{ Code = $LASTEXITCODE; Output = ($output -join "`n") }
}
# Runs the command with the given vault, and reports whether it failed without running the command
function Test-FailsWithoutRunning([string]$Vault) {
    Remove-Item -LiteralPath $marker -ErrorAction SilentlyContinue
    $r = Invoke-OpRun (@($Vault, '--') + $touch)
    return ($r.Code -ne 0 -and -not (Test-Path -LiteralPath $marker))
}

try {
    $r = Invoke-OpRun @('noodlemap', '--', 'pwsh', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $printEnv, 'x y', 'z')
    Check 'concealed values reach the command, empty ones are not counted, arguments stay intact' ($r.Output -ceq 'cf value|a b = c|kept|unset|x y,z')
    Check 'the vault name is resolved to its id' ((Get-Content -LiteralPath (Join-Path $work 'requested-vault')).Trim() -eq 'v-noodlemap')
    $usedToken = Join-Path $work 'used-token'
    Check 'the token of the vault is used when there is one' ((Get-Content -LiteralPath $usedToken).Trim() -ceq $vaultToken)
    $r = Invoke-OpRun @('lattice', '--', 'pwsh', '-NoProfile', '-Command', 'exit 0')
    Check 'the token of the machine is used when the vault has none' ($r.Code -eq 0 -and (Get-Content -LiteralPath $usedToken).Trim() -ceq $token)
    $r = Invoke-OpRun @('--list', 'noodlemap')
    Check '--list uses the token of the vault too' ($r.Code -eq 0 -and (Get-Content -LiteralPath $usedToken).Trim() -ceq $vaultToken)
    # noodlemap is read with its own token and lattice with the token of the machine
    $r = Invoke-OpRun @('noodlemap,lattice', '--', 'pwsh', '-NoProfile', '-Command', 'Write-Output "$env:CLOUDFLARE_API_TOKEN|$env:LATTICE"')
    Check 'comma-separated vaults are each read with their own token' ($r.Output -ceq 'cf value|l')
    # Typed in PowerShell, noodlemap,lattice reaches the script as an array, not as one string
    $listed = (& $script --list noodlemap,lattice 2>$null) -join ','
    Check 'run in the caller process, a comma-separated list of vaults works for --list' ($listed -ceq 'CLOUDFLARE_API_TOKEN,EMPTY_EXTRA,LATTICE,MULTI')
    $listed = (& $script noodlemap,lattice -- pwsh -NoProfile -Command 'Write-Output "$env:CLOUDFLARE_API_TOKEN|$env:LATTICE"' 2>$null) -join ','
    Check 'run in the caller process, a comma-separated list of vaults works for a command' ($listed -ceq 'cf value|l')
    $r = Invoke-OpRun @('--list', 'lattice,noodlemap')
    Check '--list accepts several vaults' ($r.Output -ceq "CLOUDFLARE_API_TOKEN`nEMPTY_EXTRA`nLATTICE`nMULTI")
    Remove-Item -LiteralPath $marker -ErrorAction SilentlyContinue
    $err = (& pwsh -NoProfile -ExecutionPolicy Bypass -File $script @(@('noodlemap,noodlemap', '--') + $touch) 2>&1) -join "`n"
    Check 'an item name found in two vaults fails with that reason, and the command does not run' (
        $LASTEXITCODE -ne 0 -and $err -like '*more than one vault has an item with the same name*' -and -not (Test-Path -LiteralPath $marker))
    foreach ($name in @('lattice,', ',lattice', 'lattice,,noodlemap', 'lattice,..\x')) {
        Remove-Item -LiteralPath $marker -ErrorAction SilentlyContinue
        $err = (& pwsh -NoProfile -ExecutionPolicy Bypass -File $script @(@($name, '--') + $touch) 2>&1) -join "`n"
        Check "an empty or unsafe vault name in a list ($name) fails, and the command does not run" (
            $LASTEXITCODE -ne 0 -and $err -like '*vault name has characters*' -and -not (Test-Path -LiteralPath $marker))
    }
    foreach ($name in @('..', '..\x', '../x', 'sub\x', 'sub/x', '.hidden')) {
        Remove-Item -LiteralPath $marker -ErrorAction SilentlyContinue
        $err = (& pwsh -NoProfile -ExecutionPolicy Bypass -File $script @(@($name, '--') + $touch) 2>&1) -join "`n"
        Check "a vault name unsafe as a path ($name) fails with that reason, and the command does not run" (
            $LASTEXITCODE -ne 0 -and $err -like '*vault name has characters*' -and -not (Test-Path -LiteralPath $marker))
        $err = (& pwsh -NoProfile -ExecutionPolicy Bypass -File $script --list $name 2>&1) -join "`n"
        Check "--list refuses a vault name unsafe as a path ($name)" ($LASTEXITCODE -ne 0 -and $err -like '*vault name has characters*')
    }

    $env:OP_SERVICE_ACCOUNT_TOKEN = 'caller-token'
    $r = Invoke-OpRun @('noodlemap', 'pwsh', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $printEnv)
    Remove-Item Env:OP_SERVICE_ACCOUNT_TOKEN
    Check 'works without --' ($r.Output -like 'cf value|*')
    Check 'neither the token nor the caller token reaches the command' ($r.Output -like '*|unset|*' -and $r.Output -notlike "*$token*" -and $r.Output -notlike "*$vaultToken*")

    $r = Invoke-OpRun @('noodlemap', '--', 'pwsh', '-NoProfile', '-Command', 'exit 7')
    Check 'the exit code of the command is returned' ($r.Code -eq 7)

    $piped = ('piped input' | & pwsh -NoProfile -ExecutionPolicy Bypass -File $script noodlemap -- pwsh -NoProfile -Command '[Console]::In.ReadToEnd().Trim()' 2>$null) -join "`n"
    Check 'the standard input goes to the command, not to op' ($piped -ceq 'piped input')

    # From PowerShell, op-run.ps1 runs in the caller's own process
    $env:OP_SERVICE_ACCOUNT_TOKEN = 'caller-token'
    $env:MULTI = 'caller multi'
    & $script noodlemap -- pwsh -NoProfile -Command 'exit 7' 2>$null
    Check 'run in the caller process, the exit code of the command is returned' ($LASTEXITCODE -eq 7)
    Check 'run in the caller process, the secrets are gone and the caller variables are back afterwards' (
        -not (Test-Path Env:CLOUDFLARE_API_TOKEN) -and $env:MULTI -ceq 'caller multi' -and $env:OP_SERVICE_ACCOUNT_TOKEN -ceq 'caller-token')
    try { & $script noodlemap -- no-such-command-for-op-run 2>$null } catch { }
    Check 'run in the caller process, a command that cannot start leaves no secrets behind' (
        -not (Test-Path Env:CLOUDFLARE_API_TOKEN) -and $env:OP_SERVICE_ACCOUNT_TOKEN -ceq 'caller-token')
    & $script --list noodlemap 2>$null | Out-Null
    Check 'run in the caller process, --list leaves the caller token in place' ($env:OP_SERVICE_ACCOUNT_TOKEN -ceq 'caller-token')
    & $script optoken -- pwsh -NoProfile -Command 'exit 0' 2>$null
    Check 'run in the caller process, an item named OP_SERVICE_ACCOUNT_TOKEN does not replace the caller token afterwards' ($env:OP_SERVICE_ACCOUNT_TOKEN -ceq 'caller-token')
    Remove-Item Env:OP_SERVICE_ACCOUNT_TOKEN, Env:MULTI, Env:CLOUDFLARE_API_TOKEN, Env:EMPTY_EXTRA -ErrorAction SilentlyContinue
    & $script broken -- pwsh -NoProfile -Command 'exit 0' 2>$null
    Check 'run in the caller process, a failing op leaves no token behind' (-not (Test-Path Env:OP_SERVICE_ACCOUNT_TOKEN))

    $r = Invoke-OpRun @('--list', 'noodlemap')
    Check '--list prints only the names' ($r.Output -ceq "CLOUDFLARE_API_TOKEN`nEMPTY_EXTRA`nMULTI")

    $shimOutput = (& cmd /c "`"$shim`" noodlemap -- pwsh -NoProfile -ExecutionPolicy Bypass -File `"$printEnv`" `"x y`" z" 2>$null) -join "`n"
    Check 'op-run.cmd passes -- and quoted arguments through cmd' ($shimOutput -ceq 'cf value|a b = c|kept|unset|x y,z')
    & cmd /c "`"$shim`" noodlemap -- pwsh -NoProfile -Command `"exit 7`"" 2>$null | Out-Null
    Check 'op-run.cmd returns the exit code of the command' ($LASTEXITCODE -eq 7)

    Check 'an unknown vault fails, and the command does not run' (Test-FailsWithoutRunning 'nope')
    Check 'vault names are compared case-sensitively' (Test-FailsWithoutRunning 'NOODLEMAP')

    Remove-Item -LiteralPath $marker -ErrorAction SilentlyContinue
    $env:FAKE_VAULTS = $vaultsDup
    $err = (& pwsh -NoProfile -ExecutionPolicy Bypass -File $script @(@('dup', '--') + $touch) 2>&1) -join "`n"
    $env:FAKE_VAULTS = $vaults
    Check 'two vaults with the same name fail with that reason, and the command does not run' ($err -like '*found 2 vaults named dup*' -and -not (Test-Path -LiteralPath $marker))

    Check 'a name that cannot be an environment variable fails, and the command does not run' (Test-FailsWithoutRunning 'bad')
    Check 'a name that ends with a newline fails, and the command does not run' (Test-FailsWithoutRunning 'nltitle')
    Check 'a name with a non-ASCII letter fails, and the command does not run' (Test-FailsWithoutRunning 'kelvin')
    Check 'two items with the same name (ignoring case) fail, and the command does not run' (Test-FailsWithoutRunning 'dupkey')
    Check 'an item without a concealed field fails, and the command does not run' (Test-FailsWithoutRunning 'none')
    Check 'an item with two concealed fields fails, and the command does not run' (Test-FailsWithoutRunning 'two')
    Check 'an item that op cannot get fails, and the command does not run' (Test-FailsWithoutRunning 'broken')

    $env:OP_RUN_TOKEN_FILE = Join-Path $work 'missing.gpg'
    Check 'a missing token file fails, and the command does not run' (Test-FailsWithoutRunning 'lattice')
    $env:OP_RUN_TOKEN_FILE = Join-Path $work 'token.gpg'

    Check 'a missing command fails' ((Invoke-OpRun @('noodlemap', '--')).Code -ne 0)

    Remove-Item -LiteralPath $marker -ErrorAction SilentlyContinue
    $env:FAKE_TOKEN = "$token$token"
    $err = (& pwsh -NoProfile -ExecutionPolicy Bypass -File $script @(@('noodlemap', '--') + $touch) 2>&1) -join "`n"
    $code = $LASTEXITCODE
    Remove-Item Env:FAKE_TOKEN
    Check 'a malformed stored token fails with that reason, and the command does not run' ($code -ne 0 -and $err -like '*token is malformed*' -and -not (Test-Path -LiteralPath $marker))

    $opLog = Join-Path $work 'op-log'
    $created = Join-Path $work 'created\tokens\xai.gpg'
    $env:OP_RUN_TOKEN_FILE = Join-Path $work 'created\token.gpg'
    $env:OP_RUN_GPG_RECIPIENT = 'TESTKEY'
    $env:OP_SERVICE_ACCOUNT_TOKEN = 'caller-token'
    function Invoke-Create([string]$Vault = 'xai') {
        Remove-Item -LiteralPath $opLog -ErrorAction SilentlyContinue
        $null | & pwsh -NoProfile -ExecutionPolicy Bypass -File $script --create-token $Vault 2>$null | Out-Null
        $code = $LASTEXITCODE
        $log = if (Test-Path -LiteralPath $opLog) { @(Get-Content -LiteralPath $opLog | ForEach-Object { $_.Trim() }) -join ',' } else { '' }
        return @{ Code = $code; Log = $log }
    }
    $r = Invoke-Create
    Check '--create-token creates a service account that reads only the vault, and stores its token' (
        $r.Code -eq 0 -and (Get-Content -LiteralPath $created -Raw).Trim() -ceq $vaultToken)
    Check '--create-token signs in with an added account, then signs out and forgets it' ($r.Log -ceq 'account add,signin,create,signout,account forget')
    $env:FAKE_ACCOUNTS = Write-Json (Join-Path $work 'accounts.json') @(, @{ url = 'my.1password.com' })
    $r = Invoke-Create
    Remove-Item Env:FAKE_ACCOUNTS
    Check '--create-token keeps an account that was there before' ($r.Code -eq 0 -and $r.Log -ceq 'signin,create,signout')
    Remove-Item -Recurse -Force -LiteralPath (Join-Path $work 'created')
    $env:FAKE_SESSION = 'other'
    $r = Invoke-Create
    Remove-Item Env:FAKE_SESSION
    Check '--create-token signs out and forgets the account when it cannot create the service account, and stores nothing' (
        $r.Code -ne 0 -and $r.Log -ceq 'account add,signin,create,signout,account forget' -and -not (Test-Path -LiteralPath $created))
    $r = Invoke-Create 'xai,grok'
    Check '--create-token signs in once for several vaults and stores a token for each' (
        $r.Code -eq 0 -and $r.Log -ceq 'account add,signin,create,create,signout,account forget' -and
        (Get-Content -LiteralPath $created -Raw).Trim() -ceq $vaultToken -and
        (Get-Content -LiteralPath (Join-Path $work 'created\tokens\grok.gpg') -Raw).Trim() -ceq "${vaultToken}g")
    $r = Invoke-Create 'xai,..\evil'
    Check '--create-token fails without signing in when one of the vault names is unsafe' ($r.Code -ne 0 -and $r.Log -eq '')
    $r = Invoke-Create '..\evil'
    Check '--create-token refuses a vault name unsafe as a path, without calling op' ($r.Code -ne 0 -and $r.Log -eq '')
    # Without a recipient, a service account created first would be left in 1Password with its token thrown away
    $noGit = Join-Path $work 'nogit'
    New-Item -ItemType Directory -Force -Path $noGit | Out-Null
    Set-Content -LiteralPath (Join-Path $noGit 'git.cmd') -Encoding Ascii -Value "@exit /b 1"
    $env:Path = "$noGit;$env:Path"
    Remove-Item Env:OP_RUN_GPG_RECIPIENT
    $r = Invoke-Create
    $env:Path = $env:Path.Substring($noGit.Length + 1)
    $env:OP_RUN_GPG_RECIPIENT = 'TESTKEY'
    Check '--create-token stops without calling op when there is no GPG recipient' ($r.Code -ne 0 -and $r.Log -eq '')
    $r = Invoke-Create ''
    Check '--create-token refuses an empty vault name, without calling op' ($r.Code -ne 0 -and $r.Log -eq '')
    # Forgetting with --all would also forget an account that was there before
    $env:FAKE_LIST_FAIL = '1'
    $r = Invoke-Create
    Remove-Item Env:FAKE_LIST_FAIL
    Check '--create-token stops without adding or forgetting any account when it cannot list them' ($r.Code -ne 0 -and $r.Log -eq '')
    $env:FAKE_ACCOUNTS = Join-Path $work 'empty.json'
    Set-Content -LiteralPath $env:FAKE_ACCOUNTS -Value ''
    $r = Invoke-Create
    Remove-Item Env:FAKE_ACCOUNTS
    Check '--create-token counts an empty account list as no account' ($r.Code -eq 0 -and $r.Log -ceq 'account add,signin,create,signout,account forget')
    Remove-Item Env:OP_SERVICE_ACCOUNT_TOKEN, Env:OP_RUN_GPG_RECIPIENT
} finally {
    $env:Path = $savedPath
    Remove-Item Env:OP_RUN_TOKEN_FILE, Env:FAKE_VAULTS, Env:FAKE_TOKEN -ErrorAction SilentlyContinue
    Remove-Item -Recurse -Force -LiteralPath $work -ErrorAction SilentlyContinue
}

if ($failures -gt 0) {
    Write-Host "$failures problem(s) found"
    exit 1
}
Write-Host 'No problems found'
exit 0
