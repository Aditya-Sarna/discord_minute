import assert from "node:assert/strict";
import { test } from "node:test";
import { sendTestTemplate } from "../../src/whatsapp/smoke.js";

test("Cloud API smoke test sends one template and returns only the accepted message ID", async () => {
  const env = {
    WHATSAPP_GRAPH_API_VERSION: "v27.0",
    WHATSAPP_PHONE_NUMBER_ID: "300",
    WHATSAPP_TEST_RECIPIENT: "15550102030",
    WHATSAPP_ACCESS_TOKEN: "test-token",
  };
  let requests = 0;
  const send: typeof fetch = async (url, options) => {
    requests++;
    assert.equal(url, "https://graph.facebook.com/v27.0/300/messages");
    assert.equal(options?.method, "POST");
    assert.deepEqual(JSON.parse(String(options?.body)), {
      messaging_product: "whatsapp", to: env.WHATSAPP_TEST_RECIPIENT, type: "template",
      template: { name: "hello_world", language: { code: "en_US" } },
    });
    return Response.json({ messages: [{ id: "wamid.sample" }] });
  };
  assert.equal(await sendTestTemplate(env, send), "wamid.sample");
  await assert.rejects(sendTestTemplate({ ...env, WHATSAPP_TEST_RECIPIENT: "" }, send), /Configure/);
  assert.equal(requests, 1);
});

test("the smoke test never retries an uncertain send or exposes the provider response", async () => {
  const env = {
    WHATSAPP_GRAPH_API_VERSION: "v27.0", WHATSAPP_PHONE_NUMBER_ID: "300",
    WHATSAPP_TEST_RECIPIENT: "15550102030", WHATSAPP_ACCESS_TOKEN: "test-token",
  };
  let calls = 0;
  await assert.rejects(sendTestTemplate(env, async () => {
    calls++;
    throw new Error("sensitive provider error");
  }), /^Error: Graph API request failed\. Check the recipient before retrying\.$/);
  assert.equal(calls, 1);
  await assert.rejects(sendTestTemplate(env, async () => Response.json({ error: "sensitive" }, { status: 403 })),
    /^Error: Graph API rejected the request \(HTTP 403\)$/);
  await assert.rejects(sendTestTemplate(env, async () => Response.json({ messages: [] })), /no accepted message ID/);
});
