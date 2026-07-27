const el = (id) => document.getElementById(id);

let appState = null;
let activeTab = "projects";
let selectedProjectId = "";

function setSaving(text) {
  el("saveState").textContent = text;
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      "content-type": "application/json",
      ...(options.headers || {}),
    },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || response.statusText);
  return data;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#039;",
  }[char]));
}

function formatDate(value) {
  if (!value) return "Never checked";
  return new Date(value).toLocaleString();
}

function statusClass(status) {
  if (!status) return "pending";
  return status.ok ? "pass" : "fail";
}

function statusText(status) {
  if (!status) return "Pending";
  return status.ok ? "Pass" : "Fail";
}

function projectStats(projectId) {
  const checks = (appState.checks || []).filter((check) => check.projectId === projectId);
  const statuses = appState.status || {};
  const failed = checks.filter((check) => statuses[check.id]?.ok === false).length;
  const passed = checks.filter((check) => statuses[check.id]?.ok === true).length;
  const pending = checks.length - failed - passed;
  return { checks, passed, failed, pending };
}

function render() {
  const checks = appState.checks || [];
  const projects = appState.projects || [];
  const statuses = appState.status || {};
  const failed = checks.filter((check) => statuses[check.id]?.ok === false).length;
  const passed = checks.filter((check) => statuses[check.id]?.ok === true).length;

  if (!projects.some((project) => project.id === selectedProjectId)) {
    selectedProjectId = projects[0]?.id || "";
  }

  el("summary").textContent = `${projects.length} projects, ${passed} passing, ${failed} failing, ${checks.length} total checks`;
  el("projectsBadge").textContent = projects.length;
  el("historyBadge").textContent = (appState.history || []).length;
  el("checkCount").textContent = `${checks.length} checks`;

  renderTabs();
  renderProjectNav(projects);
  renderProjectDetail();
  renderHistory();
  fillProjectSelect(projects);
  fillSettings();
}

function renderTabs() {
  document.querySelectorAll("[data-tab]").forEach((button) => {
    button.classList.toggle("active", button.dataset.tab === activeTab);
  });
  document.querySelectorAll("[data-tab-panel]").forEach((panel) => {
    panel.classList.toggle("active", panel.dataset.tabPanel === activeTab);
  });
}

function renderProjectNav(projects) {
  el("projectNav").innerHTML = projects.map((project) => {
    const stats = projectStats(project.id);
    const state = stats.failed ? "fail" : stats.pending ? "pending" : "pass";
    return `
      <button class="project-nav-item ${project.id === selectedProjectId ? "active" : ""}" data-select-project="${project.id}" type="button">
        <span>
          <span class="project-nav-title">${escapeHtml(project.name)}</span>
          <span class="project-nav-meta">${stats.passed} pass · ${stats.failed} fail · ${stats.checks.length} checks</span>
        </span>
        <span class="status ${state}">${stats.failed ? "Fail" : stats.pending ? "Open" : "OK"}</span>
      </button>
    `;
  }).join("") || `<div class="empty-state">No projects yet. Use the Add project tab to add a website or REST endpoint.</div>`;
}

function renderProjectDetail() {
  const project = (appState.projects || []).find((item) => item.id === selectedProjectId);
  if (!project) {
    el("projectDetail").innerHTML = `<div class="project-empty">Select a project or add a new one.</div>`;
    return;
  }

  const stats = projectStats(project.id);
  const projectStatus = stats.failed ? "fail" : stats.pending ? "pending" : "pass";
  const statusLabel = stats.failed ? `${stats.failed} failing` : stats.pending ? `${stats.pending} pending` : "Healthy";

  el("projectDetail").innerHTML = `
    <div class="project-head">
      <div>
        <div class="project-title">${escapeHtml(project.name)}</div>
        <div class="project-url">${escapeHtml(project.baseUrl || "")}</div>
        <div class="project-meta">${stats.passed} passed · ${stats.failed} failed · ${stats.checks.length} checks</div>
      </div>
      <div class="project-actions">
        <span class="status ${projectStatus}">${statusLabel}</span>
        <button data-run-project="${project.id}" type="button">Run project</button>
        <button data-delete-project="${project.id}" type="button">Remove</button>
      </div>
    </div>
    <div class="project-checks">
      ${stats.checks.map((check) => renderCheck(check, appState.status?.[check.id])).join("") || `<p class="muted">No checks in this project.</p>`}
    </div>
  `;
}

function renderCheck(check, status) {
  return `
    <article class="check-card">
      <div class="check-head">
        <div>
          <div class="check-name">${escapeHtml(check.name)}</div>
          <div class="check-url">${escapeHtml(check.url)}</div>
          <div class="check-meta">
            ${check.expectJson === false ? "Website/status check" : "JSON API check"}
            ${status ? ` · ${status.status || "No HTTP status"} · ${status.durationMs}ms · ${formatDate(status.checkedAt)}` : ""}
          </div>
          ${status && !status.ok ? `<div class="check-reason">${escapeHtml(status.reason || "")}</div>` : ""}
        </div>
        <span class="status ${statusClass(status)}">${statusText(status)}</span>
      </div>
      <div class="check-actions">
        <button data-delete="${check.id}" type="button">Remove</button>
      </div>
    </article>
  `;
}

function renderHistory() {
  el("history").innerHTML = (appState.history || []).slice().reverse().slice(0, 16).map((run) => `
    <div class="history-row">
      <span>${escapeHtml(run.projectName || "All projects")} · ${formatDate(run.checkedAt)}${run.manual ? " · manual" : ""}</span>
      <strong>${run.passed} passed, ${run.failed} failed</strong>
    </div>
  `).join("") || `<p class="muted">No runs yet.</p>`;
}

function fillProjectSelect(projects) {
  const select = el("checkProject");
  const currentValue = select.value;
  select.innerHTML = [
    `<option value="">Custom APIs</option>`,
    ...projects.map((project) => `<option value="${project.id}">${escapeHtml(project.name)}</option>`),
  ].join("");
  select.value = projects.some((project) => project.id === currentValue) ? currentValue : "";
}

function fillSettings() {
  const settings = appState.settings || {};
  const email = settings.email || {};
  el("enabled").checked = Boolean(settings.enabled);
  el("intervalMinutes").value = settings.intervalMinutes || 5;
  el("timeoutMs").value = settings.timeoutMs || 15000;
  el("retries").value = settings.retries || 0;
  el("alertEveryFailure").checked = Boolean(settings.alertEveryFailure);
  el("alertOnRecovery").checked = settings.alertOnRecovery !== false;
  el("googleChatWebhookUrl").value = settings.googleChatWebhookUrl || "";
  el("emailEnabled").checked = Boolean(email.enabled);
  el("emailHost").value = email.host || "";
  el("emailPort").value = email.port || 465;
  el("emailSecure").checked = email.secure !== false;
  el("emailUsername").value = email.username || "";
  el("emailPassword").value = email.password || "";
  el("emailFrom").value = email.from || "";
  el("emailTo").value = email.to || "";
}

function settingsPayload() {
  return {
    enabled: el("enabled").checked,
    intervalMinutes: Number(el("intervalMinutes").value),
    timeoutMs: Number(el("timeoutMs").value),
    retries: Number(el("retries").value),
    alertEveryFailure: el("alertEveryFailure").checked,
    alertOnRecovery: el("alertOnRecovery").checked,
    googleChatWebhookUrl: el("googleChatWebhookUrl").value.trim(),
    email: {
      enabled: el("emailEnabled").checked,
      host: el("emailHost").value.trim(),
      port: Number(el("emailPort").value),
      secure: el("emailSecure").checked,
      username: el("emailUsername").value.trim(),
      password: el("emailPassword").value,
      from: el("emailFrom").value.trim(),
      to: el("emailTo").value.trim(),
    },
  };
}

async function loadState() {
  appState = await api("/api/state");
  render();
}

document.querySelector(".tabs").addEventListener("click", (event) => {
  const tab = event.target.closest("[data-tab]");
  if (!tab) return;
  activeTab = tab.dataset.tab;
  render();
});

el("projectNav").addEventListener("click", (event) => {
  const target = event.target.closest("[data-select-project]");
  if (!target) return;
  selectedProjectId = target.dataset.selectProject;
  render();
});

el("projectDetail").addEventListener("click", async (event) => {
  const deleteCheckId = event.target?.dataset?.delete;
  const projectId = event.target?.dataset?.deleteProject;
  const runProjectId = event.target?.dataset?.runProject;

  if (runProjectId) {
    setSaving("Checking project...");
    try {
      const data = await api(`/api/projects/${encodeURIComponent(runProjectId)}/run`, { method: "POST", body: "{}" });
      appState = data.state;
      render();
      setSaving(data.failed?.length ? "Failures found" : "All passed");
    } catch (error) {
      alert(error.message);
      setSaving("Error");
    }
    return;
  }

  if (projectId) {
    if (!confirm("Remove this project and all of its checks?")) return;
    setSaving("Removing project...");
    appState = await api(`/api/projects/${encodeURIComponent(projectId)}`, { method: "DELETE" });
    selectedProjectId = "";
    render();
    setSaving("Saved");
    return;
  }

  if (!deleteCheckId) return;
  if (!confirm("Remove this monitored link?")) return;
  setSaving("Removing...");
  appState = await api(`/api/checks/${encodeURIComponent(deleteCheckId)}`, { method: "DELETE" });
  render();
  setSaving("Saved");
});

el("siteForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  setSaving("Adding project...");
  try {
    const data = await api("/api/sites", {
      method: "POST",
      body: JSON.stringify({
        name: el("siteName").value.trim(),
        url: el("siteUrl").value.trim(),
      }),
    });
    appState = data.state;
    selectedProjectId = data.project?.id || selectedProjectId;
    activeTab = "projects";
    event.target.reset();
    render();
    setSaving(data.added ? `Added ${data.added}` : "Already added");
  } catch (error) {
    alert(error.message);
    setSaving("Error");
  }
});

el("addForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  setSaving("Adding...");
  try {
    appState = await api("/api/checks", {
      method: "POST",
      body: JSON.stringify({
        name: el("checkName").value.trim(),
        url: el("checkUrl").value.trim(),
        expectJson: el("expectJson").checked,
        projectId: el("checkProject").value,
      }),
    });
    selectedProjectId = el("checkProject").value || selectedProjectId;
    activeTab = "projects";
    event.target.reset();
    el("expectJson").checked = true;
    render();
    setSaving("Saved");
  } catch (error) {
    alert(error.message);
    setSaving("Error");
  }
});

el("settingsForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  setSaving("Saving...");
  try {
    appState = await api("/api/settings", { method: "POST", body: JSON.stringify(settingsPayload()) });
    render();
    setSaving("Saved");
  } catch (error) {
    alert(error.message);
    setSaving("Error");
  }
});

el("runNow").addEventListener("click", async () => {
  setSaving("Checking...");
  try {
    const data = await api("/api/run", { method: "POST", body: "{}" });
    appState = data.state;
    activeTab = "projects";
    render();
    setSaving(data.failed?.length ? "Failures found" : "All passed");
  } catch (error) {
    alert(error.message);
    setSaving("Error");
  }
});

el("testAlert").addEventListener("click", async () => {
  setSaving("Sending...");
  try {
    appState = await api("/api/settings", { method: "POST", body: JSON.stringify(settingsPayload()) });
    await api("/api/test-alert", { method: "POST", body: "{}" });
    render();
    setSaving("Alert sent");
  } catch (error) {
    alert(error.message);
    setSaving("Error");
  }
});

loadState().catch((error) => {
  document.body.innerHTML = `<main class="app-shell"><div class="panel">Failed to load monitor: ${escapeHtml(error.message)}</div></main>`;
});
