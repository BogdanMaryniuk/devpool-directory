# Безпечне відновлення GitHub App

Ціль: `BogdanMaryniuk/devpool-directory`; код — `development`; дані — `__STORAGE__`.

Запуск [Matrix Sync 50445276747](https://github.com/BogdanMaryniuk/devpool-directory/actions/runs/50445276747) від 19 грудня 2026 року зупинився до створення installation token: `APP_ID` і `APP_PRIVATE_KEY` були недоступні job. Це підтверджує проблему конфігурації цього запуску, але не доводить відсутність App або ключа в інших облікових записах чи середовищах.

## Мінімальні дозволи

| Рівень | Дозволи | Область |
|---|---|---|
| Реєстрація App | Issues: Read and write; Contents: Read and write; Metadata: Read | Без account/organization permissions |
| Installation | Only select repositories | Тільки `BogdanMaryniuk/devpool-directory` |
| Matrix aggregate token | `permission-issues: write`, `permission-contents: write` | Тільки цей репозиторій |
| Cleanup token | `permission-issues: write` | Тільки цей репозиторій |
| Migration token | `permission-contents: write` | Тільки цей репозиторій |
| Source shards | Стандартний read-only `github.token` | Публічні партнерські issues/PR; доступ перевіряє preflight |

`Administration`, `Actions`, `Workflows`, `Pull requests: write`, Members та інші organization/account permissions для цих операцій не потрібні. Зміни YAML публікує власник або підключений редактор репозиторію; App не редагує workflows. Issues write не вважається доказом можливості hard delete: це окрема перевірка `viewerCanDelete` під фактичним Cleanup token.

Для App, що працює тільки в Actions, не потрібні webhook events, OAuth callback або user authorization. Вимкніть `Active` у Webhook та обмежте доступність App власним обліковим записом. Recovery workflows використовують `actions/create-github-app-token@fee1f7d63c2ff003460e3d139729b119787bc349` (v2) та залишають автоматичне відкликання ввімкненим; `skip-token-revoke` не задається. У post-step перевіряйте повідомлення `Token revoked`: мережевий збій revoke action може позначити лише warning.

Початковий pin `d72941d797fd3113feb6b93fd0dec494b13a2547` замінений до першої видачі робочого App token. Його виконуваний parser шукає `INPUT_PERMISSION_`, тоді як GitHub runner передає inputs `permission-*` із префіксом `INPUT_PERMISSION-`. Через це явне звуження прав губиться. Виконуваний parser нового v2 pin перевірено на Issues-only, Contents-only та Matrix профілях; він передає явні permissions разом із repository scope в API створення токена.

## 1. App та репозиторій

1. Для цього fork уже створений приватний [bm-devpool-directory](https://github.com/settings/apps/bm-devpool-directory), власник `BogdanMaryniuk`, App ID `6299298`; [installation `194873233`](https://github.com/settings/installations/194873233) обмежена одним цільовим репозиторієм. Під час відновлення використовуйте саме цей App та перевіряйте фактичний slug.
2. Задайте тільки дозволи з таблиці. Якщо дозволи існуючого App змінені, прийміть оновлення installation permissions.
3. Встановіть App для `BogdanMaryniuk` через **Only select repositories → devpool-directory**.
4. У [Repository Settings](https://github.com/BogdanMaryniuk/devpool-directory/settings) увімкніть **Features → Issues**. На момент початкової перевірки API повертав `has_issues=false`.
5. У [Actions secrets](https://github.com/BogdanMaryniuk/devpool-directory/settings/secrets/actions) додайте repository secrets `APP_ID` та `APP_PRIVATE_KEY`. Перший — числовий App ID, не Client ID чи Installation ID; другий — повний PEM. Вводьте ключ безпосередньо в GitHub або через захищений локальний stdin, ніколи в чат, репозиторій чи workflow log.
6. У [Actions variables](https://github.com/BogdanMaryniuk/devpool-directory/settings/variables/actions) задайте `APP_SLUG` — фактичний slug без `[bot]`. Залиште `ALLOW_LIVE_SYNC=false`, `ALLOW_SCHEDULED_SYNC=false`.

Якщо ключ треба замінити, згенеруйте новий у налаштуваннях App, оновіть secret і перевірте token issuance. Старий ключ відкликайте після успішної перевірки нового, якщо немає підтвердженої компрометації. Owner PAT для штатних create/update/data-commit операцій не потрібен.

## 2. Міграція directory references

На перевіреному storage commit `0111f4b5e5c978d635bcbb7aebfafd8b95303f53`:

- `index.json`: 92 прив'язки ведуть на `devpool-directory/devpool-directory`, а не цей fork.
- `mirror-state.json`: 1 033 записи, з них 92 містять такі foreign directory references.
- Простого очищення `index.json` недостатньо: другий файл може відновити хибні номери.

В Actions відкрийте **Directory State Migration** на `development`:

1. Запустіть `dry_run=true`; завантажте `directory-migration-plan.json`.
2. Перевірте target, storage `baseSha`, список `detached`, збережену кількість записів та рівно два `changedFiles`: `index.json`, `mirror-state.json`.
3. Повторіть із `dry_run=false` та точним `approved_plan_sha256` із preview. Digest прив'язаний до повного результату обох файлів і базового commit. Зміна storage вимагає нового preview.
4. Перевірте App-authored commit у `__STORAGE__`, збережену історію та незмінні source/lifetime файли.

Міграція не викликає issue API. Вона видаляє foreign entries з індексу та тільки `directory_issue_number`/`directory_issue_url` із відповідних mirror-state entries. Невалідні або неповні references зупиняють її. Власні local mappings зберігаються; Matrix перевіряє їхнє існування, body та автора перед використанням.

## 3. Preflight без записів

Запустіть **GitHub App Preflight (no repository writes)** на `development`.

Він перевіряє App ID, наявність PEM, реальний slug, видачу token із точними scopes, доступ тільки до target, Issues feature, storage ref, foreign references і зразок REST/GraphQL читання публічного партнера під тим самим reader token, що мають shards. Окремо перевіряється стандартний token для читання target issues у preview. Cleanup capability перевіряється Issues-only App token.

Якщо жодного issue ще немає, Cleanup capability лишається **UNVERIFIED** і відповідний job завершується помилкою. Успішні Matrix access/preview-reader checks дозволяють продовжити перевірку Matrix, у якому hard deletion вимкнена. Це не готовність Cleanup: його capability перевіряють знову, коли існуватиме справжній кандидат. Не створюйте тестовий issue лише для цього без належного дозволу.

Preflight не пише issues, коментарі, labels, refs чи налаштування. Він не доводить доступність кожного джерела або дозвіл усіх branch rules на майбутній commit; це перевіряють наступні етапи.

## 4. Matrix preview

Для першої перевірки після перенесення запустіть **Matrix Sync**, `mode=preview`, `full_resync=true`. Перегляньте `aggregate-preview/summary.json` та `mirror-migration-plan.json`. Перший apply теж має використовувати `full_resync=true`: успішний preview не переносить свої результати до наступного запуску.

Потрібні всі заплановані shards. Відсутній output, інший run/commit/storage context, помилка partner API, чужий автор mirror або неоднозначна identity блокують запис. `issues-map.json` передається shards, тому інкрементальні запуски більше не перетворюються на випадковий cold start. Лише committed `sync-metadata.json` визначає наступний watermark; успішний preview його не просуває.

У свіжому fork preview може запланувати багато нових mirrors. Перевірте обсяг перед apply. Preview не змінює GitHub issues або storage і не публікує Twitter posts.

## 5. Робоча синхронізація

Після перевірок задайте `ALLOW_LIVE_SYNC=true`, потім запустіть:

```text
workflow: Matrix Sync
branch: development
mode: apply
confirmation: APPLY BogdanMaryniuk/devpool-directory
full_resync: true
```

Перевірте автора `${APP_SLUG}[bot]`, canonical single-URL bodies, дублікати, App-authored storage commit та актуальні source statuses. Для hourly live schedule окремо задайте `ALLOW_SCHEDULED_SYNC=true`; для лише ручного apply залиште false. Для зупинки майбутніх робочих запусків поверніть обидві змінні в false. Це не скасовує вже виконані дії поточного job.

У recovery workflow явно `ALLOW_MATRIX_DELETIONS=false` та `FINAL_DEDUP=false`: Matrix не видаляє unpriced mirrors і raced duplicates, а відображає їх для окремого перегляду. Збереження таких candidates може тимчасово означати зайві mirrors; не стверджуйте, що cleanup виконано. Закриття існуючого mirror відповідно до закритого partner issue — окрема дозволена операція синхронізації статусу, не close fallback для дубліката.

## 6. Cleanup: тільки переглянутий план

Push у `development` запускає preview. Потрібен коректний `APP_SLUG`; відсутній slug дає явну конфігураційну помилку.

1. Запустіть **Cleanup Deduplicates (App)** із `mode=preview`.
2. Перегляньте `cleanup-plan.json`. Старіший перевірений App mirror зберігається; новіші exact canonical URL duplicates можуть бути кандидатами. PR, звичайні issues, unpriced/ambiguous groups і незнайомі автори зберігаються.
3. Unresolved group, помилка partner API або `viewerCanDelete=false` блокують live cleanup. Не розширюйте права навмання.
4. Для дозволеного cleanup запустіть `mode=apply`, передайте `approved_plan_sha256` із preview. Потрібні `ALLOW_LIVE_SYNC=true` та `development`. Код перечитує групи, перевіряє digest, keepers та всі deletion capabilities до першої mutation; після кожного видалення перевіряє, що issue більше недоступний.

Close fallback відсутній. GraphQL HTTP 200 з `errors` або без `deleteIssue` не є успіхом. Помилка partner read, включно з 404, не дозволяє видалити mirror. App identity/permission failure не перемикає credential на PAT.

## Перевірка коду та межі

```bash
bun install --frozen-lockfile --ignore-scripts
npm run test:recovery
npm run build
```

Recovery tests використовують mock clients без мережевих записів. Старі integration tests можуть створювати issues в інших репозиторіях; вони не входять до цього запуску. AI-Defender core CI залишається активним. Інші legacy manual maintenance workflows не є частиною recovery path та потребують окремого перегляду перед запуском. У старих ancillary CI workflows залишаються окремі ризики mutable actions/default token permissions; цей recovery не є повним аудитом усього CI.

GitHub connector надає інструменти публікації коду, але не реєстрації App чи зміни Actions secrets/settings. Для цих дій потрібна авторизована web session власника. Sign-in/2FA та введення ключа виконуються в захищеному інтерфейсі GitHub, без передавання ключа в чат.

## Джерела GitHub

- [Вибір дозволів GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app).
- [Installation access tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app).
- [Pinned v2 token action](https://github.com/actions/create-github-app-token/tree/fee1f7d63c2ff003460e3d139729b119787bc349).
- [Виконуваний v2 parser permissions](https://github.com/actions/create-github-app-token/blob/fee1f7d63c2ff003460e3d139729b119787bc349/dist/main.cjs#L47711-L47726).
- [GraphQL Issue capabilities](https://docs.github.com/en/graphql/reference/objects#issue).
