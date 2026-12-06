param([switch]$Integration)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'requirements.ps1')
Assert-E00Requirements -Node -Npm
Push-Location (Join-Path $PSScriptRoot '..')
try {
    function Invoke-Compose {
        process {
            if ($null -ne $_) { $_ | & docker @compose @args } else { & docker @compose @args }
            if ($LASTEXITCODE -ne 0) { throw "Compose $($args[0]) завершился с кодом $LASTEXITCODE." }
        }
    }

    $compose = @('--context', 'desktop-linux', 'compose', '-p', 'corp-e00', '--env-file', '.env', '-f', 'compose.yaml')
    if ($Integration) { npm.cmd run setup -- --integration } else { npm.cmd run setup }
    if ($LASTEXITCODE -ne 0) { throw 'Не удалось создать локальные настройки.' }
    $port = [int]((Get-Content -LiteralPath '.env' | Where-Object { $_ -match '^PLATFORM_PORT=' }) -replace '^PLATFORM_PORT=', '')
    $binding = & docker @compose port app 3000 2>$null
    if ($LASTEXITCODE -ne 0 -or $binding -ne "127.0.0.1:$port") {
        if (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue) { throw "Порт $port занят." }
    }
    if (-not $Integration) {
        Invoke-Compose up -d --build --wait --wait-timeout 120 app worker
        return
    }

    $compose += @('--env-file', '.env.integration', '-f', 'compose.real.yaml')
    if (Test-Path -LiteralPath '.env.runtime') { $compose += @('--env-file', '.env.runtime') }
    $local = Get-Content -LiteralPath '.env.integration' -Raw | ConvertFrom-StringData

    Invoke-Compose up -d zammad-elasticsearch zammad-init zammad-nginx zammad-websocket zammad-scheduler greenmail
    Invoke-Compose wait zammad-init
    if (-not (Invoke-Compose ps --all -q zulip)) {
        Invoke-Compose run --rm zulip app:init
    }
    Invoke-Compose up -d zulip
    $manage = @('exec', '-T', '-u', 'zulip', 'zulip', '/home/zulip/deployments/current/manage.py')
    $realms = $null
    for ($i = 0; $i -lt 12; $i++) {
        $realms = & docker @compose @manage list_realms 2>$null
        if ($LASTEXITCODE -eq 0) { break }
        Start-Sleep -Seconds 3
    }
    if ($LASTEXITCODE -ne 0) { Invoke-Compose @manage list_realms }
    $realm = $realms | Select-String '^\s*(\d+)\s+\S+\s+E00\s'
    if (-not $realm) {
        Invoke-Compose @manage create_realm E00 zulip-admin@example.test 'E00 Administrator' --password-file /run/secrets/e00_zulip_admin_password
        $realm = Invoke-Compose @manage list_realms | Select-String '^\s*(\d+)\s+\S+\s+E00\s'
    }
    if (-not $realm) { throw 'Организация Zulip E00 не найдена.' }
    $realmId = $realm.Matches[0].Groups[1].Value
    $grant = & docker @compose @manage change_user_role -r $realmId zulip-admin@example.test can_create_users 2>&1
    if ($LASTEXITCODE -ne 0 -and ($grant -join ' ') -notmatch 'User can already create users for this realm') {
        throw "Не удалось выдать can_create_users. $($grant -join ' ')"
    }

    $zulipKey = $null
    $certPath = '/data/certs/self-signed/zulip.combined-chain.crt'
    $getKey = @('exec', '-T', 'zulip', 'curl', '-fsS', '--max-time', '8', '--data-urlencode', 'username=zulip-admin@example.test',
        '--data-urlencode', 'password@/run/secrets/e00_zulip_admin_password', '--cacert', $certPath, 'https://zulip.e00.test/api/v1/fetch_api_key')
    for ($i = 0; $i -lt 24 -and -not $zulipKey; $i++) {
        $keyResponse = & docker @compose @getKey 2>$null
        if ($LASTEXITCODE -eq 0) { $zulipKey = ($keyResponse | ConvertFrom-Json).api_key }
        if (-not $zulipKey) { Start-Sleep -Seconds 3 }
    }
    if (-not $zulipKey) { throw 'Zulip не выдал ключ учётной записи подготовки.' }
    New-Item -ItemType Directory -Force -Path 'secrets' | Out-Null
    Invoke-Compose cp "zulip:${certPath}" 'secrets/zulip.crt'
    Invoke-Compose up -d --build --wait --wait-timeout 120 app

    $fixture = @{mail=$local.E00_MAIL_PASSWORD; agent=$local.E00_ZAMMAD_ADMIN_PASSWORD; webhook=$local.E00_WEBHOOK_SECRET}
    $output = $fixture | ConvertTo-Json -Compress | Invoke-Compose exec -T zammad-railsserver bundle exec rails runner /e00/fixtures/zammad.rb
    $zammad = ($output | Where-Object { $_ -like '{"token":*' } | Select-Object -Last 1) | ConvertFrom-Json
    if (-not $zammad.token) { throw 'Zammad не выдал ключ ограниченного агента.' }
    @("ZULIP_PROVISION_KEY=$zulipKey", "ZAMMAD_TOKEN=$($zammad.token)") | Set-Content -LiteralPath '.env.runtime' -Encoding utf8NoBOM
    if ($compose -notcontains '.env.runtime') { $compose += @('--env-file', '.env.runtime') }

    Invoke-Compose up -d --wait --wait-timeout 120 app
    $passwords = @{}
    foreach ($role in @('A', 'B', 'C', 'TECH', 'TEMP', 'DIRECTOR')) { $passwords[$role] = $local["E00_PERSON_${role}_PASSWORD"] }
    @{passwords=$passwords; groups=$zammad.groups} | ConvertTo-Json -Compress |
        Invoke-Compose run --rm --no-deps -T worker node backend/dist/fixture.js
    Invoke-Compose exec -T zammad-railsserver bundle exec rails runner /e00/fixtures/letters.rb
    Invoke-Compose up -d --wait --wait-timeout 120 worker
    Write-Output "Стенд corp-e00 доступен на http://localhost:$port."
} finally {
    Pop-Location
}
