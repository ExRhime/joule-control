// Breville Joule control app — no-code version of the relay Worker.
//
// One Cloudflare Worker serves a mobile-friendly web app AND its API.
// First visit runs a guided setup wizard (shown in the app):
//   1. Breville+ email/password (used once, never stored or logged)
//   2. Pick your Joule from the account's appliance list
//   3. Choose an app PIN/password
// Then setup locks permanently. Day to day: unlock with the PIN and
// see live temperature, start a cook, or stop one — phone or laptop.
//
// Everything lives in the owner's own Cloudflare account: the Breville
// refresh token, chosen appliance, PIN hash and session secret are in
// the RELAY_KV namespace bound to this Worker. Nothing is sent
// anywhere except Breville's own cloud (the same unofficial API the
// Breville+ app uses; Breville publishes no API, so this can break if
// their cloud changes). Written from the endpoint documentation in
// kedube/ha-breville-cooking (docs/api.md, GPL-3.0); no code copied.
//
// Required binding: RELAY_KV (KV namespace). No secrets to set by hand.
//
// Routes:
//   GET  /              the app page (wizard / unlock / control)
//   GET  /api/state     {configured, authed, appliance?}
//   POST /setup/login   {email, password} -> appliance choices (last4)
//   POST /setup/select  {index} -> remember chosen appliance
//   POST /setup/pin     {pin} -> finish setup, lock it, start session
//   POST /api/login     {pin} -> session cookie
//   POST /api/logout
//   GET  /api/status    live state (session required)
//   POST /api/start     {tempF, minutes|hold} (session required)
//   POST /api/stop      (session required)
// All POSTs require header X-App: 1 (CSRF guard with SameSite cookie).
//
// Passwords, tokens and the full serial are never logged or returned.

const TOKEN_URL = "https://my.breville.com/oauth/token";
const USER_API = "https://iot-api.breville.com/user";
const APPLIANCE_API = "https://iot-api.breville.com/appliance/v1";
const WS_URL = "https://iot-api-ws.breville.com/applianceProxy";
const APP_CHANNEL = "brevilleJoule";
// Public Auth0 client id of the Breville+ app (not a secret).
const PUBLIC_CLIENT_ID = "A2IYXGeuX1g8s049YEri6WC6hu2wlrMZ";

const MODEL_TEMP_C = { CSJ100: [20.0, 98.0], BSV600: [20.0, 92.0] };
const MODEL_NAMES = {
  CSJ100: "Joule Sous Vide",
  BSV600: "Joule Turbo Sous Vide",
};
const MAX_COOK_MINUTES = 72 * 60;
const STATUS_WAIT_MS = 12000;
const FIRMWARE_WAIT_MS = 8000;
const SESSION_DAYS = 30;
const PIN_MAX_FAILURES = 5;
const PIN_LOCKOUT_MS = 15 * 60 * 1000;

const STATE_ALLOWLIST = [
  "state", "programStep", "bathTemp", "setPoint", "cookTime",
  "timeRemaining", "errorState", "maxTemp",
  "firmwareVersion", "espFirmwareVersion", "hardwareVersion", "model",
];
const PROGRAM_STEPS = {
  0: "Idle", 1: "Preheating", 2: "Waiting for food", 3: "Cooking",
  4: "Done — waiting for food to come out", 5: "Error",
  6: "Updating firmware",
};

class AppError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}
function fail(status, message) { return json({ ok: false, error: message }, status); }

// --- KV helpers ---------------------------------------------------------------
async function kvGet(env, key) {
  try { return await env.RELAY_KV.get(key); } catch { return null; }
}
async function kvPut(env, key, value) { await env.RELAY_KV.put(key, value); }
async function kvDel(env, key) {
  try { await env.RELAY_KV.delete(key); } catch { /* best effort */ }
}
async function getConfig(env) {
  const raw = await kvGet(env, "config");
  if (!raw) return null;
  try { const c = JSON.parse(raw); return c && c.appliance ? c : null; }
  catch { return null; }
}

// --- Crypto helpers -------------------------------------------------------------
const enc = new TextEncoder();
function toHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function sha256Hex(text) {
  return toHex(await crypto.subtle.digest("SHA-256", enc.encode(text)));
}
function randomHex(bytes = 32) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return toHex(a.buffer);
}
async function hmacHex(secret, text) {
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(await crypto.subtle.sign("HMAC", key, enc.encode(text)));
}
async function constantTimeEqual(a, b) {
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(String(a))),
    crypto.subtle.digest("SHA-256", enc.encode(String(b))),
  ]);
  if (crypto.subtle.timingSafeEqual) return crypto.subtle.timingSafeEqual(da, db);
  const va = new Uint8Array(da), vb = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
  return diff === 0;
}

// --- Session cookie -------------------------------------------------------------
async function makeSessionCookie(config) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400;
  const sig = await hmacHex(config.sessionSecret, `v1.${exp}`);
  return `session=v1.${exp}.${sig}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}`;
}
async function hasSession(request, config) {
  if (!config) return false;
  const cookie = request.headers.get("Cookie") || "";
  const match = /(?:^|;\s*)session=([^;]+)/.exec(cookie);
  if (!match) return false;
  const parts = match[1].split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return false;
  const exp = Number(parts[1]);
  if (!Number.isFinite(exp) || exp < Date.now() / 1000) return false;
  const expected = await hmacHex(config.sessionSecret, `v1.${parts[1]}`);
  return constantTimeEqual(parts[2], expected);
}

// --- Breville auth ----------------------------------------------------------------
function jwtClaims(token) {
  try {
    const payload = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(atob(payload.padEnd(Math.ceil(payload.length / 4) * 4, "=")));
  } catch { return {}; }
}

async function brevilleLogin(email, password) {
  const resp = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      client_id: PUBLIC_CLIENT_ID,
      grant_type: "http://auth0.com/oauth/grant-type/password-realm",
      username: email,
      password,
      realm: "Salesforce",
      scope: "openid profile email offline_access",
      audience: "https://iden-prod.us.auth0.com/userinfo",
    }),
    redirect: "manual",
  });
  let data = null;
  try { data = await resp.json(); } catch { data = null; }
  if (resp.status === 200 && data && typeof data.id_token === "string") {
    if (typeof data.refresh_token !== "string" || !data.refresh_token) {
      throw new AppError(502,
        "Breville signed you in but didn't give this app a lasting session. " +
        "Try again in a few minutes.");
    }
    return { idToken: data.id_token, refreshToken: data.refresh_token };
  }
  const error = data && typeof data.error === "string" ? data.error : "";
  if (error === "mfa_required") {
    throw new AppError(400,
      "Your Breville account has multi-factor authentication (extra sign-in " +
      "codes) turned on, and this app can't sign in that way. Turn MFA off " +
      "in your Breville account settings, then try again.");
  }
  if (["invalid_grant", "access_denied", "unauthorized_client"].includes(error)) {
    throw new AppError(400,
      "Breville didn't accept that email and password. Check you can sign " +
      "in to the Breville+ app with exactly these, then try again.");
  }
  throw new AppError(502,
    `Breville sign-in failed (HTTP ${resp.status}). Try again in a few minutes.`);
}

let cache = { idToken: null, exp: 0 };
let refreshInFlight = null;

async function refreshIdToken(env) {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    const refreshToken = await kvGet(env, "refresh_token");
    if (!refreshToken) {
      throw new AppError(502,
        "The Breville session is missing. Setup needs to be redone — see " +
        "the reset instructions in the README that came with this app.");
    }
    const resp = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        client_id: PUBLIC_CLIENT_ID,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }),
      redirect: "manual",
    });
    let data = null;
    try { data = await resp.json(); } catch { data = null; }
    if (resp.status !== 200 || !data || typeof data.id_token !== "string") {
      throw new AppError(502,
        "Breville wouldn't renew the session — it may have expired or the " +
        "password changed. Setup needs to be redone (reset instructions " +
        "are in the README that came with this app).");
    }
    cache.idToken = data.id_token;
    cache.exp = jwtClaims(data.id_token).exp || 0;
    await kvPut(env, "id_token", JSON.stringify({ token: data.id_token }));
    if (typeof data.refresh_token === "string" &&
        data.refresh_token !== refreshToken) {
      await kvPut(env, "refresh_token", data.refresh_token);
    }
    return cache.idToken;
  })();
  try { return await refreshInFlight; } finally { refreshInFlight = null; }
}

async function getIdToken(env, forceRefresh = false) {
  if (!forceRefresh) {
    if (!cache.idToken) {
      const raw = await kvGet(env, "id_token");
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed.token === "string") {
            cache.idToken = parsed.token;
            cache.exp = jwtClaims(parsed.token).exp || 0;
          }
        } catch { /* refresh below */ }
      }
    }
    if (cache.idToken && cache.exp > Date.now() / 1000 + 300) return cache.idToken;
  }
  return refreshIdToken(env);
}

function brevilleHeaders(idToken) {
  return {
    Accept: "application/json",
    "Content-Type": "application/json",
    "sf-id-token": idToken,
    Authorization: `Bearer ${idToken}`,
    app: APP_CHANNEL,
  };
}

async function listAppliances(idToken) {
  const sub = jwtClaims(idToken).sub;
  if (!sub) throw new AppError(502, "Breville sign-in worked but looked wrong. Try again.");
  const url = `${USER_API}/v2/user/${encodeURIComponent(sub)}/appliances`;
  const resp = await fetch(url, {
    headers: brevilleHeaders(idToken), redirect: "manual",
  });
  let data = null;
  try { data = await resp.json(); } catch { data = null; }
  if (resp.status !== 200 || !data || !Array.isArray(data.appliances)) {
    throw new AppError(502,
      `Breville wouldn't list your appliances (HTTP ${resp.status}). Try again.`);
  }
  return data.appliances.filter((a) => a && typeof a === "object" && a.serialNumber);
}

// --- Live status ------------------------------------------------------------------
async function collectState(env, config, waitMs, earlyExitWhenFirmware = false) {
  const serial = config.appliance.serial;
  const model = config.appliance.model;
  const open = (token) => fetch(WS_URL, {
    headers: {
      Upgrade: "websocket",
      "sf-id-token": token,
      Authorization: `Bearer ${token}`,
    },
    redirect: "manual",
  });
  let token = await getIdToken(env);
  let resp = await open(token);
  if (resp.status === 401 || resp.status === 403) {
    token = await getIdToken(env, true);
    resp = await open(token);
  }
  const ws = resp.webSocket;
  if (!ws) {
    throw new AppError(502,
      `Breville's live feed refused the connection (HTTP ${resp.status}).`);
  }
  ws.accept();
  const state = {};
  let messages = 0;
  let lastVersion = null;
  let sawLive = false;
  const done = new Promise((resolve) => {
    const timer = setTimeout(resolve, waitMs);
    const finish = () => { clearTimeout(timer); resolve(); };
    ws.addEventListener("message", (event) => {
      let parsed;
      try { parsed = JSON.parse(event.data); } catch { return; }
      if (!parsed || typeof parsed !== "object") return;
      if (parsed.serialNumber != null && parsed.serialNumber !== serial) return;
      if (parsed.messageType === "pong") return;
      const data = parsed.data;
      if (!data || typeof data !== "object") return;
      if (parsed.messageType === "stateReport" && typeof parsed.version === "number") {
        if (lastVersion !== null && parsed.version < lastVersion) return;
        lastVersion = parsed.version;
      }
      const incoming = data.reported && typeof data.reported === "object"
        ? data.reported : data;
      let merged = false;
      for (const field of STATE_ALLOWLIST) {
        if (field in incoming) { state[field] = incoming[field]; merged = true; }
      }
      if (merged) {
        messages++;
        if (parsed.messageType === "applianceDataPoint") sawLive = true;
      }
      if (earlyExitWhenFirmware && sawLive &&
          state.firmwareVersion != null && state.espFirmwareVersion != null) {
        finish();
      }
    });
    ws.addEventListener("close", finish);
    ws.addEventListener("error", finish);
  });
  ws.send(JSON.stringify({
    action: "addAppliance", serialNumber: serial, app: APP_CHANNEL, model,
  }));
  ws.send(JSON.stringify({ action: "ping" }));
  await done;
  try { ws.close(); } catch { /* already closed */ }
  return { state, messages };
}

function tempPair(celsius) {
  if (typeof celsius !== "number" || !Number.isFinite(celsius)) return null;
  return {
    celsius: Math.round(celsius * 10) / 10,
    fahrenheit: Math.round((celsius * 9 / 5 + 32) * 10) / 10,
  };
}

function statusBody(config, state, messages) {
  const step = typeof state.programStep === "number" ? state.programStep : null;
  return {
    ok: true,
    applianceName: config.appliance.name,
    model: config.appliance.model,
    modelName: MODEL_NAMES[config.appliance.model] || config.appliance.model,
    serialLast4: String(config.appliance.serial).slice(-4),
    online: state.state != null
      ? String(state.state).toUpperCase() !== "OFFLINE" : null,
    programStep: step,
    programStepLabel: step !== null ? (PROGRAM_STEPS[step] || "Unknown") : null,
    bathTemp: tempPair(state.bathTemp),
    setPoint: tempPair(state.setPoint),
    timeRemainingSeconds:
      typeof state.timeRemaining === "number" ? state.timeRemaining : null,
    errorState: typeof state.errorState === "number" ? state.errorState : null,
    firmware: [state.firmwareVersion, state.espFirmwareVersion,
               state.hardwareVersion].filter((v) => v != null).join(" / ") || null,
    fetchedAt: new Date().toISOString(),
  };
}

async function applianceCommand(env, config, action, body) {
  const url = `${APPLIANCE_API}/appliances/` +
    `${encodeURIComponent(config.appliance.serial)}/${action}`;
  let token = await getIdToken(env);
  let resp = await fetch(url, {
    method: "POST", headers: brevilleHeaders(token),
    body: JSON.stringify(body), redirect: "manual",
  });
  if (resp.status === 401) {
    token = await getIdToken(env, true);
    resp = await fetch(url, {
      method: "POST", headers: brevilleHeaders(token),
      body: JSON.stringify(body), redirect: "manual",
    });
  }
  try { await resp.text(); } catch { /* discard; may contain cook IDs */ }
  return resp.status;
}

function firmwareFromState(state) {
  return {
    commFirmware: state.espFirmwareVersion != null
      ? String(state.espFirmwareVersion) : null,
    ctrlFirmware: state.firmwareVersion != null
      ? String(state.firmwareVersion) : null,
  };
}

function startPayload(model, tempC, minutes, hold, firmware) {
  const cookPhase = { mode: "sousVide", temperatureCelsius: tempC };
  if (hold) {
    cookPhase.skipTimer = true;
    if (model === "BSV600") cookPhase.seconds = 0;
  } else {
    cookPhase.seconds = minutes * 60;
  }
  // Joule Turbo wants a preheat phase first; regular Joule takes one phase.
  const phases = model === "BSV600"
    ? [{ mode: "sousVide", temperatureCelsius: tempC, seconds: 0 }, cookPhase]
    : [cookPhase];
  return {
    applianceModel: model,
    firmware,
    payload: {
      locale: "en-US",
      steps: [{
        defaultAutostart: false,
        holdingTemperature: tempC,
        phases,
        stepType: "default",
        title: "",
        type: "sousVideSteps",
      }],
    },
    timestamp: Date.now(),
  };
}

// --- Request helpers ----------------------------------------------------------------
async function readJsonBody(request) {
  const text = await request.text();
  if (!text) return {};
  if (text.length > 10000) throw new AppError(413, "Request too large.");
  let body;
  try { body = JSON.parse(text); }
  catch { throw new AppError(400, "Something went wrong sending that. Try again."); }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new AppError(400, "Something went wrong sending that. Try again.");
  }
  return body;
}

function requireAppHeader(request) {
  if (request.headers.get("X-App") !== "1") {
    throw new AppError(403, "Bad request.");
  }
}

// --- Setup wizard endpoints -----------------------------------------------------------
async function handleSetupLogin(request, env) {
  if (await getConfig(env)) {
    return fail(410, "Setup is already finished and locked.");
  }
  const body = await readJsonBody(request);
  const email = typeof body.email === "string" ? body.email.trim() : "";
  const password = typeof body.password === "string" ? body.password : "";
  if (!email || !password) {
    return fail(400, "Enter your Breville+ email and password.");
  }
  // Password is used for this one sign-in and then dropped.
  const { idToken, refreshToken } = await brevilleLogin(email, password);
  const appliances = await listAppliances(idToken);
  if (appliances.length === 0) {
    return fail(400,
      "Signed in, but no appliances are on this Breville account. Add your " +
      "Joule in the Breville+ app first and connect it to Wi-Fi (not " +
      "Bluetooth-only), then come back and try again.");
  }
  // Keep the session + choices server-side; the page only sees last-4s.
  await kvPut(env, "refresh_token", refreshToken);
  await kvPut(env, "id_token", JSON.stringify({ token: idToken }));
  cache.idToken = idToken;
  cache.exp = jwtClaims(idToken).exp || 0;
  await kvPut(env, "pending_appliances", JSON.stringify(appliances.map((a) => ({
    serial: String(a.serialNumber),
    model: String(a.model || ""),
    name: String(a.name || MODEL_NAMES[a.model] || "Joule"),
  }))));
  await kvDel(env, "pending_selection");
  return json({
    ok: true,
    appliances: appliances.map((a, index) => ({
      index,
      name: String(a.name || MODEL_NAMES[a.model] || "Joule"),
      model: String(a.model || ""),
      modelName: MODEL_NAMES[a.model] || String(a.model || "Unknown model"),
      serialLast4: String(a.serialNumber).slice(-4),
      supported: a.model in MODEL_TEMP_C,
    })),
  });
}

async function handleSetupSelect(request, env) {
  if (await getConfig(env)) {
    return fail(410, "Setup is already finished and locked.");
  }
  const body = await readJsonBody(request);
  const raw = await kvGet(env, "pending_appliances");
  if (!raw) {
    return fail(400, "Sign in with your Breville account first (step 1).");
  }
  let choices;
  try { choices = JSON.parse(raw); } catch { choices = null; }
  const index = body.index;
  if (!Array.isArray(choices) || !Number.isInteger(index) ||
      index < 0 || index >= choices.length) {
    return fail(400, "Pick one of the appliances from the list.");
  }
  const chosen = choices[index];
  if (!(chosen.model in MODEL_TEMP_C)) {
    return fail(400,
      `Sorry — this app can only control the Joule Sous Vide and Joule ` +
      `Turbo Sous Vide. "${chosen.name}" (${chosen.model || "unknown model"}) ` +
      `isn't supported.`);
  }
  await kvPut(env, "pending_selection", JSON.stringify(chosen));
  return json({
    ok: true,
    appliance: {
      name: chosen.name,
      modelName: MODEL_NAMES[chosen.model],
      serialLast4: chosen.serial.slice(-4),
    },
  });
}

async function handleSetupPin(request, env) {
  if (await getConfig(env)) {
    return fail(410, "Setup is already finished and locked.");
  }
  const body = await readJsonBody(request);
  const pin = typeof body.pin === "string" ? body.pin : "";
  if (pin.length < 8) {
    return fail(400, "Choose a PIN/password of at least 8 characters.");
  }
  const rawSelection = await kvGet(env, "pending_selection");
  const refreshToken = await kvGet(env, "refresh_token");
  if (!rawSelection || !refreshToken) {
    return fail(400, "Finish steps 1 and 2 first.");
  }
  let appliance;
  try { appliance = JSON.parse(rawSelection); } catch { appliance = null; }
  if (!appliance || !appliance.serial) {
    return fail(400, "Finish steps 1 and 2 first.");
  }
  const salt = randomHex(16);
  const config = {
    appliance,
    pinSalt: salt,
    pinHash: await sha256Hex(`${salt}:${pin}`),
    sessionSecret: randomHex(32),
    configuredAt: new Date().toISOString(),
  };
  await kvPut(env, "config", JSON.stringify(config));
  await kvDel(env, "pending_appliances");
  await kvDel(env, "pending_selection");
  await kvDel(env, "pin_attempts");
  return json(
    { ok: true, applianceName: appliance.name },
    200,
    { "Set-Cookie": await makeSessionCookie(config) },
  );
}

// --- PIN login -------------------------------------------------------------------------
async function handlePinLogin(request, env, config) {
  const body = await readJsonBody(request);
  const pin = typeof body.pin === "string" ? body.pin : "";
  const now = Date.now();
  let attempts = { count: 0, lockedUntil: 0 };
  const raw = await kvGet(env, "pin_attempts");
  if (raw) { try { attempts = { ...attempts, ...JSON.parse(raw) }; } catch { /* reset */ } }
  if (attempts.lockedUntil > now) {
    const mins = Math.ceil((attempts.lockedUntil - now) / 60000);
    return fail(429,
      `Too many wrong tries. Wait about ${mins} minute${mins === 1 ? "" : "s"} and try again.`);
  }
  const candidate = await sha256Hex(`${config.pinSalt}:${pin}`);
  if (!(await constantTimeEqual(candidate, config.pinHash))) {
    attempts.count = (attempts.count || 0) + 1;
    if (attempts.count >= PIN_MAX_FAILURES) {
      attempts.lockedUntil = now + PIN_LOCKOUT_MS;
      attempts.count = 0;
    }
    await kvPut(env, "pin_attempts", JSON.stringify(attempts));
    return fail(401, "That PIN/password isn't right.");
  }
  await kvDel(env, "pin_attempts");
  return json({ ok: true }, 200,
    { "Set-Cookie": await makeSessionCookie(config) });
}

// --- Control endpoints -------------------------------------------------------------------
async function handleStatus(env, config) {
  const { state, messages } = await collectState(env, config, STATUS_WAIT_MS);
  if (messages === 0) {
    return fail(502,
      `No live report from "${config.appliance.name}". It may be ` +
      `unplugged or off Wi-Fi — check the Breville+ app.`);
  }
  return json(statusBody(config, state, messages));
}

async function handleStart(request, env, config) {
  const body = await readJsonBody(request);
  const model = config.appliance.model;
  const [minC, maxC] = MODEL_TEMP_C[model];
  const tempF = typeof body.tempF === "number" ? body.tempF : null;
  if (tempF === null || !Number.isFinite(tempF)) {
    return fail(400, "Enter a temperature.");
  }
  const tempC = Math.round(((tempF - 32) * 5 / 9) * 10) / 10;
  if (tempC < minC || tempC > maxC) {
    const minF = Math.round(minC * 9 / 5 + 32);
    const maxF = Math.round(maxC * 9 / 5 + 32);
    return fail(400,
      `${tempF}°F is outside this Joule's range (${minF}–${maxF}°F).`);
  }
  const hold = body.hold === true;
  let minutes = null;
  if (!hold) {
    minutes = body.minutes;
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_COOK_MINUTES) {
      return fail(400, "Enter a cook time between 1 minute and 72 hours, or choose Hold.");
    }
  }
  const { state, messages } = await collectState(env, config, FIRMWARE_WAIT_MS, true);
  const firmware = firmwareFromState(state);
  if (firmware.commFirmware === null || firmware.ctrlFirmware === null) {
    return fail(502,
      `Couldn't reach "${config.appliance.name}" to start. Check it's ` +
      `plugged in and on Wi-Fi, then try again.`);
  }
  const payload = startPayload(model, tempC, minutes, hold, firmware);
  const status = await applianceCommand(env, config, "load-manual-recipe", payload);
  if (status < 200 || status >= 300) {
    return fail(502, `Breville refused the start (HTTP ${status}). Try again.`);
  }
  let timerArmed = null;
  if (!hold) {
    const armStatus = await applianceCommand(env, config, "update-cook", {
      model, step: 0,
      updates: [{ name: "autoStartTimer", value: 1 }],
      uuid: "",
    });
    timerArmed = armStatus >= 200 && armStatus < 300;
  }
  return json({
    ok: true,
    tempF: Math.round((tempC * 9 / 5 + 32) * 10) / 10,
    minutes, hold, timerArmed,
    currentState: messages > 0 ? statusBody(config, state, messages) : null,
  });
}

async function handleStop(env, config) {
  const { state, messages } = await collectState(env, config, FIRMWARE_WAIT_MS, true);
  const firmware = firmwareFromState(state);
  if (firmware.commFirmware === null || firmware.ctrlFirmware === null) {
    return fail(502,
      `Couldn't reach "${config.appliance.name}" to stop it. Check it's ` +
      `plugged in and on Wi-Fi, then try again.`);
  }
  const payload = {
    applianceModel: config.appliance.model,
    firmware,
    reason: 1,
    timestamp: Date.now(),
  };
  const status = await applianceCommand(env, config, "stop-recipe", payload);
  if (status < 200 || status >= 300) {
    return fail(502, `Breville refused the stop (HTTP ${status}). Try again.`);
  }
  return json({
    ok: true,
    currentState: messages > 0 ? statusBody(config, state, messages) : null,
  });
}

// --- The app page ---------------------------------------------------------------------------
const PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Joule Control</title>
<style>
  :root { color-scheme: light dark; --bg:#f6f4ef; --card:#ffffff; --ink:#1d1a16;
    --muted:#6b655c; --accent:#c0392b; --accent-ink:#ffffff; --line:#e2ddd2;
    --ok:#1e7d46; --err:#b3261e; }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#16140f; --card:#221f19; --ink:#f2ede3; --muted:#a79e8f;
      --line:#3a352b; --accent:#e05244; }
  }
  * { box-sizing: border-box; }
  body { margin:0; font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
    background:var(--bg); color:var(--ink); }
  main { max-width:560px; margin:0 auto; padding:20px 16px 48px; }
  h1 { font-size:1.5rem; margin:8px 0 4px; }
  h2 { font-size:1.15rem; margin:0 0 8px; }
  p { line-height:1.45; }
  .muted { color:var(--muted); }
  .card { background:var(--card); border:1px solid var(--line);
    border-radius:16px; padding:20px; margin:16px 0; }
  .steps { display:flex; gap:8px; margin:16px 0; }
  .step-dot { flex:1; text-align:center; font-size:.8rem; color:var(--muted);
    padding-top:8px; border-top:4px solid var(--line); }
  .step-dot.active { color:var(--ink); font-weight:700; border-top-color:var(--accent); }
  .step-dot.done { border-top-color:var(--ok); color:var(--ok); }
  label { display:block; font-weight:600; margin:14px 0 6px; }
  input[type=email], input[type=password], input[type=number], input[type=text] {
    width:100%; font-size:1.05rem; padding:14px; border-radius:10px;
    border:1px solid var(--line); background:var(--bg); color:var(--ink); }
  button { font-size:1.05rem; font-weight:700; padding:16px 20px; border:0;
    border-radius:12px; background:var(--accent); color:var(--accent-ink);
    width:100%; margin-top:18px; cursor:pointer; min-height:56px; }
  button.secondary { background:transparent; color:var(--ink);
    border:1px solid var(--line); }
  button:disabled { opacity:.55; }
  .choice { display:flex; gap:12px; align-items:center; border:1px solid var(--line);
    border-radius:12px; padding:16px; margin:10px 0; cursor:pointer; min-height:64px; }
  .choice input { width:24px; height:24px; flex:none; }
  .choice .name { font-weight:700; font-size:1.05rem; }
  .error { background:rgba(179,38,30,.12); border:1px solid var(--err);
    color:var(--err); border-radius:10px; padding:12px 14px; margin:14px 0;
    display:none; line-height:1.4; }
  .big-temp { font-size:4.2rem; font-weight:800; line-height:1; margin:6px 0; }
  .row { display:flex; justify-content:space-between; gap:12px; padding:8px 0;
    border-bottom:1px solid var(--line); }
  .row:last-child { border-bottom:0; }
  .chips { display:flex; flex-wrap:wrap; gap:8px; margin:10px 0 4px; }
  .chip { width:auto; margin:0; padding:12px 14px; min-height:48px;
    background:var(--bg); color:var(--ink); border:1px solid var(--line);
    font-size:.95rem; }
  .two { display:grid; grid-template-columns:1fr 1fr; gap:12px; }
  .toast { position:fixed; left:16px; right:16px; bottom:16px; max-width:528px;
    margin:0 auto; background:var(--ink); color:var(--bg); border-radius:12px;
    padding:16px; display:none; line-height:1.4; z-index:5; }
  footer { color:var(--muted); font-size:.85rem; line-height:1.5; margin-top:24px; }
  .hidden { display:none !important; }
  .unit-toggle { width:auto; margin:0; padding:8px 14px; min-height:40px;
    background:transparent; color:var(--muted); border:1px solid var(--line);
    font-size:.9rem; }
</style>
</head>
<body>
<main>
  <h1>🌡️ Joule Control</h1>
  <p class="muted" id="subtitle">Your sous vide, from your phone.</p>
  <div class="error" id="error"></div>

  <!-- Setup wizard -->
  <section id="wizard" class="hidden">
    <div class="steps">
      <div class="step-dot" id="dot1">1 · Sign in</div>
      <div class="step-dot" id="dot2">2 · Pick Joule</div>
      <div class="step-dot" id="dot3">3 · Set PIN</div>
    </div>

    <div class="card" id="step0">
      <h2>Welcome — 3 steps, about 2 minutes</h2>
      <p>You'll need:</p>
      <p>• Your <strong>Breville+ email and password</strong> (the same ones
         you use in the Breville+ app)<br>
         • Your <strong>Joule plugged in</strong> and connected to
         <strong>Wi-Fi</strong> in the Breville+ app</p>
      <p class="muted">Your password is used once to sign in to Breville and
         is never saved. This app runs in your own Cloudflare account —
         nobody else can reach your Joule.</p>
      <button id="beginBtn">Let's start</button>
    </div>

    <div class="card hidden" id="step1">
      <h2>Step 1 — Sign in to Breville</h2>
      <label for="email">Breville+ email</label>
      <input type="email" id="email" autocomplete="username">
      <label for="password">Breville+ password</label>
      <input type="password" id="password" autocomplete="current-password">
      <button id="loginBtn">Sign in</button>
      <p class="muted">Sent only to Breville, used once, never saved here.</p>
    </div>

    <div class="card hidden" id="step2">
      <h2>Step 2 — Which Joule is yours?</h2>
      <p class="muted">Pick the one this app should control.</p>
      <div id="choices"></div>
      <button id="selectBtn">That's the one</button>
    </div>

    <div class="card hidden" id="step3">
      <h2>Step 3 — Choose an app PIN</h2>
      <p>This PIN (at least 8 characters) unlocks this app on your phone
         and laptop. It's stored scrambled, never in plain text.</p>
      <label for="pin">PIN / password</label>
      <input type="password" id="pin" autocomplete="new-password">
      <label for="pin2">Type it again</label>
      <input type="password" id="pin2" autocomplete="new-password">
      <button id="pinBtn">Finish setup</button>
      <p class="muted">After this, setup locks permanently so nobody else
         can re-point this app at another account. To redo setup later,
         follow the reset steps in the README that came with this app.</p>
    </div>
  </section>

  <!-- Unlock -->
  <section id="unlock" class="hidden">
    <div class="card">
      <h2>Welcome back</h2>
      <p class="muted">Enter your app PIN to control your Joule.</p>
      <label for="unlockPin">PIN / password</label>
      <input type="password" id="unlockPin" autocomplete="current-password">
      <button id="unlockBtn">Unlock</button>
    </div>
  </section>

  <!-- Control -->
  <section id="control" class="hidden">
    <div class="card">
      <div style="display:flex;justify-content:space-between;align-items:start">
        <div>
          <h2 id="applianceName">Joule</h2>
          <div class="muted" id="applianceMeta"></div>
        </div>
        <button class="unit-toggle" id="unitBtn">Show °C</button>
      </div>
      <div class="big-temp" id="bathTemp">--</div>
      <div class="row"><span class="muted">Status</span><strong id="stepLabel">Checking…</strong></div>
      <div class="row"><span class="muted">Target</span><strong id="setPoint">--</strong></div>
      <div class="row"><span class="muted">Time left</span><strong id="timeLeft">--</strong></div>
      <div class="row"><span class="muted">Online</span><strong id="online">--</strong></div>
      <p class="muted" id="updated" style="font-size:.85rem"></p>
      <button class="secondary" id="refreshBtn">Refresh now</button>
    </div>

    <div class="card">
      <h2>Start a cook</h2>
      <div class="chips" id="presets"></div>
      <label for="tempF">Temperature (°F)</label>
      <input type="number" id="tempF" inputmode="decimal" min="68" max="210" step="0.5" value="135">
      <div class="two">
        <div><label for="hours">Hours</label>
          <input type="number" id="hours" inputmode="numeric" min="0" max="72" value="1"></div>
        <div><label for="mins">Minutes</label>
          <input type="number" id="mins" inputmode="numeric" min="0" max="59" value="0"></div>
      </div>
      <label style="font-weight:400">
        <input type="checkbox" id="hold" style="width:22px;height:22px;vertical-align:-4px">
        Just hold the temperature (no timer)
      </label>
      <button id="startBtn">Start cook</button>
      <button class="secondary" id="stopBtn">Stop cook</button>
      <p class="muted">Starting replaces any cook already running.</p>
    </div>

    <button class="secondary" id="logoutBtn">Lock app</button>
  </section>

  <footer>
    Food safety: low temperatures need enough time to pasteurize, and
    some foods aren't safe at the lowest settings — especially for
    pregnant people, young kids, older folks, or anyone with a weakened
    immune system. When in doubt, check a trusted sous vide time/temp
    chart. This app uses Breville's unofficial cloud (the same one the
    Breville+ app uses), so it may break if Breville changes it.
    <div id="firmware" style="margin-top:8px"></div>
  </footer>
</main>
<div class="toast" id="toast"></div>

<script>
"use strict";
const $ = (id) => document.getElementById(id);
let unit = localStorage.getItem("unit") || "F";
let lastStatus = null;
let refreshTimer = null;
let countdownTimer = null;
let remainingAtFetch = null;
let fetchedAtMs = null;

async function api(path, body) {
  const opts = { headers: { "X-App": "1" } };
  if (body !== undefined) {
    opts.method = "POST";
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  const resp = await fetch(path, opts);
  let data = null;
  try { data = await resp.json(); } catch (e) { /* ignore */ }
  if (!resp.ok || !data || data.ok !== true) {
    throw new Error((data && data.error) ||
      "Something went wrong. Check your connection and try again.");
  }
  return data;
}
function showError(msg) {
  const el = $("error");
  el.textContent = msg || "";
  el.style.display = msg ? "block" : "none";
  if (msg) window.scrollTo({ top: 0, behavior: "smooth" });
}
function toast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.style.display = "block";
  setTimeout(() => { el.style.display = "none"; }, 6000);
}
function busy(btn, on, label) {
  btn.disabled = on;
  if (label) btn.textContent = label;
}
function show(id) {
  for (const s of ["wizard", "unlock", "control"]) {
    $(s).classList.toggle("hidden", s !== id);
  }
}
function wizardStep(n) {
  show("wizard");
  for (const i of [0, 1, 2, 3]) {
    $("step" + i).classList.toggle("hidden", i !== n);
  }
  for (const i of [1, 2, 3]) {
    const dot = $("dot" + i);
    dot.className = "step-dot" + (i === n ? " active" : i < n ? " done" : "");
  }
  showError("");
}

// --- Wizard ---
$("beginBtn").onclick = () => wizardStep(1);
$("loginBtn").onclick = async () => {
  const btn = $("loginBtn");
  busy(btn, true, "Signing in…"); showError("");
  try {
    const data = await api("/setup/login", {
      email: $("email").value.trim(), password: $("password").value,
    });
    $("password").value = "";
    const box = $("choices");
    box.innerHTML = "";
    for (const a of data.appliances) {
      const label = document.createElement("label");
      label.className = "choice";
      const radio = document.createElement("input");
      radio.type = "radio"; radio.name = "appliance"; radio.value = a.index;
      radio.disabled = !a.supported;
      const text = document.createElement("span");
      const name = document.createElement("div");
      name.className = "name"; name.textContent = a.name;
      const meta = document.createElement("div");
      meta.className = "muted";
      meta.textContent = a.modelName + " · serial …" + a.serialLast4 +
        (a.supported ? "" : " · not supported by this app");
      text.append(name, meta);
      label.append(radio, text);
      box.append(label);
    }
    const first = box.querySelector("input:not(:disabled)");
    if (first) first.checked = true;
    wizardStep(2);
  } catch (e) { showError(e.message); }
  busy(btn, false, "Sign in");
};
$("selectBtn").onclick = async () => {
  const picked = document.querySelector("input[name=appliance]:checked");
  if (!picked) { showError("Pick your Joule from the list first."); return; }
  const btn = $("selectBtn");
  busy(btn, true, "Saving…"); showError("");
  try {
    await api("/setup/select", { index: Number(picked.value) });
    wizardStep(3);
  } catch (e) { showError(e.message); }
  busy(btn, false, "That's the one");
};
$("pinBtn").onclick = async () => {
  const pin = $("pin").value;
  if (pin.length < 8) { showError("Choose a PIN/password of at least 8 characters."); return; }
  if (pin !== $("pin2").value) { showError("Those two PINs don't match. Try again."); return; }
  const btn = $("pinBtn");
  busy(btn, true, "Finishing…"); showError("");
  try {
    await api("/setup/pin", { pin });
    toast("Setup done! This app is now locked to your Joule.");
    enterControl();
  } catch (e) { showError(e.message); }
  busy(btn, false, "Finish setup");
};

// --- Unlock ---
$("unlockBtn").onclick = async () => {
  const btn = $("unlockBtn");
  busy(btn, true, "Unlocking…"); showError("");
  try {
    await api("/api/login", { pin: $("unlockPin").value });
    $("unlockPin").value = "";
    enterControl();
  } catch (e) { showError(e.message); }
  busy(btn, false, "Unlock");
};
$("unlockPin").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("unlockBtn").click();
});
$("logoutBtn").onclick = async () => {
  try { await api("/api/logout", {}); } catch (e) { /* lock anyway */ }
  clearInterval(refreshTimer); clearInterval(countdownTimer);
  show("unlock");
};

// --- Control ---
const PRESETS = [
  [125, "Rare steak"], [131, "Med-rare steak"], [135, "Medium steak"],
  [140, "Pork / salmon"], [145, "Chicken (juicy)"], [165, "Chicken (firm)"],
];
for (const [temp, label] of PRESETS) {
  const chip = document.createElement("button");
  chip.className = "chip";
  chip.textContent = temp + "°F · " + label;
  chip.onclick = () => { $("tempF").value = temp; };
  $("presets").append(chip);
}
function fmtTemp(pair) {
  if (!pair) return "--";
  return unit === "F"
    ? pair.fahrenheit.toFixed(1) + "°F"
    : pair.celsius.toFixed(1) + "°C";
}
function fmtRemaining(seconds) {
  if (seconds == null) return "--";
  if (seconds <= 0) return "0:00";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  return (h > 0 ? h + ":" : "") + mm + ":" + String(s).padStart(2, "0");
}
function renderStatus(st) {
  lastStatus = st;
  $("applianceName").textContent = st.applianceName;
  $("applianceMeta").textContent =
    st.modelName + " · serial …" + st.serialLast4;
  $("bathTemp").textContent = fmtTemp(st.bathTemp);
  $("setPoint").textContent = fmtTemp(st.setPoint);
  $("stepLabel").textContent = st.programStepLabel || "Unknown";
  $("online").textContent = st.online === null ? "--" : st.online ? "Yes" : "No";
  $("updated").textContent = "Updated " +
    new Date(st.fetchedAt).toLocaleTimeString() +
    " · refreshes every 20 seconds";
  $("firmware").textContent = st.firmware ? "Firmware " + st.firmware : "";
  remainingAtFetch = st.timeRemainingSeconds;
  fetchedAtMs = Date.now();
  tickCountdown();
}
function tickCountdown() {
  if (remainingAtFetch == null || fetchedAtMs == null) {
    $("timeLeft").textContent = "--"; return;
  }
  const elapsed = (Date.now() - fetchedAtMs) / 1000;
  $("timeLeft").textContent =
    fmtRemaining(Math.max(0, remainingAtFetch - elapsed));
}
async function refreshStatus(quiet) {
  try {
    const st = await api("/api/status");
    renderStatus(st);
    if (!quiet) showError("");
  } catch (e) {
    if (!quiet) showError(e.message);
    else $("stepLabel").textContent = "Couldn't reach Joule";
  }
}
function enterControl() {
  show("control"); showError("");
  $("unitBtn").textContent = unit === "F" ? "Show °C" : "Show °F";
  refreshStatus(false);
  clearInterval(refreshTimer); clearInterval(countdownTimer);
  refreshTimer = setInterval(() => refreshStatus(true), 20000);
  countdownTimer = setInterval(tickCountdown, 1000);
}
$("refreshBtn").onclick = async () => {
  const btn = $("refreshBtn");
  busy(btn, true, "Checking…");
  await refreshStatus(false);
  busy(btn, false, "Refresh now");
};
$("unitBtn").onclick = () => {
  unit = unit === "F" ? "C" : "F";
  localStorage.setItem("unit", unit);
  $("unitBtn").textContent = unit === "F" ? "Show °C" : "Show °F";
  if (lastStatus) renderStatus(lastStatus);
};
$("startBtn").onclick = async () => {
  const tempF = Number($("tempF").value);
  const hold = $("hold").checked;
  const minutes = Number($("hours").value || 0) * 60 + Number($("mins").value || 0);
  if (!tempF) { showError("Enter a temperature first."); return; }
  if (!hold && (!minutes || minutes < 1)) {
    showError("Enter a cook time, or tick Hold."); return;
  }
  const when = hold ? "and hold it there"
    : "for " + Math.floor(minutes / 60) + "h " + (minutes % 60) + "m";
  if (!confirm("Start your Joule at " + tempF + "°F " + when +
      "? This replaces any cook already running.")) return;
  const btn = $("startBtn");
  busy(btn, true, "Starting…"); showError("");
  try {
    const data = await api("/api/start", { tempF, minutes, hold });
    toast("Started at " + data.tempF + "°F" +
      (data.hold ? ", holding." : ". Timer " +
        (data.timerArmed ? "will count at temperature." :
         "starts when food goes in.")));
    setTimeout(() => refreshStatus(true), 3000);
  } catch (e) { showError(e.message); }
  busy(btn, false, "Start cook");
};
$("stopBtn").onclick = async () => {
  if (!confirm("Stop the cook now?")) return;
  const btn = $("stopBtn");
  busy(btn, true, "Stopping…"); showError("");
  try {
    await api("/api/stop", {});
    toast("Cook stopped.");
    setTimeout(() => refreshStatus(true), 3000);
  } catch (e) { showError(e.message); }
  busy(btn, false, "Stop cook");
};

// --- Boot ---
(async () => {
  try {
    const state = await api("/api/state");
    if (!state.configured) wizardStep(0);
    else if (state.authed) enterControl();
    else show("unlock");
  } catch (e) {
    showError("Couldn't load the app state. " + e.message);
    show("unlock");
  }
})();
</script>
</body>
</html>`;

// --- Router ---------------------------------------------------------------------------
export default {
  async fetch(request, env) {
    try {
      if (!env.RELAY_KV) {
        return fail(500,
          "This app needs its KV storage bound as RELAY_KV. " +
          "See the README that came with this app.");
      }
      const url = new URL(request.url);
      const path = url.pathname.replace(/\/+$/, "") || "/";
      const method = request.method;

      if (path === "/" && method === "GET") {
        return new Response(PAGE, {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }

      const config = await getConfig(env);

      if (path === "/api/state" && method === "GET") {
        const authed = await hasSession(request, config);
        return json({
          ok: true,
          configured: Boolean(config),
          authed,
          appliance: authed && config ? {
            name: config.appliance.name,
            modelName: MODEL_NAMES[config.appliance.model],
            serialLast4: String(config.appliance.serial).slice(-4),
          } : null,
        });
      }

      if (path.startsWith("/setup/")) {
        if (method !== "POST") return fail(405, "Use POST.");
        requireAppHeader(request);
        if (config) return fail(410, "Setup is already finished and locked.");
        if (path === "/setup/login") return await handleSetupLogin(request, env);
        if (path === "/setup/select") return await handleSetupSelect(request, env);
        if (path === "/setup/pin") return await handleSetupPin(request, env);
        return fail(404, "Not found.");
      }

      if (path === "/api/login" && method === "POST") {
        requireAppHeader(request);
        if (!config) return fail(400, "Setup isn't finished yet.");
        return await handlePinLogin(request, env, config);
      }
      if (path === "/api/logout" && method === "POST") {
        requireAppHeader(request);
        return json({ ok: true }, 200, {
          "Set-Cookie":
            "session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0",
        });
      }

      if (path === "/api/status" || path === "/api/start" || path === "/api/stop") {
        if (!config) return fail(400, "Setup isn't finished yet.");
        if (!(await hasSession(request, config))) {
          return fail(401, "Unlock the app with your PIN first.");
        }
        if (path === "/api/status") {
          if (method !== "GET") return fail(405, "Use GET.");
          return await handleStatus(env, config);
        }
        if (method !== "POST") return fail(405, "Use POST.");
        requireAppHeader(request);
        if (path === "/api/start") return await handleStart(request, env, config);
        return await handleStop(env, config);
      }

      return fail(404, "Not found.");
    } catch (err) {
      if (err instanceof AppError) return fail(err.status, err.message);
      return fail(500, "App error. Try again; if it keeps happening, check the Worker logs in Cloudflare.");
    }
  },
};
