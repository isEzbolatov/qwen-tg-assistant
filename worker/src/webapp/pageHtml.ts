import { WEBAPP_CSS } from "./pageCss";
import { WEBAPP_JS_APP } from "./pageJs";
import { WEBAPP_JS_VIEWS } from "./pageJsViews";
import { WEBAPP_JS_YEARLY } from "./pageJsYearly";

export const WEBAPP_CSP =
  "default-src 'none'; script-src 'self' 'unsafe-inline' https://telegram.org; " +
  "style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; " +
  "frame-ancestors https://web.telegram.org https://*.telegram.org;";

export function renderWebAppHtml(): string {
  return `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <title>План дня · Личный Ассистент</title>
  <script src="https://telegram.org/js/telegram-web-app.js"></script>
  <style>${WEBAPP_CSS}</style>
</head>
<body>
  <main id="app" class="wrap"></main>
  <div id="toast" class="toast" hidden></div>
  <script>(function(){ "use strict";
${WEBAPP_JS_VIEWS}
${WEBAPP_JS_YEARLY}
${WEBAPP_JS_APP}
  })();</script>
</body>
</html>`;
}

/** Serves the static Telegram Mini App shell with strict CSP and no user data embedded. */
export function serveWebAppPage(method: string): Response {
  const upper = method.toUpperCase();
  if (upper !== "GET" && upper !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  return new Response(upper === "HEAD" ? null : renderWebAppHtml(), {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": WEBAPP_CSP,
    },
  });
}
