<<<<<<< HEAD
# API Health Monitor

Standalone UI and CLI checker for websites and REST APIs.

It detects:

- non-2xx responses
- SiteGround CAPTCHA/bot challenge responses
- HTML returned when JSON is expected
- invalid JSON
- request timeouts

## UI

```bash
npm start
```

Open:

```text
http://localhost:4173
```

The UI supports:

- multiple projects
- adding a website URL or exact REST endpoint URL
- automatic REST discovery when a website advertises a REST index
- project-specific checks and project-specific run/remove actions
- scheduled monitoring
- Google Chat webhook alerts
- SMTP email alerts

Settings are saved in `monitor-data.json`. That file is ignored by git because it can contain alert secrets.

For Gmail SMTP, use `smtp.gmail.com`, port `465`, SSL/TLS enabled, and a Gmail app password.

## How Discovery Works

When you add a website URL, the monitor checks that URL and looks for a standard REST discovery link, such as the WordPress `api.w.org` link. If it finds a REST index, it adds only a small set of likely public/content GET endpoints, capped at 12 automatic checks per project.

It intentionally skips noisy plugin/admin/utility routes such as oEmbed, WPML, Contact Form 7, Redirection, users, settings, themes, plugins, search, and other internal WordPress routes.

When you add an exact REST endpoint URL, the monitor adds that exact endpoint and expects JSON.

If you re-add the same project URL later, old auto-discovered checks are refreshed with the latest filtered list. Manually added Advanced API checks are kept.

Examples:

```text
https://example.com
https://example.com/wp-json/
https://api.example.com/v1/status
```

## CLI

```bash
npm run check
```

`apis.json` is intentionally blank by default:

```json
{
  "baseUrl": "",
  "timeoutMs": 15000,
  "retries": 1,
  "checks": []
}
```

Add absolute URLs if you want to use the CLI:

```json
{
  "baseUrl": "",
  "timeoutMs": 15000,
  "retries": 1,
  "checks": [
    {
      "name": "Production status",
      "url": "https://api.example.com/v1/status"
    }
  ]
}
```

## Cron

```cron
*/5 * * * * cd /path/to/api-health-monitor && /usr/bin/node check-api-health.mjs >> api-health.log 2>&1
```
=======
# Api-health-monitor
>>>>>>> 0b7a662ce4bac13358a2dd3c6357d98d5c9cd88f
