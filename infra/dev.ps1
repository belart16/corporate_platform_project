param([ValidateSet('start', 'stop', 'status', 'check', 'logs')][string]$Action)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'requirements.ps1')
Assert-E00Requirements -Node:($Action -in @('start', 'check'))
Push-Location (Join-Path $PSScriptRoot '..')
try {
    $compose = @('--context', 'desktop-linux', 'compose', '-p', 'corp-e00',
        '--env-file', '.env', '--env-file', '.env.integration', '-f', 'compose.yaml', '-f', 'compose.real.yaml')
    foreach ($file in @('.env', '.env.integration')) {
        if (-not (Test-Path -LiteralPath $file -PathType Leaf)) {
            throw "Файл $file отсутствует. Подготовьте полный контур по README."
        }
    }
    if (Test-Path -LiteralPath '.env.runtime' -PathType Leaf) {
        $compose += @('--env-file', '.env.runtime')
    } elseif ($Action -in @('start', 'check')) {
        throw 'Файл .env.runtime отсутствует. Подготовьте полный контур по README.'
    }

    function Invoke-Compose {
        & docker @compose @args
        if ($LASTEXITCODE -ne 0) { throw "Команда Docker Compose $($args[0]) завершилась с кодом $LASTEXITCODE." }
    }

    switch ($Action) {
        'start' {
            $port = [int](& node --env-file=.env -p "process.env.PLATFORM_PORT || '15173'")
            if ($LASTEXITCODE -ne 0) { throw 'Не удалось прочитать порт приложения.' }
            $binding = & docker @compose port app 3000 2>$null
            if ($binding -ne "127.0.0.1:$port" -and
                (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue)) {
                throw "Порт $port уже занят."
            }
            $init = Invoke-Compose ps --all --format json zammad-init | ConvertFrom-Json
            if (-not $init -or $init.State -ne 'exited' -or $init.ExitCode -ne 0) {
                throw 'Инициализация Zammad не подтверждена. Проверьте dev:status или подготовьте полный контур по README.'
            }
            $services = @(Invoke-Compose config --services | Where-Object { $_ -ne 'zammad-init' })
            Invoke-Compose up -d --no-build --no-recreate @services
        }
        'stop' {
            # shortcut: GreenMail хранит письма в памяти, для полной остановки нужен постоянный почтовый стенд.
            $services = @(Invoke-Compose config --services | Where-Object { $_ -ne 'greenmail' })
            if ($services.Count -gt 0) { Invoke-Compose stop --timeout 30 @services }
            Write-Output 'GreenMail оставлен запущенным для сохранения тестовых писем.'
        }
        'status' { Invoke-Compose ps --all }
        'logs' { Invoke-Compose logs --timestamps --tail 100 @args }
        'check' {
            $services = @(Invoke-Compose config --services)
            $containers = @(Invoke-Compose ps --all --format json | ForEach-Object { $_ | ConvertFrom-Json })
            foreach ($service in $services) {
                $container = $containers | Where-Object Service -EQ $service | Select-Object -First 1
                if (-not $container) { throw "Контейнер для $service отсутствует." }
                if ($service -eq 'zammad-init' -and $container.State -eq 'exited' -and $container.ExitCode -eq 0) {
                    continue
                }
                if ($service -eq 'zammad-init' -or $container.State -ne 'running' -or
                    ($container.Health -and $container.Health -ne 'healthy')) {
                    throw ("Сервис {0} не готов (state={1}, health={2}, exit={3})." -f
                        $service, $container.State, $container.Health, $container.ExitCode)
                }
            }
            Write-Output 'PASS: контейнеры corp-e00 готовы, zammad-init завершён с кодом 0.'
            & node --env-file=.env tests/dev-check.mjs
            if ($LASTEXITCODE -ne 0) { throw 'Проверка API полного контура не прошла.' }
        }
    }
} finally {
    Pop-Location
}
