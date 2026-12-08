import { appendFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const TARGET_LAT = process.env.TARGET_LAT || "39.0545";
const TARGET_LON = process.env.TARGET_LON || "-76.7152";
const TARGET_ZIP = process.env.TARGET_ZIP || "21113";
const NWS_USER_AGENT =
  process.env.NWS_USER_AGENT ||
  "(weather-21113, https://github.com/sigfriedjk/weather-21113)";
const DEFAULT_OUTPUT_PATH =
  process.env.OUTPUT_PATH || path.join(REPO_ROOT, "web", "weather.json");

const NWS_BASE = "https://api.weather.gov";
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_RETRIES = 2;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function fetchNwsJson(url, fetchImpl = fetch) {
  let lastError;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        headers: {
          "User-Agent": NWS_USER_AGENT,
          Accept: "application/geo+json, application/json",
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (!response.ok) {
        const retryable = response.status === 429 || response.status >= 500;
        const bodySnippet = await response.text().catch(() => "");
        const err = new Error(
          `NWS request failed (${response.status} ${response.statusText}) for ${url}: ${bodySnippet.slice(0, 200)}`
        );
        if (retryable && attempt < MAX_RETRIES) {
          lastError = err;
          await sleep(300 * 2 ** attempt + Math.floor(Math.random() * 150));
          continue;
        }
        throw err;
      }

      return await response.json();
    } catch (error) {
      lastError = error;
      if (attempt < MAX_RETRIES && error?.name !== "SyntaxError") {
        await sleep(300 * 2 ** attempt + Math.floor(Math.random() * 150));
        continue;
      }
      throw lastError;
    }
  }

  throw lastError;
}

export function toFahrenheit(measurement) {
  if (!measurement || measurement.value === null || measurement.value === undefined) {
    return null;
  }
  const value = Number(measurement.value);
  if (!Number.isFinite(value)) {
    return null;
  }
  const unit = String(measurement.unitCode || "wmoUnit:degC").toLowerCase();
  if (unit.includes("degf") || unit.endsWith(":f")) {
    return Math.round(value * 10) / 10;
  }
  const fahrenheit = (value * 9) / 5 + 32;
  return Math.round(fahrenheit * 10) / 10;
}

export function windToMph(measurement) {
  if (!measurement || measurement.value === null || measurement.value === undefined) {
    return null;
  }
  const value = Number(measurement.value);
  if (!Number.isFinite(value)) {
    return null;
  }
  const unit = String(measurement.unitCode || "wmoUnit:km_h-1").toLowerCase();
  let mph;
  if (unit.includes("m_s-1") || unit.includes("m/s")) {
    mph = value * 2.236936;
  } else if (unit.includes("kt") || unit.includes("knot")) {
    mph = value * 1.150779;
  } else if (unit.includes("mi_h-1") || unit.includes("mph")) {
    mph = value;
  } else {
    // NWS default observation wind speed is wmoUnit:km_h-1
    mph = value * 0.621371;
  }
  return Math.round(mph);
}

export function degreesToCardinal(deg) {
  if (deg === null || deg === undefined || !Number.isFinite(Number(deg))) {
    return null;
  }
  const dirs = [
    "N",
    "NNE",
    "NE",
    "ENE",
    "E",
    "ESE",
    "SE",
    "SSE",
    "S",
    "SSW",
    "SW",
    "WSW",
    "W",
    "WNW",
    "NW",
    "NNW",
  ];
  const normalized = ((Number(deg) % 360) + 360) % 360;
  return dirs[Math.round(normalized / 22.5) % 16];
}

function roundPercent(measurement) {
  if (!measurement || measurement.value === null || measurement.value === undefined) {
    return null;
  }
  const num = Number(measurement.value);
  return Number.isFinite(num) ? Math.round(num) : null;
}

function paToInHg(measurement) {
  if (!measurement || measurement.value === null || measurement.value === undefined) {
    return null;
  }
  const num = Number(measurement.value);
  if (!Number.isFinite(num)) {
    return null;
  }
  return Math.round(num * 0.0002953 * 100) / 100;
}

function metersToMiles(measurement) {
  if (!measurement || measurement.value === null || measurement.value === undefined) {
    return null;
  }
  const num = Number(measurement.value);
  if (!Number.isFinite(num)) {
    return null;
  }
  return Math.round((num / 1609.344) * 10) / 10;
}

export async function resolvePointsMetadata(fetchImpl = fetch) {
  const pointsUrl = `${NWS_BASE}/points/${TARGET_LAT},${TARGET_LON}`;
  const pointsGeo = await fetchNwsJson(pointsUrl, fetchImpl);
  const props = pointsGeo?.properties;
  if (!props?.forecast || !props?.forecastHourly || !props?.observationStations) {
    throw new Error(`Incomplete NWS /points response from ${pointsUrl}`);
  }

  const rel = props.relativeLocation?.properties || {};
  return {
    gridId: props.gridId || null,
    gridX: props.gridX ?? null,
    gridY: props.gridY ?? null,
    forecastUrl: props.forecast,
    forecastHourlyUrl: props.forecastHourly,
    observationStationsUrl: props.observationStations,
    city: rel.city || "Odenton",
    state: rel.state || "MD",
    timeZone: props.timeZone || "America/New_York",
  };
}

function extractStationCandidates(stationsGeo) {
  const candidates = [];
  if (Array.isArray(stationsGeo?.features) && stationsGeo.features.length > 0) {
    for (const feature of stationsGeo.features.slice(0, 5)) {
      const stationId = feature?.properties?.stationIdentifier;
      if (stationId) {
        candidates.push({
          stationId,
          stationName: feature?.properties?.name || stationId,
        });
      }
    }
  } else if (Array.isArray(stationsGeo?.observationStations)) {
    for (const stationUrl of stationsGeo.observationStations.slice(0, 5)) {
      const stationId = String(stationUrl).split("/").filter(Boolean).pop();
      if (stationId) {
        candidates.push({ stationId, stationName: stationId });
      }
    }
  }
  return candidates;
}

export async function fetchLatestObservation(stationsGeo, fetchImpl = fetch) {
  const candidates = extractStationCandidates(stationsGeo);
  if (candidates.length === 0) {
    throw new Error("No observation stations returned by NWS");
  }

  let fallbackObservation = null;
  for (const candidate of candidates) {
    const obsUrl = `${NWS_BASE}/stations/${encodeURIComponent(candidate.stationId)}/observations/latest`;
    try {
      const obs = await fetchNwsJson(obsUrl, fetchImpl);
      if (obs?.properties) {
        const entry = { candidate, props: obs.properties };
        if (!fallbackObservation) {
          fallbackObservation = entry;
        }
        if (
          obs.properties.temperature?.value !== null &&
          obs.properties.temperature?.value !== undefined
        ) {
          return entry;
        }
      }
    } catch {
      // Try next nearest station if this station has no recent report.
    }
  }

  if (fallbackObservation) {
    return fallbackObservation;
  }
  throw new Error("Failed to fetch latest observation from nearest NWS stations");
}

function normalizeAlerts(alertsGeo) {
  const severityRank = {
    Extreme: 0,
    Severe: 1,
    Moderate: 2,
    Minor: 3,
    Unknown: 4,
  };
  const features = Array.isArray(alertsGeo?.features) ? alertsGeo.features : [];
  const seen = new Set();

  return features
    .map((f) => f?.properties)
    .filter((p) => {
      if (!p || !p.event) return false;
      const key = p.id || `${p.event}-${p.onset || p.effective || ""}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((p) => ({
      id: p.id || null,
      event: p.event,
      severity: p.severity || "Unknown",
      urgency: p.urgency || "Unknown",
      certainty: p.certainty || null,
      headline: p.headline || p.event,
      description: p.description || "",
      instruction: p.instruction || null,
      effective: p.effective || null,
      onset: p.onset || null,
      expires: p.expires || null,
      ends: p.ends || null,
      areaDesc: p.areaDesc || null,
      senderName: p.senderName || null,
    }))
    .sort((a, b) => (severityRank[a.severity] ?? 9) - (severityRank[b.severity] ?? 9));
}

function normalizeCurrent(obsEntry) {
  const { candidate, props } = obsEntry;
  const tempF = toFahrenheit(props.temperature);
  const heatIndexF = toFahrenheit(props.heatIndex);
  const windChillF = toFahrenheit(props.windChill);
  const feelsLikeF = heatIndexF ?? windChillF ?? tempF;
  const windDeg =
    props.windDirection?.value !== null && props.windDirection?.value !== undefined
      ? Math.round(Number(props.windDirection.value))
      : null;

  return {
    stationId: candidate.stationId,
    stationName: candidate.stationName,
    observedAt: props.timestamp || null,
    description: props.textDescription || "Unavailable",
    tempF,
    feelsLikeF,
    dewpointF: toFahrenheit(props.dewpoint),
    humidityPct: roundPercent(props.relativeHumidity),
    windMph: windToMph(props.windSpeed),
    windGustMph: windToMph(props.windGust),
    windDir: degreesToCardinal(windDeg),
    windDeg,
    pressureInHg: paToInHg(props.barometricPressure),
    visibilityMi: metersToMiles(props.visibility),
  };
}

function normalizeForecastPeriods(forecastGeo) {
  const periods = Array.isArray(forecastGeo?.properties?.periods)
    ? forecastGeo.properties.periods
    : [];

  return periods.map((p) => ({
    name: p.name,
    startTime: p.startTime,
    endTime: p.endTime,
    isDaytime: Boolean(p.isDaytime),
    tempF: p.temperature ?? null,
    tempTrend: p.temperatureTrend || null,
    popPct: roundPercent(p.probabilityOfPrecipitation),
    windSpeed: p.windSpeed || "",
    windDirection: p.windDirection || "",
    shortForecast: p.shortForecast || "",
    detailedForecast: p.detailedForecast || "",
  }));
}

function normalizeHourlyPeriods(hourlyGeo) {
  const periods = Array.isArray(hourlyGeo?.properties?.periods)
    ? hourlyGeo.properties.periods
    : [];

  return periods.slice(0, 72).map((p) => ({
    startTime: p.startTime,
    isDaytime: Boolean(p.isDaytime),
    tempF: p.temperature ?? null,
    popPct: roundPercent(p.probabilityOfPrecipitation),
    humidityPct: roundPercent(p.relativeHumidity),
    windSpeed: p.windSpeed || "",
    windDirection: p.windDirection || "",
    shortForecast: p.shortForecast || "",
  }));
}

export function normalizeWeatherPayload({
  points,
  forecastGeo,
  hourlyGeo,
  obsEntry,
  alertsGeo,
  updatedAt = new Date().toISOString(),
}) {
  return {
    updatedAt,
    location: {
      zip: TARGET_ZIP,
      city: points.city,
      state: points.state,
      lat: Number(TARGET_LAT),
      lon: Number(TARGET_LON),
      gridId: points.gridId,
      timeZone: points.timeZone,
    },
    alerts: normalizeAlerts(alertsGeo),
    current: normalizeCurrent(obsEntry),
    forecast: normalizeForecastPeriods(forecastGeo),
    hourly: normalizeHourlyPeriods(hourlyGeo),
  };
}

export async function fetchWeatherData(fetchImpl = fetch) {
  const points = await resolvePointsMetadata(fetchImpl);
  const alertsUrl = `${NWS_BASE}/alerts/active?point=${TARGET_LAT},${TARGET_LON}`;

  const [forecastGeo, hourlyGeo, stationsGeo, alertsGeo] = await Promise.all([
    fetchNwsJson(points.forecastUrl, fetchImpl),
    fetchNwsJson(points.forecastHourlyUrl, fetchImpl),
    fetchNwsJson(points.observationStationsUrl, fetchImpl),
    fetchNwsJson(alertsUrl, fetchImpl),
  ]);

  const obsEntry = await fetchLatestObservation(stationsGeo, fetchImpl);
  return normalizeWeatherPayload({
    points,
    forecastGeo,
    hourlyGeo,
    obsEntry,
    alertsGeo,
  });
}

export async function writeWeatherFile(payload, outputPath = DEFAULT_OUTPUT_PATH) {
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return outputPath;
}

export async function main({ outputPath = DEFAULT_OUTPUT_PATH, fetchImpl = fetch } = {}) {
  const payload = await fetchWeatherData(fetchImpl);
  const writtenPath = await writeWeatherFile(payload, outputPath);

  const summary = {
    outputPath: writtenPath,
    updatedAt: payload.updatedAt,
    stationId: payload.current.stationId,
    tempF: payload.current.tempF,
    description: payload.current.description,
    alertsCount: payload.alerts.length,
    forecastPeriods: payload.forecast.length,
    hourlyPeriods: payload.hourly.length,
  };

  console.log(JSON.stringify(summary, null, 2));

  if (process.env.GITHUB_STEP_SUMMARY) {
    const md = [
      `### Weather Update — ${payload.location.city}, ${payload.location.state} ${payload.location.zip}`,
      "",
      `- **Updated At:** \`${payload.updatedAt}\``,
      `- **Current:** ${payload.current.tempF ?? "--"}°F — ${payload.current.description} (Station \`${payload.current.stationId}\`)`,
      `- **Active Alerts:** ${payload.alerts.length}`,
      `- **Forecast Periods:** ${payload.forecast.length} · **Hourly Periods:** ${payload.hourly.length}`,
      "",
    ].join("\n");
    await appendFile(process.env.GITHUB_STEP_SUMMARY, md, "utf8");
  }

  return summary;
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === __filename;

if (isDirectExecution) {
  const cliOutput = process.argv[2];
  main({ outputPath: cliOutput || DEFAULT_OUTPUT_PATH }).catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
