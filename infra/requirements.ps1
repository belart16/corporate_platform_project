function Assert-E00Requirements {
    param([switch]$Node, [switch]$Npm)

    $PSNativeCommandUseErrorActionPreference = $false
    if ($PSVersionTable.PSVersion.Major -lt 7) {
        throw 'Требуется PowerShell 7. Выполните winget install --id Microsoft.PowerShell, откройте новый терминал и запустите скрипт через pwsh.'
    }
    if ($Node) {
        if (-not (Get-Command node -CommandType Application -ErrorAction SilentlyContinue) -or
            (& node --version 2>$null) -notmatch '^v24\.(2[0-9]|[3-9][0-9]|\d{3,})\.') {
            throw 'Требуется Node.js 24 LTS версии 24.20.0 или новее в серии 24. Установите Node.js, откройте новый терминал и проверьте node --version.'
        }
    }
    if ($Npm -and (-not (Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue) -or
        (& npm.cmd --version 2>$null) -notmatch '^11\.')) {
        throw 'Требуется npm 11. Установите его командой npm.cmd install --global npm@11 и проверьте npm.cmd --version.'
    }
    if (-not (Get-Command docker -CommandType Application -ErrorAction SilentlyContinue)) {
        throw 'Команда docker не найдена в PATH. Установите Docker Desktop, откройте новый терминал и проверьте docker --version.'
    }
    & docker compose version *> $null
    if ($LASTEXITCODE -ne 0) {
        throw 'Docker Compose недоступен. Установите или обновите Docker Desktop и проверьте docker compose version.'
    }
    & docker --context desktop-linux version --format '{{.Server.Version}}' *> $null
    if ($LASTEXITCODE -ne 0) {
        throw 'Docker Engine в контексте desktop-linux недоступен. Запустите Docker Desktop с Linux-контейнерами и проверьте docker --context desktop-linux version.'
    }
}
