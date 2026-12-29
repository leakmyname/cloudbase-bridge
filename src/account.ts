/**
 * CloudBase console account support: cookie → user token, token refresh,
 * quota reading and the request headers a call is sent with.
 *
 * Why a console cookie and not an API key: since 2026-12-24 the growth-plan
 * gift quota only answers calls that come from the mini-program / CloudBase
 * SDK side. A server API key gets 403 AI_CHANNEL_NOT_ALLOWED. A token minted
 * from the console login (`client_type: client_user`, `meta.source:
 * miniapp`) is accepted, and it is what this module obtains:
 *
 *   cookie → lowcode/GetUserTicket (console CAPI)
 *         → POST {gateway}/auth/v1/provider/token
 *         → POST {gateway}/auth/v1/signin/with/provider   → access + refresh
 *
 * The access token lives two hours. The refresh token is single use: every
 * refresh returns a new one and the old one stops working, so the new pair
 * must be handed back to the host (auth.refresh returns it).
 */

/* ------------------------------------------------------------------ *
 * Constants                                                          *
 * ------------------------------------------------------------------ */

const CAPI_URL = "https://weda-api.cloud.tencent.com/qcloud-weida/v1/capi";
const CONSOLE_ORIGIN = "https://tcb.cloud.tencent.com";
const GATEWAY_SUFFIX = ".api.tcloudbasegateway.com";
const GATEWAY_SUFFIX_INTL = ".api.intl.tcloudbasegateway.com";
const AI_PATH = "/v1/ai/cloudbase";
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Headers a call is sent with by default. CloudBase looks at them to tell
 * an SDK call from a random HTTP client; the values are the ones the
 * official JS SDK sends from a Node adapter.
 */
export const DEFAULT_MASK_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "User-Agent": "adapter-node/@cloudbase/js-sdk/3.11.4",
  "X-SDK-Version": "@cloudbase/js-sdk/3.11.4",
  "X-TCB-Source": ",tencentcloud",
});

/* ------------------------------------------------------------------ *
 * Types                                                              *
 * ------------------------------------------------------------------ */

export interface TokenPair {
  access: string;
  refresh: string;
  /** Epoch milliseconds. */
  expires: number;
}

export interface QuotaReading {
  /** Token left in the growth-plan package. */
  left: number;
  total: number;
  /** Package expiry as reported by the console, `YYYY-MM-DD HH:mm:ss`. */
  until?: string;
}

/** One environment the console lists for the account. */
export interface EnvSummary {
  envId: string;
  alias?: string;
  /** The console says the growth plan is on for this environment. */
  growthPlan: boolean;
}

/** What a signed-in account keeps; the host stores it verbatim. */
export interface AccountRecord {
  type?: string;
  accountId?: string;
  remark?: string;
  envId?: string;
  baseUrl?: string;
  cookie?: string;
  headers?: Record<string, string>;
  access?: string;
  refresh?: string;
  expires?: number;
  /** Optional server API Key kept beside the cookie; it cannot read the quota. */
  serverApiKey?: string;
  key?: string;
  metadata?: Record<string, unknown>;
}

/* ------------------------------------------------------------------ *
 * Small helpers                                                      *
 * ------------------------------------------------------------------ */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function short(text_: string, max: number): string {
  return text_.length <= max ? text_ : `${text_.slice(0, max)}…`;
}

async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
  signal?: AbortSignal,
): Promise<{ status: number; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("timeout")), REQUEST_TIMEOUT_MS);
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    return { status: res.status, text: await res.text() };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/* ------------------------------------------------------------------ *
 * API address / environment id                                       *
 * ------------------------------------------------------------------ */

export interface ResolvedAddress {
  envId: string;
  /** `https://{envId}.api.tcloudbasegateway.com` */
  gateway: string;
  /** `https://{envId}.api.tcloudbasegateway.com/v1/ai/cloudbase` */
  baseUrl: string;
}

/**
 * Accepts anything a user is likely to paste: a bare environment id, a
 * gateway host, a full API address (with or without a trailing
 * `/chat/completions`), or an address behind a reverse proxy — for the
 * last one the environment id has to be given separately, so it is only
 * accepted when the host carries the gateway suffix.
 */
export function resolveAddress(input: string): ResolvedAddress | null {
  const raw = input.trim();
  if (!raw) return null;

  let envId = raw;
  let host = "";
  let path = "";
  if (/^https?:\/\//i.test(raw)) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return null;
    }
    host = url.host.toLowerCase();
    path = url.pathname.replace(/\/+$/, "");
  } else if (raw.includes("/")) {
    const slash = raw.indexOf("/");
    host = raw.slice(0, slash).toLowerCase();
    path = raw.slice(slash).replace(/\/+$/, "");
  } else if (raw.includes(".")) {
    host = raw.toLowerCase();
  }

  let suffix = "";
  if (host) {
    if (host.endsWith(GATEWAY_SUFFIX)) suffix = GATEWAY_SUFFIX;
    else if (host.endsWith(GATEWAY_SUFFIX_INTL)) suffix = GATEWAY_SUFFIX_INTL;
    else return null;
    envId = host.slice(0, host.length - suffix.length);
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/.test(envId)) return null;

  const gateway = `https://${envId}${suffix || GATEWAY_SUFFIX}`;
  // A user may paste the full chat endpoint; the address is the base it sits under.
  const trimmed = path.replace(/\/chat\/completions$/, "");
  const tail = trimmed && trimmed !== "/" ? trimmed : AI_PATH;
  return { envId, gateway, baseUrl: `${gateway}${tail.startsWith("/") ? tail : `/${tail}`}` };
}

/* ------------------------------------------------------------------ *
 * Headers                                                            *
 * ------------------------------------------------------------------ */

/** Parses a JSON object of header names to values; invalid input is dropped. */
export function parseHeaders(input: unknown): Record<string, string> {
  if (isPlainObject(input)) {
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(input)) {
      if (typeof value === "string" && name.trim()) out[name.trim()] = value;
    }
    return out;
  }
  const raw = text(input);
  if (!raw) return {};
  const parsed = parseJson(raw);
  return isPlainObject(parsed) ? parseHeaders(parsed) : {};
}

/** Default mask headers with the account's own (or the plugin's) overrides on top. */
export function maskHeaders(...overrides: Array<Record<string, string> | undefined>): Record<string, string> {
  const out: Record<string, string> = { ...DEFAULT_MASK_HEADERS };
  for (const override of overrides) {
    for (const [name, value] of Object.entries(override ?? {})) {
      const existing = Object.keys(out).find((key) => key.toLowerCase() === name.toLowerCase());
      if (existing) delete out[existing];
      out[name] = value;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * Console CAPI (cookie authenticated)                                *
 * ------------------------------------------------------------------ */

async function capi(
  action: string,
  actionParam: Record<string, unknown>,
  cookie: string,
  serviceType = "tcb",
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const { status, text: raw } = await postJson(
    `${CAPI_URL}?i=${serviceType}/${action}`,
    { raw: true, actionParam, signVersion: "v3", serviceType, actionName: action, region: "ap-shanghai" },
    { cookie, origin: CONSOLE_ORIGIN, referer: `${CONSOLE_ORIGIN}/` },
    signal,
  );
  const parsed = parseJson(raw);
  if (!isPlainObject(parsed)) throw new Error(`控制台接口 ${action} 返回的不是 JSON（HTTP ${status}）`);
  if (parsed.code !== "NORMAL") {
    throw new Error(`控制台接口 ${action} 失败：code=${String(parsed.code)} ${short(text(parsed.msg) || short(raw, 160), 200)}`);
  }
  const result = parsed.result;
  if (!isPlainObject(result)) throw new Error(`控制台接口 ${action} 没有返回结果`);
  return result;
}

/* ------------------------------------------------------------------ *
 * Token acquisition                                                  *
 * ------------------------------------------------------------------ */

function toPair(data: unknown): TokenPair | null {
  if (!isPlainObject(data)) return null;
  const access = text(data.access_token);
  if (!access) return null;
  const seconds = Number(data.expires_in);
  return {
    access,
    refresh: text(data.refresh_token),
    expires: Date.now() + (Number.isFinite(seconds) && seconds > 0 ? seconds : 7200) * 1000,
  };
}

/** Signs in with the console cookie. Throws with a readable reason. */
export async function loginWithCookie(
  address: ResolvedAddress,
  cookie: string,
  signal?: AbortSignal,
): Promise<TokenPair> {
  const ticket = await capi("GetUserTicket", { EnvId: address.envId }, cookie, "lowcode", signal);
  const code = text(ticket.Data);
  if (!code) throw new Error("控制台没有给出登录票据（cookie 可能已过期，请重新复制）");

  const provider = await postJson(
    `${address.gateway}/auth/v1/provider/token`,
    { provider_id: "weda", provider_access_token: `${address.envId} ${code}` },
    {},
    signal,
  );
  const providerToken = text(isPlainObject(parseJson(provider.text)) ? (parseJson(provider.text) as Record<string, unknown>).provider_token : "");
  if (provider.status >= 300 || !providerToken) {
    throw new Error(`换取 provider_token 失败（HTTP ${provider.status}）：${short(provider.text, 200)}`);
  }

  const signin = await postJson(`${address.gateway}/auth/v1/signin/with/provider`, { provider_token: providerToken }, {}, signal);
  const pair = toPair(parseJson(signin.text));
  if (signin.status >= 300 || !pair) {
    throw new Error(`登录失败（HTTP ${signin.status}）：${short(signin.text, 200)}`);
  }
  return pair;
}

/**
 * What a refresh attempt came to. `spent` means the gateway no longer takes
 * this refresh token (it was rotated by another program, or it expired) —
 * only then is the cookie needed. `transient` means the answer says nothing
 * about the token (network trouble, a 5xx, a body without a token) and the
 * account must not be marked as needing a new sign-in.
 */
export type RefreshOutcome =
  | { pair: TokenPair; failure?: undefined }
  | { pair?: undefined; failure: { kind: "spent" | "transient"; detail: string } };

/** Trades the refresh token for a new pair, saying why it could not. */
export async function refreshWithToken(
  address: ResolvedAddress,
  refreshToken: string,
  signal?: AbortSignal,
): Promise<RefreshOutcome> {
  if (!refreshToken) return { failure: { kind: "spent", detail: "没有保存 refresh token" } };
  let status: number;
  let raw: string;
  try {
    ({ status, text: raw } = await postJson(
      `${address.gateway}/auth/v1/token`,
      { grant_type: "refresh_token", refresh_token: refreshToken },
      {},
      signal,
    ));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { failure: { kind: "transient", detail: `请求没发出去：${reason}` } };
  }
  if (status >= 500) return { failure: { kind: "transient", detail: `HTTP ${status}：${short(raw, 120)}` } };
  if (status >= 300) return { failure: { kind: "spent", detail: `HTTP ${status}：${short(raw, 160)}` } };
  const pair = toPair(parseJson(raw));
  if (!pair) return { failure: { kind: "transient", detail: `HTTP 200 但正文里没有 access_token：${short(raw, 120)}` } };
  return { pair };
}

/* ------------------------------------------------------------------ *
 * Quota                                                              *
 * ------------------------------------------------------------------ */

/** Growth-plan token package left for the environment; null when there is none. */
export async function readQuota(
  envId: string,
  cookie: string,
  signal?: AbortSignal,
): Promise<QuotaReading | null> {
  const result = await capi("DescribeEnvPostpayPackage", { EnvId: envId }, cookie, "tcb", signal);
  const list = Array.isArray(result.EnvPostpayPackageInfoList) ? result.EnvPostpayPackageInfoList : [];
  for (const item of list) {
    if (!isPlainObject(item)) continue;
    if (text(item.ResourceType) !== "TOKEN" && text(item.Tag) !== "hunyuan_token_free") continue;
    let detail: unknown;
    try {
      detail = JSON.parse(text(item.Detail) || "[]");
    } catch {
      continue;
    }
    const first = Array.isArray(detail) ? detail[0] : undefined;
    if (!isPlainObject(first)) continue;
    const left = Number(first.LeftValue);
    const total = Number(first.TotalValue);
    if (!Number.isFinite(left) || !Number.isFinite(total) || total <= 0) continue;
    return { left, total, until: text(item.ExpireTime) || undefined };
  }
  return null;
}

/**
 * Environments the console cookie can see. The console marks the growth
 * plan on an environment in `Meta` (`ai_la_inspire_plan=enable`), which is
 * how a cookie-only sign-in finds the right address without asking for it.
 */
export async function listEnvs(cookie: string, signal?: AbortSignal): Promise<EnvSummary[]> {
  const result = await capi("DescribeEnvs", {}, cookie, "tcb", signal);
  const list = Array.isArray(result.EnvList) ? result.EnvList : [];
  const out: EnvSummary[] = [];
  for (const item of list) {
    if (!isPlainObject(item)) continue;
    const envId = text(item.EnvId);
    if (!envId) continue;
    const meta = Array.isArray(item.Meta) ? item.Meta : [];
    const growthPlan = meta.some((m) => isPlainObject(m)
      && text(m.Key) === "ai_la_inspire_plan"
      && text(m.Value) === "enable");
    const alias = text(item.Alias);
    out.push({ envId, ...(alias ? { alias } : {}), growthPlan });
  }
  return out;
}

/**
 * Environment id carried by a CloudBase server API Key. The key is a JWT
 * whose `aud`/`project_id` name the environment; reading it does not prove
 * the key is valid, but it saves typing the address when the key is at hand.
 */
export function envIdFromApiKey(apiKey: string): string | undefined {
  const raw = text(apiKey);
  const part = raw.split(".")[1];
  if (!part) return undefined;
  try {
    const payload: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    if (!isPlainObject(payload)) return undefined;
    const env = text(payload.aud) || text(payload.project_id);
    return /^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/.test(env) ? env : undefined;
  } catch {
    return undefined;
  }
}

/* ------------------------------------------------------------------ *
 * Model list the environment has switched on                         *
 * ------------------------------------------------------------------ */

/**
 * Model ids the environment lists in the console. The growth-plan text
 * models are not in this list (the `hunyuan-exp` group comes back empty
 * even where `hy4-flash` answers), so callers treat it as extra
 * information, never as the allowlist.
 */
export async function readConsoleModels(
  envId: string,
  cookie: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const result = await capi("DescribeAIModels", { EnvId: envId }, cookie, "tcb", signal);
  const groups = Array.isArray(result.AIModels) ? result.AIModels : [];
  const ids = new Set<string>();
  for (const group of groups) {
    if (!isPlainObject(group)) continue;
    const models = Array.isArray(group.Models) ? group.Models : [];
    for (const model of models) {
      const id = isPlainObject(model) ? text(model.Model) : text(model);
      if (id) ids.add(id);
    }
  }
  return [...ids];
}

/* ------------------------------------------------------------------ *
 * Per-process token cache                                            *
 *                                                                     *
 * The host renews a token shortly before it expires. A token can also *
 * die earlier — the console page spends the refresh token, or the     *
 * account is signed out elsewhere — so a request that gets a 401      *
 * signs in again with the cookie here and retries once. The newest    *
 * pair is kept per account so later requests in this process use it   *
 * even before the host has stored the renewed sign-in.                *
 * ------------------------------------------------------------------ */

interface CachedToken extends TokenPair {
  at: number;
}

const tokenCache = new Map<string, CachedToken>();

function cacheKey(address: ResolvedAddress, cookie: string): string {
  return `${address.envId}:${cookie.length}:${cookie.slice(-24)}`;
}

export function rememberToken(address: ResolvedAddress, cookie: string, pair: TokenPair): void {
  tokenCache.set(cacheKey(address, cookie), { ...pair, at: Date.now() });
}

export function cachedToken(address: ResolvedAddress, cookie: string): TokenPair | null {
  const hit = tokenCache.get(cacheKey(address, cookie));
  if (!hit) return null;
  if (hit.expires - Date.now() < 60_000) return null;
  return { access: hit.access, refresh: hit.refresh, expires: hit.expires };
}

/** Drops a cached pair (used when a token turns out to be rejected). */
export function forgetToken(address: ResolvedAddress, cookie: string): void {
  tokenCache.delete(cacheKey(address, cookie));
}

/** Test helper: empties the cache. */
export function resetTokenCache(): void {
  tokenCache.clear();
}
