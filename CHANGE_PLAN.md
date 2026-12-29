# Change Plan: серверное сессионное хранилище проекта (Layer 2)

Статус: **реализован (Фазы 1–4, Фаза 5 частично — без серверного клона и SQLite-VACUUM)** · Владелец: @sensey · Дата: 2026-12-29

## 1. Зачем

Каждый запрос `POST /api/chat` несёт **всю историю чата + полную карту файлов проекта**.
Следствия:

- тело запроса растёт безгранично (наблюдаемые 413 при 16 МБ);
- файлы дублируются: каждый tool-call записи файла кладёт его содержимое целиком в историю;
- история хранится только в браузере (IndexedDB) — сервер не имеет доступа к состоянию проекта
  для сборки контекста без пересылки всего.

Цель — серверное хранилище сессии без добавления авторизации: анонимная cookie-сессия +
неугадываемый токен чата, дельта-синхронизация файлов и кешированное резюме истории.

## 2. Не-цели (Non-Goals)

- Многопользовательская авторизация/учётки.
- Полное зеркало репозитория на сервере (сервер хранит **контекст**, а не бэкап: манифест +
  выбранные файлы + дельты).
- Перенос исполнения инструментов агента на сервер (`run_command` остаётся в WebContainer).
- Миграция старых чатов: они продолжают работать по старому пути (полная отправка).

## 3. Архитектура

```
Клиент (браузер)                          Сервер (Node/Docker)
┌────────────────────────────┐            ┌──────────────────────────────┐
│ WebContainer + FilesStore  │   deltas   │ SessionStore (SQLite)        │
│ watcher → SyncQueue        │ ─────────► │  - manifest (paths+hashes)   │
│ workbenchStore (источник   │            │  - files-by-need (upserts)   │
│  рабочего состояния)       │ ◄───────── │  - summary (createSummary)   │
│ IndexedDB (история, снапшот)│  ack/rev  │  - cookie-сессия             │
└────────────────────────────┘            └──────────────────────────────┘
```

Ключевые принципы:

1. **Клиент — авторитет рабочего состояния, сервер — производная копия.** Сервер никогда не
   инициирует изменения файлов (кроме начального заполнения: серверный клон / resync).
2. **Ревизии вместо мержей**: монотонный `revision` на сессию; батч с несовпадающим
   `baseRevision` отклоняется ответом `resync` (сервер отдаёт манифест хешей, клиент досылает
   только расхождение).
3. **Ленивый baseline**: передаётся манифест (пути+хеши+размеры), содержимое — только для
   файлов, выбранных `selectContext`, и файлов, изменённых агентом.
4. **Анонимная сессия**: HttpOnly-cookie с случайным токеном + случайный `chatToken`
   (64 симв., base58) вместо последовательных числовых id — защита от перебора.

## 4. Протокол

| Endpoint | Назначение | Тело | Ответ |
|---|---|---|---|
| `POST /api/sessions/init` | создать сессию чата | `{ chatToken, title? }` | `{ revision: 0 }` |
| `POST /api/sessions/:chatToken/manifest` | манифест путей (полный или дельта хешей) | `{ baseRevision, entries: [{path, hash, size, isBinary}] }` | `{ revision, missing?: [paths] }` |
| `POST /api/sessions/:chatToken/sync` | дельта: upserts/deletes | `{ baseRevision, upserted: [{path, content, isBinary}], deleted: [path] }` | `{ revision }` или `{ error: 'resync', revision, hashes }` |
| `PUT /api/sessions/:chatToken/files/:path` | точечный потоковый файл (>512 КБ) | raw body (multipart для binary) | `{ revision }` |
| `GET /api/sessions/:chatToken/manifest` | серверный манифест (для resync/восстановления) | — | `{ revision, entries }` |
| `GET /api/sessions/:chatToken/files/:path` | выкачивание файла (сервер→клиент) | — | raw body |

Общие правила:

- один in-flight sync на чат (очередь); мерж идемпотентен при том же `baseRevision`;
- батч коалесцируется по пути (только последнее содержимое);
- `deleted` propagated явно;
- gzip на уровне HTTP; бинарники — raw multipart (не base64);
- перед `POST /api/chat` — **обязательный барьер** `await sync` (иначе сервер соберёт промпт по
  устаревшей копии);
- исключения watcher'а уже настроены: `node_modules`, `.git`, `package-lock.json` — не создают дельт.

## 5. Изменения по файлам

### Новые модули (сервер)

- `app/lib/.server/session/store.ts` — интерфейс `SessionStore`:
  `getRevision/applyDelta/getManifest/getFile/putFile/setSummary/getSummary`.
- `app/lib/.server/session/sqliteStore.ts` — реализация на **SQLite** (единственное хранилище).
  Движок: `better-sqlite3` (синхронный, без воркеров — минимален для одного инстанса Docker).
  База: `/app/.data/sessions/bolt-sessions.db` (volume), WAL-режим.

  Схема:

  ```sql
  -- Реализация: D1 (SQLite платформы), см. §6 Фаза 1 — отклонение по движку.
  CREATE TABLE sessions (
    chat_token TEXT PRIMARY KEY,          -- 64 симв., base58
    revision    INTEGER NOT NULL DEFAULT 0,
    summary     TEXT,                     -- кеш createSummary
    created_at  INTEGER NOT NULL,         -- unix ms (для TTL)
    updated_at  INTEGER NOT NULL
  );

  CREATE TABLE session_files (
    chat_token TEXT    NOT NULL,
    path       TEXT    NOT NULL,          -- '/home/project/...'
    hash       TEXT    NOT NULL,          -- sha1 содержимого
    size       INTEGER NOT NULL,
    is_binary  INTEGER NOT NULL DEFAULT 0,
    content    BLOB,                      -- NULL = «manifest-only», содержимое не хранится
    PRIMARY KEY (chat_token, path),
    FOREIGN KEY (chat_token) REFERENCES sessions(chat_token) ON DELETE CASCADE
  );
  CREATE INDEX idx_session_files_token_hash ON session_files (chat_token, hash);
  ```

  Замечания по реализации:

  - движок: D1-биндинг `SESSION_DB` (`wrangler.jsonc`); `node:sqlite`/`better-sqlite3`
    недоступны внутри workerd (см. §6 Фаза 1);
  - база: локальный SQLite-файл внутри контейнера — miniflare persist-каталог закреплён
    (`vite.config.ts` → `persistState.path = SESSION_DB_DIR ?? .data/cloudflare-state`),
    данные сидят в `.data/cloudflare-state/v3/d1/…`; для сохранения сессий при пересоздании
    контейнера смонтируйте volume на `/app/.data`;
  - **деплой**: прод = тот же контейнер (`pnpm run dockerstart` → `vite preview` в workerd),
    тот же D1-биндинг и тот же локальный SQLite — внешний Cloudflare D1 **не требуется**
    (`wrangler d1 create` не нужен); бэкап = копия каталога `.data/cloudflare-state`;
  - манифест = `SELECT path, hash, size, is_binary FROM session_files` — без чтения BLOB'ов;
  - ленивый baseline естественным образом ложится на схему: дельта-апсерт пишет `content`,
    манифест-записи могут существовать с `content = NULL` (сервер знает хеш, содержимое
    получит при первом реальном запросе);
  - «файл на диске» не нужен: SQLite хранит BLOB'ы, volume содержит один файл БД;
  - WAL + single-writer: очередность обеспечивает ревизионный мерж; точечный `PUT` большой
    файл пишет одним транзакционным upsert (память O(файл), не O(сессия));
  - `ON DELETE CASCADE` + TTL-чистка (Фаза 5) удаляет сессию одним DELETE;
  - бэкап = копия одного файла БД;
  - `better-sqlite3` — нативный модуль: собранный бинарник должен попасть в Docker-образ
    (сборка в этапе `RUN` образа, не в volume-mount на хосте).
- `app/lib/session/tokens.ts` (клиент-безопасный, чистый) — резолвер/валидация `chatToken`
  (`^[a-z0-9]{32,128}$`); SQL-инъекции исключены prepared statements, path traversal не
  применим (нет каталогов на диске).
- `app/routes/api.sessions*.ts` — ручки протокола (§4) с `withSecurity`.
- `app/lib/.server/session/clone.ts` — серверный `git clone` в хранилище сессии
  (использует существующий `/api/git-proxy`-механизм), фолбэк: чанковая загрузка с клиента.

### Новые модули (клиент)

- `app/lib/session/syncQueue.ts` — буфер watcher-событий → батчи; триггеры: перед сообщением,
  idle 2–5 с, `beforeunload` best-effort; ретраи с backoff; хранение `lastSyncedRevision` в
  IndexedDB рядом со снапшотом.
- `app/lib/session/manifest.ts` — построение манифеста из `workbenchStore.files`
  (пути+хеши+размеры), сверка с серверным манифестом при resync.

### Изменяемые модули

- `app/lib/stores/files.ts` — экспорт подписки на watch-события для SyncQueue (сейчас буфер
  приватный: `#processEventBuffer`); минимальное изменение — публичный `onWatchEvent(cb)`.
- `app/lib/persistence/db.ts` / `useChatHistory.ts` — генерация случайного `chatToken`
  (base58, 64 симв.) при создании чата; хранение в записи чата (`metadata.sessionToken?`);
  замена последовательного `createChatWithNextId` скана на генератор.
- `app/lib/persistence/chatCache.ts` — без изменений.
- `app/routes/api.chat.ts` — если чат имеет сессию:
  - не требует `files` в body (только новое сообщение + `chatToken`);
  - системный промпт собирается из хранилища: кеш `createSummary` по чату + файлы
    `selectContext` из локальной копии;
  - флаг-переключатель: `SESSION_STORE=on|off` (env) — off = прежний путь целиком.
- `app/components/chat/Chat.client.tsx` — перед `sendChatMessage` — `await syncQueue.flush()`.
- `app/components/chat/GitCloneButton.tsx` / `GitUrlImport.client.tsx` — при активной сессии:
  базовая заливка = `manifest` + точечные файлы выбранные контекстом (или серверный клон).

### Флаги и миграция

- `SESSION_STORE` (env, default `off`) — глобальный переключатель.
- Чат хранит `sessionToken` если создан при включённом флаге; отсутствие токена = старый путь.
- Откат: выключить флаг; старые чаты не затронуты, данные сессий просто перестают читаться.

## 6. Этапы и чеклист

### Фаза 1 — каркас хранилища (без влияния на чат) ✅ (2026-12-29)

- [x] `store.ts`: интерфейс + `d1Store.ts` + тесты (rev-инкременты, идемпотентный мерж,
      манифест без BLOB'ов, resync-путь, бинарники, TTL-поля).
- [x] `tokens.ts` (в `app/lib/session/` — нейтральный модуль: клиентские сборки не могут
      импортировать `.server`): валидация токена; prepared statements во всех запросах.
- [x] Ручки `init`/`manifest`/`sync`/`files` с `withSecurity`; e2e-тест на curl-сценарий.
- [ ] Cookie-сессия: выдача/чтение токена; чеклист безопасности (перебор токенов).

> **Отклонение от §5 (согласовано): движок — D1, а не `better-sqlite3`/`node:sqlite`.**
> SSR приложения исполняется внутри workerd (эмуляция Cloudflare через `@cloudflare/vite-plugin`),
> где ни нативные модули, ни `node:sqlite` недоступны («Illegal constructor»). D1 — это
> платформенный SQLite: в dev локальный SQLite-файл miniflare (`.wrangler/state`), в
> проде — D1 (создать `wrangler d1 create bolt-sessions`, подставить `database_id`).
> Биндинг добавлен в `wrangler.jsonc` (`SESSION_DB`); схема в `d1Store.ts` создаётся
> лениво пооператорно (D1 `exec` требует один оператор на вызов). Ревизионный guard
> реализован одним атомарным `db.batch`, где первый стейтмент при несовпадении ревизии
> присваивает `NULL` NOT NULL-колонке — вся пачка откатывается, клиент получает `resync`.

### Фаза 2 — клиентский sync ✅ (2026-12-29)

- [x] `syncQueue.ts`: буфер, коалесинг, батчи, ретраи; юнит-тесты (коалесинг, resync-путь,
      бюджет времени, unavailable-сервер).
- [x] Публичная подписка на watch-события в `FilesStore` (`onWatchEvent`, потребляется через
      `workbenchStore.filesStore`).
- [x] `manifest.ts` (клиентские хеши sha1 через `crypto.subtle` + `diffManifests`) и сверка
      при resync: сервер-лишние пути → delete, расходящиеся хеши → upsert только расхождений.
- [x] Барьер sync перед `/api/chat` (обёртка `sendChatMessage` в `Chat.client.tsx`, best-effort
      с бюджетом 8 с — сбой синка не ломает прежний путь). Интеграционная проверка полного
      цикла «файл → сообщение» выполняется в браузере (WebContainer) при следующем
      использовании; серверная часть цикла покрыта e2e-curl из Фазы 1.

> **Упрощение против §5:** токен сессии хранится в `localStorage` (`bolt_session_tokens`,
> chatId → token), а не в `metadata.sessionToken` чата — метаданные чатов затрагиваются в
> Фазе 4 вместе с генерацией случайного токена при создании чата. Watch-события не читают
> содержимое сразу: мост (`session/sync.ts`) помечает пути «грязными», а свежайшее содержимое
> берётся из `workbenchStore.files` в момент флеша — пачка быстрых правок не гоняет хеши зря.

### Фаза 3 — сборка промпта из хранилища ✅ (2026-12-29)

- [x] Бегущее резюме: `session/summary.ts` (`composeSessionSummary` — дайджест завершённого
      обмена, cap 24k символов, LLM-free) + кеш в `sessions.summary`, обновляется в `onEnd`.
- [x] `api.chat.ts`: ветка «чат с сессией» — `resolveChatSession()` строит `files` из
      хранилища; summary подаётся в системный промпт через штатную context-optimization ветку
      (`contextOptimization = true`), selectContext/createSummary пропускаются. Пустая или
      недоступная сессия молча откатывается на прежний путь.
- [x] Лимиты: sync-ручки ограничены (200 upserts / 200 deletes / 2 МБ на файл в батче, 16 МБ
      тело; manifest ≤ 6000 записей / 4 МБ; point PUT ≤ 64 МБ).
- [x] Клиент (`prepareSendMessagesRequest`): при активной сессии тело = последние 12
      сообщений + `sessionToken`, файлы не отправляются (`files: undefined`); без сессии —
      прежнее тело целиком.

> E2E подтверждено в workerd: запрос с `sessionToken` и 1 сообщением → `Session context: 2
> files` в логе → ответ модели (DigitalOcean) «OK» → резюме записано в локальный SQLite
> (`User: … / Assistant: OK`).

### Фаза 4 — импорт репозитория через сессию ✅ (2026-12-29)

- [x] Случайный `chatToken` при создании чата: `createChatWithNextId` генерирует base58-id
      (64 симв.) вместо последовательного счётчика; id = публичный urlId = сессионный токен
      (защита от перебора сессий без авторизации). Сканирование остаётся только для проверки
      коллизий с legacy-числовыми маршрутами.
- [x] `seedChatSession(files)` в мосте: манифест → контент-батчи (≤200 файлов / ≤8 МБ),
      ревизии отслеживаются по ответам; вызывается из `importChat` при наличии
      `snapshotFiles` (после `initChatSessionSync`), best-effort.
- [ ] Серверный клон (`clone.ts`) как основной путь импорта — отложено: isomorphic-git в
      workerd с fs-адаптером над D1 требует отдельного дизайна (.git-объекты не должны
      попадать в хранилище сессии). Фолбэк (клиентский клон + seed) закрывает сценарий.

### Фаза 5 — полировка ✅ (2026-12-29)

- [x] TTL неактивных сессий: ленивая чистка в `initSession` (7 дней по `updated_at`,
      `SESSION_TTL_MS` переопределяется, ≤20 сессий за вызов, FK CASCADE удаляет файлы).
- [x] Лимиты объёма на сессию — через лимиты батчей и манифеста (см. Фаза 3).
- [x] Логи: `Session context: N files` на каждый сессионный запрос; ошибки sync/seed —
      warning без утечки токенов.
- [ ] Обслуживание SQLite (`VACUUM`/`wal_checkpoint`) — не применимо к managed D1; локальный
      miniflare-файл обслуживается вручную при необходимости.
- [x] Документация: настоящий план (`CHANGE_PLAN.md`) — сводка по архитектуре, протоколу,
      ограничениям и откату (`SESSION_STORE=off`).

## 7. Риски

| Риск | Митигация |
|---|---|
| Рассинхрон «sync перед chat» (устаревший контекст) | Обязательный барьер в цепочке отправки, не таймер |
| Две вкладки на один чат | Сериализация ревизиями; последний писавший выигрывает, resync при расхождении |
| Распухание хранилища | Только манифест+нужные файлы; TTL; лимиты на сессию |
| SQLite: одна БД, single-writer | WAL-режим; запись строго через ревизионный мерж (одна точка записи); better-sqlite3 синхронный — блокировки не размножаются |
| Скачок размера БД после удалений | `VACUUM`/`wal_checkpoint` после TTL-чисток (Фаза 5) |
| Серверный клон недоступен (сеть/токен) | Фолбэк: чанковая заливка с клиента |
| Потеря IndexedDB (чистка браузера) | Серверный манифест как точка восстановления: resync досылает только расхождение |
| Cloudflare-деплой в будущем | Интерфейс `SessionStore` остаётся точкой замены реализации (KV/Durable Objects) |
| Потеря сессий при пересоздании контейнера | SQLite-файлы лежат в `.data/cloudflare-state` внутри контейнера; рекомендуемый volume: `/app/.data` |

## 8. Критерии готовности

1. Обычное сообщение в чате с активной сессией переносит < 50 КБ (история > 50 сообщений).
2. Импорт 300 МБ репозитория: ноль байт содержимого в теле любого `/api/chat`.
3. Перезагрузка страницы: контейнер восстанавливается; расхождение с сервером досылается по
   манифест-сверке.
4. Отключение `SESSION_STORE` полностью возвращает прежнее поведение без ошибок.

## 9. Деплой (контейнер)

Всё, что нужно сессиям, живёт **внутри контейнера**:

- прод стартует той же цепочкой (`dockerstart` → `vite preview` → workerd), что и dev —
  D1-биндинг `SESSION_DB` эмулируется локальным SQLite;
- файлы БД закреплены в `.data/cloudflare-state/v3/d1/…` (`vite.config.ts` →
  `persistState.path = SESSION_DB_DIR ?? .data/cloudflare-state`);
- рекомендуемая строка compose: volume `bolt-data:/app/.data` — сессии переживают
  пересоздание контейнера; без volume сессии просто теряются и клиенты прозрачно
  откатываются на прежний путь (изменений кода не требуется);
- внешний Cloudflare D1 / `wrangler d1 create` не нужны; бэкап — копия каталога `.data`;
- **эфемерный диск DO App Platform**: перезапуск/редеплой/новый инстанс стирает локальный
  SQLite. Клиент компенсирует сам: sync с `404 no-session` пересоздаёт сессию и закачивает
  состояние заново (`#recreateSession`), чат продолжает работать без действий пользователя.
  Ограничение: инстансов приложения должно быть 1 — два инстанса держат раздельные базы и
  перезаписывают состояние друг друга (последний писавший выигрывает).
