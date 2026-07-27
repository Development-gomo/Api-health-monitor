#!/usr/bin/env node

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import process from "node:process";
import tls from "node:tls";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_FILE = path.join(__dirname, "monitor-data.json");
const DEFAULT_PORT = 4173;
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_DISCOVERED_ROUTES = 12;
const EXCLUDED_REST_ROUTE_PREFIXES = [
  "/acf/",
  "/batch/",
  "/contact-form-7/",
  "/custom-cf7/",
  "/duplicate-post/",
  "/oembed/",
  "/redirection/",
  "/siteground-",
  "/wp-block-editor/",
  "/wp-site-health/",
  "/wp/v2/block-",
  "/wp/v2/blocks",
  "/wp/v2/comments",
  "/wp/v2/font-",
  "/wp/v2/global-styles",
  "/wp/v2/menu-items",
  "/wp/v2/navigation",
  "/wp/v2/pattern-",
  "/wp/v2/plugins",
  "/wp/v2/search",
  "/wp/v2/settings",
  "/wp/v2/sidebars",
  "/wp/v2/statuses",
  "/wp/v2/taxonomies",
  "/wp/v2/template",
  "/wp/v2/themes",
  "/wp/v2/types",
  "/wp/v2/users",
  "/wp/v2/widget",
  "/wpml/",
  "/wpcf7r/",
  "/yoast/",
];

const DEFAULT_STATE = {
  settings: {
    enabled: false,
    intervalMinutes: 5,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    retries: 1,
    alertEveryFailure: false,
    alertOnRecovery: true,
    googleChatWebhookUrl: "",
    email: {
      enabled: false,
      host: "",
      port: 465,
      secure: true,
      username: "",
      password: "",
      from: "",
      to: "",
    },
  },
  projects: [],
  checks: [],
  status: {},
  history: [],
};

let state = loadState();
let timer = null;
let isRunning = false;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function loadState() {
  if (!fs.existsSync(DATA_FILE)) {
    saveState(DEFAULT_STATE);
    return clone(DEFAULT_STATE);
  }
  const parsed = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  const nextState = {
    ...clone(DEFAULT_STATE),
    ...parsed,
    settings: {
      ...clone(DEFAULT_STATE.settings),
      ...(parsed.settings || {}),
      email: {
        ...clone(DEFAULT_STATE.settings.email),
        ...(parsed.settings?.email || {}),
      },
    },
    projects: Array.isArray(parsed.projects) ? parsed.projects : [],
    checks: Array.isArray(parsed.checks) ? parsed.checks : [],
    status: parsed.status || {},
    history: Array.isArray(parsed.history) ? parsed.history.slice(-100) : [],
  };
  migrateProjectState(nextState);
  return nextState;
}

function saveState(nextState = state) {
  fs.writeFileSync(DATA_FILE, `${JSON.stringify(nextState, null, 2)}\n`, "utf8");
}

function migrateProjectState(nextState) {
  const projectIds = new Set(nextState.projects.map((project) => project.id));
  for (const check of nextState.checks) {
    if (check.projectId && projectIds.has(check.projectId)) continue;
    const baseUrl = check.siteBaseUrl || inferBaseUrl(check.url);
    const project = {
      id: check.siteId || crypto.randomUUID(),
      name: baseUrl ? new URL(baseUrl).hostname : "Custom APIs",
      baseUrl,
      createdAt: new Date().toISOString(),
    };
    if (!projectIds.has(project.id)) {
      nextState.projects.push(project);
      projectIds.add(project.id);
    }
    check.projectId = project.id;
  }
}

function inferBaseUrl(value) {
  try {
    const parsed = new URL(value);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "";
  }
}

function publicState() {
  const safe = clone(state);
  if (safe.settings.googleChatWebhookUrl) safe.settings.googleChatWebhookUrl = "********";
  if (safe.settings.email.password) safe.settings.email.password = "********";
  return safe;
}

function normalizeUrlForCompare(value) {
  return String(value || "").replace(/\/+$/, "").toLowerCase();
}

function normalizeInputUrl(input) {
  const raw = String(input || "").trim();
  if (!raw) throw new Error("URL is required.");
  const withProtocol = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  const parsed = new URL(withProtocol);
  parsed.hash = "";
  if (!parsed.pathname) parsed.pathname = "/";
  return parsed;
}

function projectBaseFromInput(parsed) {
  const base = new URL(parsed.toString());
  base.search = "";
  base.hash = "";
  const wpJsonIndex = base.pathname.toLowerCase().indexOf("/wp-json");
  if (wpJsonIndex >= 0) {
    base.pathname = base.pathname.slice(0, wpJsonIndex).replace(/\/+$/, "") || "/";
  } else {
    base.pathname = base.pathname.replace(/\/+$/, "") || "/";
  }
  return base.toString().replace(/\/+$/, "");
}

function isRestLikeUrl(parsed) {
  const pathname = parsed.pathname.toLowerCase();
  return pathname.includes("/wp-json") || pathname.includes("/api/") || pathname.endsWith(".json");
}

function checkNameForEnteredUrl(parsed) {
  return isRestLikeUrl(parsed) ? "Entered REST endpoint" : "Website availability";
}

async function buildDiscoveredProject(inputUrl, label, settings) {
  const parsed = normalizeInputUrl(inputUrl);
  const baseUrl = projectBaseFromInput(parsed);
  const project = {
    id: crypto.randomUUID(),
    name: String(label || new URL(baseUrl).hostname).trim(),
    baseUrl,
    createdAt: new Date().toISOString(),
  };
  const checks = [{
    id: crypto.randomUUID(),
    name: checkNameForEnteredUrl(parsed),
    url: parsed.toString(),
    expectJson: isRestLikeUrl(parsed),
    projectId: project.id,
    source: "auto",
  }];
  const restIndexUrl = await discoverRestIndexUrl(parsed, settings);
  if (restIndexUrl) checks.push(...await discoverRestChecks(restIndexUrl, project.id, settings));
  return { project, checks };
}

async function discoverRestIndexUrl(parsed, settings) {
  if (parsed.pathname.toLowerCase().includes("/wp-json")) {
    const restIndex = new URL(parsed.toString());
    const start = restIndex.pathname.toLowerCase().indexOf("/wp-json");
    restIndex.pathname = `${restIndex.pathname.slice(0, start)}/wp-json/`.replace(/\/{2,}/g, "/");
    restIndex.search = "";
    return restIndex.toString();
  }
  try {
    const response = await fetchWithTimeout(parsed.toString(), settings.timeoutMs || DEFAULT_TIMEOUT_MS);
    const linkHeader = response.headers.get("link") || "";
    const html = await response.text();
    return extractRestIndexUrl(linkHeader, html, parsed);
  } catch {
    return null;
  }
}

function extractRestIndexUrl(linkHeader, html, baseUrl) {
  const headerMatch = String(linkHeader).match(/<([^>]+)>\s*;\s*rel=["']https:\/\/api\.w\.org\/?["']/i);
  if (headerMatch?.[1]) return new URL(headerMatch[1], baseUrl).toString();
  const htmlMatch = String(html).match(/<link[^>]+rel=["']https:\/\/api\.w\.org\/?["'][^>]+href=["']([^"']+)["']/i);
  if (htmlMatch?.[1]) return new URL(htmlMatch[1], baseUrl).toString();
  return null;
}

async function discoverRestChecks(restIndexUrl, projectId, settings) {
  try {
    const response = await fetchWithTimeout(restIndexUrl, settings.timeoutMs || DEFAULT_TIMEOUT_MS);
    const contentType = response.headers.get("content-type") || "";
    if (!response.ok || !isJsonContentType(contentType)) return [];
    const data = JSON.parse(await response.text());
    const routes = data?.routes && typeof data.routes === "object" ? data.routes : null;
    const checks = [{ id: crypto.randomUUID(), name: "REST index", url: restIndexUrl, expectJson: true, projectId, source: "auto" }];
    if (!routes) return checks;
    const restBase = restIndexUrl.replace(/\/+$/, "");
    for (const [routePath, routeConfig] of Object.entries(routes)) {
      if (checks.length >= MAX_DISCOVERED_ROUTES) break;
      if (!isMonitorableRestRoute(routePath, routeConfig)) continue;
      checks.push({
        id: crypto.randomUUID(),
        name: `REST ${routePath}`,
        url: `${restBase}${routePath}`,
        expectJson: true,
        projectId,
        source: "auto",
      });
    }
    return checks;
  } catch {
    return [];
  }
}

function isMonitorableRestRoute(routePath, routeConfig) {
  if (!routePath || routePath === "/" || /[()]/.test(routePath)) return false;
  const normalizedPath = routePath.toLowerCase();
  if (normalizedPath === "/wp/v2") return false;
  if (EXCLUDED_REST_ROUTE_PREFIXES.some((prefix) => normalizedPath.startsWith(prefix))) return false;
  const endpoints = Array.isArray(routeConfig?.endpoints) ? routeConfig.endpoints : [];
  const hasSafeGetEndpoint = endpoints.some((endpoint) => {
    const methods = Array.isArray(endpoint.methods) ? endpoint.methods : [];
    if (!methods.includes("GET")) return false;
    const args = endpoint.args && typeof endpoint.args === "object" ? Object.values(endpoint.args) : [];
    return !args.some((arg) => arg?.required === true);
  });

  if (!hasSafeGetEndpoint) return false;
  if (normalizedPath.startsWith("/wp/v2/")) return true;

  // Keep one simple index-style endpoint per custom namespace, but skip deep
  // plugin utility trees. Exact important APIs can still be added manually.
  const parts = routePath.split("/").filter(Boolean);
  return parts.length <= 2;
}

function addUniqueChecks(checks, projectId = null) {
  const existingUrls = new Set(
    state.checks
      .filter((check) => !projectId || check.projectId === projectId)
      .map((check) => normalizeUrlForCompare(check.url))
  );
  const added = [];
  for (const check of checks) {
    const normalized = normalizeUrlForCompare(check.url);
    if (existingUrls.has(normalized)) continue;
    existingUrls.add(normalized);
    state.checks.push(check);
    added.push(check);
  }
  return added;
}

function isAutoGeneratedCheck(check) {
  return (
    check.source === "auto" ||
    check.name === "Entered REST endpoint" ||
    check.name === "Website availability" ||
    check.name === "REST index" ||
    String(check.name || "").startsWith("REST ")
  );
}

function replaceAutoChecksForProject(projectId, checks) {
  const removedIds = new Set(
    state.checks
      .filter((check) => check.projectId === projectId && isAutoGeneratedCheck(check))
      .map((check) => check.id)
  );
  state.checks = state.checks.filter((check) => !removedIds.has(check.id));
  for (const checkId of removedIds) delete state.status[checkId];
  return addUniqueChecks(checks, projectId);
}

function getProject(projectId) {
  return state.projects.find((project) => project.id === projectId) || null;
}

function checksForProject(projectId) {
  return state.checks.filter((check) => check.projectId === projectId);
}

function textPreview(value) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, 180);
}

function isJsonContentType(contentType) {
  const normalized = String(contentType || "").toLowerCase();
  return normalized.includes("application/json") || normalized.includes("+json");
}

function getCaptchaReason(response, body) {
  const sgCaptcha = response.headers.get("sg-captcha");
  if (sgCaptcha) return `SiteGround CAPTCHA header detected: SG-Captcha=${sgCaptcha}`;
  if (String(body || "").includes("/.well-known/sgcaptcha/")) return "SiteGround CAPTCHA page detected in response body";
  return "";
}

async function fetchWithTimeout(url, timeoutMs) {
  const controller = new AbortController();
  const timerId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: {
        accept: "application/json,text/html;q=0.9,*/*;q=0.8",
        "user-agent": "ApiHealthMonitorUI/1.0",
      },
      redirect: "follow",
    });
  } finally {
    clearTimeout(timerId);
  }
}

async function runSingleCheck(check, settings) {
  const startedAt = Date.now();
  try {
    const response = await fetchWithTimeout(check.url, settings.timeoutMs || DEFAULT_TIMEOUT_MS);
    const durationMs = Date.now() - startedAt;
    const contentType = response.headers.get("content-type") || "";
    const body = await response.text();
    const captcha = getCaptchaReason(response, body);
    if (!response.ok) return fail(check, response.status, durationMs, `${response.status} ${response.statusText}${captcha ? `; ${captcha}` : ""}`, body);
    if (captcha) return fail(check, response.status, durationMs, captcha, body);
    if (check.expectJson !== false) {
      if (!isJsonContentType(contentType)) return fail(check, response.status, durationMs, `Expected JSON but received ${contentType || "unknown content-type"}`, body);
      try {
        JSON.parse(body);
      } catch (error) {
        return fail(check, response.status, durationMs, `Invalid JSON: ${error.message}`, body);
      }
    }
    return {
      id: check.id,
      projectId: check.projectId || null,
      name: check.name,
      url: check.url,
      ok: true,
      status: response.status,
      durationMs,
      reason: "OK",
      checkedAt: new Date().toISOString(),
    };
  } catch (error) {
    return {
      id: check.id,
      projectId: check.projectId || null,
      name: check.name,
      url: check.url,
      ok: false,
      status: null,
      durationMs: Date.now() - startedAt,
      reason: error.name === "AbortError" ? `Timeout after ${settings.timeoutMs || DEFAULT_TIMEOUT_MS}ms` : error.message,
      preview: "",
      checkedAt: new Date().toISOString(),
    };
  }
}

function fail(check, status, durationMs, reason, body) {
  return {
    id: check.id,
    projectId: check.projectId || null,
    name: check.name,
    url: check.url,
    ok: false,
    status,
    durationMs,
    reason,
    preview: textPreview(body),
    checkedAt: new Date().toISOString(),
  };
}

async function runCheckWithRetries(check, settings) {
  const retries = Math.max(0, Number(settings.retries) || 0);
  let result = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    result = await runSingleCheck(check, settings);
    result.attempts = attempt + 1;
    if (result.ok) return result;
  }
  return result;
}

async function runAllChecks({ manual = false, projectId = null } = {}) {
  if (isRunning) return { skipped: true, reason: "A check run is already in progress." };
  isRunning = true;
  const previous = clone(state.status || {});
  const project = projectId ? getProject(projectId) : null;
  const checksToRun = projectId ? checksForProject(projectId) : state.checks;
  const results = [];
  try {
    for (const check of checksToRun) results.push(await runCheckWithRetries(check, state.settings));
    for (const result of results) state.status[result.id] = result;
    const failed = results.filter((result) => !result.ok);
    state.history.push({
      id: crypto.randomUUID(),
      checkedAt: new Date().toISOString(),
      manual,
      projectId,
      projectName: project?.name || null,
      passed: results.length - failed.length,
      failed: failed.length,
    });
    state.history = state.history.slice(-100);
    saveState();
    await sendAlertsForResults(results, previous, manual);
    return { results, failed };
  } finally {
    isRunning = false;
  }
}

function projectLabelForCheck(check) {
  const project = getProject(check.projectId);
  return project ? `[${project.name}] ` : "";
}

function formatAlert(results, type) {
  const failed = results.filter((item) => !item.ok);
  const recovered = results.filter((item) => item.ok);
  if (type === "recovery") {
    return [`API health recovery: ${recovered.length} check(s) recovered`, "", ...recovered.map((item) => `- ${projectLabelForCheck(item)}${item.name}: ${item.status || "OK"} (${item.url})`)].join("\n");
  }
  return [
    `API health alert: ${failed.length} check(s) failed`,
    "",
    ...failed.slice(0, 12).map((item) => `- ${projectLabelForCheck(item)}${item.name}: ${item.reason} (${item.url})`),
    failed.length > 12 ? `- Plus ${failed.length - 12} more failures.` : "",
  ].filter(Boolean).join("\n");
}

async function sendAlertsForResults(results, previous, manual) {
  const failedToAlert = results.filter((result) => {
    if (result.ok) return false;
    if (manual) return true;
    if (state.settings.alertEveryFailure) return true;
    return previous[result.id]?.ok !== false;
  });
  const recoveredToAlert = results.filter((result) => {
    if (!state.settings.alertOnRecovery || !result.ok || manual) return false;
    return previous[result.id]?.ok === false;
  });
  if (failedToAlert.length) await sendAlert(formatAlert(failedToAlert, "failure"));
  if (recoveredToAlert.length) await sendAlert(formatAlert(recoveredToAlert, "recovery"));
}

async function sendAlert(message) {
  const tasks = [];
  if (state.settings.googleChatWebhookUrl) tasks.push(sendGoogleChatAlert(state.settings.googleChatWebhookUrl, message));
  const email = state.settings.email || {};
  if (email.enabled && email.host && email.to) tasks.push(sendSmtpMail({ ...email, subject: "API health monitor alert", text: message }));
  const settled = await Promise.allSettled(tasks);
  for (const result of settled) {
    if (result.status === "rejected") console.error(`Alert failed: ${result.reason?.message || result.reason}`);
  }
}

async function sendGoogleChatAlert(webhookUrl, message) {
  const response = await fetch(webhookUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: message }),
  });
  if (!response.ok) throw new Error(`Google Chat webhook failed: ${response.status} ${response.statusText}`);
}

function encodeBase64(value) {
  return Buffer.from(String(value), "utf8").toString("base64");
}

function dotStuff(value) {
  return String(value).replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..");
}

function readSmtpResponse(socket) {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const onData = (chunk) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split(/\r?\n/).filter(Boolean);
      const last = lines[lines.length - 1] || "";
      if (/^\d{3} /.test(last)) {
        socket.off("data", onData);
        socket.off("error", onError);
        resolve({ code: Number(last.slice(0, 3)), text: buffer });
      }
    };
    const onError = (error) => {
      socket.off("data", onData);
      reject(error);
    };
    socket.on("data", onData);
    socket.on("error", onError);
  });
}

async function smtpCommand(socket, command, expectedCodes) {
  if (command) socket.write(`${command}\r\n`);
  const response = await readSmtpResponse(socket);
  if (!expectedCodes.includes(response.code)) throw new Error(`SMTP command failed (${command || "greeting"}): ${response.text.trim()}`);
  return response;
}

async function connectSmtp(email) {
  const port = Number(email.port) || 465;
  if (email.secure) return tls.connect({ host: email.host, port, servername: email.host });
  return net.connect({ host: email.host, port });
}

async function upgradeStartTls(socket, host) {
  await smtpCommand(socket, "STARTTLS", [220]);
  return tls.connect({ socket, servername: host });
}

async function sendSmtpMail(email) {
  let socket = await connectSmtp(email);
  socket.setTimeout(20000);
  try {
    await smtpCommand(socket, null, [220]);
    await smtpCommand(socket, "EHLO api-health-monitor.local", [250]);
    if (!email.secure) {
      socket = await upgradeStartTls(socket, email.host);
      socket.setTimeout(20000);
      await smtpCommand(socket, "EHLO api-health-monitor.local", [250]);
    }
    if (email.username && email.password) {
      await smtpCommand(socket, "AUTH LOGIN", [334]);
      await smtpCommand(socket, encodeBase64(email.username), [334]);
      await smtpCommand(socket, encodeBase64(email.password), [235]);
    }
    const from = email.from || email.username;
    const recipients = String(email.to).split(",").map((item) => item.trim()).filter(Boolean);
    const message = [
      `From: ${from}`,
      `To: ${recipients.join(", ")}`,
      `Subject: ${email.subject}`,
      `Date: ${new Date().toUTCString()}`,
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=utf-8",
      "",
      email.text,
    ].join("\r\n");
    await smtpCommand(socket, `MAIL FROM:<${from}>`, [250]);
    for (const recipient of recipients) await smtpCommand(socket, `RCPT TO:<${recipient}>`, [250, 251]);
    await smtpCommand(socket, "DATA", [354]);
    await smtpCommand(socket, `${dotStuff(message)}\r\n.`, [250]);
    await smtpCommand(socket, "QUIT", [221]);
  } finally {
    socket.end();
  }
}

function scheduleMonitor() {
  if (timer) clearInterval(timer);
  timer = null;
  if (!state.settings.enabled) return;
  const intervalMs = Math.max(1, Number(state.settings.intervalMinutes) || 5) * 60 * 1000;
  timer = setInterval(() => {
    runAllChecks().catch((error) => console.error(`Scheduled check failed: ${error.message}`));
  }, intervalMs);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1_000_000) {
        req.destroy();
        reject(new Error("Request body too large."));
      }
    });
    req.on("end", () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error("Invalid JSON body."));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function serveStatic(req, res) {
  const url = new URL(req.url, "http://localhost");
  const pathname = url.pathname === "/" ? "/index.html" : url.pathname;
  const filePath = path.normalize(path.join(__dirname, "public", pathname));
  const publicDir = path.join(__dirname, "public");
  if (!filePath.startsWith(publicDir)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }
  const ext = path.extname(filePath);
  const types = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8" };
  res.writeHead(200, { "content-type": types[ext] || "application/octet-stream" });
  fs.createReadStream(filePath).pipe(res);
}

async function handleApi(req, res) {
  const url = new URL(req.url, "http://localhost");
  try {
    if (req.method === "GET" && url.pathname === "/api/state") return sendJson(res, 200, publicState());

    if (req.method === "POST" && url.pathname === "/api/sites") {
      const body = await readBody(req);
      const { project, checks } = await buildDiscoveredProject(body.url, body.name, state.settings);
      const existingProject = state.projects.find((item) => normalizeUrlForCompare(item.baseUrl) === normalizeUrlForCompare(project.baseUrl));
      if (existingProject) {
        const checksWithProject = checks.map((check) => ({ ...check, projectId: existingProject.id }));
        const added = replaceAutoChecksForProject(existingProject.id, checksWithProject);
        saveState();
        return sendJson(res, 200, { project: existingProject, added: added.length, state: publicState() });
      }
      state.projects.push(project);
      const added = addUniqueChecks(checks, project.id);
      saveState();
      return sendJson(res, 201, { project, added: added.length, state: publicState() });
    }

    if (req.method === "POST" && url.pathname === "/api/checks") {
      const body = await readBody(req);
      const checkUrl = String(body.url || "").trim();
      if (!/^https?:\/\//i.test(checkUrl)) return sendJson(res, 400, { error: "URL must start with http:// or https://." });
      state.checks.push({
        id: crypto.randomUUID(),
        name: String(body.name || checkUrl).trim(),
        url: checkUrl,
        expectJson: body.expectJson !== false,
        projectId: body.projectId && getProject(body.projectId) ? body.projectId : null,
        source: "manual",
      });
      saveState();
      return sendJson(res, 201, publicState());
    }

    if (req.method === "DELETE" && url.pathname.startsWith("/api/checks/")) {
      const id = decodeURIComponent(url.pathname.split("/").pop());
      state.checks = state.checks.filter((check) => check.id !== id);
      delete state.status[id];
      saveState();
      return sendJson(res, 200, publicState());
    }

    if (req.method === "DELETE" && url.pathname.startsWith("/api/projects/")) {
      const id = decodeURIComponent(url.pathname.split("/").pop());
      state.projects = state.projects.filter((project) => project.id !== id);
      const removedIds = new Set(state.checks.filter((check) => check.projectId === id).map((check) => check.id));
      state.checks = state.checks.filter((check) => check.projectId !== id);
      for (const checkId of removedIds) delete state.status[checkId];
      saveState();
      return sendJson(res, 200, publicState());
    }

    if (req.method === "POST" && url.pathname.match(/^\/api\/projects\/[^/]+\/run$/)) {
      const id = decodeURIComponent(url.pathname.split("/")[3]);
      if (!getProject(id)) return sendJson(res, 404, { error: "Project not found." });
      const result = await runAllChecks({ manual: true, projectId: id });
      return sendJson(res, 200, { ...result, state: publicState() });
    }

    if (req.method === "POST" && url.pathname === "/api/settings") {
      const body = await readBody(req);
      const currentEmail = state.settings.email || {};
      const nextEmail = body.email || {};
      state.settings = {
        ...state.settings,
        enabled: Boolean(body.enabled),
        intervalMinutes: Math.max(1, Number(body.intervalMinutes) || 5),
        timeoutMs: Math.max(1000, Number(body.timeoutMs) || DEFAULT_TIMEOUT_MS),
        retries: Math.max(0, Number(body.retries) || 0),
        alertEveryFailure: Boolean(body.alertEveryFailure),
        alertOnRecovery: body.alertOnRecovery !== false,
        googleChatWebhookUrl: body.googleChatWebhookUrl === "********" ? state.settings.googleChatWebhookUrl : String(body.googleChatWebhookUrl || "").trim(),
        email: {
          ...currentEmail,
          enabled: Boolean(nextEmail.enabled),
          host: String(nextEmail.host || "").trim(),
          port: Number(nextEmail.port) || 465,
          secure: nextEmail.secure !== false,
          username: String(nextEmail.username || "").trim(),
          password: nextEmail.password === "********" ? currentEmail.password : String(nextEmail.password || ""),
          from: String(nextEmail.from || "").trim(),
          to: String(nextEmail.to || "").trim(),
        },
      };
      saveState();
      scheduleMonitor();
      return sendJson(res, 200, publicState());
    }

    if (req.method === "POST" && url.pathname === "/api/run") {
      const result = await runAllChecks({ manual: true });
      return sendJson(res, 200, { ...result, state: publicState() });
    }

    if (req.method === "POST" && url.pathname === "/api/test-alert") {
      await sendAlert(`API health monitor test alert\n\nSent at: ${new Date().toISOString()}`);
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 404, { error: "Not found" });
  } catch (error) {
    return sendJson(res, 500, { error: error.message });
  }
}

const server = http.createServer((req, res) => {
  if (req.url.startsWith("/api/")) {
    handleApi(req, res);
    return;
  }
  serveStatic(req, res);
});

scheduleMonitor();
const port = Number(process.env.PORT) || DEFAULT_PORT;
server.listen(port, () => {
  console.log(`API Health Monitor UI running at http://localhost:${port}`);
});
