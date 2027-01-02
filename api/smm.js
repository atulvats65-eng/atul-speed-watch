// Vercel serverless function: SMM API proxy with provider rotation.
// The browser never talks to the SMM provider directly (it blocks CORS). This
// function forwards the POST to the provider with browser-like headers so
// Cloudflare bot-blocks (404/403) are avoided. Uses the shared guard (guard.mjs)
// for allowlist + DNS/private-IP + timeout + size-cap hardening.
//
// Provider rotation (stateless):
//   - x-providers   : comma-separated provider URLs (optional)
//   - x-provider-index : which provider to use for this request (optional, default 0)
//   - x-next-provider-index : returned in response headers for client to track next
// If x-providers is not provided, falls back to single x-target header (old behavior).
//
// Additional SMM panel actions (selected via URL path suffix or body `action` field):
//   - cancel     : cancel an existing order   (e.g. POST /api/smm/cancel)
//   - refill     : refill an existing order   (e.g. POST /api/smm/refill)
//   - roundrobin : get next provider in rotation (e.g. POST /api/smm/roundrobin)
//   - dripfeed   : place a drip-feed order    (e.g. POST /api/smm/dripfeed)
//   - batch      : split big order into batches across providers (e.g. POST /api/smm/batch)
//   - slow/normal/turbo : speed mode (e.g. POST /api/smm/slow, body { "speed": "slow" })
//   - balance    : check provider balance     (e.g. POST /api/smm/balance)
//   - health     : check provider health      (e.g. POST /api/smm/health)
//   - stats      : order stats (placed vs delivered) (e.g. POST /api/smm/stats)
//   - providers-status : balance + health for ALL providers   (e.g. POST /api/smm/providers-status)

import { forwardFetch } from "../guard.mjs";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

// Resolve target provider from headers. Returns { target, nextIndex, providers } or { error }.
function resolveTarget(req) {
  const providersHeader = String(req.headers["x-providers"] || "").trim();
  const currentIndex = parseInt(String(req.headers["x-provider-index"] || "0"), 10);
  let target = String(req.headers["x-target"] || "").trim();
  let nextIndex = currentIndex;

  if (providersHeader) {
    const providers = providersHeader.split(",").map(u => u.trim()).filter(Boolean);
    if (providers.length === 0) return { error: "x-providers list empty" };
    const idx = ((currentIndex % providers.length) + providers.length) % providers.length;
    target = providers[idx];
    nextIndex = (idx + 1) % providers.length;
    return { target, nextIndex, providers };
  } else if (!target) {
    return { error: "X-Target header missing" };
  }
  return { target, nextIndex, providers: null };
}

// Read raw request body (capped at 1 MB). Returns { body } or { error, status }.
async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) {
      return { error: "Body too large", status: 413 };
    }
    chunks.push(chunk);
  }
  return { body: Buffer.concat(chunks).toString("utf8") };
}

// Forward JSON body to provider and return { status, data }.
async function proxyJson(target, req, body) {
  const upstream = await forwardFetch(target, {
    method: "POST",
    headers: {
      "Content-Type": (req.headers["content-type"] || "application/x-www-form-urlencoded").toString(),
      "User-Agent": UA,
      Accept: "application/json, text/plain, */*",
      "Accept-Language": "en-US,en;q=0.9",
    },
    body,
  });

  let data;
  try {
    data = JSON.parse(upstream.body.toString("utf8"));
  } catch {
    data = { raw: upstream.body.toString("utf8").slice(0, 300) };
  }
  return { status: upstream.status, data };
}

// Set rotation response headers when provider rotation is active.
function setRotationHeaders(res, nextIndex, target, providersHeader) {
  if (providersHeader) {
    res.setHeader("x-next-provider-index", String(nextIndex));
    res.setHeader("x-used-provider", target);
  }
}

// ---- Action: cancel an order ----
async function handleCancel(req, res, ctx) {
  const bodyResult = await readBody(req);
  if (bodyResult.error) {
    res.status(bodyResult.status).json({ error: bodyResult.error });
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(bodyResult.body || "{}");
  } catch {
    parsed = {};
  }
  const orderId = parsed.order_id || parsed.orderId || parsed.id || "";
  if (!orderId) {
    res.status(400).json({ error: "order_id required for cancellation" });
    return;
  }
  const cancelPayload = {
    key: parsed.key || "",
    action: "cancel",
    order: orderId,
    order_id: orderId,
    ...parsed,
  };
  const result = await proxyJson(ctx.target, req, JSON.stringify(cancelPayload));
  setRotationHeaders(res, ctx.nextIndex, ctx.target, ctx.providers ? ctx.providers.join(",") : "");
  res.status(result.status).json(result.data);
}

// ---- Action: refill an order ----
async function handleRefill(req, res, ctx) {
  const bodyResult = await readBody(req);
  if (bodyResult.error) {
    res.status(bodyResult.status).json({ error: bodyResult.error });
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(bodyResult.body || "{}");
  } catch {
    parsed = {};
  }
  const orderId = parsed.order_id || parsed.orderId || parsed.id || "";
  if (!orderId) {
    res.status(400).json({ error: "order_id required for refill" });
    return;
  }
  const refillPayload = {
    key: parsed.key || "",
    action: "refill",
    order: orderId,
    order_id: orderId,
    ...parsed,
  };
  const result = await proxyJson(ctx.target, req, JSON.stringify(refillPayload));
  setRotationHeaders(res, ctx.nextIndex, ctx.target, ctx.providers ? ctx.providers.join(",") : "");
  res.status(result.status).json(result.data);
}

// ---- Action: round robin (return next provider index, no upstream call) ----
function handleRoundRobin(req, res, ctx) {
  setRotationHeaders(res, ctx.nextIndex, ctx.target, ctx.providers ? ctx.providers.join(",") : "");
  res.status(200).json({
    ok: true,
    used_provider: ctx.target,
    next_provider_index: ctx.nextIndex,
    rotation: !!ctx.providers,
  });
}

// ---- Action: drip feed order ----
async function handleDripFeed(req, res, ctx) {
  const bodyResult = await readBody(req);
  if (bodyResult.error) {
    res.status(bodyResult.status).json({ error: bodyResult.error });
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(bodyResult.body || "{}");
  } catch {
    parsed = {};
  }
  const required = ["service", "link", "quantity", "runs", "interval"];
  for (const field of required) {
    if (parsed[field] == null) {
      res.status(400).json({ error: "Missing required field: " + field });
      return;
    }
  }
  const dripPayload = {
    key: parsed.key || "",
    action: "add",
    service: parsed.service,
    link: parsed.link,
    quantity: parsed.quantity,
    runs: parsed.runs,
    interval: parsed.interval,
    ...parsed,
  };
  const result = await proxyJson(ctx.target, req, JSON.stringify(dripPayload));
  setRotationHeaders(res, ctx.nextIndex, ctx.target, ctx.providers ? ctx.providers.join(",") : "");
  res.status(result.status).json(result.data);
}

// ---- Action: check provider balance ----
async function handleBalance(req, res, ctx) {
  const bodyResult = await readBody(req);
  if (bodyResult.error) {
    res.status(bodyResult.status).json({ error: bodyResult.error });
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(bodyResult.body || "{}");
  } catch {
    parsed = {};
  }
  const balancePayload = {
    key: parsed.key || "",
    action: "balance",
    ...parsed,
  };
  const result = await proxyJson(ctx.target, req, JSON.stringify(balancePayload));
  setRotationHeaders(res, ctx.nextIndex, ctx.target, ctx.providers ? ctx.providers.join(",") : "");
  res.status(result.status).json(result.data);
}

// ---- Action: check provider health ----
async function handleHealth(req, res, ctx) {
  const bodyResult = await readBody(req);
  if (bodyResult.error) {
    res.status(bodyResult.status).json({ error: bodyResult.error });
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(bodyResult.body || "{}");
  } catch {
    parsed = {};
  }
  const healthPayload = {
    key: parsed.key || "",
    action: "balance",
    ...parsed,
  };
  try {
    const result = await proxyJson(ctx.target, req, JSON.stringify(healthPayload));
    const isHealthy = result.status === 200 && result.data && !result.data.error;
    setRotationHeaders(res, ctx.nextIndex, ctx.target, ctx.providers ? ctx.providers.join(",") : "");
    res.status(200).json({
      healthy: isHealthy,
      provider: ctx.target,
      status: isHealthy ? "healthy" : "not_healthy",
      response: result.data,
    });
  } catch (e) {
    setRotationHeaders(res, ctx.nextIndex, ctx.target, ctx.providers ? ctx.providers.join(",") : "");
    res.status(200).json({
      healthy: false,
      provider: ctx.target,
      status: "not_healthy",
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

// ---- Action: providers status (balance + health for all providers) ----
async function handleProvidersStatus(req, res, ctx) {
  const bodyResult = await readBody(req);
  if (bodyResult.error) {
    res.status(bodyResult.status).json({ error: bodyResult.error });
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(bodyResult.body || "{}");
  } catch {
    parsed = {};
  }

  // Collect all providers from headers + body
  const providers = [];
  if (ctx.providers && ctx.providers.length > 0) {
    ctx.providers.forEach((url, i) => {
      providers.push({ url, index: i, key: parsed.key || "" });
    });
  } else if (ctx.target) {
    providers.push({ url: ctx.target, index: 0, key: parsed.key || "" });
  }

  // Also accept providers array from body
  if (parsed.providers && Array.isArray(parsed.providers)) {
    parsed.providers.forEach((p, i) => {
      providers.push({ url: p.url || p, index: i, key: p.key || parsed.key || "" });
    });
  }

  if (providers.length === 0) {
    res.status(400).json({ error: "No providers configured" });
    return;
  }

  const results = [];
  for (const p of providers) {
    try {
      const balancePayload = { key: p.key, action: "balance" };
      const result = await proxyJson(p.url, req, JSON.stringify(balancePayload));
      const isHealthy = result.status === 200 && result.data && !result.data.error;
      results.push({
        index: p.index,
        provider: p.url,
        healthy: isHealthy,
        status: isHealthy ? "healthy" : "not_healthy",
        balance: result.data?.balance || result.data?.data?.balance || null,
        raw: result.data,
      });
    } catch (e) {
      results.push({
        index: p.index,
        provider: p.url,
        healthy: false,
        status: "not_healthy",
        balance: null,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  setRotationHeaders(res, ctx.nextIndex, ctx.target, ctx.providers ? ctx.providers.join(",") : "");
  res.status(200).json({ ok: true, providers: results, total: results.length });
}

// ---- Action: order stats (placed vs delivered) ----
async function handleStats(req, res, ctx) {
  const bodyResult = await readBody(req);
  if (bodyResult.error) {
    res.status(bodyResult.status).json({ error: bodyResult.error });
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(bodyResult.body || "{}");
  } catch {
    parsed = {};
  }
  setRotationHeaders(res, ctx.nextIndex, ctx.target, ctx.providers ? ctx.providers.join(",") : "");
  res.status(200).json({
    provider: ctx.target,
    total_orders_placed: parsed.total_orders || 0,
    total_delivered: parsed.total_delivered || 0,
    total_spent: parsed.total_spent || 0,
    last_order_id: parsed.last_order_id || null,
    note: "Stats tracked locally — update via frontend when placing orders",
  });
}

// ---- Speed profile settings (slow / normal / turbo) ----
function getSpeedProfile(speed) {
  const s = String(speed || "normal").toLowerCase();
  if (s === "slow") {
    return { speed: "slow", interval: 60, runs: 10, batchSize: 100, description: "Dheere-dheere delivery (safe)" };
  }
  if (s === "turbo") {
    return { speed: "turbo", interval: 0, runs: 1, batchSize: 5000, description: "Tez delivery (jaldi)" };
  }
  return { speed: "normal", interval: 10, runs: 1, batchSize: 1000, description: "Normal delivery" };
}

// ---- Action: batch (bade order ko chhote batches mein tod kar alag-alag providers ko bhejna) ----
async function handleBatch(req, res, ctx) {
  const bodyResult = await readBody(req);
  if (bodyResult.error) {
    res.status(bodyResult.status).json({ error: bodyResult.error });
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(bodyResult.body || "{}");
  } catch {
    parsed = {};
  }

  const totalQty = parseInt(parsed.quantity || parsed.qty || "0", 10);
  const batchSize = parseInt(parsed.batch_size || "1000", 10);
  if (!totalQty || totalQty <= 0) {
    res.status(400).json({ error: "quantity required for batch" });
    return;
  }
  if (!batchSize || batchSize <= 0) {
    res.status(400).json({ error: "batch_size required for batch" });
    return;
  }

  const providers = ctx.providers || (ctx.target ? [ctx.target] : []);
  if (providers.length === 0) {
    res.status(400).json({ error: "No provider available for batch" });
    return;
  }

  const results = [];
  let remaining = totalQty;
  let idx = ctx.nextIndex || 0;
  let batchNo = 1;

  while (remaining > 0) {
    const currentProvider = providers[idx % providers.length];
    const batchQty = Math.min(batchSize, remaining);
    const payload = {
      key: parsed.key || "",
      action: "add",
      service: parsed.service,
      link: parsed.link,
      quantity: batchQty,
      ...parsed,
    };

    try {
      const result = await proxyJson(currentProvider, req, JSON.stringify(payload));
      results.push({
        batch: batchNo,
        provider: currentProvider,
        quantity: batchQty,
        status: result.status,
        data: result.data,
      });
    } catch (e) {
      results.push({
        batch: batchNo,
        provider: currentProvider,
        quantity: batchQty,
        status: 502,
        data: { error: "Batch failed: " + (e instanceof Error ? e.message : String(e)) },
      });
    }

    remaining -= batchQty;
    idx++;
    batchNo++;
  }

  const nextIndex = idx % providers.length;
  setRotationHeaders(res, nextIndex, ctx.target, providers.join(","));
  res.status(200).json({
    ok: true,
    total_quantity: totalQty,
    batch_size: batchSize,
    total_batches: results.length,
    results,
    next_provider_index: nextIndex,
  });
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  const ctx = resolveTarget(req);
  if (ctx.error) {
    res.status(400).json({ error: ctx.error });
    return;
  }

  // Determine action from URL path suffix or body `action` field
  const url = new URL(req.url, "http://localhost");
  const pathAction = url.pathname.split("/").pop().toLowerCase();

  // Read body once, then replay as a ReadableStream for downstream handlers
  const bodyResult = await readBody(req);
  if (bodyResult.error) {
    res.status(bodyResult.status).json({ error: bodyResult.error });
    return;
  }
  const rawBody = bodyResult.body;

  let bodyAction = "";
  try {
    const parsed = JSON.parse(rawBody || "{}");
    bodyAction = String(parsed.action || "").toLowerCase();
  } catch {
    bodyAction = "";
  }

  // Re-create req as a ReadableStream so handlers can re-read the body
  const replayReq = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(rawBody));
      controller.close();
    },
  });
  replayReq.headers = req.headers;
  replayReq.url = req.url;

  const action = pathAction || bodyAction;

  if (action === "cancel") {
    await handleCancel(replayReq, res, ctx);
    return;
  }
  if (action === "refill") {
    await handleRefill(replayReq, res, ctx);
    return;
  }
  if (action === "roundrobin" || action === "round-robin") {
    handleRoundRobin(replayReq, res, ctx);
    return;
  }
  if (action === "dripfeed" || action === "drip-feed" || action === "drip_feed") {
    await handleDripFeed(replayReq, res, ctx);
    return;
  }

  // Speed mode: slow / normal / turbo
  if (action === "slow" || action === "normal" || action === "turbo") {
    let speedParsed;
    try {
      speedParsed = JSON.parse(rawBody || "{}");
    } catch {
      speedParsed = {};
    }
    const profile = getSpeedProfile(speedParsed.speed || action);
    // Apply speed profile to the order payload
    const speedPayload = {
      key: speedParsed.key || "",
      action: "add",
      service: speedParsed.service,
      link: speedParsed.link,
      quantity: speedParsed.quantity,
      runs: profile.runs,
      interval: profile.interval,
      ...speedParsed,
      speed: profile.speed,
    };
    const result = await proxyJson(ctx.target, replayReq, JSON.stringify(speedPayload));
    setRotationHeaders(res, ctx.nextIndex, ctx.target, ctx.providers ? ctx.providers.join(",") : "");
    res.status(result.status).json(result.data);
    return;
  }

  // Balance check: provider balance
  if (action === "balance") {
    await handleBalance(replayReq, res, ctx);
    return;
  }

  // Health check: provider healthy or not
  if (action === "health") {
    await handleHealth(replayReq, res, ctx);
    return;
  }

  // Order stats: placed vs delivered
  if (action === "stats") {
    await handleStats(replayReq, res, ctx);
    return;
  }

  // Providers status: balance + health for all providers
  if (action === "providers-status" || action === "providers_status") {
    await handleProvidersStatus(replayReq, res, ctx);
    return;
  }

  // Default: original SMM proxy behaviour (generic order / any provider request)
  try {
    const upstream = await forwardFetch(ctx.target, {
      method: "POST",
      headers: {
        "Content-Type": (req.headers["content-type"] || "application/x-www-form-urlencoded").toString(),
        "User-Agent": UA,
        Accept: "application/json, text/plain, */*",
        "Accept-Language": "en-US,en;q=0.9",
      },
      body: rawBody,
    });

    let data;
    try {
      data = JSON.parse(upstream.body.toString("utf8"));
    } catch {
      data = { raw: upstream.body.toString("utf8").slice(0, 300) };
    }

    setRotationHeaders(res, ctx.nextIndex, ctx.target, ctx.providers ? ctx.providers.join(",") : "");
    res.status(upstream.status).json(data);
  } catch (e) {
    const status = e instanceof TypeError && e.name === "TimeoutError" ? 504 : 502;
    res.status(status).json({ error: "Proxy error: " + (e instanceof Error ? e.message : String(e)) });
  }
}

