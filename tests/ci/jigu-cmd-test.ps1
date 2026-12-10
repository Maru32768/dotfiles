# Tests that home/dot_local/bin/jigu.cmd propagates exit codes outside parenthesized blocks.
# Keep this file ASCII: Windows PowerShell 5.1 misreads UTF-8 without a BOM.
$ErrorActionPreference = 'Stop'

$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).ProviderPath
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("jigu-cmd-test-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null

try {
    Copy-Item -LiteralPath (Join-Path $root 'home\dot_local\bin\jigu.cmd') -Destination (Join-Path $tmp 'jigu.cmd')
    Set-Content -Encoding ascii -LiteralPath (Join-Path $tmp 'jigu.mjs') -Value 'process.exit(Number(process.argv[2] || 0));'
    # Fake node.cmd so the test exercises jigu.cmd's >=26 branch regardless of the runner's Node version.
    $fakeNode = @(
        '@echo off',
        'if "%~1"=="-p" (',
        '  echo 26',
        '  exit /b 0',
        ')',
        'exit /b %~2'
    ) -join "`r`n"
    Set-Content -Encoding ascii -LiteralPath (Join-Path $tmp 'node.cmd') -Value $fakeNode

    $oldPath = $env:PATH
    $env:PATH = "$tmp;$oldPath"
    try {
        foreach ($expected in @(0, 1, 2, 3, 4)) {
            & cmd.exe /c (Join-Path $tmp 'jigu.cmd') $expected
            if ($LASTEXITCODE -ne $expected) {
                throw "FAIL jigu.cmd exit code: want $expected got $LASTEXITCODE"
            }
            Write-Host "PASS jigu.cmd propagates exit code $expected"
        }
    } finally {
        $env:PATH = $oldPath
    }
} finally {
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $tmp
}
exit 0
