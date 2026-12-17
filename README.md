# Qwen Telegram Assistant

Личный ИИ-помощник в Telegram для круглосуточной работы **полностью бесплатно и без привязки банковской карты**. Основной продовый контур работает в `worker/` на **Cloudflare Workers Free + D1 (FTS5) + Workers AI + Cron Trigger (`*/5 * * * *`)**, а прежняя Python-версия в `bot/` сохранена как локальный резерв.

## Возможности (Cloudflare Workers Free)
- **Voice-First UX:** всё управление работает обычной речью и голосом без запоминания слэш-команд (*«добавь задачу...»*, *«нарисуй схему...»*, *«переключи на glm»*, *«пиши мне в 10, 15 и 22»*).
- **Быстрый 0-мс авто-роутер (`smart` / `auto` по умолчанию) + `GLM 5.3 :free`:**
  - `fast` (чат, голос, задачи) → `groq:openai/gpt-oss-120b` → Cloudflare Workers AI → `z-ai/glm-5.3:free`
  - `code` (код, баги, схемы) → `groq:qwen/qwen3.8-27b` → `gpt-oss-120b` → `z-ai/glm-5.3:free`
  - `deep` (анализ, стратегия, `/think`) → `openrouter:nvidia/nemotron-3-ultra-550b-a55b:free` → `z-ai/glm-5.3:free`
  - `long` (большие тексты/файлы) → `gemini-flash-latest` → `z-ai/glm-5.3:free` → резервный Groq
- **Самообучение Уровня 2:** выделение поведенческих уроков (`lesson`) из правок с опорой на предыдущий ответ, полнотекстовый поиск под контекст в **D1 FTS5 (`memories_fts`)** и суточная ночная консолидация дублей (`consolidation_log`).
- **Все форматы файлов и медиа:** `.pdf`, `.docx`, `.odt`, `.xlsx`/`.xls`/`.ods`/`.numbers`/`.svg`/`.bmp` до `4 MiB` (`env.AI.toMarkdown()`), быстрый локальный UTF-8 парсер для `.csv`, `.html`, `.xml`, `.json`, `.ts`, `.py`, `.go` и др. до `256 КБ`, голос и видеокружочки (`video_note`) до `10 МБ` через Whisper, картинки и фото-документы до `5 МБ`.
- **PNG-схемы (`draw_diagram`):** построение геометрических/блочных Mermaid-схем (`flowchart`, `mindmap`, `sequence`, `gantt`, `timeline`, строго без лиц) и отправка готовым PNG через `kroki.io` → `mermaid.ink`.
- **План дня, задачи и 3 проактивных чек-ина:** трекер задач `tasks` в D1 с напоминаниями по времени и 3 непересекающихся проактивных чек-ина (`09:00` утро с задачами и итогом обучения, `14:00` день, `21:00` вечер).
- **Мобильный гибридный виджет (`Mini App /app` + Bot API 9.4 чекбоксы):** компактная шторка по кнопке `📋 План` слева от поля ввода (нативный стиль Telegram, авто-тема, переключатель `План | Итоги года`, единый экран с секциями «Ежедневные» и «На сегодня», общим прогресс-баром, переключателем `↻`, счётчиком `− 1 +` для измеримых задач вроде чтения Корана, суммой объёма за год и переносом просроченных дел со вчера в 1 тап) плюс цветные кнопки-чекбоксы под планами и чек-инами прямо в чате. Запросы `/api/*` защищены HMAC-SHA256 проверкой Telegram `initData` и `ALLOWED_USER_IDS`.

## Опциональные команды бота

- `/start`, `/help` — приветствие и список ярлыков
- `/plan [фокус]`, `/tasks [задача]`, `/done <id>` — план дня, список, добавление и завершение задач
- `/diagram <тема>` — построить и прислать PNG-схему
- `/lessons`, `/memory`, `/remember <текст>`, `/forget <id | all>` — уроки самообучения и долговременная память (`rule:`, `lesson:`, `knowledge:`)
- `/checkins [on | off | 09:00 14:00 21:00]` — настройка 3 ежедневных чек-инов
- `/think <вопрос>`, `/search <запрос>`, `/model [алиас | default]`, `/reset`
- `/remind <когда> | <текст>`, `/reminders`, `/delremind <id>`, `/tz [пояс]`, `/digest [HH:MM | on | off]`

---

## Деплой на Cloudflare Workers Free (`worker/`)

1. Установи зависимости и прогони полную локальную проверку (типы Wrangler, TypeScript и Miniflare Vitest):
   ```powershell
   cd worker
   npm install
   npm run check
   ```
2. Примени миграции D1 и задеплой Worker:
   ```powershell
   npx wrangler d1 migrations apply qwen-tg-assistant-db --remote
   npx wrangler deploy --dry-run
   npx wrangler deploy
   ```
3. Секреты хранятся зашифрованными в Cloudflare (`TELEGRAM_BOT_TOKEN`, `WEBHOOK_SECRET`, `ALLOWED_USER_IDS`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY`, опционально `TAVILY_API_KEY`), а `APP_BASE_URL` задаётся в `worker/wrangler.jsonc` для кнопки `📋 План` (`setChatMenuButton`) и ссылок `web_app`.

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
