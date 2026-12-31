import type { ServiceKind } from "./engine";

// Roughly guess a service kind from the provider's name/type.
export function guessKind(name: string): ServiceKind {
  const n = name.toLowerCase();
  if (n.includes("like")) return "likes";
  if (n.includes("follow") || n.includes("subscri")) return "followers";
  if (n.includes("comment")) return "comments";
  if (n.includes("share")) return "shares";
  if (n.includes("save") || n.includes("bookmark")) return "saves";
  if (n.includes("repost") || n.includes("re-post")) return "reposts";
  return "views";
}

// SMM provider client. All calls go through our server-side proxy (/api/smm)
// because SMM providers block direct browser calls (CORS). YoYo Media / SMM
// panels use form-urlencoded POST bodies. The URL is auto-tried as-is and with
// a `/v2` suffix if it doesn't already end with one.
export type SmmResult = {
  ok: boolean;
  status: number;
  error?: string;
  data: unknown;
  targetUsed: string;
  nextProviderIndex?: number;
};

function buildCandidates(baseUrl: string): string[] {
  const base = baseUrl.trim().replace(/\/+$/, "");
  if (!base) return [];
  const candidates = [base];
  if (!/\/v2$/i.test(base)) candidates.push(base + "/v2");
  return candidates;
}

export async function providerCall(
  baseUrl: string,
  key: string,
  action: string,
  params: Record<string, string> = {},
  providers?: string[],
  providerIndex = 0,
): Promise<SmmResult> {
  const body = new URLSearchParams({ key, action, ...params }).toString();

  // Multiple providers: rotate via x-providers header
  if (providers && providers.length > 0) {
    const idx = ((providerIndex % providers.length) + providers.length) % providers.length;
    const target = providers[idx];
    const nextIndex = (idx + 1) % providers.length;

    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 12000);
    try {
      const res = await fetch("/api/smm", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "x-providers": providers.join(","),
          "x-provider-index": String(idx),
        },
        body,
        signal: ctrl.signal,
      });
      const text = await res.text();
      let data: unknown = null;
      let error: string | undefined = undefined;
      if (text.trim()) {
        try {
          const parsed = JSON.parse(text);
          data = parsed;
          if (parsed && typeof (parsed as { error?: unknown }).error === "string") {
            error = (parsed as { error: string }).error;
          }
        } catch {
          /* non-JSON body */
        }
      }
      if (!error && res.ok) {
        return { ok: true, status: res.status, data, targetUsed: target, nextProviderIndex: nextIndex };
      }
      return { ok: false, status: res.status, error: error ?? `HTTP ${res.status}`, data: null, targetUsed: target, nextProviderIndex: nextIndex };
    } catch (e) {
      return { ok: false, status: 0, error: `@ ${target}: ${e instanceof Error ? e.message : String(e)}`, data: null, targetUsed: target, nextProviderIndex: nextIndex };
    } finally {
      clearTimeout(to);
    }
  }

  // Legacy single-provider path (tries baseUrl and /v2 suffix)
  const candidates = buildCandidates(baseUrl);
  let lastErr = "Koi response nahi mila.";

  for (const target of candidates) {
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 12000);
    try {
      const res = await fetch("/api/smm", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "X-Target": target,
        },
        body,
        signal: ctrl.signal,
      });
      // No direct-browser fallback: the proxy is the only path to the provider so
      // the provider API key never leaves the server side (S3/S6).
      const text = await res.text();
      let data: unknown = null;
      let error: string | undefined = undefined;
      if (text.trim()) {
        try {
          const parsed = JSON.parse(text);
          data = parsed;
          if (parsed && typeof (parsed as { error?: unknown }).error === "string") {
            error = (parsed as { error: string }).error;
          }
        } catch {
          /* non-JSON body */
        }
      }
      if (!error && res.ok) {
        return { ok: true, status: res.status, data, targetUsed: target };
      }
      lastErr = `${error ? `Incorrect: ${error}` : `HTTP ${res.status}`} @ ${target}`;
    } catch (e) {
      lastErr = `@ ${target}: ${e instanceof Error ? e.message : String(e)}`;
    } finally {
      clearTimeout(to);
    }
  }

  return { ok: false, status: 0, error: lastErr, data: null, targetUsed: candidates[candidates.length - 1] ?? "" };
}

export type BalanceInfo = { text: string; currency: string; value: number } | null;

// Normalizes an SMM provider balance response into a display string, converting
// USD/USDT to a rough INR figure (≈ ₹) for easier reading. A currency is treated
// as USD only when the provider explicitly says so — never guessed from a small
// number (a ₹3 balance is not a dollar balance).
export function parseBalance(data: unknown): BalanceInfo {
  const d = (data ?? {}) as { balance?: string | number; currency?: string };
  if (d.balance === undefined || d.balance === null) return null;
  const b = Number(d.balance);
  if (Number.isNaN(b)) return null;
  const cur = (d.currency ?? "").toUpperCase();
  const isUsd = cur === "USD" || cur === "USDT";
  // Rough, best-effort conversion rate (used only when provider reports USD).
  const inr = isUsd ? (b * 94.6).toFixed(2) : null;
  const text = inr
    ? `${d.balance} ${cur} (≈ ₹${inr})`
    : `${d.balance} ${cur || "INR"}`;
  return { text, currency: cur || (isUsd ? "USD" : "INR"), value: b };
}

// NOTE: Provider order placement (action=add) is done ONLY by the server-side
// dispatcher (Supabase Edge Function). The browser must never send the provider
// key or place orders directly (S3/S6/R1).

