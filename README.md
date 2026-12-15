# Odenton, MD (ZIP 21113) Weather Page

Static single-ZIP-code weather page for Odenton, MD (`21113`) powered by the National Weather Service (`api.weather.gov`), RainViewer (`api.rainviewer.com`), GitHub Actions, and GitHub Pages.

**Live site:** <https://sigfriedjk.github.io/weather-21113/>

## How It Works

- **Data Fetcher (`scripts/fetch-weather.mjs`)** — Zero-dependency Node.js script that fetches NWS `/points` metadata, 7-day forecast, 72-hour hourly forecast, nearest station observation (converting °C to °F and wind to mph), active alerts, and RainViewer 20-mile radar frames (stitched and downsampled to compact 96×96 PNG data URIs) for `39.0545, -76.7152`, then writes normalized JSON to `web/weather.json`.
- **Static Frontend (`web/index.html`)** — Self-contained HTML/CSS/JS page that loads `./weather.json` directly from GitHub Pages with the Sky Postcard layout, 5 switchable color themes (Light, Dark, Christmas, Aurora, Sunset), inline 20-mile animated precipitation radar over baked OpenStreetMap basemaps, interactive 72-hour temperature/precipitation trend chart, expandable vertical hourly table, Bento 7-day forecast, and clickable NWS alert banners.
- **Scheduled & Manual Refresh (`.github/workflows/update-weather.yml`)** — Runs automatically every 30 minutes at off-peak minutes (`cron: "17,47 * * * *"`) and can also be triggered manually via **Actions → Update Weather Data → Run workflow**. It fetches fresh NWS and RainViewer radar data, commits `web/weather.json` to the repository, and deploys `web/` to GitHub Pages.
- **UI Auto-Deploy (`.github/workflows/deploy-pages.yml`)** — Automatically redeploys `web/` to GitHub Pages when `web/index.html` is updated on `main`.

## Updating Weather Data

Weather data refreshes automatically every 30 minutes via GitHub Actions `schedule` (`17,47 * * * *` UTC, off the top of the hour to avoid peak queue contention). To trigger an immediate refresh manually:

1. Open the **Actions** tab in GitHub.
2. Select **Update Weather Data**.
3. Click **Run workflow** → **Run workflow**.

Once complete, the workflow saves the updated `web/weather.json` in the repo and publishes the refreshed site to GitHub Pages.

> **Important (60-Day GitHub Actions Schedule Limit):** GitHub automatically disables scheduled workflows in public repositories after 60 days without repository activity (and bot commits via `GITHUB_TOKEN` may not always count toward resetting that timer). Make sure to push a commit at least every **59 days** (for example, `git commit --allow-empty -m "chore: keep scheduled workflow active" && git push`) so the scheduled cron continues running. If it is ever paused, re-enable it under **Actions → Update Weather Data → Enable workflow**.

## Local Development

```bash
# Run unit tests
npm test

# Pull fresh NWS + RainViewer radar data into web/weather.json locally
npm run fetch

# Preview the static site locally
python3 -m http.server 8000 --directory web
```

### Configuration (Optional Environment Variables)

| Variable | Default | Description |
| --- | --- | --- |
| `TARGET_LAT` | `39.0545` | Target latitude |
| `TARGET_LON` | `-76.7152` | Target longitude |
| `TARGET_ZIP` | `21113` | Display ZIP code |
| `RADAR_RADIUS_MI` | `20` | Precipitation radar coverage radius in miles |
| `NWS_USER_AGENT` | `(weather-21113, https://github.com/sigfriedjk/weather-21113)` | `User-Agent` header sent to `api.weather.gov` and `api.rainviewer.com` (can also be set via GitHub Actions repo variable `NWS_USER_AGENT`) |
| `OUTPUT_PATH` | `web/weather.json` | Output file path for fetched JSON |
