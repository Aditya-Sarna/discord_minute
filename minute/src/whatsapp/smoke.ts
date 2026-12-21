import "dotenv/config";
import { pathToFileURL } from "node:url";

export async function sendTestTemplate(env: NodeJS.ProcessEnv, send: typeof fetch = fetch): Promise<string> {
  const version = env.WHATSAPP_GRAPH_API_VERSION ?? "";
  const sender = env.WHATSAPP_PHONE_NUMBER_ID ?? "";
  const recipient = env.WHATSAPP_TEST_RECIPIENT ?? "";
  const token = env.WHATSAPP_ACCESS_TOKEN?.trim();
  if (!/^v\d+\.\d+$/.test(version) || !/^\d+$/.test(sender) || !/^[1-9]\d{1,14}$/.test(recipient) || !token) {
    throw new Error("Configure the Graph API version, test sender ID, test recipient and access token");
  }
  const response = await send(`https://graph.facebook.com/${version}/${sender}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to: recipient,
      type: "template",
      template: { name: "hello_world", language: { code: "en_US" } },
    }),
    signal: AbortSignal.timeout(10_000),
    redirect: "error",
  }).catch(() => { throw new Error("Graph API request failed. Check the recipient before retrying."); });
  if (!response.ok) throw new Error(`Graph API rejected the request (HTTP ${response.status})`);
  const payload = await response.json().catch(() => undefined) as { messages?: Array<{ id?: unknown }> } | undefined;
  const messageId = payload?.messages?.[0]?.id;
  if (typeof messageId !== "string" || !messageId.startsWith("wamid.")) {
    throw new Error("Graph API returned no accepted message ID. Check the recipient before retrying.");
  }
  return messageId;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3 || process.argv[2] !== "--send-test") {
    console.error("Pass --send-test to send hello_world to the configured consenting test recipient");
    process.exitCode = 1;
  } else {
    sendTestTemplate(process.env).then(console.log).catch((error: Error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
  }
}
