import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { type RequestListener, type Server, createServer } from "node:http";
import { describe, it } from "node:test";

import {
  CONTRACT_SHA256,
  type CostfluentClient,
  CostfluentError,
  DEFAULT_BASE_URL,
  VERSION,
  type components,
  createClient,
} from "../src/index.ts";
import { serializeBody } from "../src/client.ts";
import { IDEMPOTENT_CREATES } from "../src/contract.ts";
import { FakeApi, TOKEN, json, problem } from "./fake-api.ts";

// The floor run (clients.sh test-floor) compiles the suite and src/ to .js beside
// each other, so a path the compiler cannot rewrite takes this file's own extension.
const PACKAGE_ENTRY = new URL(`../src/index.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`, import.meta.url).href;

/** Runs this Node with `args`, killing it after `timeoutMs`; the output is stdout and stderr. */
function runNode(args: string[], timeoutMs: number): Promise<{ timedOut: boolean; output: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, args, { timeout: timeoutMs }, (error, stdout, stderr) => {
      resolve({ timedOut: error?.killed === true, output: stdout + stderr });
    });
  });
}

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
      params: { path: { providerId: "prv_1" } },
      body: { file: [new File(["date,cost\n"], "costs.csv")] },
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

    assert.equal(api.requests[0]?.headers.get("Content-Type"), "application/json");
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

// A whole . or .. path segment would reach the parent route, so removing a team member by .. would
// delete the team: such an ID is refused before any request, in any position.
describe("an ID that is a dot segment", () => {
  const calls: [string, (client: CostfluentClient) => Promise<unknown>][] = [
    [
      "a member id of ..",
      (client) => client.DELETE("/v1/teams/{teamId}/members/{userId}", { params: { path: { teamId: "team_x", userId: ".." } } }),
    ],
    [
      "a widget id of ..",
      (client) =>
        client.GET("/v1/dashboards/{dashboardId}/widgets/{widgetId}", {
          params: { path: { dashboardId: "dsh_x", widgetId: ".." }, query: { workspaceId: "ws_1" } },
        }),
    ],
    [
      "a parent team id of .",
      (client) =>
        client.DELETE("/v1/teams/{teamId}/workspaces/{workspaceId}", { params: { path: { teamId: ".", workspaceId: "ws_1" } } }),
    ],
  ];
  for (const [name, call] of calls) {
    it(`is refused before any request: ${name}`, async () => {
      const api = new FakeApi(new Response(null, { status: 204 }), new Response(null, { status: 204 }));
      await assert.rejects(call(api.client()), { name: "TypeError", message: /refusing (DELETE|GET) \/v1\// });
      assert.equal(api.requests.length, 0);
    });
  }

  for (const [userId, escaped] of [
    ["...", "..."],
    ["a..b", "a..b"],
    ["%2E%2E", "%252E%252E"],
  ] as const) {
    it(`is not an ID that only holds dots, which is sent in its one segment: ${userId}`, async () => {
      const api = new FakeApi(new Response(null, { status: 204 }));
      await api.client().DELETE("/v1/teams/{teamId}/members/{userId}", { params: { path: { teamId: "team_x", userId } } });

      assert.equal(new URL(api.requests[0]?.url ?? "").pathname, `/v1/teams/team_x/members/${escaped}`);
    });
  }
});

// The upload endpoint takes only multipart/form-data, one file part per file; openapi-fetch would
// send any other body as JSON, which it cannot read. It accepts a part by its filename (.csv or
// .csv.gz), so each part keeps its file's name: a nameless Blob would go up as "blob" and be refused.
describe("a file upload", () => {
  const upload = (client: CostfluentClient, file: File[]) =>
    client.POST("/v1/custom-providers/{providerId}/uploads", { params: { path: { providerId: "prv_1" } }, body: { file } });
  const files = () => [
    new File(["date,cost\n2026-10-01,1.50\n"], "costs-2026-10-01.csv"),
    new File(["date,cost\n2026-10-02,2.25\n"], "costs-2026-10-02.csv.gz"),
  ];
  // Each part as the server reads it: its field name, its filename (none for a text part) and its content.
  const parts = async (request: Request | undefined) =>
    Promise.all(
      [...((await request?.clone().formData())?.entries() ?? [])].map(async ([name, value]) =>
        typeof value === "string" ? [name, value] : [name, value.name, await value.text()],
      ),
    );

  it("sends each file as its own part of a multipart form, under its name", async () => {
    const api = new FakeApi(json(202, {}));
    await upload(api.client(), files());

    assert.match(api.requests[0]?.headers.get("Content-Type") ?? "", /^multipart\/form-data; boundary=/);
    assert.deepEqual(await parts(api.requests[0]), [
      ["file", "costs-2026-10-01.csv", "date,cost\n2026-10-01,1.50\n"],
      ["file", "costs-2026-10-02.csv.gz", "date,cost\n2026-10-02,2.25\n"],
    ]);
  });

  it("sends the same parts under the same names again when the first attempt is rate limited", async () => {
    const api = new FakeApi(problem(429, "rate_limited", {}, { "Retry-After": "1" }), json(202, {}));
    await upload(api.client(), files());

    assert.equal(api.requests.length, 2);
    const expected = [
      ["file", "costs-2026-10-01.csv", "date,cost\n2026-10-01,1.50\n"],
      ["file", "costs-2026-10-02.csv.gz", "date,cost\n2026-10-02,2.25\n"],
    ];
    assert.deepEqual(await parts(api.requests[0]), expected);
    assert.deepEqual(await parts(api.requests[1]), expected);
  });

  it("sends a file whose name is not .csv under that name, for the API to name it in its refusal", async () => {
    const api = new FakeApi(json(202, {}));
    await upload(api.client(), [new File(["<Invoice/>"], "invoice-2026-10.xml")]);

    assert.deepEqual(await parts(api.requests[0]), [["file", "invoice-2026-10.xml", "<Invoice/>"]]);
  });

  it("types each file as a File, which carries the name the API reads", () => {
    const named: components["schemas"]["UploadCustomCostsRequest"] = { file: files() };
    // @ts-expect-error a Blob has no name, so its part would go up as "blob", which the API refuses
    const nameless: components["schemas"]["UploadCustomCostsRequest"] = { file: [new Blob(["date,cost\n"])] };
    assert.equal(named.file?.length, 2);
    assert.equal(nameless.file?.length, 1);
  });

  it("sends a form the caller built unchanged", async () => {
    const form = new FormData();
    form.append("file", new Blob(["date,cost\n"]), "costs.csv");
    const api = new FakeApi(json(202, {}));
    await api.client().POST("/v1/custom-providers/{providerId}/uploads", {
      params: { path: { providerId: "prv_1" } },
      body: form,
    });

    assert.match(api.requests[0]?.headers.get("Content-Type") ?? "", /^multipart\/form-data; boundary=/);
    assert.deepEqual(await parts(api.requests[0]), [["file", "costs.csv", "date,cost\n"]]);
  });

  it("sends a body's other values beside its files as text parts, and leaves out the absent ones", async () => {
    const form = serializeBody({ file: [new File(["a"], "a.csv"), new File(["b"], "b.csv")], note: "October", count: 2, none: null, left: undefined });

    assert.ok(form instanceof FormData);
    assert.deepEqual(await parts(new Request("https://api.costfluent.test", { method: "POST", body: form })), [
      ["file", "a.csv", "a"],
      ["file", "b.csv", "b"],
      ["note", "October"],
      ["count", "2"],
    ]);
  });

  it("sends a body that holds no file as JSON", () => {
    assert.equal(serializeBody({ file: [], note: "October" }), JSON.stringify({ file: [], note: "October" }));
    assert.equal(serializeBody(["a"]), JSON.stringify(["a"]));
  });

  // Each case runs in its own process, because what it proves is that the process can end: a body
  // that holds it open shows only as a process that never exits.
  for (const [name, fetch, body] of [
    ["fails before reading it", "async () => { throw new TypeError('fetch failed'); }", "{ file: [new File(['a'], 'a.csv'), new File(['b'], 'b.csv')] }"],
    ["answers without reading it", "async () => new Response(null, { status: 202 })", "{ file: [new File(['a'], 'a.csv')] }"],
    ["fails before reading a form the caller built", "async () => { throw new TypeError('fetch failed'); }", "form"],
  ] as const) {
    it(`lets the process exit when the fetch ${name}`, async () => {
      const script = `
        const { createClient } = await import(process.argv[1]);
        const form = new FormData();
        form.append("file", new Blob(["a"]), "costs.csv");
        const client = createClient({ token: "t", maxRetries: 0, fetch: ${fetch} });
        const sent = client.POST("/v1/custom-providers/{providerId}/uploads", { params: { path: { providerId: "prv_1" } }, body: ${body} });
        console.log(await sent.then(() => "sent", (error) => error.message));`;
      const child = await runNode(["--input-type=module", "-e", script, PACKAGE_ENTRY], 20_000);

      assert.equal(child.timedOut, false, `the process was still running after 20 seconds:\n${child.output}`);
      assert.match(child.output, /^(sent|fetch failed)\n$/);
    });
  }
});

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
      amount: "billed",
      amountUnstated: [],
      billedThrough: [],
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
      amountUnstated: [],
      letters: [],
      billedThrough: [],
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
