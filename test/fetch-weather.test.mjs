import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  degreesToCardinal,
  fetchWeatherData,
  normalizeWeatherPayload,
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

test("fetchWeatherData falls back to next station when nearest lacks temperature", async () => {
  const responses = {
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
