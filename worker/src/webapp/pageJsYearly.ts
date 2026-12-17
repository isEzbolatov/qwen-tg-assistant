/** Minimalist Yearly Totals DOM renderer (cumulative volume + streak per daily task). */
export const WEBAPP_JS_YEARLY = `
function renderYearlyView(root, state, actions) {
  var nav = el("div", "year-nav");
  var prevBtn = el("button", "year-btn", "◀");
  prevBtn.type = "button";
  prevBtn.setAttribute("aria-label", "Предыдущий год");
  prevBtn.addEventListener("click", function () { actions.changeYear(-1); });

  var label = el("span", "year-label", String(state.yearlyYear) + " год");

  var nextBtn = el("button", "year-btn", "▶");
  nextBtn.type = "button";
  nextBtn.setAttribute("aria-label", "Следующий год");
  nextBtn.addEventListener("click", function () { actions.changeYear(1); });

  nav.appendChild(prevBtn);
  nav.appendChild(label);
  nav.appendChild(nextBtn);
  root.appendChild(nav);

  if (!state.yearlyData) {
    var loadGroup = el("div", "group");
    loadGroup.appendChild(el("div", "empty", "Загружаю итоги года..."));
    root.appendChild(loadGroup);
    return;
  }

  var items = state.yearlyData.items || [];
  var group = el("div", "group");
  if (items.length === 0) {
    group.appendChild(el("div", "empty", "Пока нет ежедневных задач для подсчёта за год"));
    root.appendChild(group);
    return;
  }

  for (var i = 0; i < items.length; i++) {
    (function (item) {
      var row = el("div", "row");
      var left = el("div", "row-title", item.title);
      row.appendChild(left);

      var right = el("div", "row-actions");
      var totalLabel = item.unit ? (item.yearlyTotal + " " + item.unit) : (item.yearlyTotal + " дн.");
      right.appendChild(el("span", "year-total", totalLabel));
      if (item.streak > 0) {
        right.appendChild(el("span", "streak-badge", "🔥 " + item.streak));
      }
      row.appendChild(right);
      group.appendChild(row);
    })(items[i]);
  }
  root.appendChild(group);
}
`.trim();
