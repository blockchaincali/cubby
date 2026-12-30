import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { checkWebhookUrl, isPrivateAddress, sign } from "../src/webhooks.js";

test("signatures are an HMAC-SHA256 of the body", () => {
  assert.equal(sign("secret", "{}"), "sha256=" + crypto.createHmac("sha256", "secret").update("{}").digest("hex"));
});

test("private, loopback and link-local addresses are recognised", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "not-an-ip"]) assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700::1111"]) assert.equal(isPrivateAddress(ip), false, ip);
});

test("a public name that resolves to a private address is refused", async () => {
  await assert.rejects(checkWebhookUrl("https://sneaky.example", async () => [{ address: "8.8.8.8" }, { address: "10.0.0.5" }]), /public address/);
  await checkWebhookUrl("https://fine.example", async () => [{ address: "8.8.8.8" }]);
});
