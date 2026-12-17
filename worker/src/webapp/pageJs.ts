/** Telegram Mini App runtime controller (plan screen, Quran stepper, yearly totals). */
export const WEBAPP_JS_APP = `
var tg = window.Telegram && window.Telegram.WebApp;
if (tg && typeof tg.ready === "function") tg.ready();

var rootEl = document.getElementById("app");
var toastEl = document.getElementById("toast");
var toastTimer = null;

var state = {
  view: "plan",
  addAsDaily: false,
  data: null,
  draftValues: {},
  yearlyYear: new Date().getFullYear(),
  yearlyData: null,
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
    state.yearlyData = null;
    if (onDone) onDone();
    if (okToast) showToast(okToast);
    render();
  }).catch(function (err) {
    showToast(err && err.message ? err.message : "Не удалось выполнить действие");
  }).finally(function () {
    state.busy = false;
  });
}

function loadYearly(year) {
  api("/api/yearly?year=" + year, "GET").then(function (res) {
    if (state.yearlyYear !== year) return;
    state.yearlyData = res;
    if (state.view === "yearly") render();
  }).catch(function (err) {
    showToast(err && err.message ? err.message : "Не удалось загрузить итоги года");
  });
}

var actions = {
  setView: function (v) {
    if (state.view === v) return;
    state.view = v;
    haptic("light");
    if (v === "yearly") {
      state.yearlyData = null;
      loadYearly(state.yearlyYear);
    }
    render();
  },
  changeYear: function (delta) {
    var next = Math.max(2000, Math.min(2100, state.yearlyYear + delta));
    if (next === state.yearlyYear) return;
    state.yearlyYear = next;
    state.yearlyData = null;
    haptic("light");
    render();
    loadYearly(next);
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
  toggleHabit: function (habit) {
    haptic("light");
    if (habit.unit) {
      var val = habit.doneToday ? 0 : (state.draftValues[habit.id] || habit.defaultValue || 1);
      runMutation(function () {
        return api("/api/habits/" + habit.id + "/log", "POST", { value: val });
      }, undefined, function () {
        delete state.draftValues[habit.id];
      });
      return;
    }
    runMutation(function () { return api("/api/habits/" + habit.id + "/toggle", "POST"); });
  },
  stepHabit: function (habit, delta) {
    haptic("light");
    if (!habit.doneToday) {
      var cur = state.draftValues[habit.id] || habit.defaultValue || 1;
      state.draftValues[habit.id] = Math.max(1, Math.min(10000, cur + delta));
      render();
      return;
    }
    var next = Math.max(0, Math.min(10000, habit.todayValue + delta));
    runMutation(function () {
      return api("/api/habits/" + habit.id + "/log", "POST", { value: next });
    }, undefined, function () {
      delete state.draftValues[habit.id];
    });
  },
  deleteHabit: function (id) {
    haptic("medium");
    runMutation(function () { return api("/api/habits/" + id, "DELETE"); });
  }
};

function syncAddBarControls() {
  var bar = document.getElementById("addBar");
  var inp = document.getElementById("addInput");
  var timeEl = document.getElementById("addTime");
  var dailyEl = document.getElementById("dailyToggle");
  if (bar) bar.hidden = state.view !== "plan";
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
  if (state.view === "yearly") renderYearlyView(rootEl, state, actions);
  else {
    renderDailySection(rootEl, state, actions);
    renderTodaySection(rootEl, state, actions);
  }
  ensureAddBar();
}

if (!tg || !tg.initData) {
  rootEl.appendChild(el("div", "empty", "Открой дашборд через кнопку «📋 План» внутри чата с ботом в Telegram."));
} else {
  render();
  api("/api/dashboard", "GET").then(function (d) {
    state.data = d;
    if (d && d.todayDate) state.yearlyYear = Number(String(d.todayDate).slice(0, 4)) || state.yearlyYear;
    render();
  }).catch(function (err) {
    rootEl.textContent = "";
    rootEl.appendChild(el("div", "empty", err && err.message ? err.message : "Не удалось загрузить данные."));
  });
}
`.trim();
