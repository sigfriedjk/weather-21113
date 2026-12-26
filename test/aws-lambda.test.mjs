import assert from "node:assert/strict";
import test from "node:test";

import { pushWeatherJsonToGitHub } from "../aws/lambda.mjs";

const sampleJson = JSON.stringify({ updatedAt: "2026-12-26T00:00:00.000Z", tempF: 34 });

test("skips when token or repo is blank", async () => {
  const res = await pushWeatherJsonToGitHub(sampleJson, "2026-12-26T00:00:00.000Z", {
    repo: "sigfriedjk/weather-21113",
    token: "",
    fetchImpl: () => {
      throw new Error("should not call fetch");
    },
  });
  assert.deepEqual(res, { skipped: true, reason: "not_configured" });
});

test("updates existing file via GET sha then PUT", async () => {
  const calls = [];
  const res = await pushWeatherJsonToGitHub(sampleJson, "2026-12-26T00:00:00.000Z", {
    repo: "sigfriedjk/weather-21113",
    branch: "main",
    filePath: "web/weather.json",
    token: "ghp_test",
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (init.method === "GET") {
        return new Response(JSON.stringify({ sha: "oldsha" }), { status: 200 });
      }
      return new Response(JSON.stringify({ commit: { sha: "newsha" } }), { status: 200 });
    },
  });

  assert.equal(calls.length, 2);
  assert.equal(
    calls[0].url,
    "https://api.github.com/repos/sigfriedjk/weather-21113/contents/web/weather.json?ref=main"
  );
  const putBody = JSON.parse(calls[1].init.body);
  assert.equal(putBody.sha, "oldsha");
  assert.equal(Buffer.from(putBody.content, "base64").toString("utf8"), sampleJson);
  assert.equal(res.commitSha, "newsha");
});

test("creates file when GET returns 404", async () => {
  const calls = [];
  const res = await pushWeatherJsonToGitHub(sampleJson, "2026-12-26T00:00:00.000Z", {
    repo: "sigfriedjk/weather-21113",
    branch: "main",
    filePath: "web/weather.json",
    token: "ghp_test",
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (init.method === "GET") {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(JSON.stringify({ commit: { sha: "createdsha" } }), { status: 201 });
    },
  });

  const putBody = JSON.parse(calls[1].init.body);
  assert.equal("sha" in putBody, false);
  assert.equal(res.status, 201);
});

test("retries once on HTTP 409 conflict", async () => {
  let getCount = 0;
  let putCount = 0;
  const res = await pushWeatherJsonToGitHub(sampleJson, "2026-12-26T00:00:00.000Z", {
    repo: "sigfriedjk/weather-21113",
    branch: "main",
    filePath: "web/weather.json",
    token: "ghp_test",
    fetchImpl: async (_url, init) => {
      if (init.method === "GET") {
        getCount += 1;
        return new Response(JSON.stringify({ sha: getCount === 1 ? "stale" : "fresh" }), {
          status: 200,
        });
      }
      putCount += 1;
      if (putCount === 1) {
        return new Response("Conflict", { status: 409 });
      }
      assert.equal(JSON.parse(init.body).sha, "fresh");
      return new Response(JSON.stringify({ commit: { sha: "retriedsha" } }), { status: 200 });
    },
  });

  assert.equal(getCount, 2);
  assert.equal(putCount, 2);
  assert.equal(res.commitSha, "retriedsha");
});

test("does not leak token on HTTP error", async () => {
  await assert.rejects(
    () =>
      pushWeatherJsonToGitHub(sampleJson, "2026-12-26T00:00:00.000Z", {
        repo: "sigfriedjk/weather-21113",
        token: "ghp_supersecret",
        fetchImpl: async () => new Response('{"message":"Bad credentials"}', { status: 401 }),
      }),
    (err) => {
      assert.match(err.message, /HTTP 401/);
      assert.equal(err.message.includes("ghp_supersecret"), false);
      return true;
    }
  );
});
