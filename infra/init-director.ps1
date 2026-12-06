$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'requirements.ps1')
Assert-E00Requirements -Node -Npm
Push-Location (Join-Path $PSScriptRoot '..')
try {
    if (-not (Test-Path -LiteralPath '.env.integration') -or -not (Test-Path -LiteralPath '.env.runtime')) {
        throw 'Сначала подготовьте полный локальный контур corp-e00.'
    }
    npm.cmd run setup -- --integration
    if ($LASTEXITCODE -ne 0) { throw 'Не удалось подготовить локальный пароль директора.' }
    $settings = Get-Content -LiteralPath '.env.integration' -Raw | ConvertFrom-StringData
    $settings.E00_PERSON_DIRECTOR_PASSWORD | docker --context desktop-linux compose -p corp-e00 --env-file .env `
        --env-file .env.integration --env-file .env.runtime -f compose.yaml -f compose.real.yaml `
        exec -T worker node backend/dist/director-bootstrap.js
    if ($LASTEXITCODE -ne 0) { throw 'Не удалось подготовить учётную запись директора.' }
} finally {
    Pop-Location
}
