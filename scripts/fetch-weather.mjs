import { appendFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync, inflateSync } from "node:zlib";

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
const RAINVIEWER_MAPS_URL = "https://api.rainviewer.com/public/weather-maps.json";
const RADAR_RADIUS_MI = Number(process.env.RADAR_RADIUS_MI || "20");
const RADAR_HALF_SPAN_MI = Math.round(RADAR_RADIUS_MI * 1.15);
const RADAR_ZOOM = 7;
const RADAR_TILE_SIZE = 512;
const RADAR_COLOR_SCHEME = 2;
const RADAR_OPTIONS = "1_1";
const RADAR_FRAME_COUNT = 6;
const RADAR_OUTPUT_SIZE = 96;

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_RETRIES = 2;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithRetry(
  url,
  { headers = {}, responseType = "json", label = "HTTP" } = {},
  fetchImpl = fetch
) {
  let lastError;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (!response.ok) {
        const retryable = response.status === 429 || response.status >= 500;
        const bodySnippet = await response.text().catch(() => "");
        const err = new Error(
          `${label} request failed (${response.status} ${response.statusText}) for ${url}: ${bodySnippet.slice(0, 200)}`
        );
        if (retryable && attempt < MAX_RETRIES) {
          lastError = err;
          await sleep(300 * 2 ** attempt + Math.floor(Math.random() * 150));
          continue;
        }
        throw err;
      }

      if (responseType === "buffer") {
        return Buffer.from(await response.arrayBuffer());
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

export async function fetchNwsJson(url, fetchImpl = fetch) {
  return fetchWithRetry(
    url,
    {
      label: "NWS",
      responseType: "json",
      headers: {
        "User-Agent": NWS_USER_AGENT,
        Accept: "application/geo+json, application/json",
      },
    },
    fetchImpl
  );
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

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data = Buffer.alloc(0)) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcPayload = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcPayload), 0);
  return Buffer.concat([lenBuf, crcPayload, crcBuf]);
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function decodePngRgba(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error("Invalid PNG signature");
  }

  let ihdr = null;
  let plte = null;
  let trns = null;
  const idatChunks = [];
  let offset = 8;

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) {
      throw new Error(`Truncated PNG chunk: ${type}`);
    }
    const chunkData = buf.subarray(dataStart, dataEnd);

    if (type === "IHDR") {
      ihdr = {
        width: chunkData.readUInt32BE(0),
        height: chunkData.readUInt32BE(4),
        bitDepth: chunkData[8],
        colorType: chunkData[9],
        compression: chunkData[10],
        filter: chunkData[11],
        interlace: chunkData[12],
      };
    } else if (type === "PLTE") {
      plte = chunkData;
    } else if (type === "tRNS") {
      trns = chunkData;
    } else if (type === "IDAT") {
      idatChunks.push(chunkData);
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (!ihdr) throw new Error("Missing PNG IHDR chunk");
  if (ihdr.bitDepth !== 8 || ihdr.interlace !== 0) {
    throw new Error(
      `Unsupported PNG format (bitDepth=${ihdr.bitDepth}, interlace=${ihdr.interlace})`
    );
  }

  const bppByColorType = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const bpp = bppByColorType[ihdr.colorType];
  if (!bpp) {
    throw new Error(`Unsupported PNG colorType=${ihdr.colorType}`);
  }

  const inflated = inflateSync(Buffer.concat(idatChunks));
  const stride = ihdr.width * bpp;
  const expectedLen = ihdr.height * (stride + 1);
  if (inflated.length < expectedLen) {
    throw new Error(`Unexpected PNG inflated length ${inflated.length} < ${expectedLen}`);
  }

  const raw = new Uint8Array(ihdr.height * stride);
  for (let y = 0; y < ihdr.height; y += 1) {
    const rowIn = y * (stride + 1);
    const filterType = inflated[rowIn];
    const rowOut = y * stride;
    const prevOut = (y - 1) * stride;

    for (let x = 0; x < stride; x += 1) {
      const val = inflated[rowIn + 1 + x];
      const left = x >= bpp ? raw[rowOut + x - bpp] : 0;
      const up = y > 0 ? raw[prevOut + x] : 0;
      const upLeft = y > 0 && x >= bpp ? raw[prevOut + x - bpp] : 0;

      if (filterType === 0) raw[rowOut + x] = val;
      else if (filterType === 1) raw[rowOut + x] = (val + left) & 0xff;
      else if (filterType === 2) raw[rowOut + x] = (val + up) & 0xff;
      else if (filterType === 3) raw[rowOut + x] = (val + ((left + up) >> 1)) & 0xff;
      else if (filterType === 4) raw[rowOut + x] = (val + paethPredictor(left, up, upLeft)) & 0xff;
      else throw new Error(`Unsupported PNG scanline filter=${filterType}`);
    }
  }

  const rgba = new Uint8Array(ihdr.width * ihdr.height * 4);
  if (ihdr.colorType === 6) {
    rgba.set(raw);
  } else if (ihdr.colorType === 2) {
    for (let i = 0, p = 0; i < raw.length; i += 3, p += 4) {
      rgba[p] = raw[i];
      rgba[p + 1] = raw[i + 1];
      rgba[p + 2] = raw[i + 2];
      rgba[p + 3] = 255;
    }
  } else if (ihdr.colorType === 4) {
    for (let i = 0, p = 0; i < raw.length; i += 2, p += 4) {
      rgba[p] = raw[i];
      rgba[p + 1] = raw[i];
      rgba[p + 2] = raw[i];
      rgba[p + 3] = raw[i + 1];
    }
  } else if (ihdr.colorType === 0) {
    for (let i = 0, p = 0; i < raw.length; i += 1, p += 4) {
      rgba[p] = raw[i];
      rgba[p + 1] = raw[i];
      rgba[p + 2] = raw[i];
      rgba[p + 3] = 255;
    }
  } else if (ihdr.colorType === 3) {
    if (!plte) throw new Error("Indexed PNG missing PLTE chunk");
    for (let i = 0, p = 0; i < raw.length; i += 1, p += 4) {
      const idx = raw[i];
      const palOff = idx * 3;
      rgba[p] = plte[palOff] ?? 0;
      rgba[p + 1] = plte[palOff + 1] ?? 0;
      rgba[p + 2] = plte[palOff + 2] ?? 0;
      rgba[p + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }

  return { width: ihdr.width, height: ihdr.height, data: rgba };
}

export function encodePngRgba(rgba, width, height) {
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 6; // RGBA
  ihdrData[10] = 0;
  ihdrData[11] = 0;
  ihdrData[12] = 0;

  const stride = width * 4;
  const rawScanlines = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y += 1) {
    const outRow = y * (stride + 1);
    rawScanlines[outRow] = 0; // filter None
    const inStart = y * stride;
    rawScanlines.set(rgba.subarray(inStart, inStart + stride), outRow + 1);
  }

  const compressed = deflateSync(rawScanlines, { level: 9 });
  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk("IHDR", ihdrData),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND"),
  ]);
}

export function latLonToGlobalPx(lat, lon, zoom = RADAR_ZOOM, tileSize = RADAR_TILE_SIZE) {
  const totalPx = 2 ** zoom * tileSize;
  const latRad = (lat * Math.PI) / 180;
  const x = ((lon + 180) / 360) * totalPx;
  const y = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * totalPx;
  return { x, y };
}

export function globalPxToLatLon(px, py, zoom = RADAR_ZOOM, tileSize = RADAR_TILE_SIZE) {
  const totalPx = 2 ** zoom * tileSize;
  const lon = (px / totalPx) * 360 - 180;
  const n = Math.PI - (2 * Math.PI * py) / totalPx;
  const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return { lat, lon };
}

export function computeRadarCropSpec(
  lat,
  lon,
  radiusMiles = RADAR_RADIUS_MI,
  halfSpanMiles = RADAR_HALF_SPAN_MI,
  zoom = RADAR_ZOOM,
  tileSize = RADAR_TILE_SIZE
) {
  const centerPx = latLonToGlobalPx(lat, lon, zoom, tileSize);
  const milesPerPx = (24901.461 * Math.cos((lat * Math.PI) / 180)) / (2 ** zoom * tileSize);
  const halfPx = Math.max(8, Math.round(halfSpanMiles / milesPerPx));
  const minX = Math.floor(centerPx.x - halfPx);
  const minY = Math.floor(centerPx.y - halfPx);
  const cropSize = halfPx * 2;

  const nw = globalPxToLatLon(minX, minY, zoom, tileSize);
  const se = globalPxToLatLon(minX + cropSize, minY + cropSize, zoom, tileSize);

  const maxTile = 2 ** zoom - 1;
  const minTx = Math.floor(minX / tileSize);
  const maxTx = Math.floor((minX + cropSize - 1) / tileSize);
  const minTy = Math.max(0, Math.floor(minY / tileSize));
  const maxTy = Math.min(maxTile, Math.floor((minY + cropSize - 1) / tileSize));

  const tiles = [];
  const modN = 2 ** zoom;
  for (let ty = minTy; ty <= maxTy; ty += 1) {
    for (let tx = minTx; tx <= maxTx; tx += 1) {
      tiles.push({ z: zoom, x: ((tx % modN) + modN) % modN, y: ty });
    }
  }

  return {
    zoom,
    tileSize,
    radiusMiles,
    halfSpanMiles,
    minX,
    minY,
    cropSize,
    bounds: {
      north: nw.lat,
      south: se.lat,
      west: nw.lon,
      east: se.lon,
    },
    tiles,
  };
}

function classifyRainViewerPixel(r, g, b, a) {
  if (a < 20) return 0;
  // RainViewer Universal Blue (scheme 2): light sky blue -> rich blue -> amber/yellow -> red/magenta
  if (r >= 170 || (r >= 140 && b <= 140) || (r >= 145 && b >= 145 && g < 120)) return 3; // heavy
  if (r >= 70 || (g >= 140 && b >= 150 && r >= 40) || (b >= 180 && g < 110)) return 2; // moderate
  return 1; // light
}

export function stitchAndDownsampleRadar(tileImagesMap, spec, outSize = RADAR_OUTPUT_SIZE) {
  const rgba = new Uint8Array(outSize * outSize * 4);
  const modN = 2 ** spec.zoom;
  const { minX, minY, cropSize, tileSize, zoom, radiusMiles, halfSpanMiles } = spec;

  const centerOut = (outSize - 1) / 2;
  const radiusOutPx = (radiusMiles / halfSpanMiles) * (outSize / 2);
  let totalInCircle = 0;
  let wetInCircle = 0;
  let peakRank = 0;

  for (let oy = 0; oy < outSize; oy += 1) {
    const sy0 = Math.floor(minY + (oy / outSize) * cropSize);
    const sy1 = Math.max(sy0 + 1, Math.floor(minY + ((oy + 1) / outSize) * cropSize));

    for (let ox = 0; ox < outSize; ox += 1) {
      const sx0 = Math.floor(minX + (ox / outSize) * cropSize);
      const sx1 = Math.max(sx0 + 1, Math.floor(minX + ((ox + 1) / outSize) * cropSize));

      let sumA = 0;
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sampleCount = 0;

      for (let gy = sy0; gy < sy1; gy += 1) {
        const ty = Math.floor(gy / tileSize);
        const py = gy - ty * tileSize;
        for (let gx = sx0; gx < sx1; gx += 1) {
          const tx = ((Math.floor(gx / tileSize) % modN) + modN) % modN;
          const px = gx - Math.floor(gx / tileSize) * tileSize;
          const tile = tileImagesMap.get(`${zoom}/${tx}/${ty}`);
          sampleCount += 1;
          if (!tile || px < 0 || py < 0 || px >= tile.width || py >= tile.height) continue;
          const idx = (py * tile.width + px) * 4;
          const a = tile.data[idx + 3];
          if (a > 0) {
            sumA += a;
            sumR += tile.data[idx] * a;
            sumG += tile.data[idx + 1] * a;
            sumB += tile.data[idx + 2] * a;
          }
        }
      }

      const outIdx = (oy * outSize + ox) * 4;
      const avgA = sampleCount > 0 ? Math.round(sumA / sampleCount) : 0;
      const outR = sumA > 0 ? Math.round(sumR / sumA) : 0;
      const outG = sumA > 0 ? Math.round(sumG / sumA) : 0;
      const outB = sumA > 0 ? Math.round(sumB / sumA) : 0;

      rgba[outIdx] = outR;
      rgba[outIdx + 1] = outG;
      rgba[outIdx + 2] = outB;
      rgba[outIdx + 3] = avgA;

      const dist = Math.hypot(ox - centerOut, oy - centerOut);
      if (dist <= radiusOutPx) {
        totalInCircle += 1;
        const rank = classifyRainViewerPixel(outR, outG, outB, avgA);
        if (rank > 0) {
          wetInCircle += 1;
          if (rank > peakRank) peakRank = rank;
        }
      }
    }
  }

  const coveragePct = totalInCircle > 0 ? Math.round((wetInCircle / totalInCircle) * 100) : 0;
  const intensity =
    wetInCircle === 0 ? "none" : peakRank === 3 ? "heavy" : peakRank === 2 ? "moderate" : "light";

  return { rgba, coveragePct, intensity };
}

export async function fetchRainViewerRadar(fetchImpl = fetch) {
  const maps = await fetchWithRetry(
    RAINVIEWER_MAPS_URL,
    {
      label: "RainViewer maps",
      responseType: "json",
      headers: {
        "User-Agent": NWS_USER_AGENT,
        Accept: "application/json",
      },
    },
    fetchImpl
  );

  const host = String(maps?.host || "https://tilecache.rainviewer.com").replace(/\/+$/, "");
  const pastFrames = Array.isArray(maps?.radar?.past) ? maps.radar.past : [];
  const selectedFrames = pastFrames.slice(-RADAR_FRAME_COUNT);
  const centerLat = Number(TARGET_LAT);
  const centerLon = Number(TARGET_LON);
  const spec = computeRadarCropSpec(
    centerLat,
    centerLon,
    RADAR_RADIUS_MI,
    RADAR_HALF_SPAN_MI,
    RADAR_ZOOM,
    RADAR_TILE_SIZE
  );

  const frames = [];
  for (const frame of selectedFrames) {
    if (!frame?.path || !frame?.time) continue;
    const tileImages = new Map();
    await Promise.all(
      spec.tiles.map(async (t) => {
        const url = `${host}${frame.path}/${RADAR_TILE_SIZE}/${t.z}/${t.x}/${t.y}/${RADAR_COLOR_SCHEME}/${RADAR_OPTIONS}.png`;
        const buf = await fetchWithRetry(
          url,
          {
            label: "RainViewer tile",
            responseType: "buffer",
            headers: { "User-Agent": NWS_USER_AGENT },
          },
          fetchImpl
        );
        tileImages.set(`${t.z}/${t.x}/${t.y}`, decodePngRgba(buf));
      })
    );

    const { rgba, coveragePct, intensity } = stitchAndDownsampleRadar(
      tileImages,
      spec,
      RADAR_OUTPUT_SIZE
    );
    const pngBuf = encodePngRgba(rgba, RADAR_OUTPUT_SIZE, RADAR_OUTPUT_SIZE);
    frames.push({
      time: new Date(frame.time * 1000).toISOString(),
      coveragePct,
      intensity,
      imageDataUrl: `data:image/png;base64,${pngBuf.toString("base64")}`,
    });
  }

  return {
    provider: "RainViewer",
    attributionText: "Weather data by RainViewer",
    attributionUrl: "https://www.rainviewer.com",
    available: frames.length > 0,
    generatedAt: maps?.generated
      ? new Date(maps.generated * 1000).toISOString()
      : new Date().toISOString(),
    center: { lat: centerLat, lon: centerLon },
    radiusMiles: RADAR_RADIUS_MI,
    halfSpanMiles: RADAR_HALF_SPAN_MI,
    zoom: RADAR_ZOOM,
    colorScheme: RADAR_COLOR_SCHEME,
    sizePx: RADAR_OUTPUT_SIZE,
    bounds: spec.bounds,
    frames,
  };
}

export function normalizeWeatherPayload({
  points,
  forecastGeo,
  hourlyGeo,
  obsEntry,
  alertsGeo,
  radar = null,
  updatedAt = new Date().toISOString(),
  nwsUpdatedAt = updatedAt,
}) {
  return {
    updatedAt,
    nwsUpdatedAt,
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
    radar,
  };
}

export async function fetchWeatherData(fetchImpl = fetch) {
  const radarPromise = fetchRainViewerRadar(fetchImpl).catch((err) => {
    console.warn(`RainViewer radar fetch failed: ${err?.message || String(err)}`);
    return {
      provider: "RainViewer",
      attributionText: "Weather data by RainViewer",
      attributionUrl: "https://www.rainviewer.com",
      available: false,
      error: err?.message || String(err),
      center: { lat: Number(TARGET_LAT), lon: Number(TARGET_LON) },
      radiusMiles: RADAR_RADIUS_MI,
      halfSpanMiles: RADAR_HALF_SPAN_MI,
      frames: [],
    };
  });

  const nwsPromise = (async () => {
    const points = await resolvePointsMetadata(fetchImpl);
    const alertsUrl = `${NWS_BASE}/alerts/active?point=${TARGET_LAT},${TARGET_LON}`;

    const [forecastGeo, hourlyGeo, stationsGeo, alertsGeo] = await Promise.all([
      fetchNwsJson(points.forecastUrl, fetchImpl),
      fetchNwsJson(points.forecastHourlyUrl, fetchImpl),
      fetchNwsJson(points.observationStationsUrl, fetchImpl),
      fetchNwsJson(alertsUrl, fetchImpl),
    ]);

    const obsEntry = await fetchLatestObservation(stationsGeo, fetchImpl);
    return { points, forecastGeo, hourlyGeo, obsEntry, alertsGeo };
  })();

  const [nwsData, radar] = await Promise.all([nwsPromise, radarPromise]);
  const nowIso = new Date().toISOString();
  return normalizeWeatherPayload({
    ...nwsData,
    radar,
    updatedAt: nowIso,
    nwsUpdatedAt: nowIso,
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

  const latestFrame = payload.radar?.frames?.at(-1);
  const summary = {
    outputPath: writtenPath,
    updatedAt: payload.updatedAt,
    nwsUpdatedAt: payload.nwsUpdatedAt,
    stationId: payload.current.stationId,
    tempF: payload.current.tempF,
    description: payload.current.description,
    alertsCount: payload.alerts.length,
    forecastPeriods: payload.forecast.length,
    hourlyPeriods: payload.hourly.length,
    radarAvailable: Boolean(payload.radar?.available),
    radarFrames: payload.radar?.frames?.length ?? 0,
    radarLatestCoveragePct: latestFrame?.coveragePct ?? null,
  };

  console.log(JSON.stringify(summary, null, 2));

  if (process.env.GITHUB_STEP_SUMMARY) {
    const radarNote = summary.radarAvailable
      ? `${summary.radarFrames} frames (latest coverage: ${summary.radarLatestCoveragePct ?? 0}%)`
      : `Unavailable${payload.radar?.error ? ` (${payload.radar.error})` : ""}`;
    const md = [
      `### Weather Update — ${payload.location.city}, ${payload.location.state} ${payload.location.zip}`,
      "",
      `- **Updated At:** \`${payload.updatedAt}\``,
      `- **Current:** ${payload.current.tempF ?? "--"}°F — ${payload.current.description} (Station \`${payload.current.stationId}\`)`,
      `- **Active Alerts:** ${payload.alerts.length}`,
      `- **Forecast Periods:** ${payload.forecast.length} · **Hourly Periods:** ${payload.hourly.length}`,
      `- **20-Mile Radar:** ${radarNote}`,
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
