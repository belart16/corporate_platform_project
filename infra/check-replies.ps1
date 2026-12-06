param([string]$ExpectedFile = 'test-results/expected-replies.json')

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'requirements.ps1')
Assert-E00Requirements
Push-Location (Join-Path $PSScriptRoot '..')
try {
    $local = Get-Content -LiteralPath '.env.integration' -Raw | ConvertFrom-StringData
    $expected = Get-Content -LiteralPath $ExpectedFile -Raw | ConvertFrom-Json -NoEnumerate
    @{password=$local.E00_MAIL_PASSWORD; expected=$expected} | ConvertTo-Json -Compress -Depth 4 |
        docker --context desktop-linux compose -p corp-e00 --env-file .env --env-file .env.integration --env-file .env.runtime -f compose.yaml -f compose.real.yaml exec -T zammad-railsserver bundle exec rails runner /e00/fixtures/verify-replies.rb
    if ($LASTEXITCODE -ne 0) { throw 'Проверка фактической доставки не прошла.' }
} finally {
    Pop-Location
}
