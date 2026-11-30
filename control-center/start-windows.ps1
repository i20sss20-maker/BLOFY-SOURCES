$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
$key = Join-Path $env:USERPROFILE '.ssh\blofy_engine_v2'
if (-not (Test-Path -LiteralPath $key -PathType Leaf)) {
    throw 'SSH key missing. Use app.py --key with the correct existing key.'
}
if (-not (Get-Command python -ErrorAction SilentlyContinue)) {
    throw 'Python 3.10+ is required.'
}
if (-not (Get-Command ssh -ErrorAction SilentlyContinue)) {
    throw 'OpenSSH client is required.'
}
Write-Host 'BLOFY Control Center - local QA only'
Write-Host 'Open http://127.0.0.1:8765 after the server starts.'
Write-Host 'SSH scans require the existing trusted host keys and unlocked SSH agent.'
Write-Host 'Press Ctrl+C to stop the dashboard.'
python .\app.py --key $key
