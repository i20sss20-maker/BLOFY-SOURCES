param(
    [string]$AccountsFile = (Join-Path $env:LOCALAPPDATA 'BLOFY-Control\accounts.json'),
    [ValidateSet(30,60,120)][int]$Seconds = 60,
    [switch]$Setup,
    [switch]$ConfirmTestAccounts,
    [switch]$Headed,
    [switch]$ServersOnly
)
$ErrorActionPreference='Stop'
Set-Location $PSScriptRoot
if (-not (Get-Command python -ErrorAction SilentlyContinue)) { throw 'Python 3.10+ is required.' }
if ($Setup) {
    python -m pip install -r .\requirements-batch.txt
    if ($LASTEXITCODE -ne 0) { throw 'Dependency install failed.' }
    python -m playwright install chromium
    if ($LASTEXITCODE -ne 0) { throw 'Chromium install failed.' }
}
if ($ServersOnly) {
    python .\batch_check.py
    exit $LASTEXITCODE
}
if (-not (Test-Path -LiteralPath $AccountsFile -PathType Leaf)) {
    $parent = Split-Path -Parent $AccountsFile
    if ($parent) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    Copy-Item -LiteralPath .\accounts.example.json -Destination $AccountsFile
    Write-Host "Local account template created: $AccountsFile"
    Write-Host 'Fill dedicated authorized test credentials and set enabled to true. Never commit or share this file.'
    exit 0
}
if (-not $ConfirmTestAccounts) { throw 'Use -ConfirmTestAccounts only for dedicated authorized test accounts with no conflicting sessions.' }
$runnerArgs=@('.\batch_check.py','--accounts',$AccountsFile,'--confirm-test-accounts','--seconds',"$Seconds")
if ($Headed) { $runnerArgs += '--headed' }
python @runnerArgs
exit $LASTEXITCODE
