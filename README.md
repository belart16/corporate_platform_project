# Корпоративная платформа

Закрытая веб-платформа для корпоративных чатов, общей входящей почты, поручений и работы руководителя. Первый пилот пройдёт на предприятии «Энерготехавтоматизация». ИИ-выжимка входит в MVP, а более самостоятельные агенты предусмотрены на следующих этапах.

## С чего начать

[Функциональный срез E00 принят](docs/test-cases/E00-acceptance.md#результат-ручной-приёмки-04122026). [Этап E01 «Пользователи, роли и структура»](docs/plans/E01-identity.md) принят и закрыт после [приёмки US-004](docs/plans/E01-identity.md#us-004-результат-приёмки). В [этапе E02 «Корпоративный мессенджер»](docs/plans/E02-chat.md) приняты и закрыты [US-005 «Личное и групповое общение»](docs/plans/E02-chat.md#us-005-результат-приёмки), [US-006 «Каналы подразделений и темы»](docs/plans/E02-chat.md#us-006-результат-приёмки), [US-007 «Отправка файлов и проверка доступа к ним»](docs/plans/E02-chat.md#us-007-результат-приёмки) и [US-008 «Поиск, непрочитанные и восстановление событий»](docs/plans/E02-chat.md#us-008-результат-приёмки). [EN-008 «Дизайн-система»](docs/plans/E02-chat.md#en-008-дизайн-система) принята владельцем 11.12.2026 на сборке 15192. Текущая история — US-009 «Реакции, отметки и удобный вид».

### Системные требования для локальной разработки

- Windows с Docker Desktop, Docker Compose и запущенным Linux-контекстом `desktop-linux`.
- **PowerShell 7**. Установите командой `winget install --id Microsoft.PowerShell`, откройте новый терминал и проверьте `pwsh --version`. Исполняемый файл `pwsh` должен быть доступен через `PATH`.
- Node.js 24 LTS (`24.20.0` и новее в серии 24) и npm 11. Проверка — `node --version` и `npm.cmd --version`.
- Microsoft Edge для сквозных тестов Playwright на Windows.

### Базовый запуск

В PowerShell из корня проекта:

```powershell
npm.cmd ci
pwsh -NoProfile -File infra/start-e00.ps1
npm.cmd run smoke
npm.cmd test
```

Страница и REST API открываются на [localhost:15173](http://localhost:15173) и [127.0.0.1:15173](http://127.0.0.1:15173). Для входа и работы в одной сессии используйте один адрес. Сценарий создаёт локальный `.env` с независимыми случайными значениями, применяет миграции и ждёт готовности API. Базовый запуск позволяет проверить сборку, базу, healthchecks и доступность интерфейса. Тестовые пользователи и содержимое появляются при запуске полного контура.

Для проверки повторного базового запуска используйте `pwsh -NoProfile -File infra/start-e00.ps1` и `npm.cmd run smoke` повторно. Остановить сервисы можно командой `docker --context desktop-linux compose -p corp-e00 stop`. Она сохраняет данные проекта.

### Полный контур с реальными Zulip и Zammad

В Windows для Playwright используется установленный Microsoft Edge. Команды из PowerShell 7 в корне проекта:

```powershell
npm.cmd ci
pwsh -NoProfile -File infra/start-e00.ps1 -Integration
npm.cmd run smoke
npm.cmd test
npm.cmd run test:real
pwsh -NoProfile -File infra/check-replies.ps1
pwsh -NoProfile -File infra/check-contracts.ps1
node tests/worker-resume.mjs
```

Фикстуры используют адреса `example.test` и GreenMail во внутренней Docker-сети. Файлы `.env.integration`, `.env.runtime` и каталог `secrets/` локальные. Приложение остаётся на [localhost:15173](http://localhost:15173). После `test:real` проверка IMAP подтверждает фактическую доставку двух ответов. Проверка контрактов дополнительно проверяет очередь Zulip, отказ ограниченному агенту, пропуск webhook и отключение отдельной временной учётной записи.

[Шаги ручной приёмки](docs/test-cases/E00-acceptance.md) · [Фактические результаты](docs/test-cases/test-log.md)

### Ежедневная работа с полным контуром

После первичной подготовки полного контура запускайте эти команды в корне проекта из PowerShell. В оболочке, где разрешён `npm.ps1`, можно использовать `npm` вместо `npm.cmd`.

Перед `dev:*` запускается проверка PowerShell, Docker Compose и доступности `desktop-linux`. Команды запуска и проверки API также проверяют Node.js. При ошибке выполните указанную в сообщении команду диагностики после исправления зависимости.

```powershell
npm.cmd run dev:start
npm.cmd run dev:status
npm.cmd run dev:check
npm.cmd run dev:logs -- app
npm.cmd run dev:logs -- --follow app
npm.cmd run dev:stop
```

| Команда | Действие |
|---|---|
| `dev:start` | Поднимает подготовленные сервисы без пересборки и пересоздания контейнеров. Использует результат успешной инициализации Zammad. |
| `dev:status` | Показывает состояния, healthchecks и завершившийся `zammad-init`. |
| `dev:check` | Проверяет готовность, страницу, вход и выход под синтетической учётной записью, чтение через Zulip и оба тестовых ящика Zammad. При сбое возвращает ненулевой код. Если сервис ещё запускается, повторите проверку после готовности. |
| `dev:logs` | Показывает последние 100 строк на сервис. После `--` можно указать сервисы или `--follow`. Для выхода из просмотра нажмите Ctrl+C. |
| `dev:stop` | Останавливает сервисы через Docker Compose с таймаутом 30 секунд на контейнер. GreenMail продолжает работать, чтобы сохранить тестовые письма в памяти. |

Команды ограничены проектом `corp-e00` в контексте `desktop-linux`. Для полного контура Compose читает `.env`, затем `.env.integration` с `E00_WEBHOOK_SECRET` и затем `.env.runtime` со служебными ключами. Для первичной сборки, миграций и подготовки фикстур используйте `infra/start-e00.ps1 -Integration` по инструкции выше. Проверка `dev:check` создаёт и закрывает тестовую сессию. Проверка отправки и доставки писем выполняется отдельно, командами из раздела полного контура.

Если полный контур был поднят до добавления `init: true`, один раз примените настройку передачи сигнала остановки. Compose при необходимости пересоздаст только `app` и `worker` из существующего образа.

```powershell
docker --context desktop-linux compose -p corp-e00 --env-file .env --env-file .env.integration --env-file .env.runtime -f compose.yaml -f compose.real.yaml up -d --no-deps --no-build app worker
npm.cmd run dev:check
```

После изменения кода обновите образ приложения и worker на подготовленном стенде. Для целевой проверки US-001 нужен локальный контур `corp-e00`, синтетический пользователь A и доступ к PostgreSQL контейнера через Docker.

```powershell
docker --context desktop-linux compose -p corp-e00 --env-file .env --env-file .env.integration --env-file .env.runtime -f compose.yaml -f compose.real.yaml up -d --no-deps --build --wait --wait-timeout 120 app worker
npm.cmd run dev:check
npm.cmd run test:real -- --output=test-results/e01-identity --grep US-001
```

Целевая проверка управления сотрудниками запускается на полном синтетическом контуре. Сценарий сбоя на короткое время останавливает worker проекта `corp-e00`, запускает отдельную тестовую попытку и восстанавливает штатный worker.

```powershell
npm.cmd run test:real -- --output=test-results/us002-targeted --grep US-002
```

После обновления `app` и `worker` для US-003 подготовьте синтетическую учётную запись `director@example.test`. При первой подготовке полного контура она создаётся штатным запуском `infra/start-e00.ps1 -Integration`. На действующем стенде используйте команды ниже. Сценарий добавляет отсутствующий пароль в `.env.integration` и сохраняет действующий пароль при повторном запуске.

```powershell
pwsh -NoProfile -File infra/init-director.ps1
npm.cmd run test:real -- --output=test-results/us003-targeted --grep US-003
pwsh -NoProfile -File infra/check-replies.ps1 -ExpectedFile test-results/expected-us003-replies.json
```

Для US-006 служебная учётная запись управления каналами создаётся при первичной подготовке полного контура. Если обновляете действующий стенд, после сборки нового образа `worker` достаточно один раз выполнить локальную подготовку через Compose. Повторный запуск проверяет уже подготовленную запись.

```powershell
docker --context desktop-linux compose -p corp-e00 --env-file .env --env-file .env.integration --env-file .env.runtime -f compose.yaml -f compose.real.yaml run --rm --no-deps -T worker node --input-type=module -e 'import { prepareChannelSteward } from "./backend/dist/integrations/zulip/channel-steward.js"; await prepareChannelSteward();'
npm.cmd run test:real -- --grep US-006
```

`dev:start` запускает штатные сервисы Compose. Итоговая проверочная сборка US-006 доступна на порту 15178. Если экземпляр отсутствует, запустите его по инструкции. Для Playwright на этой сборке задайте `$env:E00_ORIGIN='http://localhost:15178'` и `$env:PLATFORM_PORT='15178'`. [Запуск сборки для приёмки](docs/plans/E02-chat.md#us-006-повторный-запуск-проверочной-сборки) · [Сценарий приёмки](docs/plans/E02-chat.md#us-006-проверка-владельцем).

Итоговая сборка US-007 доступна на [порту 15181](http://127.0.0.1:15181). В одном сообщении можно отправить до пяти PDF, DOCX, XLSX, PPTX, TXT или MD общим объёмом до 100 МиБ. Перед отправкой видны имена и размеры, каждый файл можно убрать отдельно. [Запуск сборки US-007](docs/plans/E02-chat.md#us-007-запуск-проверочной-сборки) · [Результат приёмки](docs/plans/E02-chat.md#us-007-результат-приёмки).

Итоговая сборка US-008 доступна на [порту 15183](http://127.0.0.1:15183). В «Чатах» доступны поиск, список непрочитанных и переход к найденному сообщению. [Запуск сборки](docs/plans/E02-chat.md#us-008-запуск-проверочной-сборки) · [Протокол приёмки](docs/plans/E02-chat.md#us-008-результат-приёмки).

Светлая оболочка «Фьорда» доступна на [порту 15190](http://127.0.0.1:15190/). Для сравнения используйте [предыдущую сборку на 15189](http://127.0.0.1:15189/). Исправления списка поручений, колокольчика и материалов письма есть в обеих сборках. [Критерии и запуск](docs/plans/E02-chat.md#en-008-светлая-оболочка-фьорда) · [Токены и компоненты](docs/design-system.md).

Для сверки аудита «Сохраняй контекст действия» доступны [сборка 15192](http://127.0.0.1:15192/) и [исходная на 15191](http://127.0.0.1:15191/). После запуска основного контура остановленный проверочный экземпляр запускается командой `docker start corp-e00-fjord-context`. [Карта окон и приёмка](docs/research/fjord-context-audit.md).

Для проверки реакций и личного «Избранного» откройте [сборку US-009 на 15193](http://127.0.0.1:15193/). После запуска штатного контура остановленный проверочный экземпляр запускается командой `docker start corp-e00-us009`. [Сценарий ручной приёмки](docs/plans/E02-chat.md#us-009-проверочная-сборка).

Правки автоподгрузки, контекстных реакций и участников тем проверяются на [15194](http://127.0.0.1:15194/). После запуска штатного контура остановленный экземпляр запускается командой `docker start corp-e00-us009-followup`. [Критерии проверки](docs/plans/E02-chat.md#правки-приёмки-us-009-и-уточнение-us-006).

## Структура проекта

| Путь | Что здесь хранится |
|---|---|
| [docs/Corporate_Platform_MVP.md](docs/Corporate_Platform_MVP.md) | Действующая спецификация, архитектура, эпики, истории и критерии приёмки. |
| [docs/research/Corporate_Platform_Project.md](docs/research/Corporate_Platform_Project.md) | История проекта, интервью и фактические результаты проверок Zulip, Zammad и Nextcloud. |
| [docs/adr/](docs/adr/README.md) | Уточнения архитектуры и новые решения с основаниями и последствиями. |
| [docs/plans/](docs/plans/) | Планы реализации выбранных эпиков с привязкой к EN/US. Сюда же можно добавить планы проверки гипотез и задачи по техническому долгу. |
| [docs/test-cases/](docs/test-cases/test-log.md) | Журнал прогонов, доказательства и сценарии ручной приёмки. Матрица тестов находится в §10.2 спецификации. |
| [docs/runbooks/](docs/runbooks/README.md) | Проверенные инструкции по запуску стендов, обновлению и восстановлению. |
| `frontend/` | Веб-приложение на React и Vite. |
| `backend/` | NestJS, миграции PostgreSQL, интеграции Zulip и Zammad, фоновый процесс в `src/worker/`. |
| `infra/` | Сценарии PowerShell, конфигурации локальных сервисов и подготовка синтетических данных. |
| `tests/e2e/` | Сквозные сценарии Playwright. Тесты отдельных модулей живут рядом с кодом или в тестовой папке приложения. |
| [docs/openapi.e00.json](docs/openapi.e00.json) | Контракт HTTP API платформы. |
| [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) | Реестр фактически подключённых компонентов и заимствований. |

При расхождениях в требованиях к MVP действует спецификация. По итогам эксперимента план ссылается на доказательство в журнале, а утверждённые изменения архитектуры фиксируются в ADR.
