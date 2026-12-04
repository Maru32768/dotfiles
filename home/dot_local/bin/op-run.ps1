# Runs a command with the secrets of one 1Password vault as environment variables.
# Each item in the vault becomes one variable: the item title is the name, its concealed field the value.
# The service account token is stored encrypted with GPG and decrypted on each run.
# A token for the vault (tokens\<vault>.gpg) is used when there is one, else the token of the machine (docs/secrets.md).
# This is the Windows version of ~/.local/bin/op-run. op-run.cmd calls it, so cmd (and so mise
# tasks, which run through cmd on Windows) can find it.
# Keep this file ASCII: Windows PowerShell 5.1 misreads UTF-8 without a BOM.
#
#   op-run <vault>[,<vault>...] [--] <command> [args...]
#   op-run --list <vault>[,<vault>...]     prints only the names of the variables, never the values
#   op-run --set-token [vault]  reads the token and stores it encrypted with GPG (with a vault, for that vault only)
#   op-run --create-token <vault>[,<vault>...]  signs in to your own account once and, for each vault, creates a service account that reads only it and stores its token
$ErrorActionPreference = 'Stop'

$TokenFile = if ($env:OP_RUN_TOKEN_FILE) { $env:OP_RUN_TOKEN_FILE } else { Join-Path $HOME '.config\op-run\token.gpg' }

$MachineTokenFile = $TokenFile
$TokenDir = Join-Path (Split-Path -Parent $TokenFile) 'tokens'

function Stop-WithError([string]$Message) {
    [Console]::Error.WriteLine("op-run: $Message")
    exit 1
}

# The vault name becomes a file name, so names with .. or separators are refused
function Use-VaultToken([string]$Vault, [switch]$Set) {
    if ($Vault -cnotmatch '\A[A-Za-z0-9_][A-Za-z0-9._-]*\z') {
        Stop-WithError "the vault name has characters that are not allowed: $Vault (letters, digits, ., _, -; not starting with . or -)"
    }
    $path = Join-Path $TokenDir "$Vault.gpg"
    if ($Set -or (Test-Path -LiteralPath $path -PathType Leaf)) { $script:TokenFile = $path }
}

function Show-Usage {
    Get-Content -LiteralPath $PSCommandPath | Where-Object { $_ -like '#   *' } |
        ForEach-Object { [Console]::Error.WriteLine($_.Substring(4)) }
    exit 2
}

# ops_ followed by base64url JSON. A token pasted twice has ops_eyJ twice.
function Test-Token([string]$Token) {
    return $Token -cmatch '^ops_eyJ[A-Za-z0-9_-]+=*$' -and -not $Token.Substring(4).Contains('ops_eyJ')
}

# OP_RUN_GPG_RECIPIENT is for the tests
function Get-Recipient {
    $recipient = if ($env:OP_RUN_GPG_RECIPIENT) { $env:OP_RUN_GPG_RECIPIENT } else { & git config --global user.signingkey }
    if (-not $recipient) { Stop-WithError 'git user.signingkey is not set (it is the GPG recipient)' }
    return $recipient
}

function Set-Token([string]$Token) {
    $recipient = Get-Recipient
    if (-not $Token) {
        $secure = Read-Host -AsSecureString 'Service account token (not shown; paste it once, then Enter)'
        $Token = [System.Net.NetworkCredential]::new('', $secure).Password
    }
    $token = $Token.Trim()
    if (-not $token) { Stop-WithError 'the token is empty' }
    if (-not (Test-Token $token)) { Stop-WithError 'the token is malformed (was it pasted twice, or mixed with other keys?)' }
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $TokenFile) | Out-Null
    $token | & gpg --quiet --yes --encrypt --recipient $recipient --output "$TokenFile.tmp"
    if ($LASTEXITCODE -ne 0) { Stop-WithError 'gpg could not encrypt the token' }
    Move-Item -Force -LiteralPath "$TokenFile.tmp" -Destination $TokenFile
    [Console]::Error.WriteLine("Stored: $TokenFile")
}

# Your own account reaches every vault, so it is signed in only while the service account is created.
# An account that was there before stays; one added for this is forgotten.
function New-Token([string]$Vaults) {
    if ($Vaults.EndsWith(',')) { Stop-WithError "the vault name has characters that are not allowed: $Vaults" }
    $names = $Vaults.Split(',')
    # Check every name before signing in, so it does not stop halfway
    foreach ($name in $names) { Use-VaultToken $name -Set }
    # A service account created without a recipient would be left in 1Password with its token thrown away
    Get-Recipient | Out-Null
    $before = $env:OP_SERVICE_ACCOUNT_TOKEN
    Remove-Item Env:OP_SERVICE_ACCOUNT_TOKEN -ErrorAction SilentlyContinue
    $added = $false
    $session = $null
    try {
        # Adding one without the list would make forget --all also forget an account that was there before
        $listed = (& op account list --format json) -join "`n"
        if ($LASTEXITCODE -ne 0) { Stop-WithError 'could not list the 1Password accounts' }
        $accounts = @(if ($listed.Trim()) { $listed | ConvertFrom-Json | ForEach-Object { $_ } })
        if ($accounts.Count -eq 0) {
            $added = $true
            & op account add
            if ($LASTEXITCODE -ne 0) { Stop-WithError 'could not add the 1Password account' }
        }
        $session = (& op signin --raw) -join ''
        if ($LASTEXITCODE -ne 0 -or -not $session) { Stop-WithError 'could not sign in to 1Password' }
        foreach ($name in $names) {
            $token = ($null | & op service-account create "$env:COMPUTERNAME-$name" --vault "${name}:read_items" --session $session --raw) -join ''
            if ($LASTEXITCODE -ne 0 -or -not $token) { Stop-WithError "could not create the service account for $name" }
            Use-VaultToken $name -Set
            Set-Token $token
        }
    } finally {
        # Windows PowerShell 5.1 turns stderr of a native command into a terminating error,
        # which would skip the rest of the cleanup
        if ($session) { try { & op signout --session $session 2>&1 | Out-Null } catch { } }
        if ($added) { try { & op account forget --all 2>&1 | Out-Null } catch { } }
        # Last, so that op does not see the token while it signs out
        if ($null -ne $before) { $env:OP_SERVICE_ACCOUNT_TOKEN = $before }
    }
}

# gpg asks for the passphrase when its cache has expired
function Read-Token {
    if (-not (Test-Path -LiteralPath $TokenFile)) {
        Stop-WithError "no token: $TokenFile (store one with op-run --set-token)"
    }
    $token = ((& gpg --quiet --decrypt $TokenFile) -join '').Trim()
    if ($LASTEXITCODE -ne 0 -or -not $token) { Stop-WithError "could not decrypt the token: $TokenFile" }
    if (-not (Test-Token $token)) { Stop-WithError "the stored token is malformed: $TokenFile (store it again with op-run --set-token)" }
    return $token
}

# The token goes to op only. Afterwards the variable is what it was before.
function Invoke-Op([string]$Token, [string[]]$Arguments) {
    $before = $env:OP_SERVICE_ACCOUNT_TOKEN
    $env:OP_SERVICE_ACCOUNT_TOKEN = $Token
    try {
        # op reads its standard input too, which belongs to the command
        $output = ($null | & op @Arguments --format json) -join "`n"
        if ($LASTEXITCODE -ne 0) { Stop-WithError "op $($Arguments -join ' ') failed" }
    } finally {
        if ($null -eq $before) { Remove-Item Env:OP_SERVICE_ACCOUNT_TOKEN -ErrorAction SilentlyContinue } else { $env:OP_SERVICE_ACCOUNT_TOKEN = $before }
    }
    return $output | ConvertFrom-Json
}

function Get-VaultSecret([string]$Token, [string]$Name) {
    $vaults = @(Invoke-Op $Token @('vault', 'list') | ForEach-Object { $_ } | Where-Object { $_.name -ceq $Name })
    if ($vaults.Count -ne 1) {
        Stop-WithError "found $($vaults.Count) vaults named $Name (the token must see exactly one)"
    }
    $vaultId = $vaults[0].id
    $items = @(Invoke-Op $Token @('item', 'list', '--vault', $vaultId) | ForEach-Object { $_ })
    $secrets = @(foreach ($listed in $items) {
        $item = Invoke-Op $Token @('item', 'get', $listed.id, '--vault', $vaultId, '--reveal')
        $values = @($item.fields | Where-Object { $_.type -eq 'CONCEALED' -and [string]$_.value -ne '' } | ForEach-Object { [string]$_.value })
        [pscustomobject]@{ key = [string]$item.title; values = $values }
    })
    $bad = @($secrets | Where-Object { $_.values.Count -ne 1 } | ForEach-Object { $_.key })
    if ($bad.Count -gt 0) { Stop-WithError "items without exactly one concealed field: $($bad -join ' ')" }
    # $ would also match before a trailing newline
    $bad = @($secrets | Where-Object { $_.key -cnotmatch '\A[A-Za-z_][A-Za-z0-9_]*\z' } | ForEach-Object { $_.key })
    if ($bad.Count -gt 0) { Stop-WithError "names that cannot be environment variables: $($bad -join ' ')" }
    # Windows does not tell environment variables apart by case, so neither does this check
    if (@($secrets | ForEach-Object { $_.key } | Sort-Object -Unique).Count -ne $secrets.Count) {
        Stop-WithError 'more than one item has the same name'
    }
    return , $secrets
}

# Each vault picks its own token
function Get-AllSecret([string]$Vaults) {
    if ($Vaults.EndsWith(',')) { Stop-WithError "the vault name has characters that are not allowed: $Vaults" }
    $secrets = @(foreach ($vault in $Vaults.Split(',')) {
        $script:TokenFile = $MachineTokenFile
        Use-VaultToken $vault
        $vaultSecrets = Get-VaultSecret (Read-Token) $vault
        $vaultSecrets
    })
    # Windows does not tell environment variables apart by case, so neither does this check
    $dup = @($secrets | Group-Object key | Where-Object { $_.Count -gt 1 } | ForEach-Object { $_.Name })
    if ($dup.Count -gt 0) { Stop-WithError "more than one vault has an item with the same name: $($dup -join ' ')" }
    return , $secrets
}

if ($args.Count -eq 0) { Show-Usage }
# PowerShell itself parses a,b as an array, which [string] would join with a space
$vaultArg = if ($args.Count -gt 1) { @($args[1]) -join ',' }
if ($args[0] -eq '--create-token') {
    if ($args.Count -ne 2) { Show-Usage }
    New-Token $vaultArg
    exit 0
}
if ($args[0] -eq '--set-token') {
    if ($args.Count -gt 2) { Show-Usage }
    if ($args.Count -eq 2) { Use-VaultToken $args[1] -Set }
    Set-Token
    exit 0
}
if ($args[0] -eq '--list') {
    if ($args.Count -ne 2) { Show-Usage }
    Get-AllSecret $vaultArg | ForEach-Object { $_.key } | Sort-Object
    exit 0
}
if ($args[0] -like '-*') { Show-Usage }

$vault = @($args[0]) -join ','
$rest = @($args | Select-Object -Skip 1)
if ($rest.Count -gt 0 -and $rest[0] -eq '--') { $rest = @($rest | Select-Object -Skip 1) }
if ($rest.Count -eq 0) { Show-Usage }

# From PowerShell this script runs in the caller's process, so the variables it sets would outlive
# the command. Put back what the caller had once the command ends, even when it fails.
$callerEnv = @{ OP_SERVICE_ACCOUNT_TOKEN = $env:OP_SERVICE_ACCOUNT_TOKEN }
try {
    $secrets = Get-AllSecret $vault
    # A token the caller already had is not passed on either
    Remove-Item Env:OP_SERVICE_ACCOUNT_TOKEN -ErrorAction SilentlyContinue
    foreach ($secret in $secrets) {
        if (-not $callerEnv.ContainsKey($secret.key)) {
            $callerEnv[$secret.key] = [Environment]::GetEnvironmentVariable($secret.key, 'Process')
        }
        [Environment]::SetEnvironmentVariable($secret.key, $secret.values[0], 'Process')
    }
    $command = $rest[0]
    $commandArgs = @($rest | Select-Object -Skip 1)
    & $command @commandArgs
    $exitCode = $LASTEXITCODE
} finally {
    foreach ($name in $callerEnv.Keys) {
        # PowerShell passes $null to .NET as '', which would leave an empty variable behind
        if ($null -eq $callerEnv[$name]) {
            Remove-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue
        } else {
            [Environment]::SetEnvironmentVariable($name, $callerEnv[$name], 'Process')
        }
    }
}
exit $exitCode
