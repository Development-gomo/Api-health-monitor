#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const DEFAULT_CONFIG = "apis.json";
const DEFAULT_TIMEOUT_MS = 15000;

function loadDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const index = trimmed.indexOf("=");
    if (index === -1) continue;
    const key = trimmed.slice(0, index).trim();
    let value = trimmed.slice(index + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}

function parseArgs(argv) {
  const args = {
    config: process.env.API_HEALTH_CONFIG || DEFAULT_CONFIG,
    baseUrl: process.env.API_HEALTH_BASE_URL || "",
    timeoutMs: Number(process.env.API_HEALTH_TIMEOUT_MS || 0) || null,
    webhookUrl: process.env.API_ALERT_WEBHOOK_URL || "",
    quiet: false,
    noWebhook: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--config" && next) {
      args.config = next;
      i += 1;
    } else if (arg === "--base" && next) {
      args.baseUrl = next;
      i += 1;
    } else if (arg === "--timeout" && next) {
      args.timeoutMs = Number(next);
      i += 1;
    } else if (arg === "--webhook" && next) {
      args.webhookUrl = next;
      i += 1;
    } else if (arg === "--quiet") {
      args.quiet = true;
    } else if (arg === "--no-webhook") {
      args.noWebhook = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(`Usage: node check-api-health.mjs [--config file] [--base url] [--timeout ms] [--webhook url] [--quiet]`);
      process.exit(0);
    }
  }
  return args;
}

function loadConfig(configPath) {
  const absolutePath = path.resolve(process.cwd(), configPath);
  if (!fs.existsSync(absolutePath)) throw new Error(`Config file not found: ${absolutePath}`);
  const config = JSON.parse(fs.readFileSync(absolutePath, "utf8"));
  if (!Array.isArray(config.checks)) throw new Error("Config must include a checks array.");
  return config;
}

function joinUrl(baseUrl, target) {
  if (/^https?:\/\//i.test(target)) return target;
  return `${baseUrl.replace(/\/+$/, "")}/${String(target).replace(/^\/+/, "")}`;
}

function textPreview(value) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, 180);
}

function isJsonContentType(contentType) {
  const normalized = String(contentType || "").toLowerCase();
  return normalized.includes("application/json") || normalized.includes("+json");
}

function captchaReason(response, body) {
  const sgCaptcha = response.headers.get("sg-captcha");
  if (sgCaptcha) return `SiteGround CAPTCHA header detected: SG-Captcha=${sgCaptcha}`;
  if (String(body || "").includes("/.well-known/sgcaptcha/")) return "SiteGround CAPTCHA page detected in response body";
  return "";
}

async function fetchWithTimeout(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: {
        accept: "application/json,text/html;q=0.9,*/*;q=0.8",
        "user-agent": "ApiHealthMonitor/1.0",
      },
      redirect: "follow",
    });
  } finally {
    clearTimeout(timer);
  }
}

async function runSingleCheck(check, options) {
  const url = joinUrl(options.baseUrl, check.url || check.path);
  const startedAt = Date.now();
  try {
    const response = await fetchWithTimeout(url, options.timeoutMs);
    const durationMs = Date.now() - startedAt;
    const contentType = response.headers.get("content-type") || "";
    const body = await response.text();
    const challenge = captchaReason(response, body);

    if (!response.ok) {
      return fail(check.name, url, response.status, durationMs, `${response.status} ${response.statusText}${challenge ? `; ${challenge}` : ""}`, body);
    }
    if (challenge) return fail(check.name, url, response.status, durationMs, challenge, body);
    if (check.expectJson !== false) {
      if (!isJsonContentType(contentType)) {
        return fail(check.name, url, response.status, durationMs, `Expected JSON but received ${contentType || "unknown content-type"}`, body);
      }
      try {
        JSON.parse(body);
      } catch (error) {
        return fail(check.name, url, response.status, durationMs, `Invalid JSON: ${error.message}`, body);
      }
    }
    return { ok: true, name: check.name || url, url, status: response.status, durationMs, reason: "OK" };
  } catch (error) {
    return {
      ok: false,
      name: check.name || url,
      url,
      status: null,
      durationMs: Date.now() - startedAt,
      reason: error.name === "AbortError" ? `Timeout after ${options.timeoutMs}ms` : error.message,
      preview: "",
    };
  }
}

function fail(name, url, status, durationMs, reason, body) {
  return { ok: false, name: name || url, url, status, durationMs, reason, preview: textPreview(body) };
}

async function runWithRetries(check, options) {
  let result = null;
  for (let attempt = 0; attempt <= options.retries; attempt += 1) {
    result = await runSingleCheck(check, options);
    result.attempts = attempt + 1;
    if (result.ok) return result;
  }
  return result;
}

function formatResult(result) {
  const status = result.status ? `HTTP ${result.status}` : "NO STATUS";
  const attempts = result.attempts > 1 ? `, attempts=${result.attempts}` : "";
  const firstLine = `${result.ok ? "[PASS]" : "[FAIL]"} ${result.name} - ${status}, ${result.durationMs}ms${attempts}`;
  if (result.ok) return firstLine;
  return [firstLine, `       URL: ${result.url}`, `       Reason: ${result.reason}`, result.preview ? `       Response: ${result.preview}` : ""].filter(Boolean).join("\n");
}

async function sendWebhookAlert(webhookUrl, text) {
  const response = await fetch(webhookUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
  });
  if (!response.ok) throw new Error(`Webhook failed: ${response.status} ${response.statusText}`);
}

function formatAlert(failed, total) {
  return [
    `API health alert: ${failed.length}/${total} checks failed`,
    "",
    ...failed.slice(0, 10).map((item) => `- ${item.name}: ${item.reason} (${item.url})`),
    failed.length > 10 ? `- Plus ${failed.length - 10} more failures.` : "",
  ].filter(Boolean).join("\n");
}

async function main() {
  loadDotEnv(path.resolve(process.cwd(), ".env"));
  loadDotEnv(path.resolve(process.cwd(), ".env.local"));

  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig(args.config);
  const checks = config.checks;
  if (checks.length === 0) {
    console.log("No API checks configured. Add checks in apis.json or use the UI.");
    process.exit(0);
  }

  const options = {
    baseUrl: (args.baseUrl || config.baseUrl || "").replace(/\/+$/, ""),
    timeoutMs: args.timeoutMs || Number(config.timeoutMs) || DEFAULT_TIMEOUT_MS,
    retries: Math.max(0, Number(config.retries) || 0),
  };
  const hasRelativeCheck = checks.some((check) => !/^https?:\/\//i.test(check.url || check.path || ""));
  if (!options.baseUrl && hasRelativeCheck) throw new Error("Missing baseUrl for relative checks.");

  if (!args.quiet) {
    console.log("API Health Monitor");
    console.log(`Checks: ${checks.length}`);
    console.log("");
  }

  const results = [];
  for (const check of checks) {
    const result = await runWithRetries(check, options);
    results.push(result);
    if (!args.quiet || !result.ok) console.log(formatResult(result));
  }

  const failed = results.filter((item) => !item.ok);
  console.log("");
  console.log(`Summary: ${results.length - failed.length}/${results.length} passed, ${failed.length}/${results.length} failed`);

  if (failed.length && args.webhookUrl && !args.noWebhook) await sendWebhookAlert(args.webhookUrl, formatAlert(failed, results.length));
  process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
  console.error(`API Health Monitor failed: ${error.message}`);
  process.exit(2);
});
