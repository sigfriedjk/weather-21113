import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  computeRadarCropSpec,
  decodePngRgba,
  degreesToCardinal,
  encodePngRgba,
  fetchWeatherData,
  normalizeWeatherPayload,
  stitchAndDownsampleRadar,
  toFahrenheit,
  windToMph,
  writeWeatherFile,
} from "../scripts/fetch-weather.mjs";

test("toFahrenheit converts Celsius and passes through Fahrenheit", () => {
  assert.equal(toFahrenheit({ value: 0, unitCode: "wmoUnit:degC" }), 32);
  assert.equal(toFahrenheit({ value: 20, unitCode: "wmoUnit:degC" }), 68);
  assert.equal(toFahrenheit({ value: 72.44, unitCode: "wmoUnit:degF" }), 72.4);
  assert.equal(toFahrenheit({ value: null, unitCode: "wmoUnit:degC" }), null);
  assert.equal(toFahrenheit(null), null);
});

test("windToMph converts km/h, m/s, knots, and mph", () => {
  assert.equal(windToMph({ value: 16.0934, unitCode: "wmoUnit:km_h-1" }), 10);
  assert.equal(windToMph({ value: 10, unitCode: "wmoUnit:m_s-1" }), 22);
  assert.equal(windToMph({ value: 10, unitCode: "wmoUnit:kt" }), 12);
  assert.equal(windToMph({ value: 15, unitCode: "wmoUnit:mi_h-1" }), 15);
  assert.equal(windToMph({ value: null }), null);
});

test("degreesToCardinal maps bearings correctly", () => {
  assert.equal(degreesToCardinal(0), "N");
  assert.equal(degreesToCardinal(90), "E");
  assert.equal(degreesToCardinal(180), "S");
  assert.equal(degreesToCardinal(270), "W");
  assert.equal(degreesToCardinal(360), "N");
  assert.equal(degreesToCardinal(-45), "NW");
  assert.equal(degreesToCardinal(null), null);
});

test("encodePngRgba and decodePngRgba round-trip RGBA pixels", () => {
  const width = 4;
  const height = 3;
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = (i * 13) & 0xff;
    rgba[i + 1] = (i * 29) & 0xff;
    rgba[i + 2] = (i * 47) & 0xff;
    rgba[i + 3] = i % 8 === 0 ? 0 : 210;
  }

  const encoded = encodePngRgba(rgba, width, height);
  const decoded = decodePngRgba(encoded);
  assert.equal(decoded.width, width);
  assert.equal(decoded.height, height);
  assert.deepEqual(decoded.data, rgba);
});

test("computeRadarCropSpec matches baked basemap bounds for Odenton (21113)", () => {
  const spec = computeRadarCropSpec(39.0545, -76.7152);
  assert.equal(spec.zoom, 7);
  assert.equal(spec.tileSize, 512);
  assert.equal(spec.radiusMiles, 20);
  assert.equal(spec.halfSpanMiles, 23);
  assert.ok(Math.abs(spec.bounds.north - 39.38950933076636) < 1e-10);
  assert.ok(Math.abs(spec.bounds.south - 38.72409045895696) < 1e-10);
  assert.ok(Math.abs(spec.bounds.west - -77.14599609375) < 1e-10);
  assert.ok(Math.abs(spec.bounds.east - -76.2890625) < 1e-10);
  assert.ok(spec.tiles.length >= 1);
});

test("stitchAndDownsampleRadar computes coverage and peak intensity", () => {
  const spec = computeRadarCropSpec(39.0545, -76.7152);
  const tileMap = new Map();
  for (const t of spec.tiles) {
    const data = new Uint8Array(spec.tileSize * spec.tileSize * 4);
    // Fill with heavy RainViewer Universal Blue red/amber pixels
    for (let i = 0; i < data.length; i += 4) {
      data[i] = 210;
      data[i + 1] = 80;
      data[i + 2] = 40;
      data[i + 3] = 200;
    }
    tileMap.set(`${t.z}/${t.x}/${t.y}`, {
      width: spec.tileSize,
      height: spec.tileSize,
      data,
    });
  }

  const wet = stitchAndDownsampleRadar(tileMap, spec, 24);
  assert.equal(wet.coveragePct, 100);
  assert.equal(wet.intensity, "heavy");

  const emptyMap = new Map();
  const dry = stitchAndDownsampleRadar(emptyMap, spec, 24);
  assert.equal(dry.coveragePct, 0);
  assert.equal(dry.intensity, "none");
});

test("normalizeWeatherPayload deduplicates alerts, sorts by severity, and caps hourly at 72", () => {
  const hourlyPeriods = Array.from({ length: 100 }, (_, i) => ({
    startTime: `2026-12-08T${String(i % 24).padStart(2, "0")}:00:00-05:00`,
    isDaytime: i % 2 === 0,
    temperature: 40 + (i % 15),
    probabilityOfPrecipitation: { value: 20 },
    relativeHumidity: { value: 65.4 },
    windSpeed: "8 mph",
    windDirection: "NW",
    shortForecast: "Partly Cloudy",
  }));

  const payload = normalizeWeatherPayload({
    updatedAt: "2026-12-08T19:00:00.000Z",
    points: {
      gridId: "LWX",
      city: "Odenton",
      state: "MD",
      timeZone: "America/New_York",
    },
    forecastGeo: {
      properties: {
        periods: [
          {
            name: "Today",
            startTime: "2026-12-08T12:00:00-05:00",
            endTime: "2026-12-08T18:00:00-05:00",
            isDaytime: true,
            temperature: 48,
            probabilityOfPrecipitation: { value: 10 },
            windSpeed: "10 mph",
            windDirection: "NW",
            shortForecast: "Sunny",
            detailedForecast: "Sunny, with a high near 48.",
          },
        ],
      },
    },
    hourlyGeo: { properties: { periods: hourlyPeriods } },
    obsEntry: {
      candidate: { stationId: "KBWI", stationName: "Baltimore-Washington Intl" },
      props: {
        timestamp: "2026-12-08T18:54:00+00:00",
        textDescription: "Clear",
        temperature: { value: 10, unitCode: "wmoUnit:degC" },
        heatIndex: { value: null, unitCode: "wmoUnit:degC" },
        windChill: { value: 7.5, unitCode: "wmoUnit:degC" },
        dewpoint: { value: 2, unitCode: "wmoUnit:degC" },
        relativeHumidity: { value: 58.2 },
        windSpeed: { value: 16.1, unitCode: "wmoUnit:km_h-1" },
        windGust: { value: null, unitCode: "wmoUnit:km_h-1" },
        windDirection: { value: 315 },
        barometricPressure: { value: 101800 },
        visibility: { value: 16093.44 },
      },
    },
    alertsGeo: {
      features: [
        {
          properties: {
            id: "alert-minor",
            event: "Frost Advisory",
            severity: "Minor",
            headline: "Frost Advisory in effect",
          },
        },
        {
          properties: {
            id: "alert-severe",
            event: "Severe Thunderstorm Warning",
            severity: "Severe",
            headline: "Severe Thunderstorm Warning",
          },
        },
        {
          properties: {
            id: "alert-severe",
            event: "Severe Thunderstorm Warning",
            severity: "Severe",
            headline: "Duplicate should be removed",
          },
        },
      ],
    },
  });

  assert.equal(payload.location.zip, "21113");
  assert.equal(payload.location.city, "Odenton");
  assert.equal(payload.nwsUpdatedAt, "2026-12-08T19:00:00.000Z");
  assert.equal(payload.radar, null);
  assert.equal(payload.current.stationId, "KBWI");
  assert.equal(payload.current.tempF, 50);
  assert.equal(payload.current.feelsLikeF, 45.5);
  assert.equal(payload.current.windMph, 10);
  assert.equal(payload.current.windDir, "NW");
  assert.equal(payload.current.pressureInHg, 30.06);
  assert.equal(payload.current.visibilityMi, 10);
  assert.equal(payload.alerts.length, 2);
  assert.equal(payload.alerts[0].id, "alert-severe");
  assert.equal(payload.alerts[1].id, "alert-minor");
  assert.equal(payload.forecast.length, 1);
  assert.equal(payload.hourly.length, 72);
});

function buildMockNwsResponses() {
  return {
    "https://api.weather.gov/points/39.0545,-76.7152": {
      properties: {
        gridId: "LWX",
        gridX: 105,
        gridY: 79,
        forecast: "https://api.weather.gov/gridpoints/LWX/105,79/forecast",
        forecastHourly: "https://api.weather.gov/gridpoints/LWX/105,79/forecast/hourly",
        observationStations: "https://api.weather.gov/gridpoints/LWX/105,79/stations",
        timeZone: "America/New_York",
        relativeLocation: { properties: { city: "Odenton", state: "MD" } },
      },
    },
    "https://api.weather.gov/gridpoints/LWX/105,79/forecast": {
      properties: { periods: [] },
    },
    "https://api.weather.gov/gridpoints/LWX/105,79/forecast/hourly": {
      properties: { periods: [] },
    },
    "https://api.weather.gov/gridpoints/LWX/105,79/stations": {
      features: [
        { properties: { stationIdentifier: "KFME", name: "Tipton Airport" } },
        { properties: { stationIdentifier: "KBWI", name: "BWI Airport" } },
      ],
    },
    "https://api.weather.gov/alerts/active?point=39.0545,-76.7152": {
      features: [],
    },
    "https://api.weather.gov/stations/KFME/observations/latest": {
      properties: { temperature: { value: null } },
    },
    "https://api.weather.gov/stations/KBWI/observations/latest": {
      properties: {
        timestamp: "2026-12-08T18:54:00+00:00",
        textDescription: "Mostly Cloudy",
        temperature: { value: 5, unitCode: "wmoUnit:degC" },
      },
    },
  };
}

test("fetchWeatherData falls back to next station and degrades gracefully when radar fails", async () => {
  const responses = buildMockNwsResponses();

  const mockFetch = async (url) => {
    const body = responses[url];
    if (!body) {
      return {
        ok: false,
        status: 404,
        statusText: "Not Found",
        text: async () => "Not Found",
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => body,
    };
  };

  const payload = await fetchWeatherData(mockFetch);
  assert.equal(payload.current.stationId, "KBWI");
  assert.equal(payload.current.tempF, 41);
  assert.equal(payload.current.description, "Mostly Cloudy");
  assert.equal(payload.radar.provider, "RainViewer");
  assert.equal(payload.radar.available, false);
  assert.deepEqual(payload.radar.frames, []);
});

test("fetchWeatherData populates RainViewer radar frames alongside NWS data", async () => {
  const responses = buildMockNwsResponses();
  const tileRgba = new Uint8Array(512 * 512 * 4);
  for (let i = 0; i < tileRgba.length; i += 4) {
    tileRgba[i] = 30;
    tileRgba[i + 1] = 150;
    tileRgba[i + 2] = 240;
    tileRgba[i + 3] = 180;
  }
  const tilePng = encodePngRgba(tileRgba, 512, 512);

  const mockFetch = async (url) => {
    if (url === "https://api.rainviewer.com/public/weather-maps.json") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          generated: 1765220000,
          host: "https://tilecache.rainviewer.com",
          radar: {
            past: [
              { time: 1765219200, path: "/v2/radar/1765219200" },
              { time: 1765219800, path: "/v2/radar/1765219800" },
            ],
          },
        }),
      };
    }
    if (url.startsWith("https://tilecache.rainviewer.com/v2/radar/")) {
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () =>
          tilePng.buffer.slice(tilePng.byteOffset, tilePng.byteOffset + tilePng.byteLength),
      };
    }
    const body = responses[url];
    if (!body) {
      return {
        ok: false,
        status: 404,
        statusText: "Not Found",
        text: async () => "Not Found",
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => body,
    };
  };

  const payload = await fetchWeatherData(mockFetch);
  assert.equal(payload.radar.available, true);
  assert.equal(payload.radar.frames.length, 2);
  assert.equal(payload.radar.sizePx, 96);
  assert.equal(payload.radar.frames[0].coveragePct, 100);
  assert.equal(payload.radar.frames[0].intensity, "light");
  assert.ok(payload.radar.frames[0].imageDataUrl.startsWith("data:image/png;base64,"));
  const decoded = decodePngRgba(
    Buffer.from(payload.radar.frames[0].imageDataUrl.split(",")[1], "base64")
  );
  assert.equal(decoded.width, 96);
  assert.equal(decoded.height, 96);
});

test("writeWeatherFile writes formatted JSON to disk", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "weather-21113-"));
  try {
    const target = path.join(dir, "nested", "weather.json");
    const sample = { updatedAt: "2026-12-08T19:00:00.000Z", location: { zip: "21113" } };
    await writeWeatherFile(sample, target);
    const raw = await readFile(target, "utf8");
    assert.deepEqual(JSON.parse(raw), sample);
    assert.ok(raw.endsWith("\n"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
