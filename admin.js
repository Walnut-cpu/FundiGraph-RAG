const el = (selector) => document.querySelector(selector);

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function formatTime(value) {
  return value ? new Date(value).toLocaleString("zh-CN") : "—";
}

function showToast(message) {
  const toast = el("#toast");
  toast.textContent = message;
  toast.classList.add("show");
  window.clearTimeout(showToast.timeout);
  showToast.timeout = window.setTimeout(() => toast.classList.remove("show"), 2200);
}

function renderStats(stats) {
  const items = [
    ["注册用户", stats.users],
    ["管理员", stats.admins],
    ["当前在线", stats.online],
    ["问答记录", stats.qaRecords],
    ["GPT 调用", stats.gptCalls],
    ["DeepSeek 调用", stats.deepseekCalls],
    ["调用失败", stats.qaErrors]
  ];
  el("#admin-stats").innerHTML = items
    .map(([label, value]) => `<div class="admin-stat"><strong>${value ?? 0}</strong><span>${label}</span></div>`)
    .join("");
}

function renderEvents(events) {
  el("#admin-events").innerHTML = events.length
    ? events
        .map((event) => {
          const query = event.query ? `<div class="admin-event-query">${escapeHtml(event.query)}</div>` : "";
          const icon = event.type === "analysis" ? "↗" : event.type === "llm" ? "AI" : event.type === "register" ? "+" : event.type === "settings" ? "⚙" : "•";
          return `
            <article class="admin-event">
              <div class="admin-event-icon ${escapeHtml(event.type)}">${icon}</div>
              <div class="admin-event-body">
                <div class="admin-event-topline">
                  <strong>${escapeHtml(event.username)}</strong>
                  <time>${escapeHtml(formatTime(event.createdAt))}</time>
                </div>
                <div class="admin-event-detail">${escapeHtml(event.detail)}</div>
                ${query}
              </div>
            </article>
          `;
        })
        .join("")
    : '<div class="admin-empty">还没有监控事件</div>';
}

function renderUsers(users) {
  el("#admin-users").innerHTML = users
    .map(
      (user) => `
        <article class="admin-user">
          <div class="avatar">${escapeHtml((user.displayName || user.username).slice(0, 2).toUpperCase())}</div>
          <div class="admin-user-main">
            <strong>${escapeHtml(user.displayName || user.username)}</strong>
            <span>${escapeHtml(user.username)}${user.email ? ` · ${escapeHtml(user.email)}` : ""}</span>
          </div>
          <div class="admin-user-meta">
            <b class="${user.role === "admin" ? "role-admin" : ""}">${user.role === "admin" ? "管理员" : "用户"}</b>
            <time>${escapeHtml(formatTime(user.createdAt))}</time>
          </div>
        </article>
      `
    )
    .join("");
}

function renderQaRecords(records) {
  const list = el("#admin-qa");
  el("#admin-qa-count").textContent = `共 ${records.length} 条记录（最新在前，最多显示 100 条）`;
  if (!records.length) {
    list.innerHTML = '<div class="admin-empty">还没有问答记录</div>';
    return;
  }
  list.innerHTML = records
    .map((record) => {
      const failed = record.status === "error";
      const graphLabel = record.graphSummary || (record.graphStatus === "no-match" ? "已检索图谱但未命中" : record.graphStatus === "disabled" ? "未引用图谱" : "");
      const usage = record.usage?.total_tokens ? `${record.usage.total_tokens} tokens` : "";
      return `
        <article class="admin-qa-card ${failed ? "is-error" : ""}">
          <div class="admin-qa-top">
            <strong>${escapeHtml(record.username || "未知用户")}</strong>
            <span class="qa-provider">${escapeHtml(record.providerLabel || record.provider || "")}</span>
            <span class="qa-model">${escapeHtml(record.model || "")}</span>
            <time>${escapeHtml(formatTime(record.createdAt))}</time>
            <button class="admin-qa-delete" data-delete-qa="${escapeHtml(record.id)}" type="button">删除</button>
          </div>
          <div class="admin-qa-question">Q：${escapeHtml(record.question || "")}</div>
          ${
            failed
              ? `<div class="admin-qa-error">调用失败：${escapeHtml(record.error || "未知错误")}</div>`
              : `<details class="admin-qa-answer"><summary>查看回答（${(record.answer || "").length} 字）</summary><div class="admin-qa-answer-body">${escapeHtml(record.answer || "").replace(/\n/g, "<br>")}</div></details>`
          }
          <div class="admin-qa-meta">
            ${record.latencyMs ? `<span>耗时 ${(record.latencyMs / 1000).toFixed(1)}s</span>` : ""}
            ${graphLabel ? `<span>${escapeHtml(graphLabel)}</span>` : ""}
            ${usage ? `<span>${escapeHtml(usage)}</span>` : ""}
            ${(record.graphTerms || []).length ? `<span>检索词：${escapeHtml(record.graphTerms.join("、"))}</span>` : ""}
          </div>
        </article>
      `;
    })
    .join("");

  list.querySelectorAll("[data-delete-qa]").forEach((button) => {
    button.addEventListener("click", async () => {
      if (!window.confirm("确定删除这条问答记录吗？")) {
        return;
      }
      try {
        const response = await fetch(`/api/admin/qa-records/${encodeURIComponent(button.dataset.deleteQa)}`, {
          method: "DELETE",
          credentials: "include"
        });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) {
          throw new Error(body.message || "删除失败");
        }
        showToast("问答记录已删除");
        loadQaRecords();
      } catch (error) {
        showToast(error.message);
      }
    });
  });
}

async function loadQaRecords() {
  try {
    const userId = el("#admin-qa-filter").value;
    const params = new URLSearchParams();
    if (userId) params.set("userId", userId);
    params.set("limit", "100");
    const response = await fetch(`/api/admin/qa-records?${params.toString()}`, { credentials: "include" });
    const body = await response.json();
    if (!response.ok) {
      throw new Error(body.message || "加载问答记录失败");
    }
    renderQaRecords(body.records || []);
  } catch (error) {
    el("#admin-qa").innerHTML = `<div class="admin-empty">${escapeHtml(error.message)}</div>`;
  }
}

function syncUserFilter(users) {
  const select = el("#admin-qa-filter");
  const current = select.value;
  select.innerHTML =
    '<option value="">全部用户</option>' +
    users
      .map((user) => `<option value="${escapeHtml(user.id)}">${escapeHtml(user.displayName || user.username)}（${escapeHtml(user.username)}）</option>`)
      .join("");
  if (current && users.some((user) => user.id === current)) {
    select.value = current;
  }
}

async function loadAdminData() {
  try {
    const payload = await fetch("/api/admin/summary", { credentials: "include" }).then(async (response) => {
      const body = await response.json();
      if (!response.ok) {
        throw new Error(body.message || "没有权限");
      }
      return body;
    });
    renderStats(payload.stats);
    renderEvents(payload.events);
    renderUsers(payload.users);
    syncUserFilter(payload.users);
    await loadQaRecords();
  } catch (error) {
    showToast(error.message);
    window.setTimeout(() => {
      window.location.href = "/";
    }, 1200);
  }
}

el("#refresh-admin").addEventListener("click", loadAdminData);
el("#admin-qa-filter").addEventListener("change", loadQaRecords);
loadAdminData();
window.setInterval(() => {
  if (!document.querySelector("#admin-qa details[open]")) {
    loadAdminData();
  }
}, 5000);
