import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import {
  DashboardClient,
  HttpError,
  httpErrorText,
  invokeTimeoutMs,
  LEGACY_MODE,
  nonJsonErrorText,
  normalizeDashboardUrl,
} from "../src/http.js";
import { MockDashboard } from "./helpers/mock-dashboard.js";

const CAPS = ["wire-v2", "content-v1"] as const;

function clientFor(
  url: string,
  extra: Partial<ConstructorParameters<typeof DashboardClient>[0]> = {},
) {
  return new DashboardClient({
    baseUrl: url,
    apiKey: "secret-key",
    caps: CAPS,
    ...extra,
  });
}

async function rejectsWith(
  p: Promise<unknown>,
  kind: HttpError["kind"],
): Promise<HttpError> {
  try {
    await p;
  } catch (err) {
    assert.ok(
      err instanceof HttpError,
      `expected HttpError, got ${String(err)}`,
    );
    assert.equal(err.kind, kind);
    return err;
  }
  assert.fail(`expected HttpError(${kind})`);
}

describe("redirect refusal", () => {
  let dash: MockDashboard;
  let elsewhere: MockDashboard;
  before(async () => {
    dash = await MockDashboard.start();
    elsewhere = await MockDashboard.start();
  });
  after(async () => {
    await dash.close();
    await elsewhere.close();
  });

  for (const status of [301, 302, 303, 307, 308]) {
    test(`${status} to another port is an error and the target never sees the key`, async () => {
      const redirect = {
        status,
        headers: { Location: `${elsewhere.url}/api/mcp/tools` },
        json: { success: false },
      };
      dash.identity = () => redirect;
      dash.catalogue = () => redirect;
      dash.invoke = () => ({
        ...redirect,
        headers: { Location: `${elsewhere.url}/api/mcp/invoke/tool_a` },
      });
      const c = clientFor(dash.url);
      for (const call of [
        () => c.getIdentity(),
        () => c.getCatalogue(),
        () => c.invoke("tool_a", { device_id: "d-1" }, LEGACY_MODE),
      ]) {
        const err = await rejectsWith(call(), "redirect");
        assert.equal(err.status, status);
        assert.equal(err.code, `http_${status}`);
        assert.equal(
          httpErrorText(err, "tool_a"),
          `[http_${status}] dashboard redirected; refusing to forward the API key`,
        );
      }
      assert.equal(elsewhere.requests.length, 0);
      assert.ok(
        elsewhere.requests.every((r) => r.headers["x-api-key"] === undefined),
      );
    });
  }
});

describe("HTTPS rule", () => {
  test("http:// to a non-loopback host is refused unless allowed", () => {
    assert.equal(
      normalizeDashboardUrl("http://dash.example.test", false).ok,
      false,
    );
    assert.throws(() => clientFor("http://dash.example.test"), /plain http/);
    assert.equal(
      clientFor("http://dash.example.test", { allowInsecureHttp: true })
        .baseUrl,
      "http://dash.example.test",
    );
    assert.equal(
      clientFor("https://dash.example.test/").baseUrl,
      "https://dash.example.test",
    );
    for (const loopback of [
      "http://localhost:1",
      "http://127.0.0.1:1",
      "http://[::1]:1",
    ]) {
      assert.equal(normalizeDashboardUrl(loopback, false).ok, true, loopback);
    }
    // Look-alikes are not loopback.
    for (const fake of [
      "http://127.0.0.1.example.test",
      "http://localhost.example.test",
      "http://127.0.0.2",
    ]) {
      assert.equal(normalizeDashboardUrl(fake, false).ok, false, fake);
    }
  });
});

describe("response bodies", () => {
  let dash: MockDashboard;
  before(async () => {
    dash = await MockDashboard.start();
  });
  after(() => dash.close());

  test("non-JSON 524 HTML → [http_524] snippet, body read once", async () => {
    const html =
      "<!DOCTYPE html><html><head><title>524: A timeout occurred</title>" +
      "<style>body{color:red}</style><script>var x = 1;</script></head>" +
      "<body><h1>A timeout occurred</h1><p>The origin web server timed out responding to this request.</p>" +
      "x".repeat(1000) +
      "</body></html>";
    dash.invoke = () => ({ status: 524, text: html });
    const res = await clientFor(dash.url).invoke("tool_a", {}, LEGACY_MODE);
    assert.equal(res.status, 524);
    assert.equal(res.isJson, false);
    assert.equal(res.text, html);
    const text = nonJsonErrorText(res.status, res.text);
    assert.ok(
      text.startsWith(
        "[http_524] 524: A timeout occurred A timeout occurred The origin web server",
      ),
      text,
    );
    assert.ok(!text.includes("<"), "tags stripped");
    assert.ok(
      !text.includes("color:red") && !text.includes("var x"),
      "style/script dropped",
    );
    assert.equal(text.length, "[http_524] ".length + 300);
  });

  test("empty non-JSON body", () => {
    assert.equal(nonJsonErrorText(502, ""), "[http_502] HTTP 502");
  });

  test("JSON body is parsed once", async () => {
    dash.invoke = () => ({
      status: 200,
      json: { success: true, data: { a: 1 } },
    });
    const res = await clientFor(dash.url).invoke("tool_a", {}, LEGACY_MODE);
    assert.equal(res.isJson, true);
    assert.deepEqual(res.json, { success: true, data: { a: 1 } });
    assert.equal(res.ok, true);
  });

  test("bodies above the cap are refused (declared and streamed)", async () => {
    dash.invoke = () => ({ status: 200, text: "y".repeat(5000) });
    const err = await rejectsWith(
      clientFor(dash.url).invoke("tool_a", {}, LEGACY_MODE, {
        maxBodyBytes: 1000,
      }),
      "oversize",
    );
    assert.equal(err.code, "bridge.result_invalid");
  });

  test("timeout → [bridge.timeout] and the server sees the socket close", async () => {
    dash.invoke = () => ({
      delayMs: 1500,
      json: { success: true, data: null },
    });
    const before = dash.requests.length;
    const err = await rejectsWith(
      clientFor(dash.url).invoke("tool_a", {}, LEGACY_MODE, { timeoutMs: 200 }),
      "timeout",
    );
    assert.equal(
      httpErrorText(err, "tool_a"),
      '[bridge.timeout] "tool_a" exceeded 1 s. The action may still have completed on the device — look at the screen before retrying.',
    );
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(dash.requests[before]?.aborted, true);
  });

  test("caller cancellation → bridge.cancelled", async () => {
    dash.invoke = () => ({
      delayMs: 1500,
      json: { success: true, data: null },
    });
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 50);
    const err = await rejectsWith(
      clientFor(dash.url).invoke("tool_a", {}, LEGACY_MODE, {
        signal: ctl.signal,
      }),
      "cancelled",
    );
    assert.equal(err.code, "bridge.cancelled");
  });

  test("shutdown signal cancels in-flight requests", async () => {
    dash.invoke = () => ({
      delayMs: 1500,
      json: { success: true, data: null },
    });
    const shutdown = new AbortController();
    const c = clientFor(dash.url, { shutdownSignal: shutdown.signal });
    setTimeout(() => shutdown.abort(), 50);
    await rejectsWith(c.invoke("tool_a", {}, LEGACY_MODE), "cancelled");
  });

  test("unreachable dashboard → dashboard.unreachable", async () => {
    const closed = await MockDashboard.start();
    const url = closed.url;
    await closed.close();
    const err = await rejectsWith(clientFor(url).getIdentity(), "unreachable");
    assert.equal(err.code, "dashboard.unreachable");
    assert.ok(!err.message.includes("secret-key"));
  });
});

test("per-call timeout: wire budget + 5 s, AGENTFY_TIMEOUT_MS floor, 5..120 s", () => {
  assert.equal(invokeTimeoutMs(undefined, undefined), 35_000);
  assert.equal(invokeTimeoutMs(35_000, undefined), 40_000);
  assert.equal(invokeTimeoutMs(35_000, 60_000), 60_000);
  assert.equal(invokeTimeoutMs(35_000, 1_000), 40_000);
  assert.equal(invokeTimeoutMs(1, undefined), 5_001);
  assert.equal(invokeTimeoutMs(90_000, undefined), 95_000);
  assert.equal(invokeTimeoutMs(500_000, undefined), 120_000);
  assert.equal(invokeTimeoutMs(Number.NaN, Number.NaN), 35_000);
  assert.equal(invokeTimeoutMs(-5, undefined), 35_000);
});
