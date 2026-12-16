# Qwen Telegram Assistant

Личный ИИ-помощник в Telegram для круглосуточной работы **полностью бесплатно и без привязки банковской карты**. Основной продовый контур перенесён в `worker/` на **Cloudflare Workers Free + D1 + Workers AI + Cron Trigger (`*/5 * * * *`)**, а прежняя Python-версия в `bot/` сохранена для локального запуска.

## Возможности (Cloudflare Workers Free)
- **Умные бесплатные модели с авто-фолбэком (`smart`):** `nvidia/nemotron-3-ultra-550b-a55b:free` (OpenRouter) → `openai/gpt-oss-120b` (Groq → Workers AI) → `qwen/qwen3.8-27b` (Groq → Workers AI) → `gemini-flash-latest` → `openrouter/free`, плюс адаптивный бюджет контекста (`<= 5200` входных токенов для Groq `8000 TPM`).
- **Инструменты в ходе диалога:** автономный цикл поиска в сети (`Tavily` опционально → DuckDuckGo `HTMLRewriter` → Wikipedia API), чтение полных веб-страниц по URL (`read_webpage` с SSRF-защитой), создание напоминаний и управление памятью (`save_memory` / `delete_memory`).
- **Мультимодальность и документы:** голос (`Groq Whisper` → `@cf/openai/whisper-large-v3-turbo`), фото (изолированная vision-цепь), PDF до `4 MiB` (`env.AI.toMarkdown()`) и текстовые/кодовые файлы до `256 КБ`.
- **Долгая память и расписание:** ручные команды + фоновое обучение `AUTO_LEARN`, одноразовые и `daily` напоминания, утренний дайджест в часовом поясе пользователя через Cron Trigger.

## Команды бота

- `/start`, `/help` — приветствие и справка по возможностям
- `/think <вопрос>` — глубокий пошаговый разбор сложной задачи
- `/remember <текст>` — сохранить факт, правило (`rule: ...`) или знание (`knowledge: ...`)
- `/memory`, `/forget <id | all>` — просмотр и удаление записей памяти
- `/reset` — очистить историю диалога (долговременная память остаётся)
- `/model [алиас | default]` — текущая модель или переключение (`smart`, `ultra`, `gpt120`, `qwen`, `cf`, `gemini`, `gemma`, `default`)
- `/search <запрос>` — веб-поиск со сводкой и ссылками
- `/remind <когда> | <текст>` — напоминание (`15m`, `через 30 мин`, `18:30`, `завтра 09:00`, `2026-12-20 14:00`, `daily 09:00`)
- `/reminders`, `/delremind <id>` — список и удаление напоминаний
- `/tz [пояс]` — часовой пояс (`Europe/Moscow`, `MSK`, `UTC+3`)
- `/digest [HH:MM | on | off]` — настройка утреннего дайджеста

---

## Деплой на Cloudflare Workers Free (`worker/`)

1. Установи зависимости и прогони полную локальную проверку (генерация типов Wrangler, TypeScript и Miniflare Vitest):
   ```powershell
   cd worker
   npm install
   npm run check
   ```
2. Создай базу D1 и впиши полученный `database_id` в `worker/wrangler.jsonc`:
   ```powershell
   npx wrangler d1 create qwen-tg-assistant-db
   npx wrangler d1 migrations apply qwen-tg-assistant-db --remote
   ```
3. Загрузи секреты в Cloudflare (значения никуда не коммитятся):
   ```powershell
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put WEBHOOK_SECRET
   npx wrangler secret put ALLOWED_USER_IDS
   npx wrangler secret put GROQ_API_KEY
   npx wrangler secret put OPENROUTER_API_KEY
   npx wrangler secret put GEMINI_API_KEY
   ```
   *(Опционально `TAVILY_API_KEY` для приоритетного поиска.)*
4. Задеплой Worker (Cron `*/5 * * * *` подхватится автоматически) и привяжи вебхук Telegram:
   ```powershell
   npx wrangler deploy --dry-run
   npx wrangler deploy
   ```
   Затем вызови Telegram `setWebhook` на `https://<твой-worker>.workers.dev/webhook` с параметром `secret_token=<WEBHOOK_SECRET>` (Telegram будет передавать его в заголовке `X-Telegram-Bot-Api-Secret-Token`).

---

## Локальная Python-версия (`bot/`, архив / совместимость)

1. Скопируй `.env.example` в `.env` и заполни нужные ключи при `BOT_MODE=polling`.
2. Запуск и тесты:
   ```powershell
   .\.venv\Scripts\python.exe -m bot.main
   .\.venv\Scripts\ruff.exe check .
   .\.venv\Scripts\mypy.exe bot tests
   .\.venv\Scripts\pytest.exe -v
   ```
