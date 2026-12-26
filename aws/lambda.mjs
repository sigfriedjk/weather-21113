import { fetchWeatherData } from "../scripts/fetch-weather.mjs";

const GITHUB_API_BASE = "https://api.github.com";
const GITHUB_API_VERSION = "2022-11-28";
const GITHUB_TIMEOUT_MS = 10_000;

function encodeGitHubPath(filePath) {
  return filePath
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export async function pushWeatherJsonToGitHub(
  payloadJson,
  updatedAt,
  {
    repo = (process.env.GITHUB_REPO || "").trim(),
    branch = (process.env.GITHUB_BRANCH || "main").trim() || "main",
    filePath = (process.env.GITHUB_FILE_PATH || "web/weather.json").trim(),
    token = (process.env.GITHUB_TOKEN || "").trim(),
    userAgent = process.env.NWS_USER_AGENT ||
      "(weather-21113, https://github.com/sigfriedjk/weather-21113)",
    fetchImpl = fetch,
  } = {}
) {
  if (!token || !repo) {
    return { skipped: true, reason: "not_configured" };
  }

  const repoMatch = /^([^/\s]+)\/([^/\s]+)$/.exec(repo);
  if (!repoMatch) {
    throw new Error(`Invalid GITHUB_REPO format (expected owner/repo): ${repo}`);
  }

  const normalizedPath = filePath.replace(/^\/+/, "");
  const encodedRepo = `${encodeURIComponent(repoMatch[1])}/${encodeURIComponent(repoMatch[2])}`;
  const encodedPath = encodeGitHubPath(normalizedPath);
  const baseUrl = `${GITHUB_API_BASE}/repos/${encodedRepo}/contents/${encodedPath}`;
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "User-Agent": userAgent,
    "X-GitHub-Api-Version": GITHUB_API_VERSION,
  };
  const encodedContent = Buffer.from(payloadJson, "utf8").toString("base64");
  const fileName = normalizedPath.split("/").pop() || "weather.json";
  const commitMessage = `chore: update ${fileName} (${updatedAt})`;

  for (let attempt = 0; attempt <= 1; attempt += 1) {
    const getUrl = `${baseUrl}?ref=${encodeURIComponent(branch)}`;
    const getRes = await fetchImpl(getUrl, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });

    let existingSha;
    if (getRes.ok) {
      const existing = await getRes.json();
      existingSha = existing?.sha;
    } else if (getRes.status !== 404) {
      const snippet = (await getRes.text().catch(() => "")).slice(0, 200);
      throw new Error(`GitHub GET ${normalizedPath} failed (HTTP ${getRes.status}): ${snippet}`);
    }

    const putRes = await fetchImpl(baseUrl, {
      method: "PUT",
      headers: {
        ...headers,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        message: commitMessage,
        content: encodedContent,
        branch,
        ...(existingSha ? { sha: existingSha } : {}),
      }),
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });

    if (putRes.status === 409 && attempt === 0) {
      continue;
    }
    if (!putRes.ok) {
      const snippet = (await putRes.text().catch(() => "")).slice(0, 200);
      throw new Error(`GitHub PUT ${normalizedPath} failed (HTTP ${putRes.status}): ${snippet}`);
    }

    const result = await putRes.json();
    return {
      ok: true,
      repo,
      branch,
      filePath: normalizedPath,
      status: putRes.status,
      commitSha: result?.commit?.sha || null,
    };
  }

  throw new Error(`GitHub PUT ${normalizedPath} failed after retrying HTTP 409 conflict`);
}

export async function handler() {
  const payload = await fetchWeatherData();
  const payloadJson = JSON.stringify(payload);
  const githubSync = await pushWeatherJsonToGitHub(payloadJson, payload.updatedAt);

  const latestFrame = payload.radar?.frames?.at(-1);
  return {
    statusCode: 200,
    updatedAt: payload.updatedAt,
    stationId: payload.current.stationId,
    tempF: payload.current.tempF,
    alertsCount: payload.alerts.length,
    forecastPeriods: payload.forecast.length,
    hourlyPeriods: payload.hourly.length,
    radarAvailable: Boolean(payload.radar?.available),
    radarFrames: payload.radar?.frames?.length ?? 0,
    radarLatestCoveragePct: latestFrame?.coveragePct ?? null,
    githubSync,
  };
}
