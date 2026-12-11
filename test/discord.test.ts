import assert from "node:assert/strict";
import { test } from "node:test";
import { clip, hexToBytes, verifyDiscordRequest } from "../src/discord";

const toHex = (buf: ArrayBuffer) => Buffer.from(buf).toString("hex");

test("accepts a correctly signed request and rejects tampered ones", async () => {
  const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pub = toHex(await crypto.subtle.exportKey("raw", kp.publicKey));
  const ts = "1765470000";
  const body = JSON.stringify({ type: 1 });
  const sig = toHex(await crypto.subtle.sign("Ed25519", kp.privateKey, new TextEncoder().encode(ts + body)));

  assert.equal(await verifyDiscordRequest(pub, sig, ts, body), true);
  assert.equal(await verifyDiscordRequest(pub, sig, ts, body + " "), false);
  assert.equal(await verifyDiscordRequest(pub, sig, "1765470001", body), false);
  assert.equal(await verifyDiscordRequest(pub, null, ts, body), false);
  assert.equal(await verifyDiscordRequest(pub, "zz", ts, body), false);
});

test("hexToBytes and clip", () => {
  assert.deepEqual([...hexToBytes("00ff10")], [0, 255, 16]);
  assert.throws(() => hexToBytes("abc"));
  assert.equal(clip("hello", 10), "hello");
  const long = clip("x".repeat(2500));
  assert.equal(long.length, 2000);
  assert.ok(long.endsWith("…"));
});
