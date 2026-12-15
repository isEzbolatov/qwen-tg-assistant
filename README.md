# Qwen Telegram Assistant

Личный ИИ-помощник в Telegram для круглосуточной работы **полностью бесплатно и без привязки банковской карты**:
- **Модели ИИ с авто-фолбэком:** `qwen/qwen4-35b-a3b` (NVIDIA NIM) → `qwen/qwen3.8-27b` (Groq) → `nvidia/nemotron-3-ultra-550b-a55b` (NVIDIA NIM) → `gemini-flash-latest` (Google AI Studio) → `openrouter/free` (OpenRouter).
- **Голос и фото:** расшифровка голосовых через Groq Whisper (`whisper-large-v3-turbo`), распознавание изображений через изолированную Vision-цепь (`nemotron-3.5-super-vl-120b` → `qwen3.8-27b` → `openrouter/free`).
- **Долгая память и поиск:** ручные команды + фоновое извлечение фактов (`AUTO_LEARN`, без расхода дневной квоты OpenRouter), веб-поиск через DuckDuckGo (`ddgs`) с защитой от prompt-инъекций.
- **Напоминания и дайджест:** одноразовые и `daily` напоминания, утренний дайджест в часовом поясе пользователя и кэш пробуждения для экономии квоты Neon Postgres (`100 CU-ч/мес`).

## Команды бота

- `/start`, `/help` — приветствие и справка по возможностям
- `/remember <текст>` — сохранить факт, правило (`rule: ...`) или знание (`knowledge: ...`)
- `/memory`, `/forget <id | all>` — просмотр и удаление записей памяти
- `/reset` — очистить историю диалога (долговременная память остаётся)
- `/model [алиас | default]` — текущая модель или переключение (`qwen4`, `qwen3.8`, `gemini`, `ultra`, `nemotron`, `gemma`)
- `/search <запрос>` — веб-поиск со сводкой и ссылками
- `/remind <когда> | <текст>` — напоминание (`15m`, `18:30`, `завтра 09:00`, `2026-12-20 14:00`, `daily 09:00`)
- `/reminders`, `/delremind <id>` — список и удаление напоминаний
- `/tz [пояс]` — часовой пояс (`Europe/Moscow`, `MSK`, `UTC+3`)
- `/digest [HH:MM | on | off]` — настройка утреннего дайджеста

---

## Локальный запуск (Windows / macOS / Linux)

1. Скопируй `.env.example` в `.env` и заполни минимум `TELEGRAM_BOT_TOKEN`, `ALLOWED_USER_IDS` и хотя бы один ИИ-ключ (`NVIDIA_API_KEY`, `GROQ_API_KEY`, `GEMINI_API_KEY` или `OPENROUTER_API_KEY`).
2. Оставь `BOT_MODE=polling` и пустой `DATABASE_URL` (будет использоваться локальная SQLite `data/assistant.db`).
3. Запусти бота:
   ```powershell
   .\.venv\Scripts\python.exe -m bot.main
   ```

Проверка качества и тестов:
```powershell
.\.venv\Scripts\ruff.exe check .
.\.venv\Scripts\mypy.exe bot tests
.\.venv\Scripts\pytest.exe -v
```

---

## Бесплатный деплой 24/7 без карты

### 1. Получи бесплатные API-ключи (вход через Google)

1. **Groq** (`GROQ_API_KEY` — Qwen 3.8 + голосовые Whisper):
   - Открой https://console.groq.com/ → *Continue with Google*.
   - Перейди в **API Keys → Create API Key** и сохрани ключ `gsk_...`.
2. **NVIDIA NIM** (`NVIDIA_API_KEY` — Qwen 4 35B и Nemotron 550B/VL):
   - Открой https://build.nvidia.com/ → войди через Google / email и подтверди номер по SMS (карта не нужна).
   - Открой любую модель (например `qwen/qwen4-35b-a3b`) → **Get API Key** и сохрани `nvapi-...`.
   - *(Если SMS не проходит — ключ можно не указывать: бот автоматически начнёт с Groq Qwen 3.8 и OpenRouter.)*
3. **OpenRouter** (`OPENROUTER_API_KEY` — резерв `:free`):
   - Открой https://openrouter.ai/ → *Sign in with Google* → **Keys → Create Key** (`sk-or-...`).

### 2. База данных Neon Postgres Free (100 CU-ч/мес, без карты)

1. Зарегистрируйся на https://neon.tech/ через Google.
2. Создай проект (ближайший регион, например EU Frankfurt).
3. Скопируй **Connection string** вида `postgresql://...?sslmode=require` в переменную `DATABASE_URL`.
   - Бот автоматически очищает `channel_binding` и включает SSL.
   - Кэш `SchedulerService` хранит время ближайшего события в RAM, поэтому Neon засыпает через 5 минут простоя и укладывается в ~5–15 CU-ч/мес из 100 доступных.

### 3. Веб-сервис Render Free (`BOT_MODE=webhook`)

1. Залей репозиторий в GitHub (**не** коммить `.env`, файл уже в `.gitignore`).
2. Открой https://dashboard.render.com/ → *Continue with Google* → **New → Blueprint** (или **Web Service** из GitHub с `render.yaml`).
3. Заполни переменные окружения:
   - `BOT_MODE=webhook`
   - `WEBHOOK_BASE_URL=https://<твой-сервис>.onrender.com`
   - `WEBHOOK_PATH=/webhook`
   - `WEBHOOK_SECRET=<случайная строка A-Za-z0-9_- >`
   - `TICK_SECRET=<длинный случайный секрет>`
   - `TELEGRAM_BOT_TOKEN`, `ALLOWED_USER_IDS`, `DATABASE_URL`, `NVIDIA_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`
4. После деплоя проверь `https://<твой-сервис>.onrender.com/health` — должен вернуться `{"status": "ok"}`.

### 4. Внешний пульс `cron-job.org` (будильник раз в 5 минут)

Render Free усыпляет сервис через 15 минут без HTTP-трафика, но входящее сообщение в Telegram или запрос от `cron-job.org` мгновенно его пробуждают.

1. Зарегистрируйся на https://cron-job.org/ через Google.
2. Создай задание №1 (напоминания и дайджест):
   - **URL:** `https://<твой-сервис>.onrender.com/tick`
   - **Schedule:** каждые `5` минут
   - **Request method:** `POST`
   - **Headers:** `X-Tick-Secret: <твой TICK_SECRET>`
   - Эндпоинт проверяет секрет только в заголовке, сразу отвечает `202 Accepted` (укладывается в лимит 30с cron-job.org) и не будит Neon вхолостую.
3. Опционально создай задание №2 на `GET https://<твой-сервис>.onrender.com/health` раз в 10 минут для прогрева контейнера.
