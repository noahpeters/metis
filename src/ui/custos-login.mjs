import { mappedAccount, emailAllowed } from "./auth.mjs";
import { base64url, createRemoteJWKSet, EncryptJWT, jwtDecrypt, jwtVerify } from "jose";
export const issuer = "https://signin.from-trees.com";
export const signedOutPath = "/signed-out";
export const callbackPath = "/auth/callback";
export const uiHost = "metis.from-trees.com";
export const webClient = "metis-web";
const sessionCookie = "__Host-metis-session";
const flowCookie = "__Host-metis-login";
const signedOutCookie = "__Host-metis-signed-out";
const week = 7 * 24 * 60 * 60;
const keys = createRemoteJWKSet(new URL("/jwks", issuer), {
  timeoutDuration: 5000
});
const encode = (value) => new TextEncoder().encode(value);
const random = () => base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
const now = () => Math.floor(Date.now() / 1000);
function cookie(request, name) {
  const matches = (request.headers.get("Cookie") ?? "").split(";").map((s) => s.trim()).filter((s) => s.startsWith(name + "="));
  const [match] = matches;
  return matches.length === 1 && match && match.length < 4096 ? match.slice(name.length + 1) : "";
}
function setCookie(name, value, seconds) {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${seconds}`;
}
function response(status, location) {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer"
  });
  if (location) headers.set("Location", location);
  return new Response(status === 403 ? "Sign-in denied. Return to Métis to sign in again." : null, {
    status,
    headers
  });
}
function clientSecret(env) {
  const secret = env.CUSTOS_CLIENT_SECRET;
  if (!secret || secret.length < 32) throw Error("Métis sign-in unavailable");
  return secret;
}
async function cookieKey(env, purpose) {
  const material = await crypto.subtle.importKey("raw", encode(clientSecret(env)), "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({
    name: "HKDF",
    hash: "SHA-256",
    salt: encode(uiHost),
    info: encode(JSON.stringify(["metis/v1", webClient, purpose]))
  }, material, 256));
}
async function seal(env, name, data, seconds) {
  const value = await new EncryptJWT(data).setProtectedHeader({
    alg: "dir",
    enc: "A256GCM"
  }).setIssuedAt().setExpirationTime(now() + seconds).encrypt(await cookieKey(env, name));
  return setCookie(name, value, seconds);
}
async function open(request, env, name) {
  const value = cookie(request, name);
  if (!value) return null;
  const result = await jwtDecrypt(value, await cookieKey(env, name), {
    keyManagementAlgorithms: ["dir"],
    contentEncryptionAlgorithms: ["A256GCM"],
    requiredClaims: ["exp", "iat"]
  });
  return result.payload;
}
export async function identify(request, env) {
  try {
    const session = await open(request, env, sessionCookie);
    return session && mappedAccount(env, session.sub);
  } catch {
    return null;
  }
}
export function signedOut(request) {
  return cookie(request, signedOutCookie) === "1";
}
export async function beginLogin(env, returnTo, reauthenticate) {
  try {
    const verifier = random(), state = random(), nonce = random();
    const challenge = base64url.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", encode(verifier))));
    const flow = await seal(env, flowCookie, {
      verifier,
      state,
      nonce,
      returnTo
    }, 600);
    const url = new URL("/authorize", issuer);
    url.search = new URLSearchParams({
      client_id: webClient,
      redirect_uri: `https://${uiHost}${callbackPath}`,
      response_type: "code",
      scope: "openid email",
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: "S256"
    }).toString();
    if (reauthenticate) url.searchParams.set("prompt", "login");
    const result = response(303, url.href);
    result.headers.append("Set-Cookie", flow);
    return result;
  } catch {
    return response(503);
  }
}
export async function finishLogin(request, env) {
  let result;
  try {
    const flow = await open(request, env, flowCookie);
    const params = new URL(request.url).searchParams;
    const code = params.get("code");
    if (!flow || typeof flow.verifier !== "string" || typeof flow.nonce !== "string" || typeof flow.returnTo !== "string" ||
        ["code", "state", "iss"].some((key) => params.getAll(key).length !== 1) || params.has("error") ||
        params.get("iss") !== issuer || params.get("state") !== flow.state || !code || !/^[\w-]{43}$/.test(code)) throw Error();
    const token = await fetch(issuer + "/token", {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
      headers: {
        Authorization: "Basic " + btoa(encodeURIComponent(webClient) + ":" + encodeURIComponent(clientSecret(env)))
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: `https://${uiHost}${callbackPath}`,
        code_verifier: flow.verifier
      })
    });
    if (!token.ok) throw Error();
    const { id_token } = await token.json();
    if (!id_token || id_token.length > 8192) throw Error();
    const { payload } = await jwtVerify(id_token, keys, {
      issuer,
      audience: webClient,
      algorithms: ["RS256"],
      requiredClaims: ["iat", "exp", "sub", "nonce", "email", "email_verified", "auth_time"],
      maxTokenAge: 300
    });
    if (payload.aud !== webClient || payload.nonce !== flow.nonce || payload.email_verified !== true ||
        typeof payload.email !== "string" || !payload.email || !mappedAccount(env, payload.sub) || !Number.isSafeInteger(payload.auth_time) || payload.auth_time > now()) throw Error();
    const remaining = payload.auth_time + week - now();
    if (remaining <= 0) throw Error();
    result = response(303, flow.returnTo);
    result.headers.append("Set-Cookie", await seal(env, sessionCookie, {
      sub: payload.sub
    }, remaining));
    result.headers.append("Set-Cookie", setCookie(signedOutCookie, "", 0));
  } catch {
    result = response(403);
  }
  result.headers.append("Set-Cookie", setCookie(flowCookie, "", 0));
  return result;
}
export function logout(request) {
  if (request.headers.get("origin") !== new URL(request.url).origin) return response(403);
  const result = response(303, signedOutPath);
  result.headers.append("Set-Cookie", setCookie(signedOutCookie, "1", week));
  result.headers.append("Set-Cookie", setCookie(sessionCookie, "", 0));
  result.headers.append("Set-Cookie", setCookie(flowCookie, "", 0));
  return result;
}

export async function authenticate(request, env) {
  if (env.ENVIRONMENT === "local" && env.LOCAL_AUTH_ENABLED === "true") {
    if (!env.LOCAL_AUTH_EMAIL || !emailAllowed(env.LOCAL_AUTH_EMAIL)) throw new Error("Invalid local identity configuration");
    return { email: env.LOCAL_AUTH_EMAIL.toLowerCase(), subject: "local-development" };
  }
  if (env.LOCAL_AUTH_ENABLED === "true") throw new Error("Local authentication is forbidden outside local development");
  return identify(request, env);
}
