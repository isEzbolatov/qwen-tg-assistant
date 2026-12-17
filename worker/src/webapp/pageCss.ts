/** Variant 1 — Native Telegram Minimalism styles driven by `--tg-theme-*` CSS variables. */
export const WEBAPP_CSS = `
:root {
  --bg: var(--tg-theme-bg-color, #17212b);
  --sec-bg: var(--tg-theme-secondary-bg-color, #232e3c);
  --text: var(--tg-theme-text-color, #f1f5f9);
  --hint: var(--tg-theme-hint-color, #8b9bb4);
  --btn: var(--tg-theme-button-color, #3390ec);
  --btn-text: var(--tg-theme-button-text-color, #ffffff);
  --sep: rgba(148, 163, 184, 0.16);
  --soft: rgba(51, 144, 236, 0.16);
  --ok: #22c55e;
}
* { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
[hidden] { display: none !important; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  font-size: 14px;
  line-height: 1.4;
}
.wrap { max-width: 520px; margin: 0 auto; padding: 14px 14px 90px; }
.hdr { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.hdr-title { font-size: 18px; font-weight: 700; text-transform: capitalize; }
.hdr-meta { font-size: 13px; color: var(--hint); font-variant-numeric: tabular-nums; }
.pbar-track {
  margin: 10px 0 12px; height: 6px; border-radius: 999px;
  background: var(--sec-bg); overflow: hidden;
}
.pbar-fill { height: 100%; border-radius: 999px; background: var(--btn); transition: width 0.25s ease; }
.tabs {
  display: grid; grid-template-columns: 1fr 1fr; gap: 4px;
  padding: 3px; border-radius: 12px; background: var(--sec-bg); margin: 8px 0 12px;
}
.tab-btn {
  border: 0; border-radius: 9px; padding: 7px 10px; font-size: 13px; font-weight: 600;
  background: transparent; color: var(--hint); cursor: pointer; transition: background 0.15s;
}
.tab-btn.active { background: var(--btn); color: var(--btn-text); }
.sec-hdr {
  display: flex; align-items: center; justify-content: space-between;
  font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em;
  color: var(--hint); margin: 12px 4px 6px;
}
.roll-bar {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  margin: 12px 0 0; padding: 10px 12px; border-radius: 12px; background: var(--sec-bg);
}
.roll-btn {
  border: 0; border-radius: 9px; padding: 6px 12px; font-size: 12px; font-weight: 600;
  background: var(--soft); color: var(--btn); cursor: pointer; flex-shrink: 0;
}
.group { border-radius: 14px; background: var(--sec-bg); overflow: hidden; }
.row {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 11px 12px; border-bottom: 1px solid var(--sep); min-height: 48px;
}
.row:last-child { border-bottom: 0; }
.row-main {
  display: flex; align-items: center; gap: 10px; flex: 1; min-width: 0;
  background: transparent; border: 0; padding: 0; color: inherit; text-align: left; cursor: pointer;
}
.chk {
  width: 22px; height: 22px; border-radius: 999px; border: 2px solid var(--hint);
  display: inline-flex; align-items: center; justify-content: center;
  font-size: 13px; font-weight: 700; flex-shrink: 0; color: transparent;
}
.chk.prio-high { border-color: var(--btn); }
.chk.done { background: var(--ok); border-color: var(--ok); color: #ffffff; }
.row-text { flex: 1; min-width: 0; }
.row-title { font-size: 14px; word-break: break-word; }
.row-title.done { text-decoration: line-through; color: var(--hint); }
.row-sub { font-size: 12px; color: var(--hint); margin-top: 2px; }
.row-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.stepper {
  display: inline-flex; align-items: center; gap: 2px;
  background: var(--bg); border: 1px solid var(--sep); border-radius: 999px; padding: 2px;
}
.step-btn {
  width: 26px; height: 26px; border: 0; border-radius: 999px;
  background: var(--soft); color: var(--btn); font-size: 15px; font-weight: 700;
  line-height: 1; cursor: pointer; display: inline-flex; align-items: center; justify-content: center;
}
.step-val {
  min-width: 44px; text-align: center; font-size: 12px; font-weight: 600;
  font-variant-numeric: tabular-nums; padding: 0 4px;
}
.streak-badge { font-size: 13px; font-weight: 600; color: var(--hint); padding-right: 2px; }
.del-btn {
  border: 0; background: transparent; color: var(--hint); font-size: 18px; line-height: 1;
  width: 28px; height: 28px; border-radius: 8px; cursor: pointer;
}
.year-nav {
  display: flex; align-items: center; justify-content: space-between;
  margin: 4px 0 12px; padding: 8px 10px; border-radius: 12px; background: var(--sec-bg);
}
.year-btn {
  border: 0; border-radius: 8px; width: 32px; height: 30px;
  background: var(--soft); color: var(--btn); font-size: 13px; font-weight: 700; cursor: pointer;
}
.year-label { font-size: 15px; font-weight: 700; font-variant-numeric: tabular-nums; }
.year-total { font-size: 14px; font-weight: 700; color: var(--btn); font-variant-numeric: tabular-nums; }
.empty { padding: 24px 16px; text-align: center; color: var(--hint); font-size: 13px; }
.add-bar {
  position: fixed; left: 0; right: 0; bottom: 0;
  background: var(--bg); border-top: 1px solid var(--sep); padding: 10px 14px;
}
.add-form { max-width: 520px; margin: 0 auto; display: flex; gap: 8px; align-items: center; }
.daily-btn {
  border: 1px solid var(--sep); border-radius: 20px; padding: 9px 11px;
  font-size: 13px; font-weight: 600; background: var(--sec-bg); color: var(--hint);
  cursor: pointer; flex-shrink: 0; transition: background 0.15s, color 0.15s;
}
.daily-btn.active { background: var(--btn); color: var(--btn-text); border-color: var(--btn); }
.add-input {
  flex: 1; min-width: 0; border: 1px solid var(--sep); border-radius: 20px;
  padding: 10px 14px; background: var(--sec-bg); color: var(--text); font-size: 14px; outline: none;
}
.add-input::placeholder { color: var(--hint); }
.add-time {
  width: 82px; border: 1px solid var(--sep); border-radius: 20px;
  padding: 9px 8px; background: var(--sec-bg); color: var(--text); font-size: 13px; outline: none; flex-shrink: 0;
}
.add-btn {
  width: 40px; height: 40px; border-radius: 999px; border: 0;
  background: var(--btn); color: var(--btn-text); font-size: 20px; font-weight: 600;
  cursor: pointer; flex-shrink: 0;
}
.toast {
  position: fixed; left: 50%; bottom: 72px; transform: translateX(-50%);
  max-width: 90%; padding: 8px 14px; border-radius: 10px;
  background: #1e293b; color: #f8fafc; font-size: 13px; box-shadow: 0 4px 16px rgba(0, 0, 0, 0.35);
}
`.trim();
