# Сторонние компоненты

Zulip и Zammad предусмотрены как самостоятельные интеграции по [ADR-001 и ADR-002 спецификации](docs/Corporate_Platform_MVP.md#3-архитектурные-решения-adr). При подключении компонентов зафиксируйте фактические версии, лицензии и необходимые уведомления. Отдельно укажите происхождение каждого заимствованного файла или фрагмента.

| Компонент или файл | Репозиторий и тег / коммит | Лицензия и уведомление | Как используется и что изменено |
|---|---|---|---|
| Node.js | [24.23.0](https://github.com/nodejs/node/tree/v24.23.0) | MIT и лицензии включённых компонентов | Официальный образ Bookworm Slim. |
| npm | [npm CLI](https://github.com/npm/cli) | Artistic-2.0 | Workspaces и lockfile. Версия в Docker следует за зафиксированным Node-образом, локальная проверка использует npm 11.19.0. |
| React, React DOM | [19.3.1](https://github.com/react/react/tree/v19.3.1) | MIT | Интерфейс. |
| Vite | [8.4.1](https://github.com/vitejs/vite/tree/v8.4.1) | MIT | Сборка интерфейса. |
| NestJS | [12.6.3](https://github.com/nestjs/nest/tree/v12.6.3) | MIT | API, Express-адаптер. |
| TypeScript | [6.0.3](https://github.com/microsoft/TypeScript/tree/v6.0.3) | Apache-2.0 | Компиляция и проверка типов. |
| Playwright | [1.65.2](https://github.com/microsoft/playwright/tree/v1.65.2) | Apache-2.0 | Браузерные проверочные сценарии. |
| node-postgres | [node-postgres](https://github.com/brianc/node-postgres) | MIT | Драйвер PostgreSQL. Версию фиксирует lockfile. |
| PostgreSQL | [17.12](https://www.postgresql.org/docs/17/release-17-12.html) | PostgreSQL License | Отдельные базы E00, Zulip и Zammad. |
| Zulip Server и исходный Compose-файл | [Zulip 13.3](https://github.com/zulip/zulip/tree/13.3), [docker-zulip 13.3-0](https://github.com/zulip/docker-zulip/tree/13.3-0) | Apache-2.0, лицензия Compose рядом с файлом | Неизменённый `infra/upstream/zulip/compose.yaml`. Настройки E00 в отдельном overlay. |
| Zammad и исходный Compose-файл | [Zammad 7.3.1](https://github.com/zammad/zammad/tree/7.3.1), [zammad-docker-compose v17.6.2](https://github.com/zammad/zammad-docker-compose/tree/v17.6.2) | AGPL-3.0, лицензия Compose рядом с файлом | Неизменённый `docker-compose.yml` сохранён как `infra/upstream/zammad/compose.yaml`. Overlay и синтетические настройки отдельно. |
| GreenMail | [2.1.15](https://github.com/greenmail-mail-test/greenmail/tree/release-2.1.15) | Apache-2.0 | Изолированный SMTP/IMAP для синтетической почты. |
| RabbitMQ, Redis, Memcached, Elasticsearch | [RabbitMQ](https://github.com/rabbitmq/rabbitmq-server), [Redis](https://github.com/redis/redis), [Memcached](https://github.com/memcached/memcached), [Elasticsearch](https://github.com/elastic/elasticsearch) | MPL-2.0, Redis 8 с несколькими вариантами лицензии, BSD-3-Clause, лицензионные условия поставки Elastic | Немодифицированные сервисные образы. Теги и digest закреплены в overlay. |

Точные версии транзитивных зависимостей перечислены в `package-lock.json`, digest образов — в `Dockerfile`, `compose.yaml` и `infra/*.e00.yaml`. Код приложений Zulip и Zammad в исходники платформы не копируется.
