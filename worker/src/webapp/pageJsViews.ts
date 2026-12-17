/** Strict DOM-only (no innerHTML) single-screen view builders for the Telegram Mini App. */
export const WEBAPP_JS_VIEWS = `
function el(tag, cls, text) {
  var node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function formatRuDate(isoDate) {
  if (!isoDate) return "Сегодня";
  var parts = isoDate.split("-");
  if (parts.length !== 3) return isoDate;
  var dt = new Date(Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]), 12, 0, 0));
  var formatted = new Intl.DateTimeFormat("ru-RU", {
    weekday: "long",
    day: "numeric",
    month: "short",
    timeZone: "UTC"
  }).format(dt);
  return formatted.charAt(0).toUpperCase() + formatted.slice(1);
}

function formatCountdown(endsAtIso) {
  var sec = Math.max(0, Math.ceil((Date.parse(endsAtIso) - Date.now()) / 1000));
  var m = String(Math.floor(sec / 60)).padStart(2, "0");
  var s = String(sec % 60).padStart(2, "0");
  return { sec: sec, label: m + ":" + s };
}

function renderHeader(root, state, actions) {
  var habits = state.data.habits || [];
  var tasks = state.data.tasks || [];
  var doneCount = 0;
  for (var i = 0; i < habits.length; i++) {
    if (habits[i].doneToday) doneCount++;
  }
  for (var j = 0; j < tasks.length; j++) {
    if (tasks[j].status === "done") doneCount++;
  }
  var total = habits.length + tasks.length;
  var pct = total > 0 ? Math.round((doneCount / total) * 100) : 0;

  var hdr = el("div", "hdr");
  hdr.appendChild(el("div", "hdr-title", formatRuDate(state.data.todayDate)));

  var meta = el("div", "hdr-meta");
  var minsBtn = el("button", "pill-toggle", "Фокус: " + state.focusMins + "м");
  minsBtn.type = "button";
  minsBtn.addEventListener("click", actions.cycleFocusMins);
  meta.appendChild(minsBtn);
  meta.appendChild(el("span", "", doneCount + "/" + total + " (" + pct + "%)"));
  hdr.appendChild(meta);
  root.appendChild(hdr);

  var track = el("div", "pbar-track");
  var fill = el("div", "pbar-fill");
  fill.style.width = pct + "%";
  track.appendChild(fill);
  root.appendChild(track);

  if (state.data.activeFocus) {
    var focus = state.data.activeFocus;
    var cd = formatCountdown(focus.endsAtIso);
    var fbar = el("div", "focus-bar");
    fbar.appendChild(el("div", "focus-title", "🎯 " + focus.title));
    var right = el("div", "row-actions");
    var tEl = el("span", "focus-timer", cd.label);
    tEl.id = "activeFocusClock";
    right.appendChild(tEl);
    var cancelBtn = el("button", "del-btn", "✕");
    cancelBtn.type = "button";
    cancelBtn.setAttribute("aria-label", "Отменить фокус");
    cancelBtn.addEventListener("click", actions.cancelFocus);
    right.appendChild(cancelBtn);
    fbar.appendChild(right);
    root.appendChild(fbar);
  }
}

function renderSectionHeader(root, title, done, total) {
  var sh = el("div", "sec-hdr");
  sh.appendChild(el("span", "", title));
  if (total > 0) sh.appendChild(el("span", "", done + "/" + total));
  root.appendChild(sh);
}

function renderDailySection(root, state, actions) {
  var habits = state.data.habits || [];
  var done = 0;
  for (var i = 0; i < habits.length; i++) {
    if (habits[i].doneToday) done++;
  }
  renderSectionHeader(root, "Ежедневные", done, habits.length);

  var group = el("div", "group");
  if (habits.length === 0) {
    group.appendChild(el("div", "empty", "Добавь постоянные дела дня через кнопку «↻» внизу"));
    root.appendChild(group);
    return;
  }

  for (var j = 0; j < habits.length; j++) {
    (function (habit) {
      var row = el("div", "row");
      var mainBtn = el("button", "row-main");
      mainBtn.type = "button";
      mainBtn.addEventListener("click", function () { actions.toggleHabit(habit.id); });
      mainBtn.appendChild(el("span", "chk" + (habit.doneToday ? " done" : ""), habit.doneToday ? "✓" : ""));
      mainBtn.appendChild(el("div", "row-title" + (habit.doneToday ? " done" : ""), habit.title));
      row.appendChild(mainBtn);

      var acts = el("div", "row-actions");
      if (habit.streak > 0) acts.appendChild(el("span", "streak-badge", "🔥 " + habit.streak));
      var del = el("button", "del-btn", "×");
      del.type = "button";
      del.setAttribute("aria-label", "Удалить ежедневную задачу");
      del.addEventListener("click", function () { actions.deleteHabit(habit.id); });
      acts.appendChild(del);
      row.appendChild(acts);
      group.appendChild(row);
    })(habits[j]);
  }
  root.appendChild(group);
}

function renderTodaySection(root, state, actions) {
  if (state.data.overdueCount > 0) {
    var banner = el("div", "roll-bar");
    banner.appendChild(el("span", "", "Со вчера осталось дел: " + state.data.overdueCount));
    var rbtn = el("button", "roll-btn", "Перенести");
    rbtn.type = "button";
    rbtn.addEventListener("click", actions.rollover);
    banner.appendChild(rbtn);
    root.appendChild(banner);
  }

  var tasks = state.data.tasks || [];
  var done = 0;
  for (var i = 0; i < tasks.length; i++) {
    if (tasks[i].status === "done") done++;
  }
  renderSectionHeader(root, "На сегодня", done, tasks.length);

  var group = el("div", "group");
  if (tasks.length === 0) {
    group.appendChild(el("div", "empty", "Добавь задачу ниже или скажи боту голосом"));
    root.appendChild(group);
    return;
  }

  var activeFocus = state.data.activeFocus;
  for (var j = 0; j < tasks.length; j++) {
    (function (task) {
      var isDone = task.status === "done";
      var row = el("div", "row");
      var mainBtn = el("button", "row-main");
      mainBtn.type = "button";
      mainBtn.addEventListener("click", function () { actions.toggleTask(task.id); });

      var chkCls = "chk" + (isDone ? " done" : task.priority === "high" ? " prio-high" : "");
      mainBtn.appendChild(el("span", chkCls, isDone ? "✓" : ""));

      var txt = el("div", "row-text");
      txt.appendChild(el("div", "row-title" + (isDone ? " done" : ""), task.title));
      if (task.dueTime || task.priority === "high") {
        var metaParts = [];
        if (task.dueTime) metaParts.push(task.dueTime);
        if (task.priority === "high") metaParts.push("Важно");
        txt.appendChild(el("div", "row-sub", metaParts.join(" · ")));
      }
      mainBtn.appendChild(txt);
      row.appendChild(mainBtn);

      var acts = el("div", "row-actions");
      if (!isDone) {
        var isRunning = activeFocus && activeFocus.taskId === task.id;
        var fBtn = el(
          "button",
          "focus-pill" + (isRunning ? " running" : ""),
          isRunning ? formatCountdown(activeFocus.endsAtIso).label : "▶ " + state.focusMins + "м"
        );
        fBtn.type = "button";
        if (isRunning) fBtn.setAttribute("data-focus-pill", "1");
        fBtn.addEventListener("click", function () {
          if (isRunning) actions.cancelFocus();
          else actions.startFocus(task.id);
        });
        acts.appendChild(fBtn);
      }

      var del = el("button", "del-btn", "×");
      del.type = "button";
      del.setAttribute("aria-label", "Удалить задачу");
      del.addEventListener("click", function () { actions.deleteTask(task.id); });
      acts.appendChild(del);
      row.appendChild(acts);
      group.appendChild(row);
    })(tasks[j]);
  }
  root.appendChild(group);
}
`.trim();
