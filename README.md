# Корпоративная платформа

Закрытая веб-платформа для корпоративных чатов, общей входящей почты, поручений и работы руководителя. Первый пилот пройдёт на предприятии «Энерготехавтоматизация». ИИ-выжимка входит в MVP, а более самостоятельные агенты предусмотрены на следующих этапах.

## С чего начать

[Функциональный срез E00 принят](docs/test-cases/E00-acceptance.md#результат-ручной-приёмки-04122026). Следующий этап — [E01. Пользователи, роли и структура](docs/plans/E01-identity.md), план на согласовании. Для локального запуска E00 нужны PowerShell 7, Node.js 24 LTS, npm 11 и запущенный Docker Desktop с контекстом `desktop-linux`.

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

Для остановки полного контура с сохранением данных:

```powershell
docker --context desktop-linux compose -p corp-e00 --env-file .env --env-file .env.integration --env-file .env.runtime -f compose.yaml -f compose.real.yaml stop
```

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
| [docs/openapi.e00.json](docs/openapi.e00.json) | Контракт маршрутов среза. |
| [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) | Реестр фактически подключённых компонентов и заимствований. |

При расхождениях в требованиях к MVP действует спецификация. По итогам эксперимента план ссылается на доказательство в журнале, а утверждённые изменения архитектуры фиксируются в ADR.
