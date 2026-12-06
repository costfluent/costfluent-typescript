import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { verifyWebhook, WEBHOOK_TOLERANCE_SECONDS, WebhookVerificationError, webhookSigningKey } from "../src/index.ts";

interface Vector {
  name: string;
  secretPrefix?: string;
  secret: string;
  body: string;
  headers: Record<string, string>;
  now: number;
  valid: boolean;
  error?: string;
}

// The Go SDK's vectors (costfluent/testdata/webhook-vectors.json in costfluent-go), copied here
// unchanged: the Python client and the n8n trigger verify the same cases. A case's secret is its
// secretPrefix and secret joined, as the file never holds a whole whsec_ secret (its _comment says why).
const vectors = JSON.parse(readFileSync(new URL("./webhook-vectors.json", import.meta.url), "utf8")) as {
  toleranceSeconds: number;
  cases: Vector[];
};
for (const c of vectors.cases) c.secret = (c.secretPrefix ?? "") + c.secret;
const at = (seconds: number) => new Date(seconds * 1000);
const refusal = (call: Promise<unknown>) =>
  call.then(
    () => assert.fail("verified"),
    (error: unknown) => {
      assert.ok(error instanceof WebhookVerificationError, String(error));
      return error.code;
    },
  );
const libraryForm = () => {
  const found = vectors.cases.find((c) => c.name === "a secret in the library form, keyed by its decoded bytes");
  assert.ok(found);
  return found;
};

describe("verifyWebhook", () => {
  it("accepts or refuses each shared vector as it states", async () => {
    assert.equal(vectors.toleranceSeconds, WEBHOOK_TOLERANCE_SECONDS);
    for (const c of vectors.cases) {
      const call = verifyWebhook(new TextEncoder().encode(c.body), c.headers, c.secret, { now: at(c.now) });
      if (c.valid) {
        assert.equal(typeof (await call), "object", c.name);
      } else {
        assert.equal(await refusal(call), c.error, c.name);
      }
    }
  });

  it("returns the delivery's envelope, from a string body and a Headers object alike", async () => {
    const c = libraryForm();
    const event = await verifyWebhook(c.body, new Headers(c.headers), c.secret, { now: at(c.now) });
    assert.equal(event.event_type, "budget_alert");
    assert.equal(event.delivery_id, c.headers["webhook-id"]);
    assert.equal(event.data.budget_id, "bud_7Lm2Qx9Rt4Vw6Yz8Ab1Cd3");
  });

  it("reads a repeated header as its first value, as Node gives it", async () => {
    const c = libraryForm();
    const headers = { ...c.headers, "webhook-signature": [c.headers["webhook-signature"] ?? "", "v1,AAAA"] };
    const event = await verifyWebhook(c.body, headers, c.secret, { now: at(c.now) });
    assert.equal(event.event_type, "budget_alert");
  });

  it("refuses a signature that is not base64 or not a whole HMAC", async () => {
    const c = libraryForm();
    const headers = { ...c.headers, "webhook-signature": "v1,!!!! v1,AAAA" };
    assert.equal(await refusal(verifyWebhook(c.body, headers, c.secret, { now: at(c.now) })), "signature_mismatch");
  });

  it("returns the event id a delivery carries", async () => {
    const body = '{"event_type":"budget_alert","delivery_id":"delivery-1","event_id":"evt_fioMX0Gdg0um4nHE2LMPlQ","data":{}}';
    const signature = `sha256=${createHmac("sha256", "s").update(body).digest("hex")}`;
    const event = await verifyWebhook(body, { "X-Costfluent-Signature": signature }, "s");
    assert.equal(event.event_id, "evt_fioMX0Gdg0um4nHE2LMPlQ");
  });

  it("returns the links an event carries", async () => {
    const body =
      '{"event_type":"budget_alert","test":true,"data":{},"links":{"console":"https://app.costfluent.com/budgets/bud_1",' +
      '"api":"https://api.costfluent.com/v1/budgets/bud_1"}}';
    const signature = `sha256=${createHmac("sha256", "s").update(body).digest("hex")}`;
    const event = await verifyWebhook(body, { "X-Costfluent-Signature": signature }, "s");
    assert.deepEqual(event.links, {
      console: "https://app.costfluent.com/budgets/bud_1",
      api: "https://api.costfluent.com/v1/budgets/bud_1",
    });
    assert.equal(event.test, true);
  });

  it("refuses a signed body that is no event", async () => {
    for (const body of ["[]", "null", "not json"]) {
      const signature = `sha256=${createHmac("sha256", "s").update(body).digest("hex")}`;
      assert.equal(await refusal(verifyWebhook(body, { "X-Costfluent-Signature": signature }, "s")), "invalid_body", body);
    }
  });

  it("refuses a malformed legacy signature", async () => {
    for (const signature of ["md5=00", "sha256=zz", "sha256="]) {
      assert.equal(await refusal(verifyWebhook("{}", { "X-Costfluent-Signature": signature }, "s")), "signature_mismatch", signature);
    }
  });

  it("checks the timestamp against the current time by default", async () => {
    const headers = { "webhook-id": "msg", "webhook-timestamp": "1", "webhook-signature": "v1,AAAA" };
    assert.equal(await refusal(verifyWebhook("{}", headers, "s")), "timestamp_out_of_tolerance");
  });
});

describe("webhookSigningKey", () => {
  it("keys each secret form as the libraries key it", () => {
    const cases: [string, string][] = [
      ["whsec_dGVzdA==", "test"],
      ["whsec_dGVzdA", "whsec_dGVzdA"],
      ["whsec_dGVz-A==", "whsec_dGVz-A=="],
      ["whsec_", "whsec_"],
      ["whsec_dGVzdA==\n", "whsec_dGVzdA==\n"],
      ["free text", "free text"],
    ];
    for (const [secret, key] of cases) {
      assert.equal(new TextDecoder().decode(webhookSigningKey(secret)), key, secret);
    }
  });
});
