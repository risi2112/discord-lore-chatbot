// Signs a fake Discord request with a fresh key, for endpoint tests.
export async function signed(body: unknown) {
  const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pub = Buffer.from(await crypto.subtle.exportKey("raw", kp.publicKey)).toString("hex");
  const ts = String(Math.floor(Date.now() / 1000));
  const text = JSON.stringify(body);
  const sig = Buffer.from(await crypto.subtle.sign("Ed25519", kp.privateKey, new TextEncoder().encode(ts + text))).toString("hex");
  const req = new Request("https://bot.example/", { method: "POST", headers: { "x-signature-ed25519": sig, "x-signature-timestamp": ts }, body: text });
  return { req, pub };
}
