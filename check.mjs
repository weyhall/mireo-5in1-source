#!/usr/bin/env node
/**
 * Mireo Open Source API v1 — Zero-dependency Contract Validator (Node 18+)
 *
 * Validates:
 * - .mireosource schema & baseURL format (http:// and https:// both supported)
 * - Auth modes: none, bearer, apiKey, password (/v1/auth/login + /v1/auth/refresh), oauth2 discovery
 * - L1 Core: manifest, track search, stream resolution + HTTP Range 206 + credential isolation
 * - L2 Read: lyrics, chorus, albums, artists, playlists, discover (cursor loop check), charts, radio, artwork
 * - L3 Write: playlist CRUD + reorder + 409 conflict (cleans up temp data), favorites sync, idempotent scrobble
 */

import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import process from "node:process";

const ALLOWED_AUTH_METHODS = new Set(["none", "bearer", "apiKey", "password", "oauth2"]);

const ALLOWED_DISCOVERY_SECTIONS = new Set([
  "hotSongs",
  "soaringSongs",
  "newSongs",
  "recommendedSongs",
  "playlists",
  "newAlbums",
  "topAlbums",
  "topArtists",
  "randomSongs",
  "librarySongs",
  "libraryAlbums",
  "libraryArtists",
  "libraryGenres",
  "recentlyAddedAlbums",
  "frequentAlbums",
]);

const ALLOWED_CHART_KINDS = new Set([
  "official",
  "regional",
  "specialty",
  "genre",
  "global",
  "more",
  "custom",
]);

const ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const QUALITY_PATTERN = /^[A-Za-z0-9._-]{1,32}$/;

const results = [];

function pass(name, detail = "") {
  results.push({ level: "PASS", name, detail });
  console.log(`  [PASS] ${name}${detail ? ` — ${detail}` : ""}`);
}

function warn(name, detail = "") {
  results.push({ level: "WARN", name, detail });
  console.log(`  [WARN] ${name}${detail ? ` — ${detail}` : ""}`);
}

function fail(name, detail = "") {
  results.push({ level: "FAIL", name, detail });
  console.error(`  [FAIL] ${name}${detail ? ` — ${detail}` : ""}`);
}

function parseArgs(argv) {
  const args = {
    config: null,
    baseUrl: null,
    authType: null,
    token: "",
    username: "",
    password: "",
    query: "a",
    skipWrite: false,
    timeoutMs: 15000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = argv[i + 1];
    switch (flag) {
      case "--config":
        args.config = next;
        i += 1;
        break;
      case "--base-url":
        args.baseUrl = next;
        i += 1;
        break;
      case "--auth-type":
        args.authType = next;
        i += 1;
        break;
      case "--token":
        args.token = next ?? "";
        i += 1;
        break;
      case "--username":
        args.username = next ?? "";
        i += 1;
        break;
      case "--password":
        args.password = next ?? "";
        i += 1;
        break;
      case "--query":
        args.query = next ?? "a";
        i += 1;
        break;
      case "--skip-write":
        args.skipWrite = true;
        break;
      case "--timeout":
        args.timeoutMs = Number(next) || 15000;
        i += 1;
        break;
      case "-h":
      case "--help":
        console.log(
          [
            "Mireo Open Source API v1 Contract Validator",
            "",
            "Options:",
            "  --config <path>      Path to a .mireosource JSON file",
            "  --base-url <url>     Base URL of the server (http:// or https://, overrides config)",
            "  --auth-type <type>   none | bearer | apiKey | password | oauth2",
            "  --token <secret>     Token / API key (for bearer, apiKey, or pre-obtained oauth2 token)",
            "  --username <user>    Username (for --auth-type password)",
            "  --password <pass>    Password (for --auth-type password)",
            "  --query <keyword>    Search query expected to match >= 1 track (default: a)",
            "  --skip-write         Skip L3 write endpoint tests (playlists, favorites, scrobble)",
            "  --timeout <ms>       Per-request timeout in ms (default: 15000)",
          ].join("\n")
        );
        process.exit(0);
      default:
        console.error(`Unknown argument: ${flag}`);
        process.exit(2);
    }
  }
  return args;
}

function validateConfigObject(cfg) {
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
    fail(".mireosource format", "root must be a JSON object");
    return false;
  }
  let ok = true;
  if (cfg.schema !== "mireo.source.v1") {
    fail(".mireosource schema", `expected "mireo.source.v1", got ${JSON.stringify(cfg.schema)}`);
    ok = false;
  }
  if (typeof cfg.name !== "string" || cfg.name.trim().length === 0 || cfg.name.length > 100) {
    fail(".mireosource name", "name must be a non-empty string (<= 100 chars)");
    ok = false;
  }
  if (typeof cfg.baseURL !== "string" || cfg.baseURL.length === 0) {
    fail(".mireosource baseURL", "baseURL must be a non-empty URL string");
    ok = false;
  }
  if (cfg.auth !== undefined) {
    if (!cfg.auth || typeof cfg.auth !== "object" || !ALLOWED_AUTH_METHODS.has(cfg.auth.type)) {
      fail(".mireosource auth", 'auth.type must be one of "none", "bearer", "apiKey", "password", "oauth2"');
      ok = false;
    }
    if ("password" in cfg.auth) {
      fail(".mireosource auth security", "plaintext password must not be stored in .mireosource files");
      ok = false;
    }
  }
  if (ok) {
    pass(".mireosource schema validation", `name="${cfg.name}", auth.type=${cfg.auth?.type ?? "(auto-discover)"}`);
  }
  return ok;
}

function buildUrl(baseUrl, relativePath, query = {}) {
  const normalizedBase = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
  const normalizedPath = relativePath.startsWith("/") ? relativePath : `/${relativePath}`;
  const url = new URL(`${normalizedBase}${normalizedPath}`);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }
  return url;
}

function makeAuthHeaders(authType, token) {
  if ((authType === "bearer" || authType === "password" || authType === "oauth2") && token) {
    return { Authorization: `Bearer ${token}` };
  }
  if (authType === "apiKey" && token) {
    return { "X-API-Key": token };
  }
  return {};
}

async function fetchNoRedirect(url, { method = "GET", headers = {}, body = undefined, timeoutMs = 15000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const reqHeaders = {
      Accept: "application/json",
      "User-Agent": "MireoContractValidator/1.0",
      ...headers,
    };
    let serialized;
    if (body !== undefined) {
      reqHeaders["Content-Type"] = "application/json; charset=utf-8";
      serialized = JSON.stringify(body);
    }
    return await fetch(url, {
      method,
      headers: reqHeaders,
      body: serialized,
      redirect: "manual",
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function requestJson(
  name,
  url,
  { method = "GET", headers = {}, body = undefined, timeoutMs = 15000, expectedStatuses = [200] } = {}
) {
  let res;
  try {
    res = await fetchNoRedirect(url, { method, headers, body, timeoutMs });
  } catch (err) {
    fail(name, `network error: ${err.message}`);
    return null;
  }

  if (res.status >= 300 && res.status < 400) {
    fail(name, `HTTP ${res.status} redirect is forbidden (Mireo disables redirects to protect credentials)`);
    return null;
  }

  if (!expectedStatuses.includes(res.status)) {
    const preview = (await res.text().catch(() => "")).slice(0, 200);
    fail(name, `expected HTTP ${expectedStatuses.join("/")}, got ${res.status} ${preview}`);
    return null;
  }

  if (res.status === 204) {
    return { status: 204, json: null, headers: res.headers };
  }

  const text = await res.text();
  if (Buffer.byteLength(text, "utf8") > 4 * 1024 * 1024) {
    fail(name, "response body exceeds Mireo's 4 MB safety limit");
    return null;
  }

  if (!text.trim()) {
    return { status: res.status, json: null, headers: res.headers };
  }

  try {
    return { status: res.status, json: JSON.parse(text), headers: res.headers };
  } catch (err) {
    fail(name, `invalid JSON response: ${err.message}`);
    return null;
  }
}

function validateTrack(track, contextLabel) {
  if (!track || typeof track !== "object") {
    fail(contextLabel, "track entry must be an object");
    return false;
  }
  if (typeof track.id !== "string" || track.id.trim().length === 0) {
    fail(contextLabel, "track.id must be a non-empty string");
    return false;
  }
  if (/^https?:\/\//i.test(track.id)) {
    warn(contextLabel, `track.id looks like a URL ("${track.id.slice(0, 40)}..."); IDs should be stable opaque keys`);
  }
  if (typeof track.title !== "string" || track.title.trim().length === 0) {
    fail(contextLabel, `track ${track.id} missing non-empty title`);
    return false;
  }
  if (track.duration !== undefined && track.duration !== null && (typeof track.duration !== "number" || track.duration < 0)) {
    fail(contextLabel, `track ${track.id} duration must be a non-negative number or null`);
    return false;
  }
  return true;
}

async function checkArtworkIfProtected(artworkUrl, baseUrl, authHeaders, timeoutMs, checkedSet) {
  if (typeof artworkUrl !== "string" || !artworkUrl.startsWith("/v1/artwork/")) return;
  if (checkedSet.has(artworkUrl)) return;
  checkedSet.add(artworkUrl);

  const url = buildUrl(baseUrl, artworkUrl);
  let res;
  try {
    res = await fetchNoRedirect(url, {
      headers: { Accept: "image/*", ...authHeaders },
      timeoutMs,
    });
  } catch (err) {
    fail(`Protected artwork (${artworkUrl})`, `network error: ${err.message}`);
    return;
  }
  if (res.status >= 300 && res.status < 400) {
    fail(`Protected artwork (${artworkUrl})`, `HTTP ${res.status} redirect is forbidden`);
    return;
  }
  const contentType = res.headers.get("content-type") ?? "";
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (res.status === 200 && contentType.startsWith("image/") && bytes.length > 0) {
    pass(`Protected artwork (${artworkUrl})`, `${contentType}, ${bytes.length} bytes`);
  } else {
    fail(`Protected artwork (${artworkUrl})`, `status=${res.status}, content-type=${contentType}, bytes=${bytes.length}`);
  }
}

async function runL3WriteTests(ch, baseUrl, authHeaders, sampleTrack, timeoutMs) {
  const caps = ch.capabilities ?? {};
  const hasAnyWrite = Boolean(caps.writePlaylists || caps.syncFavorites || caps.scrobble);
  if (!hasAnyWrite) return;

  console.log(`\n[4] Channel "${ch.id}" — L3 Bidirectional Write & Sync`);

  if (caps.writePlaylists) {
    const listRes = await requestJson(
      `List user playlists (${ch.id})`,
      buildUrl(baseUrl, `/v1/channels/${encodeURIComponent(ch.id)}/user/playlists`),
      { headers: authHeaders, timeoutMs }
    );
    if (listRes && Array.isArray(listRes.json?.playlists)) {
      pass(`List user playlists (${ch.id})`, `${listRes.json.playlists.length} playlist(s)`);
    } else if (listRes) {
      fail(`List user playlists (${ch.id})`, "playlists must be an array");
    }

    const tempTitle = `Mireo Check ${crypto.randomBytes(3).toString("hex")}`;
    const initialTracks = sampleTrack ? [sampleTrack.id] : [];
    const createdRes = await requestJson(
      `Create playlist (${ch.id})`,
      buildUrl(baseUrl, `/v1/channels/${encodeURIComponent(ch.id)}/playlists`),
      {
        method: "POST",
        headers: { ...authHeaders, "Idempotency-Key": crypto.randomUUID() },
        body: { title: tempTitle, description: "Temporary contract test playlist", trackIds: initialTracks },
        timeoutMs,
        expectedStatuses: [200, 201],
      }
    );

    const created = createdRes?.json;
    if (created?.id) {
      pass(`Create playlist (${ch.id})`, `id=${created.id}, version=${created.version ?? "none"}`);

      // Test optimistic concurrency conflict when version is provided
      if (created.version) {
        const conflictRes = await requestJson(
          `Playlist 409 conflict guard (${ch.id})`,
          buildUrl(baseUrl, `/v1/channels/${encodeURIComponent(ch.id)}/playlists/${encodeURIComponent(created.id)}`),
          {
            method: "PATCH",
            headers: { ...authHeaders, "If-Match": "stale-version-mismatch" },
            body: { title: `${tempTitle} Stale` },
            timeoutMs,
            expectedStatuses: [409],
          }
        );
        if (conflictRes) {
          pass(`Playlist 409 conflict guard (${ch.id})`, "stale If-Match correctly rejected with 409");
        }
      }

      // Rename playlist
      const patchHeaders = created.version ? { ...authHeaders, "If-Match": created.version } : authHeaders;
      const renamedRes = await requestJson(
        `Update playlist (${ch.id})`,
        buildUrl(baseUrl, `/v1/channels/${encodeURIComponent(ch.id)}/playlists/${encodeURIComponent(created.id)}`),
        {
          method: "PATCH",
          headers: patchHeaders,
          body: { title: `${tempTitle} Renamed` },
          timeoutMs,
        }
      );
      let currentVersion = renamedRes?.json?.version ?? created.version;
      if (renamedRes?.json?.title === `${tempTitle} Renamed`) {
        pass(`Update playlist (${ch.id})`, `version=${currentVersion ?? "none"}`);
      }

      if (sampleTrack) {
        // Add track
        const addRes = await requestJson(
          `Add playlist track (${ch.id})`,
          buildUrl(baseUrl, `/v1/channels/${encodeURIComponent(ch.id)}/playlists/${encodeURIComponent(created.id)}/tracks`),
          {
            method: "POST",
            headers: {
              ...authHeaders,
              ...(currentVersion ? { "If-Match": currentVersion } : {}),
              "Idempotency-Key": crypto.randomUUID(),
            },
            body: { trackIds: [sampleTrack.id] },
            timeoutMs,
          }
        );
        currentVersion = addRes?.json?.version ?? currentVersion;
        if (addRes) pass(`Add playlist track (${ch.id})`, `trackCount=${addRes.json?.trackCount ?? "?"}`);

        // Reorder tracks
        const reorderRes = await requestJson(
          `Reorder playlist tracks (${ch.id})`,
          buildUrl(baseUrl, `/v1/channels/${encodeURIComponent(ch.id)}/playlists/${encodeURIComponent(created.id)}/tracks/order`),
          {
            method: "PUT",
            headers: { ...authHeaders, ...(currentVersion ? { "If-Match": currentVersion } : {}) },
            body: { trackIds: [sampleTrack.id], expectedVersion: currentVersion ?? null },
            timeoutMs,
          }
        );
        currentVersion = reorderRes?.json?.version ?? currentVersion;
        if (reorderRes) pass(`Reorder playlist tracks (${ch.id})`, `version=${currentVersion ?? "none"}`);

        // Remove track
        const removeRes = await requestJson(
          `Remove playlist track (${ch.id})`,
          buildUrl(baseUrl, `/v1/channels/${encodeURIComponent(ch.id)}/playlists/${encodeURIComponent(created.id)}/tracks`),
          {
            method: "DELETE",
            headers: { ...authHeaders, ...(currentVersion ? { "If-Match": currentVersion } : {}) },
            body: { trackIds: [sampleTrack.id] },
            timeoutMs,
          }
        );
        currentVersion = removeRes?.json?.version ?? currentVersion;
        if (removeRes) pass(`Remove playlist track (${ch.id})`, `trackCount=${removeRes.json?.trackCount ?? "?"}`);
      }

      // Clean up temporary playlist
      const delRes = await requestJson(
        `Delete playlist cleanup (${ch.id})`,
        buildUrl(baseUrl, `/v1/channels/${encodeURIComponent(ch.id)}/playlists/${encodeURIComponent(created.id)}`),
        {
          method: "DELETE",
          headers: { ...authHeaders, ...(currentVersion ? { "If-Match": currentVersion } : {}) },
          timeoutMs,
          expectedStatuses: [200, 204],
        }
      );
      if (delRes) pass(`Delete playlist cleanup (${ch.id})`, `cleaned up ${created.id}`);
    }
  }

  if (caps.syncFavorites && sampleTrack) {
    const putFav = await requestJson(
      `Add favorite (${ch.id})`,
      buildUrl(baseUrl, `/v1/channels/${encodeURIComponent(ch.id)}/user/favorites/track/${encodeURIComponent(sampleTrack.id)}`),
      { method: "PUT", headers: authHeaders, timeoutMs, expectedStatuses: [200, 204] }
    );
    if (putFav) pass(`Add favorite (${ch.id})`, `track:${sampleTrack.id}`);

    const listFav = await requestJson(
      `List favorites (${ch.id})`,
      buildUrl(baseUrl, `/v1/channels/${encodeURIComponent(ch.id)}/user/favorites`, { kind: "track" }),
      { headers: authHeaders, timeoutMs }
    );
    if (listFav && Array.isArray(listFav.json?.items)) {
      const found = listFav.json.items.some((e) => e.kind === "track" && e.itemId === sampleTrack.id);
      if (found) pass(`List favorites (${ch.id})`, "newly favorited track returned in list");
      else fail(`List favorites (${ch.id})`, `track:${sampleTrack.id} not found after PUT`);
    }

    const delFav = await requestJson(
      `Remove favorite cleanup (${ch.id})`,
      buildUrl(baseUrl, `/v1/channels/${encodeURIComponent(ch.id)}/user/favorites/track/${encodeURIComponent(sampleTrack.id)}`),
      { method: "DELETE", headers: authHeaders, timeoutMs, expectedStatuses: [200, 204] }
    );
    if (delFav) pass(`Remove favorite cleanup (${ch.id})`, `cleaned up track:${sampleTrack.id}`);
  }

  if (caps.scrobble && sampleTrack) {
    const scrobbleEventId = crypto.randomUUID();
    const payload = {
      eventId: scrobbleEventId,
      trackId: sampleTrack.id,
      eventType: "scrobble",
      startedAt: new Date().toISOString(),
      playedSeconds: sampleTrack.duration ?? 30,
      duration: sampleTrack.duration ?? 30,
      quality: ch.qualities[0],
    };
    const first = await requestJson(
      `Scrobble event (${ch.id})`,
      buildUrl(baseUrl, `/v1/channels/${encodeURIComponent(ch.id)}/playback/events`),
      { method: "POST", headers: authHeaders, body: payload, timeoutMs, expectedStatuses: [200, 202] }
    );
    if (first?.json?.accepted === true) {
      pass(`Scrobble event (${ch.id})`, `accepted=true, deduplicated=${Boolean(first.json.deduplicated)}`);
    } else if (first) {
      fail(`Scrobble event (${ch.id})`, "expected { accepted: true }");
    }

    // Re-send same eventId to verify idempotency
    const duplicate = await requestJson(
      `Scrobble idempotency (${ch.id})`,
      buildUrl(baseUrl, `/v1/channels/${encodeURIComponent(ch.id)}/playback/events`),
      { method: "POST", headers: authHeaders, body: payload, timeoutMs, expectedStatuses: [200, 202] }
    );
    if (duplicate?.json?.accepted === true) {
      if (duplicate.json.deduplicated === true) {
        pass(`Scrobble idempotency (${ch.id})`, "duplicate eventId deduplicated=true");
      } else {
        warn(`Scrobble idempotency (${ch.id})`, "server accepted replay but did not set deduplicated=true");
      }
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  console.log("Mireo Open Source API v1 — Contract Check");
  console.log("==========================================");

  let baseUrl = args.baseUrl;
  let authType = args.authType;
  let token = args.token;
  let username = args.username;
  const password = args.password;

  if (args.config) {
    const raw = await readFile(args.config, "utf8");
    const cfg = JSON.parse(raw);
    if (!validateConfigObject(cfg)) {
      summarizeAndExit();
    }
    baseUrl = baseUrl ?? cfg.baseURL;
    authType = authType ?? cfg.auth?.type ?? "none";
    token = token || cfg.auth?.token || "";
    username = username || cfg.auth?.username || "";
  }
  authType = authType ?? "none";

  if (!baseUrl) {
    console.error("Error: provide --config <path> or --base-url <url>. Run with --help for usage.");
    process.exit(2);
  }

  let parsedBase;
  try {
    parsedBase = new URL(baseUrl);
  } catch {
    fail("Base URL validation", `invalid URL: ${baseUrl}`);
    summarizeAndExit();
  }

  if (parsedBase.username || parsedBase.password || parsedBase.search || parsedBase.hash) {
    fail("Base URL validation", "baseURL must not include credentials, query string, or fragment");
    summarizeAndExit();
  }

  if (parsedBase.protocol === "http:" || parsedBase.protocol === "https:") {
    pass("Base URL & Transport", `${parsedBase.href} (${parsedBase.protocol.slice(0, -1).toUpperCase()})`);
  } else {
    fail("Base URL validation", `unsupported scheme "${parsedBase.protocol}" (expected http: or https:)`);
    summarizeAndExit();
  }

  if (!ALLOWED_AUTH_METHODS.has(authType)) {
    fail("Auth config", `unsupported authType "${authType}"`);
    summarizeAndExit();
  }

  // 0. Authentication flow & discovery
  let sessionRefreshToken = null;
  if (authType === "password") {
    console.log("\n[0] Authentication — Password Login & Refresh");
    const preManifest = await requestJson("Pre-login GET /v1/manifest", buildUrl(baseUrl, "/v1/manifest"), {
      timeoutMs: args.timeoutMs,
    });
    if (preManifest) {
      const methods = preManifest.json?.auth?.methods ?? [];
      if (Array.isArray(methods) && methods.includes("password")) {
        pass("Pre-login manifest discovery", `auth.methods=${JSON.stringify(methods)}`);
      } else {
        warn("Pre-login manifest discovery", `expected auth.methods to include "password", got ${JSON.stringify(methods)}`);
      }
    }

    if (!username || !password) {
      fail("Password credentials", "provide --username and --password for --auth-type password");
      summarizeAndExit();
    }

    const badLogin = await requestJson("Invalid password rejection", buildUrl(baseUrl, "/v1/auth/login"), {
      method: "POST",
      body: { username, password: `${password}_wrong_${crypto.randomBytes(3).toString("hex")}` },
      timeoutMs: args.timeoutMs,
      expectedStatuses: [401],
    });
    if (badLogin) pass("Invalid password rejection", "wrong password rejected with 401");

    const loginRes = await requestJson("POST /v1/auth/login", buildUrl(baseUrl, "/v1/auth/login"), {
      method: "POST",
      body: { username, password, deviceId: "mireo-validator", deviceName: "Mireo Contract Check" },
      timeoutMs: args.timeoutMs,
    });
    if (!loginRes?.json?.accessToken) {
      fail("POST /v1/auth/login", "response must include non-empty accessToken");
      summarizeAndExit();
    }
    token = loginRes.json.accessToken;
    sessionRefreshToken = loginRes.json.refreshToken ?? null;
    pass("POST /v1/auth/login", `received accessToken${sessionRefreshToken ? " + refreshToken" : ""}`);

    if (sessionRefreshToken) {
      const refreshRes = await requestJson("POST /v1/auth/refresh", buildUrl(baseUrl, "/v1/auth/refresh"), {
        method: "POST",
        body: { refreshToken: sessionRefreshToken },
        timeoutMs: args.timeoutMs,
      });
      if (refreshRes?.json?.accessToken) {
        token = refreshRes.json.accessToken;
        sessionRefreshToken = refreshRes.json.refreshToken ?? sessionRefreshToken;
        pass("POST /v1/auth/refresh", "successfully rotated accessToken");
      } else {
        fail("POST /v1/auth/refresh", "refresh response missing accessToken");
      }
    }
  }

  const authHeaders = makeAuthHeaders(authType, token);
  const checkedArtwork = new Set();

  // 1. L1: GET /v1/manifest
  console.log("\n[1] L1 Core — Manifest");
  const manifestRes = await requestJson("GET /v1/manifest", buildUrl(baseUrl, "/v1/manifest"), {
    headers: authHeaders,
    timeoutMs: args.timeoutMs,
  });
  if (!manifestRes) summarizeAndExit();

  const manifest = manifestRes.json;
  if (manifest.protocolVersion !== "1.0") {
    fail("Manifest protocolVersion", `expected "1.0", got ${JSON.stringify(manifest.protocolVersion)}`);
  } else {
    pass("Manifest protocolVersion", '"1.0"');
  }

  if (
    !manifest.service ||
    typeof manifest.service.id !== "string" ||
    !ID_PATTERN.test(manifest.service.id) ||
    typeof manifest.service.name !== "string" ||
    !manifest.service.name.trim()
  ) {
    fail("Manifest service", "service.id (^[A-Za-z0-9._-]{1,64}$) and non-empty service.name are required");
  } else {
    pass("Manifest service", `${manifest.service.name} (${manifest.service.id})`);
  }

  if (manifest.auth) {
    const methods = manifest.auth.methods;
    if (!Array.isArray(methods) || methods.length === 0 || !methods.every((m) => ALLOWED_AUTH_METHODS.has(m))) {
      fail("Manifest auth.methods", "must be a non-empty array of valid AuthMethod values");
    } else {
      pass("Manifest auth", `methods=[${methods.join(", ")}]`);
      if (methods.includes("oauth2")) {
        const oauth = manifest.auth.oauth2;
        if (
          !oauth ||
          typeof oauth.authorizationEndpoint !== "string" ||
          typeof oauth.tokenEndpoint !== "string" ||
          typeof oauth.clientId !== "string"
        ) {
          fail("Manifest auth.oauth2", "oauth2 requires authorizationEndpoint, tokenEndpoint, and clientId");
        } else {
          pass("Manifest auth.oauth2", `clientId="${oauth.clientId}", pkceRequired=${oauth.pkceRequired ?? true}`);
        }
      }
    }
  }

  if (authType === "oauth2" && !token) {
    warn("OAuth2 interactive flow", "no --token supplied; verified OAuth2 discovery metadata only");
    summarizeAndExit();
  }

  if (!Array.isArray(manifest.channels) || manifest.channels.length === 0) {
    fail("Manifest channels", "authenticated manifest must return at least 1 channel");
    summarizeAndExit();
  }

  const seenChannelIds = new Set();
  for (const ch of manifest.channels) {
    if (!ch || typeof ch.id !== "string" || !ID_PATTERN.test(ch.id)) {
      fail("Channel ID", `invalid channel id: ${JSON.stringify(ch?.id)}`);
      continue;
    }
    if (seenChannelIds.has(ch.id)) {
      fail("Channel uniqueness", `duplicate channel id "${ch.id}"`);
      continue;
    }
    seenChannelIds.add(ch.id);

    if (typeof ch.displayName !== "string" || !ch.displayName.trim()) {
      fail(`Channel ${ch.id} displayName`, "must be a non-empty string");
    }
    if (
      !Array.isArray(ch.qualities) ||
      ch.qualities.length === 0 ||
      !ch.qualities.every((q) => typeof q === "string" && QUALITY_PATTERN.test(q))
    ) {
      fail(`Channel ${ch.id} qualities`, "must be a non-empty array of valid quality strings");
    }
    if (!ch.capabilities || typeof ch.capabilities.search !== "boolean") {
      fail(`Channel ${ch.id} capabilities`, "capabilities.search boolean is required");
    }
    const sections = ch.discoverySections ?? [];
    if (!Array.isArray(sections) || !sections.every((s) => ALLOWED_DISCOVERY_SECTIONS.has(s))) {
      fail(`Channel ${ch.id} discoverySections`, "contains unknown discovery section value");
    }
    if (ch.capabilities?.discover && sections.length === 0) {
      warn(`Channel ${ch.id} discoverySections`, "capabilities.discover is true, but discoverySections is empty");
    }
  }
  pass("Manifest channels", `${manifest.channels.length} channel(s) validated`);

  // Verify unauthenticated rejection on protected channel search when auth is enabled
  if (authType !== "none") {
    const firstCh = manifest.channels[0];
    const unauthSearch = await fetchNoRedirect(
      buildUrl(baseUrl, `/v1/channels/${encodeURIComponent(firstCh.id)}/tracks/search`, { q: args.query, page: 1 }),
      { timeoutMs: args.timeoutMs }
    ).catch((err) => {
      fail("Auth enforcement", `network error: ${err.message}`);
      return null;
    });
    if (unauthSearch) {
      if (unauthSearch.status === 401) {
        pass("Auth enforcement", `unauthenticated search on "${firstCh.id}" returned 401`);
      } else {
        warn("Auth enforcement", `expected 401 without credentials on protected search, got ${unauthSearch.status}`);
      }
    }
  }

  // Validate each channel
  for (const ch of manifest.channels) {
    console.log(`\n[2] Channel "${ch.id}" (${ch.displayName}) — L1 Search & Stream`);
    const caps = ch.capabilities ?? {};
    let sampleTrack = null;

    if (caps.search) {
      const searchUrl = buildUrl(baseUrl, `/v1/channels/${encodeURIComponent(ch.id)}/tracks/search`, {
        q: args.query,
        page: 1,
      });
      const searchRes = await requestJson(`Search tracks (${ch.id})`, searchUrl, {
        headers: authHeaders,
        timeoutMs: args.timeoutMs,
      });
      if (searchRes) {
        const { tracks, nextPage } = searchRes.json;
        if (!Array.isArray(tracks)) {
          fail(`Search tracks (${ch.id})`, "tracks must be an array");
        } else {
          let allValid = true;
          for (const t of tracks.slice(0, 5)) {
            if (!validateTrack(t, `Track DTO (${ch.id})`)) allValid = false;
            await checkArtworkIfProtected(t?.artworkUrl, baseUrl, authHeaders, args.timeoutMs, checkedArtwork);
          }
          if (nextPage !== undefined && nextPage !== null && (!Number.isInteger(nextPage) || nextPage < 2)) {
            fail(`Search pagination (${ch.id})`, `nextPage must be an integer >= 2 or null, got ${JSON.stringify(nextPage)}`);
          } else if (allValid) {
            pass(`Search tracks (${ch.id})`, `returned ${tracks.length} track(s), nextPage=${nextPage ?? "null"}`);
          }
          sampleTrack = tracks[0] ?? null;
          if (!sampleTrack) {
            warn(`Search tracks (${ch.id})`, `query "${args.query}" returned 0 tracks; pass --query with a known keyword to test streaming`);
          }
        }
      }
    } else {
      warn(`Search tracks (${ch.id})`, "capabilities.search is false; skipping search check");
    }

    // L1: Stream resolution + HTTP Range 206 test
    if (sampleTrack) {
      const quality = ch.qualities[0];
      const streamApiUrl = buildUrl(
        baseUrl,
        `/v1/channels/${encodeURIComponent(ch.id)}/tracks/${encodeURIComponent(sampleTrack.id)}/stream`,
        { quality }
      );
      const streamRes = await requestJson(`Resolve stream (${ch.id}/${sampleTrack.id})`, streamApiUrl, {
        headers: authHeaders,
        timeoutMs: args.timeoutMs,
      });

      if (streamRes) {
        const descriptor = streamRes.json;
        if (typeof descriptor.url !== "string" || !descriptor.url.trim()) {
          fail(`Stream URL (${ch.id})`, "response.url must be a non-empty string");
        } else {
          let resolvedStreamUrl;
          try {
            resolvedStreamUrl = descriptor.url.startsWith("/")
              ? buildUrl(baseUrl, descriptor.url)
              : new URL(descriptor.url);
          } catch {
            fail(`Stream URL (${ch.id})`, `invalid stream url: ${descriptor.url}`);
            resolvedStreamUrl = null;
          }

          if (resolvedStreamUrl) {
            const sameOrigin = resolvedStreamUrl.origin === parsedBase.origin;
            const requiresAuth = Boolean(descriptor.requiresAuth);

            if (requiresAuth && !sameOrigin) {
              fail(
                `Stream credential isolation (${ch.id})`,
                `requiresAuth=true is forbidden for third-party origin ${resolvedStreamUrl.origin}`
              );
            } else if (resolvedStreamUrl.protocol !== "http:" && resolvedStreamUrl.protocol !== "https:") {
              fail(
                `Stream URL scheme (${ch.id})`,
                `unsupported scheme "${resolvedStreamUrl.protocol}" in ${resolvedStreamUrl.href}`
              );
            } else {
              pass(
                `Resolve stream (${ch.id})`,
                `quality=${descriptor.quality ?? quality}, sameOrigin=${sameOrigin}, requiresAuth=${requiresAuth}`
              );

              const streamHeaders = {
                Range: "bytes=0-1023",
                ...(requiresAuth && sameOrigin ? authHeaders : {}),
              };
              let rangeRes;
              try {
                rangeRes = await fetch(resolvedStreamUrl, {
                  method: "GET",
                  headers: streamHeaders,
                  redirect: sameOrigin && requiresAuth ? "manual" : "follow",
                  signal: AbortSignal.timeout(args.timeoutMs),
                });
              } catch (err) {
                fail(`Audio HTTP Range (${ch.id})`, `network error: ${err.message}`);
                rangeRes = null;
              }

              if (rangeRes) {
                const body = new Uint8Array(await rangeRes.arrayBuffer());
                const contentRange = rangeRes.headers.get("content-range");
                const acceptRanges = rangeRes.headers.get("accept-ranges");
                if (rangeRes.status === 206 && contentRange && body.length > 0 && body.length <= 1024) {
                  pass(
                    `Audio HTTP Range (${ch.id})`,
                    `HTTP 206, Content-Range="${contentRange}", received ${body.length} bytes`
                  );
                } else {
                  fail(
                    `Audio HTTP Range (${ch.id})`,
                    `expected HTTP 206 with Content-Range and 1..1024 bytes; got status=${rangeRes.status}, Accept-Ranges=${acceptRanges}, Content-Range=${contentRange}, bytes=${body.length}`
                  );
                }
              }
            }
          }
        }
      }
    }

    // L2 Capabilities
    console.log(`\n[3] Channel "${ch.id}" — L2 Declared Read Capabilities`);

    if (caps.lyrics && sampleTrack) {
      const lyricsUrl = buildUrl(
        baseUrl,
        `/v1/channels/${encodeURIComponent(ch.id)}/tracks/${encodeURIComponent(sampleTrack.id)}/lyrics`
      );
      const res = await requestJson(`Lyrics (${ch.id})`, lyricsUrl, {
        headers: authHeaders,
        timeoutMs: args.timeoutMs,
        expectedStatuses: [200, 204],
      });
      if (res) {
        if (res.status === 204) {
          pass(`Lyrics (${ch.id})`, "204 No Content (valid empty lyrics)");
        } else if (typeof res.json?.text === "string") {
          pass(`Lyrics (${ch.id})`, `${res.json.text.length} chars${res.json.translation ? " + translation" : ""}`);
        } else {
          fail(`Lyrics (${ch.id})`, "response.text must be a string");
        }
      }
    }

    if (caps.chorus && sampleTrack) {
      const chorusUrl = buildUrl(
        baseUrl,
        `/v1/channels/${encodeURIComponent(ch.id)}/tracks/${encodeURIComponent(sampleTrack.id)}/chorus`
      );
      const res = await requestJson(`Chorus (${ch.id})`, chorusUrl, {
        headers: authHeaders,
        timeoutMs: args.timeoutMs,
        expectedStatuses: [200, 204],
      });
      if (res) {
        if (res.status === 204) {
          pass(`Chorus (${ch.id})`, "204 No Content");
        } else if (Array.isArray(res.json?.segments)) {
          const valid = res.json.segments.every(
            (s) =>
              typeof s.startTime === "number" &&
              s.startTime >= 0 &&
              (s.endTime === undefined || s.endTime === null || (typeof s.endTime === "number" && s.endTime >= s.startTime))
          );
          if (valid) pass(`Chorus (${ch.id})`, `${res.json.segments.length} segment(s)`);
          else fail(`Chorus (${ch.id})`, "invalid startTime/endTime in segments");
        } else {
          fail(`Chorus (${ch.id})`, "response.segments must be an array");
        }
      }
    }

    if (caps.searchAlbums) {
      const res = await requestJson(
        `Search albums (${ch.id})`,
        buildUrl(baseUrl, `/v1/channels/${encodeURIComponent(ch.id)}/albums/search`, { q: args.query, page: 1 }),
        { headers: authHeaders, timeoutMs: args.timeoutMs }
      );
      if (res) {
        if (Array.isArray(res.json?.albums)) pass(`Search albums (${ch.id})`, `${res.json.albums.length} album(s)`);
        else fail(`Search albums (${ch.id})`, "albums must be an array");
      }
    }

    if (caps.searchArtists) {
      const res = await requestJson(
        `Search artists (${ch.id})`,
        buildUrl(baseUrl, `/v1/channels/${encodeURIComponent(ch.id)}/artists/search`, { q: args.query, page: 1 }),
        { headers: authHeaders, timeoutMs: args.timeoutMs }
      );
      if (res) {
        if (Array.isArray(res.json?.artists)) pass(`Search artists (${ch.id})`, `${res.json.artists.length} artist(s)`);
        else fail(`Search artists (${ch.id})`, "artists must be an array");
      }
    }

    if (caps.searchPlaylists) {
      const res = await requestJson(
        `Search playlists (${ch.id})`,
        buildUrl(baseUrl, `/v1/channels/${encodeURIComponent(ch.id)}/playlists/search`, { q: args.query, page: 1 }),
        { headers: authHeaders, timeoutMs: args.timeoutMs }
      );
      if (res && Array.isArray(res.json?.playlists)) {
        pass(`Search playlists (${ch.id})`, `${res.json.playlists.length} playlist(s)`);
        const firstPlaylist = res.json.playlists[0];
        if (firstPlaylist?.id) {
          const plTracks = await requestJson(
            `Playlist tracks (${ch.id}/${firstPlaylist.id})`,
            buildUrl(baseUrl, `/v1/channels/${encodeURIComponent(ch.id)}/playlists/${encodeURIComponent(firstPlaylist.id)}/tracks`),
            { headers: authHeaders, timeoutMs: args.timeoutMs }
          );
          if (plTracks && Array.isArray(plTracks.json?.tracks)) {
            pass(`Playlist tracks (${ch.id}/${firstPlaylist.id})`, `${plTracks.json.tracks.length} track(s)`);
          }
        }
      }
    }

    if (caps.discover && Array.isArray(ch.discoverySections)) {
      for (const section of ch.discoverySections) {
        const page1 = await requestJson(
          `Discover ${section} (${ch.id})`,
          buildUrl(baseUrl, `/v1/channels/${encodeURIComponent(ch.id)}/discover/${encodeURIComponent(section)}`),
          { headers: authHeaders, timeoutMs: args.timeoutMs }
        );
        if (!page1) continue;
        const count =
          (page1.json.tracks?.length ?? 0) +
          (page1.json.playlists?.length ?? 0) +
          (page1.json.albums?.length ?? 0) +
          (page1.json.artists?.length ?? 0) +
          (page1.json.genres?.length ?? 0);
        const cursor1 = page1.json.nextCursor ?? null;
        if (cursor1) {
          const page2 = await requestJson(
            `Discover ${section} page 2 (${ch.id})`,
            buildUrl(baseUrl, `/v1/channels/${encodeURIComponent(ch.id)}/discover/${encodeURIComponent(section)}`, {
              cursor: cursor1,
            }),
            { headers: authHeaders, timeoutMs: args.timeoutMs }
          );
          if (page2) {
            if (page2.json.nextCursor === cursor1) {
              fail(`Discover ${section} cursor loop (${ch.id})`, `nextCursor repeated "${cursor1}"`);
            } else {
              pass(`Discover ${section} (${ch.id})`, `page 1: ${count} item(s), cursor pagination OK`);
            }
          }
        } else {
          pass(`Discover ${section} (${ch.id})`, `${count} item(s), single page`);
        }
      }
    }

    if (caps.charts) {
      const chartsRes = await requestJson(
        `Charts directory (${ch.id})`,
        buildUrl(baseUrl, `/v1/channels/${encodeURIComponent(ch.id)}/charts`),
        { headers: authHeaders, timeoutMs: args.timeoutMs }
      );
      if (chartsRes && Array.isArray(chartsRes.json?.groups)) {
        let validGroups = true;
        let firstChart = null;
        for (const group of chartsRes.json.groups) {
          if (!ALLOWED_CHART_KINDS.has(group.kind)) {
            fail(`Chart group kind (${ch.id})`, `unknown kind "${group.kind}"`);
            validGroups = false;
          }
          if (!firstChart && Array.isArray(group.charts) && group.charts[0]) {
            firstChart = group.charts[0];
          }
        }
        if (validGroups) pass(`Charts directory (${ch.id})`, `${chartsRes.json.groups.length} group(s)`);
        if (firstChart?.id) {
          const chartTracks = await requestJson(
            `Chart tracks (${ch.id}/${firstChart.id})`,
            buildUrl(baseUrl, `/v1/channels/${encodeURIComponent(ch.id)}/charts/${encodeURIComponent(firstChart.id)}/tracks`),
            { headers: authHeaders, timeoutMs: args.timeoutMs }
          );
          if (chartTracks && Array.isArray(chartTracks.json?.tracks)) {
            pass(`Chart tracks (${ch.id}/${firstChart.id})`, `${chartTracks.json.tracks.length} track(s)`);
          }
        }
      }
    }

    if (caps.radio) {
      const radioRes = await requestJson(
        `Radio stations (${ch.id})`,
        buildUrl(baseUrl, `/v1/channels/${encodeURIComponent(ch.id)}/radio/stations`),
        { headers: authHeaders, timeoutMs: args.timeoutMs }
      );
      if (radioRes && Array.isArray(radioRes.json?.stations)) {
        pass(`Radio stations (${ch.id})`, `${radioRes.json.stations.length} station(s)`);
        const firstStation = radioRes.json.stations[0];
        if (firstStation?.id) {
          const stationTracks = await requestJson(
            `Radio tracks (${ch.id}/${firstStation.id})`,
            buildUrl(baseUrl, `/v1/channels/${encodeURIComponent(ch.id)}/radio/stations/${encodeURIComponent(firstStation.id)}/tracks`),
            { headers: authHeaders, timeoutMs: args.timeoutMs }
          );
          if (stationTracks && Array.isArray(stationTracks.json?.tracks)) {
            pass(`Radio tracks (${ch.id}/${firstStation.id})`, `${stationTracks.json.tracks.length} track(s)`);
          }
        }
      }
    }

    // L3 Write Capabilities
    if (!args.skipWrite) {
      await runL3WriteTests(ch, baseUrl, authHeaders, sampleTrack, args.timeoutMs);
    }
  }

  // Logout cleanup for password sessions
  if (authType === "password" && token) {
    const logoutRes = await requestJson("POST /v1/auth/logout", buildUrl(baseUrl, "/v1/auth/logout"), {
      method: "POST",
      headers: authHeaders,
      body: { refreshToken: sessionRefreshToken },
      timeoutMs: args.timeoutMs,
      expectedStatuses: [200, 204],
    });
    if (logoutRes) pass("POST /v1/auth/logout", "session revoked cleanly");
  }

  summarizeAndExit();
}

function summarizeAndExit() {
  const passed = results.filter((r) => r.level === "PASS").length;
  const warned = results.filter((r) => r.level === "WARN").length;
  const failed = results.filter((r) => r.level === "FAIL").length;
  console.log("\n==========================================");
  console.log(`Summary: ${passed} passed, ${warned} warning(s), ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error("Unexpected validator error:", err);
  process.exit(1);
});
