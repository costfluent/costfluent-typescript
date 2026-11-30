import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { type RequestListener, type Server, createServer } from "node:http";
import { describe, it } from "node:test";

import { CONTRACT_SHA256, CostfluentError, DEFAULT_BASE_URL, VERSION, type components, createClient } from "../src/index.ts";
import { IDEMPOTENT_CREATES } from "../src/contract.ts";
import { FakeApi, TOKEN, json, problem } from "./fake-api.ts";

const folder = () => json(201, { id: "fld_1", title: "Finance" });
const newFolder = { workspaceId: "ws_1", title: "Finance" };

describe("requests", () => {
  it("carry the token and the package version", async () => {
    const api = new FakeApi(folder());
    await api.client().POST("/v1/folders", { body: newFolder });

    assert.equal(api.requests[0]?.headers.get("Authorization"), `Bearer ${TOKEN}`);
    assert.equal(api.requests[0]?.headers.get("User-Agent"), `costfluent-typescript/${VERSION}`);
  });

  it("give each create its own idempotency key", async () => {
    const api = new FakeApi(folder(), folder());
    const client = api.client();
    await client.POST("/v1/folders", { body: newFolder });
    await client.POST("/v1/folders", { body: newFolder });

    const keys = api.requests.map((request) => request.headers.get("Idempotency-Key"));
    assert.match(keys[0] ?? "", /^[0-9a-f-]{36}$/);
    assert.notEqual(keys[0], keys[1]);
  });

  it("send a caller's idempotency key unchanged", async () => {
    const api = new FakeApi(folder());
    await api.client().POST("/v1/folders", {
      body: newFolder,
      params: { header: { "Idempotency-Key": "nightly-run" } },
    });

    assert.equal(api.requests[0]?.headers.get("Idempotency-Key"), "nightly-run");
  });

  it("give a POST that is not a create no key", async () => {
    const api = new FakeApi(new Response(null, { status: 204 }));
    await api.client().POST("/v1/anomalies/{anomalyId}/acknowledge", { params: { path: { anomalyId: "anm_1" } } });

    assert.equal(api.requests[0]?.headers.has("Idempotency-Key"), false);
  });

  it("match a create inside another resource by its path template", async () => {
    const api = new FakeApi(json(201, { id: "wdg_1" }));
    await api.client().POST("/v1/dashboards/{dashboardId}/widgets", {
      params: { path: { dashboardId: "dsh_1" }, query: { workspaceId: "ws_1" } },
      body: { title: "Spend", position: {} },
    });

    assert.equal(new URL(api.requests[0]?.url ?? "").pathname, "/v1/dashboards/dsh_1/widgets");
    assert.match(api.requests[0]?.headers.get("Idempotency-Key") ?? "", /^[0-9a-f-]{36}$/);
  });

  it("give a POST beside or under a create no key", async () => {
    const api = new FakeApi(json(202, {}), new Response(null, { status: 204 }));
    const client = api.client();
    await client.POST("/v1/custom-providers/{providerId}/uploads", {
      params: { path: { providerId: "cpr_1" } },
      body: { file: ["costs.csv"] },
    });
    await client.POST("/v1/teams/{teamId}/members", {
      params: { path: { teamId: "team_1" } },
      body: { userId: "usr_1", role: "member" },
    });

    assert.deepEqual(
      api.requests.map((request) => request.headers.has("Idempotency-Key")),
      [false, false],
    );
  });

  it("send no field the caller left out, so the API applies its default", async () => {
    const api = new FakeApi(json(201, { id: "crp_1", title: "Everything" }));
    await api.client().POST("/v1/cost-reports", { body: { workspaceId: "ws_1", title: "Everything" } });

    assert.equal(await api.requests[0]?.text(), JSON.stringify({ workspaceId: "ws_1", title: "Everything" }));
  });

  it("reach a base URL with a path prefix", async () => {
    const api = new FakeApi(folder());
    await api.client({ baseUrl: "https://gateway.example/costfluent/" }).POST("/v1/folders", { body: newFolder });

    assert.equal(api.requests[0]?.url, "https://gateway.example/costfluent/v1/folders");
    assert.equal(api.requests[0]?.headers.has("Idempotency-Key"), true);
  });

  it("bound each attempt at 30 seconds unless timeoutMs is set", async (t) => {
    const timers: AbortController[] = [];
    const timeout = t.mock.method(AbortSignal, "timeout", () => {
      const timer = new AbortController();
      timers.push(timer);
      return timer.signal;
    });
    const signals: (AbortSignal | null | undefined)[] = [];
    const reply = async (_request: Request, init?: RequestInit) => {
      signals.push(init?.signal);
      return folder();
    };
    const getFolder = { params: { path: { folderId: "fld_1" }, query: { workspaceId: "ws_1" } } };
    const api = new FakeApi(reply, reply);
    await api.client().GET("/v1/folders/{folderId}", getFolder);
    await api.client({ timeoutMs: 120_000 }).GET("/v1/folders/{folderId}", getFolder);

    assert.deepEqual(
      timeout.mock.calls.map((call) => call.arguments),
      [[30_000], [120_000]],
    );
    // The timeout only bounds the attempt if the fetch gets a signal that aborts when it fires.
    assert.deepEqual(
      signals.map((signal) => signal?.aborted),
      [false, false],
    );
    for (const timer of timers) {
      timer.abort();
    }
    assert.deepEqual(
      signals.map((signal) => signal?.aborted),
      [true, true],
    );
  });
});

// The token travels with every request, so the base URL must use https, but to this machine.
describe("the base URL", () => {
  for (const baseUrl of [
    "http://api.costfluent.com",
    "http://10.0.0.5:8080",
    "http://[::2]:8080",
    "HTTP://api.costfluent.com",
    "http://localhost.evil.example",
    "http://127.0.0.2",
    "ftp://api.costfluent.com",
    "api.costfluent.com",
    "https://",
  ]) {
    it(`is refused before any request when it would send the token in clear: ${baseUrl}`, () => {
      const api = new FakeApi(folder());
      assert.throws(() => api.client({ baseUrl }), {
        name: "TypeError",
        message: /must use https|is not a URL/,
      });
      assert.equal(api.requests.length, 0);
    });
  }

  for (const baseUrl of [
    "https://api.costfluent.com",
    "HTTPS://api.costfluent.com",
    "https://10.0.0.5:8443/costfluent",
    "http://localhost:8080",
    "http://LOCALHOST:8080",
    "http://127.0.0.1",
    "http://[::1]:8080",
  ]) {
    it(`is accepted with https or plain http to this machine: ${baseUrl}`, async () => {
      const api = new FakeApi(folder());
      await api.client({ baseUrl }).POST("/v1/folders", { body: newFolder });

      assert.equal(api.requests[0]?.headers.get("Authorization"), `Bearer ${TOKEN}`);
    });
  }

  it("is the API's own by default", async () => {
    const api = new FakeApi(json(200, { organizationId: "org_1" }));
    await createClient({ token: TOKEN, fetch: api.fetch }).GET("/v1/me");

    assert.equal(DEFAULT_BASE_URL, "https://api.costfluent.com");
    assert.equal(api.requests[0]?.url, "https://api.costfluent.com/v1/me");
  });

  // fetch follows a redirect itself; https to http always changes the origin, as a port does here.
  it("keeps the token from a redirect's target on another origin", async () => {
    const target = await listen((request, response) => {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ authorization: request.headers.authorization ?? null }));
    });
    const origin = await listen((_request, response) => {
      response.writeHead(302, { Location: `${target.url}/v1/me` });
      response.end();
    });
    try {
      const { data, response } = await createClient({ token: TOKEN, baseUrl: origin.url, maxRetries: 0 }).GET("/v1/me");

      assert.equal(response.url, `${target.url}/v1/me`);
      assert.deepEqual(data, { authorization: null });
    } finally {
      origin.server.close();
      target.server.close();
    }
  });
});

async function listen(handler: RequestListener): Promise<{ server: Server; url: string }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return { server, url: `http://127.0.0.1:${address.port}` };
}

describe("errors", () => {
  it("throw the typed not-found error for a missing object", async () => {
    const api = new FakeApi(problem(404, "not_found", { detail: "No folder fld_9.", traceId: "00-abc-01" }));

    const error = await api
      .client()
      .GET("/v1/folders/{folderId}", { params: { path: { folderId: "fld_9" }, query: { workspaceId: "ws_1" } } })
      .catch((caught: unknown) => caught);

    assert.ok(error instanceof CostfluentError);
    assert.equal(error.status, 404);
    assert.equal(error.code, "not_found");
    assert.equal(error.isNotFound, true);
    assert.equal(error.problem?.traceId, "00-abc-01");
    assert.equal(error.requestId, "req_1");
    assert.match(error.message, /not_found: No folder fld_9\./);
  });

  it("isNotFound is true only for the not_found code", async () => {
    // Another 404 the API answers, such as one for a path it does not serve, leaves the object as
    // it was: a caller that took it as gone would forget an object that still exists.
    const problemType = { "Content-Type": "application/problem+json" };
    const cases = {
      not_found: [() => problem(404, "not_found"), true],
      "another code": [() => problem(404, "operation_not_found"), false],
      "no code": [
        () => new Response(JSON.stringify({ type: "about:blank", title: "x", status: 404 }), { status: 404, headers: problemType }),
        false,
      ],
      "a body that does not parse": [
        () => new Response('{"status": 404, "code": "not_fo', { status: 404, headers: problemType }),
        false,
      ],
      "plain text": [
        () => new Response("404 page not found", { status: 404, headers: { "Content-Type": "text/plain" } }),
        false,
      ],
    } as const;
    for (const [name, [reply, missing]] of Object.entries(cases)) {
      const api = new FakeApi(reply(), reply(), reply(), reply());

      const error = await api
        .client()
        .GET("/v1/folders/{folderId}", { params: { path: { folderId: "fld_1" }, query: { workspaceId: "ws_1" } } })
        .catch((caught: unknown) => caught);

      assert.ok(error instanceof CostfluentError, `${name}: ${String(error)}`);
      assert.equal(error.status, 404, name);
      assert.equal(error.isNotFound, missing, name);
    }
  });

  it("carry a validation error's fields", async () => {
    const api = new FakeApi(
      problem(400, "validation_failed", { errors: [{ name: "title", reason: "Title must not be empty." }] }),
    );

    const error = await api
      .client()
      .POST("/v1/folders", { body: { workspaceId: "ws_1", title: "" } })
      .catch((caught: unknown) => caught);

    assert.ok(error instanceof CostfluentError);
    assert.deepEqual(
      error.fieldErrors.map((entry) => entry.name),
      ["title"],
    );
    assert.equal(error.isNotFound, false);
  });

  // The API's problems as each source writes them: the command validator's generic detail beside
  // the fields it refused, the endpoint validator's fields with no detail, and the refusals whose
  // detail already states their one entry.
  for (const [name, response, want] of [
    [
      "command validator",
      () =>
        problem(400, "validation_failed", {
          detail: "One or more validation errors occurred",
          errors: [
            { name: "comparisonPeriod", reason: "'comparison Period' must not be empty." },
            { name: "filter", reason: "Unknown field 'cost.provider' at position 1" },
          ],
        }),
      "One or more validation errors occurred; comparisonPeriod: 'comparison Period' must not be empty.; " +
        "filter: Unknown field 'cost.provider' at position 1",
    ],
    [
      "endpoint validator",
      () =>
        problem(400, "validation_failed", {
          errors: [
            { name: "currency", reason: "'Currency' must be 3 characters in length." },
            { name: "generalErrors", reason: "Exactly one of amount and amountByMonth is required." },
          ],
        }),
      "currency: 'Currency' must be 3 characters in length.; Exactly one of amount and amountByMonth is required.",
    ],
    [
      "one handler failure",
      () =>
        problem(400, "validation_failed", {
          detail: "Unknown app",
          errors: [{ name: "appIds", reason: "Unknown app" }],
        }),
      "Unknown app",
    ],
    [
      "missing capability",
      () =>
        problem(403, "forbidden", {
          detail: "API token lacks capability: ManageTeam",
          errors: [{ name: "capability", reason: "manageTeam", code: "missing_capability" }],
        }),
      "API token lacks capability: ManageTeam",
    ],
    ["no detail or errors", () => problem(400, "validation_failed"), "Problem"],
  ] as const) {
    it(`name the field errors the detail leaves out: ${name}`, async () => {
      const sent = response();
      const error = await new FakeApi(sent)
        .client()
        .POST("/v1/folders", { body: newFolder })
        .catch((caught: unknown) => caught);

      assert.ok(error instanceof CostfluentError);
      assert.equal(error.message, `Costfluent API answered ${sent.status} ${error.code}: ${want}`);
    });
  }

  it("recognise a reused idempotency key", async () => {
    const api = new FakeApi(problem(422, "idempotency_key_reused"));

    const error = await api.client().POST("/v1/folders", { body: newFolder }).catch((caught: unknown) => caught);

    assert.ok(error instanceof CostfluentError && error.isIdempotencyKeyReused);
  });

  it("still throw for an error without problem details", async () => {
    const api = new FakeApi(json(401, { message: "no" }));

    const error = await api.client().GET("/v1/workspaces").catch((caught: unknown) => caught);

    assert.ok(error instanceof CostfluentError);
    assert.equal(error.code, "");
    assert.equal(error.problem, undefined);
  });

  // A proxy's page or a truncated answer under the problem media type.
  for (const [name, body] of [
    ["empty", ""],
    ["html", "<html>"],
    ["null", "null"],
    ["no code", JSON.stringify({ type: "about:blank", title: "x", status: 403, retryable: false })],
  ] as const) {
    it(`report an unreadable problem body as none: ${name}`, async () => {
      const api = new FakeApi(
        new Response(body, {
          status: 403,
          headers: { "Content-Type": "application/problem+json", "X-Request-Id": "req_1" },
        }),
      );

      const error = await api.client().GET("/v1/workspaces").catch((caught: unknown) => caught);

      assert.ok(error instanceof CostfluentError);
      assert.equal(error.status, 403);
      assert.equal(error.code, "");
      assert.equal(error.problem, undefined);
      assert.equal(error.requestId, "req_1");
    });
  }
});

describe("money", () => {
  it("stays the exact decimal string the API sent", async () => {
    const point: components["schemas"]["CostDataPoint"] = {
      date: "2026-10-01",
      cost: "123456789012.12345678",
      listCost: "0.10000001",
      amortizedCost: "-0.5",
      currency: "EUR",
      dimensions: { service: "Compute" },
    };
    const meta: components["schemas"]["CostDataMeta"] = {
      startDate: "2026-10-01",
      endDate: "2026-10-01",
      granularity: "day",
      measure: "cost",
      totalRecords: 1,
      presentation: { conversions: [], unconverted: [], totalsByCurrency: [] },
      commitmentDiscounts: "asApplied",
      totalCost: "123456789012.12345678",
      dataVersion: "3f2a9c0d1e4b5a68",
      timeZone: "UTC",
      idleCapacitySpread: "off",
      connectionsWithoutHours: [],
      includesSampleData: false,
    };
    const api = new FakeApi(json(200, { links: { self: "/v1/costs" }, data: [point], meta }));

    const { data } = await api
      .client()
      .GET("/v1/costs", { params: { query: { startDate: "2026-10-01", endDate: "2026-10-01" } } });

    const row = data?.data[0];
    assert.deepEqual([row?.cost, row?.listCost, row?.amortizedCost], ["123456789012.12345678", "0.10000001", "-0.5"]);
    assert.equal(data?.meta.totalCost, "123456789012.12345678");
  });
});

describe("report data", () => {
  it("names the resources, accounts and clusters its groups key", async () => {
    const report: components["schemas"]["CostReportDataResponse"] = {
      summary: {
        presentation: { conversions: [], unconverted: [], totalsByCurrency: [] },
        measure: "cost",
        totalsByUnit: [],
      },
      series: [],
      breakdown: [{ keys: ["i-0abc", "222222222222", "c-prod-eu"], isOther: false, cost: "12.5", percent: 100 }],
      startDate: "2026-10-01",
      endDate: "2026-10-31",
      resourceNames: { "i-0abc": "checkout-api" },
      accountNames: { "222222222222": "prod-payments" },
      clusterNames: { "c-prod-eu": "Production EU" },
      connectionsWithoutHours: [],
      includesSampleData: false,
    };
    const api = new FakeApi(json(200, report));

    const { data } = await api.client().GET("/v1/cost-reports/{costReportId}/data", {
      params: { path: { costReportId: "rpt_1" }, query: { workspaceId: "ws_1" } },
    });

    assert.deepEqual(
      [data?.resourceNames, data?.accountNames, data?.clusterNames],
      [{ "i-0abc": "checkout-api" }, { "222222222222": "prod-payments" }, { "c-prod-eu": "Production EU" }],
    );
  });
});

describe("the package", () => {
  it("names the document it was generated from", () => {
    assert.match(CONTRACT_SHA256, /^[0-9a-f]{64}$/);
  });

  // The Go SDK's idempotency test holds the same floor; a shorter list means creates the client
  // would retry without a key, duplicating what a lost response already created.
  it("keys every create at least as widely as the Go SDK's floor", () => {
    assert.ok(IDEMPOTENT_CREATES.size >= 18, `${IDEMPOTENT_CREATES.size} creates take an Idempotency-Key`);
  });

  it("reports the version package.json carries, which the release stamps into both", async () => {
    const manifest: unknown = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    assert.ok(typeof manifest === "object" && manifest !== null && "version" in manifest);
    assert.equal(manifest.version, VERSION);
  });
});
