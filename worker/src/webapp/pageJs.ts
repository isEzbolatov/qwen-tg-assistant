/** Telegram Mini App runtime controller (single screen: daily baseline + today's tasks). */
export const WEBAPP_JS_APP = `
var tg = window.Telegram && window.Telegram.WebApp;
if (tg && typeof tg.ready === "function") tg.ready();

var rootEl = document.getElementById("app");
var toastEl = document.getElementById("toast");
var toastTimer = null;
var focusSyncBusy = false;
var lastFocusSyncAt = 0;

var state = {
  addAsDaily: false,
  focusMins: 25,
  data: null,
  busy: false
};

function haptic(kind) {
  if (tg && tg.HapticFeedback && typeof tg.HapticFeedback.impactOccurred === "function") {
    try { tg.HapticFeedback.impactOccurred(kind || "light"); } catch (_e) {}
  }
}

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { toastEl.hidden = true; }, 2600);
}

function api(path, method, payload) {
  var opts = {
    method: method || "GET",
    headers: { Authorization: "tma " + tg.initData }
  };
  if (payload !== undefined) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(payload);
  }
  return fetch(path, opts).then(function (resp) {
    return resp.json().catch(function () { return {}; }).then(function (json) {
      if (!resp.ok) throw new Error(json.error || "Ошибка запроса (" + resp.status + ")");
      return json;
    });
  });
}

function runMutation(fn, okToast, onDone) {
  if (state.busy) return;
  state.busy = true;
  Promise.resolve().then(fn).then(function (next) {
    if (next && next.tasks) state.data = next;
    else if (next && "activeFocus" in next && state.data) state.data.activeFocus = next.activeFocus;
    if (onDone) onDone();
    if (okToast) showToast(okToast);
    render();
  }).catch(function (err) {
    showToast(err && err.message ? err.message : "Не удалось выполнить действие");
  }).finally(function () {
    state.busy = false;
  });
}

var actions = {
  cycleFocusMins: function () {
    state.focusMins = state.focusMins === 25 ? 50 : 25;
    haptic("light");
    render();
  },
  toggleTask: function (id) {
    haptic("light");
    runMutation(function () { return api("/api/tasks/" + id + "/toggle", "POST"); });
  },
  deleteTask: function (id) {
    haptic("medium");
    runMutation(function () { return api("/api/tasks/" + id, "DELETE"); });
  },
  rollover: function () {
    haptic("medium");
    runMutation(function () { return api("/api/tasks/rollover", "POST"); }, "Задачи перенесены");
  },
  toggleHabit: function (id) {
    haptic("light");
    runMutation(function () { return api("/api/habits/" + id + "/toggle", "POST"); });
  },
  deleteHabit: function (id) {
    haptic("medium");
    runMutation(function () { return api("/api/habits/" + id, "DELETE"); });
  },
  startFocus: function (taskId) {
    haptic("medium");
    var mins = state.focusMins;
    runMutation(function () { return api("/api/focus", "POST", { taskId: taskId, minutes: mins }); }, "Фокус запущен на " + mins + "м");
  },
  cancelFocus: function () {
    haptic("light");
    runMutation(function () { return api("/api/focus", "DELETE"); }, "Фокус остановлен");
  }
};

function syncAddBarControls() {
  var inp = document.getElementById("addInput");
  var timeEl = document.getElementById("addTime");
  var dailyEl = document.getElementById("dailyToggle");
  if (inp) inp.placeholder = state.addAsDaily ? "+ Ежедневная задача" : "+ Задача на сегодня";
  if (timeEl) timeEl.hidden = state.addAsDaily;
  if (dailyEl) {
    dailyEl.className = "daily-btn" + (state.addAsDaily ? " active" : "");
    dailyEl.setAttribute("aria-pressed", state.addAsDaily ? "true" : "false");
  }
}

function ensureAddBar() {
  if (document.getElementById("addBar")) {
    syncAddBarControls();
    return;
  }
  var bar = el("div", "add-bar");
  bar.id = "addBar";
  var form = el("form", "add-form");

  var dailyBtn = el("button", "daily-btn", "↻");
  dailyBtn.id = "dailyToggle";
  dailyBtn.type = "button";
  dailyBtn.title = "Добавить как ежедневную";
  dailyBtn.setAttribute("aria-label", "Ежедневная задача");
  dailyBtn.addEventListener("click", function () {
    state.addAsDaily = !state.addAsDaily;
    haptic("light");
    syncAddBarControls();
  });

  var input = el("input", "add-input");
  input.id = "addInput";
  input.type = "text";
  input.maxLength = 180;

  var timeInput = el("input", "add-time");
  timeInput.id = "addTime";
  timeInput.type = "time";
  timeInput.setAttribute("aria-label", "Время задачи");

  var btn = el("button", "add-btn", "+");
  btn.type = "submit";
  btn.setAttribute("aria-label", "Добавить");

  form.appendChild(dailyBtn);
  form.appendChild(input);
  form.appendChild(timeInput);
  form.appendChild(btn);

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    var text = input.value.trim();
    if (!text || state.busy) return;
    var dueTime = timeInput.value.trim();
    haptic("light");
    if (state.addAsDaily) {
      runMutation(function () { return api("/api/habits", "POST", { title: text }); }, undefined, function () {
        input.value = "";
      });
    } else {
      var payload = dueTime ? { title: text, dueTime: dueTime } : { title: text };
      runMutation(function () { return api("/api/tasks", "POST", payload); }, undefined, function () {
        input.value = "";
        timeInput.value = "";
      });
    }
  });
  bar.appendChild(form);
  document.body.appendChild(bar);
  syncAddBarControls();
}

function render() {
  rootEl.textContent = "";
  if (!state.data) {
    rootEl.appendChild(el("div", "empty", "Загружаю твой план дня..."));
    return;
  }
  renderHeader(rootEl, state, actions);
  renderDailySection(rootEl, state, actions);
  renderTodaySection(rootEl, state, actions);
  ensureAddBar();
}

if (!tg || !tg.initData) {
  rootEl.appendChild(el("div", "empty", "Открой дашборд через кнопку «📋 План» внутри чата с ботом в Telegram."));
} else {
  render();
  api("/api/dashboard", "GET").then(function (d) {
    state.data = d;
    render();
  }).catch(function (err) {
    rootEl.textContent = "";
    rootEl.appendChild(el("div", "empty", err && err.message ? err.message : "Не удалось загрузить данные."));
  });

  setInterval(function () {
    if (!state.data || !state.data.activeFocus) return;
    var cd = formatCountdown(state.data.activeFocus.endsAtIso);
    var clockEl = document.getElementById("activeFocusClock");
    if (clockEl) clockEl.textContent = cd.label;
    var pillEl = document.querySelector("[data-focus-pill='1']");
    if (pillEl) pillEl.textContent = cd.label;
    var nowMs = Date.now();
    if (cd.sec === 0 && !focusSyncBusy && nowMs - lastFocusSyncAt >= 5000) {
      focusSyncBusy = true;
      lastFocusSyncAt = nowMs;
      api("/api/dashboard", "GET").then(function (d) {
        state.data = d;
        render();
      }).catch(function () {}).finally(function () {
        focusSyncBusy = false;
      });
    }
  }, 1000);
}
`.trim();
