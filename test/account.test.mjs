/**
 * Console-account tests: cookie → token, renewal, masked headers, 401
 * re-login, quota reading and streaming through a cookie account.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { CloudbaseBridge } from "../dist/plugin.js";
import { resolveAddress, maskHeaders, DEFAULT_MASK_HEADERS } from "../dist/account.js";

const ENV = "dick-d3gm6688u948d6601";
const BASE = `https://${ENV}.api.tcloudbasegateway.com/v1/ai/cloudbase`;
const COOKIE = "uin=o100055377729; skey=abc; ownerUin=O100055377729G";

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

/** A fake CloudBase: CAPI, token endpoints and the AI API in one handler. */
function fakeCloud(overrides = {}) {
  const state = {
    calls: [],
    access: "access-1",
    refresh: "refresh-1",
    refreshSpent: false,
    chatStatus: 200,
    quota: { left: 163261193, total: 1000000000 },
    ...overrides,
  };
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    state.calls.push({ url: u, method: init.method, headers: init.headers, body });

    if (u.startsWith("https://weda-api.cloud.tencent.com/qcloud-weida/v1/capi")) {
      if (/GetUserTicket/.test(u)) {
        return json({ code: "NORMAL", result: { Data: "ticket-1" } });
      }
      if (/DescribeEnvPostpayPackage/.test(u)) {
        return json({
          code: "NORMAL",
          result: {
            EnvPostpayPackageInfoList: [{
              ResourceType: "TOKEN",
              Tag: "hunyuan_token_free",
              ExpireTime: "2027-05-18 23:11:05",
              Detail: JSON.stringify([{ LeftValue: state.quota.left, TotalValue: state.quota.total }]),
            }],
          },
        });
      }
      if (/DescribeEnvs/.test(u)) {
        return json({
          code: "NORMAL",
          result: {
            EnvList: [{
              EnvId: ENV,
              Alias: "dick",
              Meta: [{ Key: "ai_la_inspire_plan", Value: "enable" }],
            }],
          },
        });
      }
      if (/DescribeAIModels/.test(u)) return json({ code: "NORMAL", result: { AIModels: [] } });
      return json({ code: "NORMAL", result: {} });
    }
    if (u.endsWith("/auth/v1/provider/token")) return json({ provider_token: "pt-1" });
    if (u.endsWith("/auth/v1/signin/with/provider")) {
      return json({ token_type: "Bearer", access_token: state.access, refresh_token: state.refresh, expires_in: 7200 });
    }
    if (u.endsWith("/auth/v1/token")) {
      if (state.refreshSpent || body?.refresh_token !== state.refresh) {
        return json({ error: "invalid_grant", message: "refresh token has been refresh at 1" }, 400);
      }
      state.refreshSpent = true;
      return json({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 7200 });
    }
    if (u === `${BASE}/chat/completions`) {
      if (state.chatStatus !== 200) return json({ code: "401_UNAUTHORIZED", message: "token expired" }, state.chatStatus);
      if (init.headers?.authorization !== `Bearer ${state.access}`) {
        return json({ code: "401_UNAUTHORIZED", message: "bad token" }, 401);
      }
      const stream = body?.stream === true;
      if (!stream) {
        return json({
          id: "c1",
          object: "chat.completion",
          model: body.model,
          choices: [{ index: 0, message: { role: "assistant", content: "你好" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        });
      }
      const frame = (delta, finish) => `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      return new Response(`${frame({ role: "assistant", content: "" }, null)}${frame({ content: "你" }, null)}${frame({}, "stop")}data: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    }
    throw new Error(`unexpected URL ${u}`);
  };
  return { state, restore: () => { globalThis.fetch = original; } };
}

async function signedIn(auth, options = {}, client = { app: { log: async () => {} } }) {
  const hooks = await CloudbaseBridge({ client }, options);
  const registry = { auth };
  const loader = await hooks.auth.loader(async () => registry.auth);
  return { hooks, loader, registry };
}

/** What the host stores after the cookie login succeeds. */
function account(overrides = {}) {
  return {
    type: "oauth",
    accountId: "小号 A",
    remark: "小号 A",
    envId: ENV,
    baseUrl: BASE,
    cookie: COOKIE,
    headers: {},
    access: "access-1",
    refresh: "refresh-1",
    expires: Date.now() + 3600_000,
    ...overrides,
  };
}

test("address: env id, gateway host and full API URL all resolve", () => {
  for (const input of [ENV, `https://${ENV}.api.tcloudbasegateway.com`, BASE, `${BASE}/chat/completions`]) {
    const addr = resolveAddress(input);
    assert.ok(addr, `should resolve ${input}`);
    assert.equal(addr.envId, ENV);
    assert.equal(addr.baseUrl, BASE);
  }
  assert.equal(resolveAddress("https://example.com/v1"), null);
  assert.equal(resolveAddress("not an id!"), null);
});

test("mask headers: the official SDK defaults, account overrides win", () => {
  assert.deepEqual(maskHeaders(), { ...DEFAULT_MASK_HEADERS });
  assert.equal(maskHeaders().get === undefined, true);
  const merged = maskHeaders({ "user-agent": "custom/1.0", "X-Extra": "1" });
  const names = Object.keys(merged).map((k) => k.toLowerCase());
  assert.equal(names.filter((n) => n === "user-agent").length, 1);
  assert.equal(merged["user-agent"], "custom/1.0");
  assert.equal(merged["X-Extra"], "1");
  assert.equal(merged["X-TCB-Source"], ",tencentcloud");
});

test("login: cookie → token, account id and address are kept", async () => {
  const cloud = fakeCloud();
  try {
    const hooks = await CloudbaseBridge({ client: { app: { log: async () => {} } } }, {});
    const method = hooks.auth.methods[0];
    const started = await method.authorize({ remark: "小号 A", apiUrl: ENV, cookie: COOKIE, headers: '{"X-SDK-Version":"custom"}' });
    assert.equal(started.method, "auto");
    const result = await started.callback();
    assert.equal(result.type, "success");
    assert.equal(result.accountId, "小号 A");
    assert.equal(result.access, "access-1");
    assert.equal(result.refresh, "refresh-1");
    assert.equal(result.envId, ENV);
    assert.equal(result.baseUrl, BASE);
    assert.equal(result.headers["X-SDK-Version"], "custom");
  } finally {
    cloud.restore();
  }
});

test("login: a refused cookie fails the sign-in with the reason", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => json({ code: "VERIFY_USER_FAILED", msg: "cookie 过期" });
  try {
    const hooks = await CloudbaseBridge({ client: { app: { log: async () => {} } } }, {});
    const started = await hooks.auth.methods[0].authorize({ remark: "x", apiUrl: ENV, cookie: "bad" });
    const result = await started.callback();
    assert.equal(result.type, "failed");
    assert.match(result.error, /cookie/i);
  } finally {
    globalThis.fetch = original;
  }
});

test("refresh: a spent refresh token falls back to the cookie and keeps every field", async () => {
  const cloud = fakeCloud({ refreshSpent: true });
  try {
    const hooks = await CloudbaseBridge({ client: { app: { log: async () => {} } } }, {});
    const renewed = await hooks.auth.refresh(account());
    assert.equal(renewed.access, "access-1");
    assert.equal(renewed.refresh, "refresh-1");
    assert.equal(renewed.accountId, "小号 A");
    assert.equal(renewed.envId, ENV);
    assert.equal(renewed.baseUrl, BASE);
    assert.equal(renewed.cookie, COOKIE);
    // one refresh attempt, then the three cookie steps
    const urls = cloud.state.calls.map((c) => c.url);
    assert.ok(urls.some((u) => u.endsWith("/auth/v1/token")));
    assert.ok(urls.some((u) => /GetUserTicket/.test(u)));
  } finally {
    cloud.restore();
  }
});

test("refresh: a dead cookie marks the account for sign-in", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/auth/v1/token")) return json({ error: "invalid_grant" }, 400);
    return json({ code: "VERIFY_USER_FAILED", msg: "cookie 过期" });
  };
  try {
    const hooks = await CloudbaseBridge({ client: { app: { log: async () => {} } } }, {});
    await assert.rejects(hooks.auth.refresh(account()), (error) => {
      assert.equal(error.signIn, "expired");
      return true;
    });
  } finally {
    globalThis.fetch = original;
  }
});

test("refresh: a dead cookie is fine while the refresh token still works", async () => {
  // The cookie and the refresh token are separate credentials: a `skey`
  // that the console rejects no longer matters as long as the refresh
  // token can be traded for a new pair.
  const cloud = fakeCloud();
  try {
    const hooks = await CloudbaseBridge({ client: { app: { log: async () => {} } } }, {});
    const renewed = await hooks.auth.refresh(account({ cookie: "uin=o1; skey=dead; ownerUin=O1" }));
    assert.equal(renewed.access, "access-2");
    assert.equal(renewed.refresh, "refresh-2");
    const urls = cloud.state.calls.map((c) => c.url);
    assert.ok(urls.some((u) => u.endsWith("/auth/v1/token")), "the refresh token is tried");
    assert.equal(urls.some((u) => /GetUserTicket/.test(u)), false, "the dead cookie is not needed");
  } finally {
    cloud.restore();
  }
});

test("refresh: a network failure keeps the account instead of marking it", async () => {
  // A 5xx says nothing about the credentials; the account must stay signed
  // in and the host will try again.
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/auth/v1/token")) return new Response("<html>bad gateway</html>", { status: 502 });
    throw new Error("the cookie endpoint must not be needed");
  };
  try {
    const hooks = await CloudbaseBridge({ client: { app: { log: async () => {} } } }, {});
    await assert.rejects(hooks.auth.refresh(account()), (error) => {
      assert.equal(error.signIn, undefined, "a temporary failure must not mark the account");
      assert.match(error.message, /temporarily|暂时/);
      return true;
    });
  } finally {
    globalThis.fetch = original;
  }
});

test("refresh: both credentials refused marks the account, and says which failed", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/auth/v1/token")) return json({ error: "invalid_grant", error_description: "invalid refresh token" }, 400);
    return json({ code: "VERIFY_USER_FAILED", msg: "check skey failed" });
  };
  try {
    const hooks = await CloudbaseBridge({ client: { app: { log: async () => {} } } }, {});
    await assert.rejects(hooks.auth.refresh(account()), (error) => {
      assert.equal(error.signIn, "expired");
      assert.match(error.message, /refresh token/, "the message names the refresh token");
      assert.match(error.message, /Cookie/, "the message names the cookie");
      return true;
    });
  } finally {
    globalThis.fetch = original;
  }
});

test("fetch: masked headers and the user token reach the AI API", async () => {
  const cloud = fakeCloud();
  try {
    const { loader } = await signedIn(account());
    const res = await loader.fetch(`${BASE}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "hy4-flash", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res.status, 200);
    const call = cloud.state.calls.find((c) => c.url === `${BASE}/chat/completions`);
    assert.equal(call.headers["User-Agent"], DEFAULT_MASK_HEADERS["User-Agent"]);
    assert.equal(call.headers["X-SDK-Version"], DEFAULT_MASK_HEADERS["X-SDK-Version"]);
    assert.equal(call.headers["X-TCB-Source"], DEFAULT_MASK_HEADERS["X-TCB-Source"]);
    assert.equal(call.headers.authorization, "Bearer access-1");
    assert.equal((await res.json()).choices[0].message.content, "你好");
  } finally {
    cloud.restore();
  }
});

test("fetch: streams SSE through unchanged", async () => {
  const cloud = fakeCloud();
  try {
    const { loader } = await signedIn(account());
    const res = await loader.fetch(`${BASE}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "hy4-flash", messages: [{ role: "user", content: "hi" }], stream: true }),
    });
    assert.match(res.headers.get("content-type"), /event-stream/);
    const text = await res.text();
    assert.ok(text.trimEnd().endsWith("data: [DONE]"), text.slice(-60));
    assert.ok(text.includes('"content":"你"'));
  } finally {
    cloud.restore();
  }
});

test("fetch: a 401 signs in with the cookie again and retries once", async () => {
  const cloud = fakeCloud({ access: "access-2" });
  try {
    const saved = [];
    const client = {
      app: { log: async () => {} },
      auth: { set: async (opts) => { saved.push(opts); return { data: true }; } },
    };
    const { loader } = await signedIn(account({ access: "stale" }), {}, client);
    const res = await loader.fetch(`${BASE}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "hy4-flash", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res.status, 200);
    const chats = cloud.state.calls.filter((c) => c.url === `${BASE}/chat/completions`);
    assert.equal(chats.length, 2, "one refused call and one retry");
    assert.equal(chats[1].headers.authorization, "Bearer access-2");
    assert.equal(saved.length, 1);
    assert.equal(saved[0].body.access, "access-2");
    assert.equal(saved[0].body.cookie, COOKIE, "the whole record is written back");
  } finally {
    cloud.restore();
  }
});

test("usage: reports the growth-plan token package", async () => {
  const cloud = fakeCloud({ quota: { left: 250, total: 1000 } });
  try {
    const { hooks } = await signedIn(account());
    const usage = await hooks.auth.usage(async () => account());
    assert.equal(usage.plan.includes("成长计划"), true);
    assert.equal(usage.balance, "250 Token");
    assert.equal(usage.windows[0].used, 75);
    assert.equal(usage.windows[0].limit, 1000);
    assert.match(usage.until, /^2027-05-18T/);
  } finally {
    cloud.restore();
  }
});

test("models: every catalog model is listed for a cookie account", async () => {
  // DeepSeek and the image model stay hidden unless the option is on.
  const { hooks } = await signedIn(account(), { show_restricted_models: true });
  const models = await hooks.provider.models({ models: {} }, { auth: account() });
  for (const id of ["hy4-flash", "hy4", "hy3", "deepseek-v4.1-flash", "deepseek-v4.1-flash-1017"]) {
    assert.ok(models[id], `${id} should be listed`);
    assert.equal(models[id].disabled, undefined);
  }
});

test("fetch: a 401 with a dead cookie is recovered through the refresh token alone", async () => {
  // The cookie's skey was rejected by the console but the refresh token is
  // its own credential: the refused access token is replaced without the
  // cookie, and the request is retried.
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push(u);
    if (u.endsWith("/auth/v1/token")) {
      return json({ access_token: "access-9", refresh_token: "refresh-9", expires_in: 7200 });
    }
    if (u.includes("GetUserTicket")) return json({ code: "VERIFY_USER_FAILED", msg: "check skey failed" });
    if (u === `${BASE}/chat/completions`) {
      const auth = init.headers?.authorization ?? "";
      if (auth === "Bearer access-9") {
        return json({ id: "c1", object: "chat.completion", model: "hy4-flash", choices: [{ index: 0, message: { role: "assistant", content: "收到" }, finish_reason: "stop" }], usage: { total_tokens: 3 } });
      }
      return json({ code: "ACCESS_TOKEN_EXPIRED", message: "expired" }, 401);
    }
    throw new Error(`unexpected ${u}`);
  };
  try {
    const saved = [];
    const client = { app: { log: async () => {} }, auth: { set: async (opts) => { saved.push(opts); return { data: true }; } } };
    const { loader } = await signedIn(account({ cookie: "uin=o1; skey=dead; ownerUin=O1", access: "stale" }), {}, client);
    const res = await loader.fetch(`${BASE}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "hy4-flash", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res.status, 200);
    assert.equal(calls.filter((u) => u.includes("GetUserTicket")).length, 0, "the dead cookie is never asked");
    assert.equal(saved[0].body.access, "access-9");
    assert.equal(saved[0].body.refresh, "refresh-9");
  } finally {
    globalThis.fetch = original;
  }
});

test("fetch: a refused console token says to copy a new cookie, not an API key", async () => {
  // Both renewals fail, so the 401 the agent sees must name the right credential.
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/auth/v1/token")) return json({ error: "invalid_grant" }, 400);
    if (u.includes("GetUserTicket")) return json({ code: "VERIFY_USER_FAILED", msg: "check skey failed" });
    return json({ code: "INVALID_CREDENTIALS", message: "Credentials are invalid." }, 401);
  };
  try {
    const { loader } = await signedIn(account({ access: "stale", cookie: "uin=o1; skey=dead; ownerUin=O1" }));
    const res = await loader.fetch(`${BASE}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "hy4-flash", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res.status, 401);
    const message = (await res.json()).error.message;
    assert.match(message, /console token/);
    assert.match(message, /fresh cookie/);
  } finally {
    globalThis.fetch = original;
  }
});

test("usage: a reading is kept so a dead cookie still shows a balance", async () => {
  const cloud = fakeCloud({ quota: { left: 400, total: 1000 } });
  try {
    const saved = [];
    const client = { app: { log: async () => {} }, auth: { set: async (opts) => { saved.push(opts); return { data: true }; } } };
    const hooks = await CloudbaseBridge({ client }, {});
    const first = await hooks.auth.usage(async () => account());
    assert.equal(first.balance, "400 Token");
    assert.equal(saved.length, 1, "the reading is saved on the account");
    const stored = saved[0].body;
    assert.equal(stored.usageCache.left, 400);
    assert.equal(stored.usageCache.total, 1000);
    assert.equal(stored.cookie, COOKIE, "the rest of the account is sent back unchanged");

    // The console now rejects the cookie (skey rotated), while the account
    // record still holds the reading saved above:
    const original = globalThis.fetch;
    globalThis.fetch = async () => json({ code: "VERIFY_USER_FAILED", msg: "check skey failed" });
    const cached = { ...stored, usageCache: { ...stored.usageCache, at: Date.now() - 90 * 60_000 } };
    const second = await hooks.auth.usage(async () => cached);
    globalThis.fetch = original;
    assert.equal(second.balance, "400 Token", "the last reading is shown");
    assert.match(second.plan, /cached/);
    assert.match(second.windows[0].display, /90 分钟前|1 小时前/);
  } finally {
    cloud.restore();
  }
});

test("login: a cookie alone finds the growth-plan environment and its alias", async () => {
  const cloud = fakeCloud();
  try {
    const hooks = await CloudbaseBridge({ client: { app: { log: async () => {} } } }, {});
    const started = await hooks.auth.methods[0].authorize({ remark: "", apiUrl: "", cookie: COOKIE, headers: "", serverApiKey: "" });
    assert.match(started.instructions, /查找|Looking up/);
    const result = await started.callback();
    assert.equal(result.type, "success");
    assert.equal(result.envId, ENV, "the environment comes from DescribeEnvs");
    assert.equal(result.baseUrl, BASE);
    assert.equal(result.accountId, "dick", "the remark falls back to the environment alias");
    assert.equal(result.serverApiKey, undefined, "an empty API key is not saved");
    const urls = cloud.state.calls.map((c) => c.url);
    assert.ok(urls.some((u) => /DescribeEnvs/.test(u)));
  } finally {
    cloud.restore();
  }
});

test("login: signing in again keeps the saved remark, address and headers", async () => {
  const cloud = fakeCloud();
  try {
    const hooks = await CloudbaseBridge({ client: { app: { log: async () => {} } } }, {});
    const saved = account({ headers: { "X-SDK-Version": "@cloudbase/js-sdk/3.11.4" }, usageCache: { left: 7, total: 10, at: Date.now() } });
    const started = await hooks.auth.methods[0].authorize({ cookie: "uin=o100055377729; skey=new; ownerUin=O100055377729G" }, { account: saved });
    assert.match(started.instructions, new RegExp(ENV));
    const result = await started.callback();
    assert.equal(result.type, "success");
    assert.equal(result.accountId, "小号 A", "the old remark is kept");
    assert.equal(result.envId, ENV, "the old address is kept");
    assert.equal(result.baseUrl, BASE);
    assert.equal(result.headers["X-SDK-Version"], "@cloudbase/js-sdk/3.11.4", "the old request headers are kept");
    assert.equal(result.usageCache.left, 7, "the last quota reading survives a re-login");
    assert.match(result.cookie, /skey=new/);
    assert.equal(cloud.state.calls.some((c) => /DescribeEnvs/.test(c.url)), false, "no environment lookup when the address is saved");
  } finally {
    cloud.restore();
  }
});

test("usage: a server API Key is kept but the balance still comes from the cookie", async () => {
  const cloud = fakeCloud({ quota: { left: 55, total: 100 } });
  try {
    const hooks = await CloudbaseBridge({ client: { app: { log: async () => {} } } }, {});
    const reading = await hooks.auth.usage(async () => account({ serverApiKey: "key-1" }));
    assert.equal(reading.balance, "55 Token");

    const original = globalThis.fetch;
    globalThis.fetch = async () => json({ code: "VERIFY_USER_FAILED", msg: "check skey failed" });
    const dead = await hooks.auth.usage(async () => ({
      type: "oauth", accountId: "x", envId: ENV, baseUrl: BASE, cookie: COOKIE, serverApiKey: "key-1",
    }));
    globalThis.fetch = original;
    assert.match(dead.error, /API Key/);
    assert.match(dead.error, /没有.*接口|no such API|no quota API/, "it says plainly that no API reads the quota with a key");
  } finally {
    cloud.restore();
  }
});
