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
/**
 * Headers a call is sent with by default. CloudBase looks at them to tell
 * an SDK call from a random HTTP client; the values are the ones the
 * official JS SDK sends from a Node adapter.
 */
export declare const DEFAULT_MASK_HEADERS: Readonly<Record<string, string>>;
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
export declare function resolveAddress(input: string): ResolvedAddress | null;
/** Parses a JSON object of header names to values; invalid input is dropped. */
export declare function parseHeaders(input: unknown): Record<string, string>;
/** Default mask headers with the account's own (or the plugin's) overrides on top. */
export declare function maskHeaders(...overrides: Array<Record<string, string> | undefined>): Record<string, string>;
/** Signs in with the console cookie. Throws with a readable reason. */
export declare function loginWithCookie(address: ResolvedAddress, cookie: string, signal?: AbortSignal): Promise<TokenPair>;
/**
 * What a refresh attempt came to. `spent` means the gateway no longer takes
 * this refresh token (it was rotated by another program, or it expired) —
 * only then is the cookie needed. `transient` means the answer says nothing
 * about the token (network trouble, a 5xx, a body without a token) and the
 * account must not be marked as needing a new sign-in.
 */
export type RefreshOutcome = {
    pair: TokenPair;
    failure?: undefined;
} | {
    pair?: undefined;
    failure: {
        kind: "spent" | "transient";
        detail: string;
    };
};
/** Trades the refresh token for a new pair, saying why it could not. */
export declare function refreshWithToken(address: ResolvedAddress, refreshToken: string, signal?: AbortSignal): Promise<RefreshOutcome>;
/** Growth-plan token package left for the environment; null when there is none. */
export declare function readQuota(envId: string, cookie: string, signal?: AbortSignal): Promise<QuotaReading | null>;
/**
 * Environments the console cookie can see. The console marks the growth
 * plan on an environment in `Meta` (`ai_la_inspire_plan=enable`), which is
 * how a cookie-only sign-in finds the right address without asking for it.
 */
export declare function listEnvs(cookie: string, signal?: AbortSignal): Promise<EnvSummary[]>;
/**
 * Environment id carried by a CloudBase server API Key. The key is a JWT
 * whose `aud`/`project_id` name the environment; reading it does not prove
 * the key is valid, but it saves typing the address when the key is at hand.
 */
export declare function envIdFromApiKey(apiKey: string): string | undefined;
/**
 * Model ids the environment lists in the console. The growth-plan text
 * models are not in this list (the `hunyuan-exp` group comes back empty
 * even where `hy4-flash` answers), so callers treat it as extra
 * information, never as the allowlist.
 */
export declare function readConsoleModels(envId: string, cookie: string, signal?: AbortSignal): Promise<string[]>;
export declare function rememberToken(address: ResolvedAddress, cookie: string, pair: TokenPair): void;
export declare function cachedToken(address: ResolvedAddress, cookie: string): TokenPair | null;
/** Drops a cached pair (used when a token turns out to be rejected). */
export declare function forgetToken(address: ResolvedAddress, cookie: string): void;
/** Test helper: empties the cache. */
export declare function resetTokenCache(): void;
