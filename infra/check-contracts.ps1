$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'requirements.ps1')
Assert-E00Requirements
Push-Location (Join-Path $PSScriptRoot '..')
try {
    $local = Get-Content -LiteralPath '.env.integration' -Raw | ConvertFrom-StringData
    $compose = @('--context', 'desktop-linux', 'compose', '-p', 'corp-e00', '--env-file', '.env', '--env-file', '.env.integration',
        '--env-file', '.env.runtime', '-f', 'compose.yaml', '-f', 'compose.real.yaml')
    $ticket = docker @compose exec -T zammad-railsserver bundle exec rails runner 'puts Ticket.where(group: Group.find_by!(name: %q{Users})).minimum(:id)' |
        Where-Object { $_ -match '^\d+$' } | Select-Object -Last 1
    if ($LASTEXITCODE -ne 0 -or -not $ticket) { throw 'Не найдена синтетическая заявка группы Users.' }
    $missed = docker @compose exec -T zammad-railsserver bundle exec rails runner /e00/fixtures/reconcile.rb |
        Select-String '^E00_RECONCILE=(\d+)$'
    if ($LASTEXITCODE -ne 0 -or -not $missed) { throw 'Не создано письмо для проверки сверки.' }
    @{
        director=$local.E00_PERSON_A_PASSWORD; tech=$local.E00_PERSON_TECH_PASSWORD
        temporary=$local.E00_PERSON_TEMP_PASSWORD
        restrictedTicket=[int]$ticket; missedTicket=[int]$missed.Matches[0].Groups[1].Value
    } |
        ConvertTo-Json -Compress | docker @compose exec -T worker node backend/dist/real-contracts.js
    if ($LASTEXITCODE -ne 0) { throw 'Проверка контрактов не прошла.' }
} finally {
    Pop-Location
}
