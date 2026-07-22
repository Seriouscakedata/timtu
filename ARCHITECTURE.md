# Тимту — архитектура

Личный ассистент: Telegram-мост + два подписочных движка (Codex CLI, Claude Agent SDK).
Спроектирован с нуля, с переносом проверенных модулей предыдущего ассистента владельца.

## Принципы

1. **Экономика**: Codex CLI — основной исполнитель (лимиты выше). Claude — только supervised-задачи,
   интерактивный гейт `canUseTool` и приёмка. Никаких отдельных платных API.
2. **Параллельность**: 1 задача = 1 сессия движка = 1 рабочий каталог. Реестр в SQLite связывает
   задачу ↔ TG-сообщение ↔ session_id. Ответы — только reply на исходное сообщение задачи.
3. **Обязательный гейт**: рискованные действия (деньги, внешняя отправка, удаление, секреты,
   системное) требуют кнопки в TG. Для Codex — до запуска (task-level), для Claude — посреди
   выполнения (`canUseTool`).
4. **Durable everything**: intake дедупится по update_id, approvals переживают рестарт,
   доставка дедупится по (chat_id, delivery_key).

## Компоненты

```
Telegram ──► timtu.js (главный цикл)
              ├── lib/telegram.js   — API-клиент: polling, send/edit, документы, кнопки
              ├── lib/origin.js     — порт telegram-origin.js (reply-threading, идемпотентность)
              ├── lib/redact.js     — порт redact.js (скраб секретов из логов)
              ├── lib/db.js         — node:sqlite: tasks, approvals, deliveries, events, meta
              ├── lib/registry.js   — реестр задач поверх db
              ├── lib/policy.js     — порт risk-regex из policy.js ТИМа
              ├── lib/router.js     — выбор движка + модели/ризонинга (ярусы)
              ├── lib/gate.js       — approval-леджер + inline-кнопки + ожидание решения
              ├── lib/deliver.js    — сдача: текст (split ≤3800) + файлы с dedup
              ├── engines/codex.js  — codex exec: --json события, --output-schema сдача, resume
              ├── engines/claude.js — Agent SDK: query/resume, canUseTool → gate
              └── prompts.js        — личность Тимту + контракт сдачи
```

## Ярусы моделей (экономика)

| Ярус | Движок | Когда |
|---|---|---|
| default | codex gpt-5.6-terra / medium | обычные задачи: код, файлы, документы |
| deep | codex gpt-5.6-sol / high | исследования, презентации, сложный синтез |
| light | codex gpt-5.6-luna / low | служебные вызовы (роутинг, классификация) |
| supervised | claude sonnet | задачи с интерактивным гейтом; приёмка. Требует разовый `setup-token` |

## Жизненный цикл задачи

1. Сообщение в TG → TOFU-проверка владельца → dedup по update_id → запись задачи (queued).
2. Роутер: ярус/движок + оценка риска. Риск → approval-кнопки, задача ждёт (approval durable).
3. Запуск: каталог `tasks-workspace/<id>/`, спавн движка, статус-сообщение с прогрессом (edit).
4. События движка → прогресс; watchdog следит за временем/итерациями.
5. Сдача по схеме {summary, files[], risks[]} → доставка: текст reply'ем + файлы документами.
6. Reply на сообщение задачи → продолжение той же сессии (codex exec resume / SDK resume).

## Codex-инвокация (порт из brain.js ТИМа)

```
codex.exe exec -m <model> -c model_reasoning_effort="<effort>" \
  -s workspace-write -C <task-dir> --skip-git-repo-check \
  --json --output-schema <schema.json> -o <last-message.txt> --color never -
```
stdin: роль Тимту + контракт сдачи + задача. Схема strict: все properties в required.
Резолв бинаря: новейший каталог в `%LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe`.

## Мозг (диалог vs задача)

Каждое входящее сообщение проходит `lib/brain.js` — дешёвый роутер (Codex luna/low),
который классифицирует: `dialogue` (живой ответ, задача не создаётся), `task`
(в работу, с контекстом диалога), `clarify` (неоднозначная задача → уточняющие
вопросы, статус `awaiting_clarification`), `clarify_answer` (ответ на вопросы).
Журнал беседы — `lib/dialogue.js` (SQLite `dialogue`) — даёт контекст роутеру и
исполнителям. Личность и правила ответа — `prompts.js` (порт genesis ТИМа).

## Проекты (НЕ изолированы) и доступ

- Разработки живут в постоянной зоне `projects/<slug>/` (config `projectsDir`), а не
  в одноразовых каталогах. Задачи над тем же проектом продолжают его. Реестр —
  таблица `projects` + `lib/projects.js`.
- Роутер определяет `project` (новый/существующий), `target_path` (явно названный
  владельцем путь — работа прямо там), либо разовую мелочь (`projects/task-<id>/`).
- Песочница codex по умолчанию `danger-full-access` (полный доступ к машине, модель
  оригинального ТИМа); гейт `policy.js` остаётся первой линией на опасное.

## Self-edit (Тимту правит свой код)

`lib/self-edit.js` — роутер помечает задачу `self_edit`, если владелец просит изменить
самого Тимту. Контур: рабочее дерево должно быть чистым → git-ветка `self-edit/task-N`
→ codex (сильнейший профиль) правит `src/timtu` → проверки (`node --check` всех файлов
+ `node test/unit.mjs`) → **обязательный approval владельца** с diff (правки
предохранителей `policy.js`/`gate.js` особо помечаются) → commit + merge `--ff-only`
в master → рестарт `exit(42)`. `supervisor.ps1` ловит 42, поднимает новый код;
при крахе с непогашенным `self_edit_pending_health` — `git reset --hard` на последний
хороший коммит. Успешный старт сам гасит флаг health.

## Известные ограничения MVP

- Память-нейроны, голос (Whisper), фото/PDF intake — бэклог (задача #11), архитектурно совместимы.
- Claude-движок выключен до разового `setup-token` владельца (Codex закрывает всё).
- Полный доступ к машине: единственный предохранитель на опасное — гейт `policy.js` +
  approval; sandbox codex можно сузить до `workspace-write` в config (`codexSandbox`).
