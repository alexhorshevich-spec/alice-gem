import test from "node:test";
import assert from "node:assert/strict";
import netlifyHandler from "../netlify/functions/alice.mjs";

test("Netlify adapter answers GET health check", async () => {
  const response = await netlifyHandler(new Request("https://example.netlify.app/api"));
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.ok, true);
});

test("Netlify adapter returns Alice greeting for empty POST", async () => {
  const request = new Request("https://example.netlify.app/api", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ version: "1.0", request: { command: "" }, session: { new: true } })
  });
  const response = await netlifyHandler(request);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.version, "1.0");
  assert.ok(data.response.text.length > 0);
});
