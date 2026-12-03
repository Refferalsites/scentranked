/**
 * Master-admin SSO for ScentRanked (Cloudflare Pages Functions).
 *
 * Install:
 *   1. Copy this file to functions/api/admin-sso.js in Refferalsites/scentranked
 *      (same folder as admin-login.js).
 *   2. In Cloudflare Pages → Settings → Variables, add:
 *        MASTER_SSO_SECRET  = <the secret from Master Admin for scentranked>
 *        MASTER_SITE_ID     = scentranked
 *      Keep the existing SESSION_SECRET, ADMIN_USERNAME, STORE KV binding.
 *   3. Redeploy Pages. Open Admin will go to
 *        https://scentranked.pages.dev/api/admin-sso?token=...
 *      which sets the same sr_admin cookie as a normal login, then redirects to /admin/.
 *
 * Tokens are HMAC-SHA256, expire in 60 seconds, and can be used only once (KV key sso:<nonce>).
 */
import { json, makeSession, sessionCookie, siteUrl } from "../_lib/admin.js";

const b64uToBytes = (s) => {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};
const b64u = (buf) =>
  btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const te = new TextEncoder();

async function hmacB64u(secret, payload) {
  const key = await crypto.subtle.importKey("raw", te.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(await crypto.subtle.sign("HMAC", key, te.encode(payload)));
}
function safeEq(a, b) {
  a = String(a);
  b = String(b);
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}

export async function onRequest({ request: req, env }) {
  if (req.method !== "GET") return json({ error: "Method not allowed" }, 405);
  const secret = (env.MASTER_SSO_SECRET || "").trim();
  const expectedId = (env.MASTER_SITE_ID || "scentranked").trim();
  if (!secret || !env.SESSION_SECRET) return json({ error: "SSO is not configured on this site." }, 500);
  const token = new URL(req.url).searchParams.get("token") || "";
  const parts = token.split(".");
  if (parts.length !== 2) return json({ error: "Malformed token" }, 401);
  const [payloadB64, sig] = parts;
  const calc = await hmacB64u(secret, payloadB64);
  if (!safeEq(calc, sig)) return json({ error: "Bad signature" }, 401);
  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(b64uToBytes(payloadB64)));
  } catch {
    return json({ error: "Invalid payload" }, 401);
  }
  if (!payload || payload.v !== 1) return json({ error: "Invalid payload" }, 401);
  if (Number(payload.exp || 0) < Math.floor(Date.now() / 1000)) return json({ error: "Token expired" }, 401);
  if (String(payload.sid || "") !== expectedId) return json({ error: "Wrong site" }, 401);
  const nonce = String(payload.n || "");
  if (!nonce) return json({ error: "Invalid payload" }, 401);
  const usedKey = "sso:" + nonce;
  if (env.STORE) {
    const already = await env.STORE.get(usedKey);
    if (already) return json({ error: "Token already used" }, 401);
    const ttl = Math.max(60, Number(payload.exp) - Math.floor(Date.now() / 1000) + 60);
    await env.STORE.put(usedKey, "1", { expirationTtl: ttl });
  }
  const user = env.ADMIN_USERNAME || "master-sso";
  const cookie = sessionCookie(await makeSession(env, user));
  const dest = siteUrl(env, req) + "/admin/";
  return new Response(null, {
    status: 302,
    headers: {
      location: dest,
      "set-cookie": cookie,
      "cache-control": "no-store",
      "x-robots-tag": "noindex, nofollow",
    },
  });
}
