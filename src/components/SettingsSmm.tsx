import { useEffect, useState } from "react";
import { saveApiCfg, saveApiServices, useApiCfg, useApiServices } from "../lib/store";
import type { ApiService } from "../lib/store";
import type { ServiceKind } from "../lib/engine";
import { providerCall, guessKind, parseBalance } from "../lib/smmClient";
import { Button, Card, Field, Input } from "./ui";
import { toast } from "./Toast";

type ProviderRow = { url: string; key: string };
type ProviderStatus = {
  url: string;
  healthy: boolean;
  status: string;
  balance: string | null;
  loading: boolean;
  error: string | null;
};

const KINDS: ServiceKind[] = ["views", "likes", "followers", "comments", "shares", "saves", "reposts"];
const KIND_LABEL: Record<ServiceKind, string> = {
  views: "Views",
  likes: "Likes",
  followers: "Followers",
  comments: "Comments",
  shares: "Shares",
  saves: "Saves",
  reposts: "Reposts",
};

export default function SettingsSmm() {
  const saved = useApiCfg();
  const imported = useApiServices();
  const [url, setUrl] = useState(saved.url || "");
  const [key, setKey] = useState(saved.key);
  const [likesSvc, setLikesSvc] = useState(saved.likesServiceId ?? "");
  const [extraProviders, setExtraProviders] = useState<ProviderRow[]>(
    (saved.extraProviders || []).map((p: any) => ({ url: p.url || "", key: p.key || "" }))
  );
  const [busy, setBusy] = useState(false);
  const [balance, setBalance] = useState<string | null>(null);
  const [providerStatuses, setProviderStatuses] = useState<Record<string, ProviderStatus>>({});
  const [kindInputs, setKindInputs] = useState<Record<ServiceKind, { url: string; key: string; serviceId: string }>>(() => {
    const m = {} as Record<ServiceKind, { url: string; key: string; serviceId: string }>;
    for (const k of KINDS) m[k] = { ...(saved.providers?.[k] || { url: "", key: "" }), serviceId: saved.providers?.[k]?.serviceId || "" };
    return m;
  });

  const persist = (withBackup = true) => {
    const u = url.trim();
    if (!u) {
      toast("API URL daaliye (https://…).", "error");
      return false;
    }
    const providers = {} as Partial<Record<ServiceKind, { url: string; key: string; serviceId?: string }>>;
    let hasProvider = false;
    for (const k of KINDS) {
      const p = kindInputs[k];
      if (p.url.trim() && p.key.trim()) {
        providers[k] = {
          url: p.url.trim(),
          key: p.key.trim(),
          serviceId: p.serviceId.trim() || undefined,
        };
        hasProvider = true;
      }
    }
    saveApiCfg({
      url: u,
      key: key.trim(),
      likesServiceId: likesSvc.trim() || undefined,
      providers: hasProvider ? providers : undefined,
      extraProviders: extraProviders.filter((p) => p.url.trim() && p.key.trim()).map((p) => ({ url: p.url.trim(), key: p.key.trim() })),
    });
    toast("API config save ho gayi.");
    return true;
  };

  const connect = async () => {
    if (!/^https:\/\//i.test(url.trim()) || key.trim().length < 4) {
      toast("API URL (https) aur key (4+ chars) daaliye.", "error");
      return;
    }
    setBusy(true);
    setBalance(null);
    try {
      const r = await providerCall(url.trim(), key.trim(), "balance");
      if (!r.ok) {
        toast(r.error ?? "Connection failed", "error");
        return;
      }
      const parsed = parseBalance(r.data);
      if (!parsed) {
        toast("Balance response sahi nahi mila.", "error");
        return;
      }
      setBalance(parsed.text);
      persist(true);
      toast.success("API connected & saved");
    } catch (e) {
      toast(e instanceof Error ? e.message : "Connect failed", "error");
    } finally {
      setBusy(false);
    }
  };

  const fetchProvidersStatus = async () => {
    if (!saved.key || !saved.url) {
      toast("Pehle Connect & Test dabayein.", "error");
      return;
    }

    // Collect all providers: main + extra + per-kind
    const allProviders: Array<{ url: string; key: string }> = [];
    if (saved.url && saved.key) {
      allProviders.push({ url: saved.url.trim(), key: saved.key.trim() });
    }
    extraProviders.forEach((p) => {
      if (p.url.trim() && p.key.trim()) {
        allProviders.push({ url: p.url.trim(), key: p.key.trim() });
      }
    });
    KINDS.forEach((k) => {
      const p = kindInputs[k];
      if (p.url.trim() && p.key.trim()) {
        allProviders.push({ url: p.url.trim(), key: p.key.trim() });
      }
    });

    // Deduplicate by url
    const unique = allProviders.filter(
      (v, i, a) => a.findIndex((x) => x.url === v.url) === i
    );

    const statuses: Record<string, ProviderStatus> = {};
    unique.forEach((p) => {
      statuses[p.url] = { url: p.url, healthy: false, status: "checking", balance: null, loading: true, error: null };
    });
    setProviderStatuses(statuses);

    try {
      const res = await fetch("/api/smm/providers-status", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          key: saved.key.trim(),
          providers: unique.map((p) => ({ url: p.url, key: p.key })),
        }),
      });
      const data = await res.json();
      if (data.ok && data.providers) {
        const updated: Record<string, ProviderStatus> = {};
        data.providers.forEach((pr: any) => {
          updated[pr.provider] = {
            url: pr.provider,
            healthy: pr.healthy,
            status: pr.status,
            balance: pr.balance ?? null,
            loading: false,
            error: pr.error ?? null,
          };
        });
        setProviderStatuses(updated);
      } else {
        toast(data.error || "Status fetch failed", "error");
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : "Fetch failed", "error");
    }
  };

  const importServices = async () => {
    if (!saved.key || !saved.url) {
      toast("Pehle Connect & Test dabayein (key save ho jayegi).", "error");
      return;
    }
    setBusy(true);
    try {
      const r = await providerCall(saved.url, saved.key, "services");
      if (!r.ok) {
        toast(r.error ?? "Services load nahi hui", "error");
        return;
      }
      const list = r.data as { service: string; name: string; category?: string; type?: string; rate: string | number; min: string | number; max: string | number }[];
      if (!Array.isArray(list)) {
        toast("Services array nahi mila.", "error");
        return;
      }
      const mapped: ApiService[] = list.slice(0, 500).map((s) => ({
        apiServiceId: String(s.service),
        name: String(s.name),
        category: String(s.category || "API"),
        kind: guessKind(String(s.name) + " " + String(s.type ?? "")),
        rate: Number(s.rate) || 0,
        min: Number(s.min) || 1,
        max: Number(s.max) || 100000,
      }));
      saveApiServices(mapped);
      toast.success(`${mapped.length} services import ho gayi`);
    } catch (e) {
      toast(e instanceof Error ? e.message : "Import failed", "error");
    } finally {
      setBusy(false);
    }
  };

  const configured = !!saved.key && !!saved.url;

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <h1 className="text-2xl font-bold">SMM API</h1>

      <Card className="space-y-4 p-6">
        <div className="flex items-center justify-between">
          <p className="text-sm text-slate-600">
            Apne SMM provider ka API URL aur key daalo. Connect & Test se balance
            confirm ho jayega; Import services se services aa jayengi.
          </p>
          <span
            className={`rounded-full px-3 py-1 text-xs font-medium ${
              configured ? "bg-green-100 text-green-700" : "bg-slate-100 text-slate-500"
            }`}
          >
            {configured ? "Connected" : "Not configured"}
          </span>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="API URL">
            <Input placeholder="https://your-provider.com/api/v2" value={url} onChange={(e) => setUrl(e.target.value)} />
          </Field>
          <Field label="API Key">
            <Input type="password" placeholder="••••••••" value={key} onChange={(e) => setKey(e.target.value)} />
          </Field>
        </div>

        {/* Extra Providers (Rotation) */}
        <div className="rounded-xl border border-slate-200 p-4">
          <div className="flex items-center justify-between mb-3">
            <h3 className="mb-1 text-sm font-semibold text-slate-800">Extra Providers (Rotation)</h3>
            <Button
              onClick={() => setExtraProviders([...extraProviders, { url: "", key: "" }])}
              size="sm"
            >
              + Add Provider
            </Button>
          </div>
          <p className="mb-3 text-xs text-slate-500">
            Har ek order ke baad order dusre provider pe switch hoga (round-robin).
          </p>
          <div className="space-y-2">
            {extraProviders.map((p, i) => {
              const st = providerStatuses[p.url];
              return (
                <div key={i} className="grid gap-2 sm:grid-cols-[1fr_1fr_120px_140px]">
                  <Input
                    placeholder="https://provider.com/api/v2"
                    value={p.url}
                    onChange={(e) => {
                      const next = [...extraProviders];
                      next[i] = { ...next[i], url: e.target.value };
                      setExtraProviders(next);
                    }}
                  />
                  <Input
                    type="password"
                    placeholder="API key"
                    value={p.key}
                    onChange={(e) => {
                      const next = [...extraProviders];
                      next[i] = { ...next[i], key: e.target.value };
                      setExtraProviders(next);
                    }}
                  />
                  <div className="flex items-center gap-2 px-2 py-1 rounded bg-slate-50 text-xs border">
                    {st?.loading ? (
                      <span className="text-blue-600 animate-pulse">Checking…</span>
                    ) : st?.healthy ? (
                      <>
                        <span className="text-green-600 font-semibold">✓ Healthy</span>
                        <span className="text-slate-500">₹{st.balance ?? "—"}</span>
                      </>
                    ) : (
                      <>
                        <span className="text-red-600 font-semibold">✗ Down</span>
                        <span className="text-slate-500">₹{st.balance ?? "—"}</span>
                      </>
                    )}
                  </div>
                  <Button
                    variant="destructive"
                    size="sm"
                    onClick={() => setExtraProviders(extraProviders.filter((_, j) => j !== i))}
                    disabled={extraProviders.length === 1}
                  >
                    ×
                  </Button>
                </div>
              );
            })}
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Likes Service ID (optional — bonus likes)">
            <Input placeholder="Provider likes service id" value={likesSvc} onChange={(e) => setLikesSvc(e.target.value)} />
            <p className="mt-1 text-xs text-slate-400">
              Isse set karo to New Order me Bonus likes use ho sakta hai (provider mode me).
            </p>
          </Field>
        </div>

        <div className="rounded-xl border border-slate-200 p-4">
          <h3 className="mb-1 text-sm font-semibold text-slate-800">Per-kind providers (optional)</h3>
          <p className="mb-3 text-xs text-slate-500">
            Har service kind (views / likes / followers / comments) ka apna SMM provider ho sakta hai.
            Agar kisi kind ka apna provider yahan save hai, to us type ke orders usi provider se jayenge
            (main provider ki jagah). Khali chhodo to main provider use hoga.
          </p>
          <div className="space-y-3">
            {KINDS.map((k) => {
              const st = providerStatuses[kindInputs[k].url];
              return (
                <div key={k} className="grid gap-3 sm:grid-cols-[130px_1fr_1fr_120px_140px]">
                  <div className="flex items-center font-medium text-slate-700">{KIND_LABEL[k]}</div>
                  <Input
                    placeholder="https://provider.com/api/v2"
                    value={kindInputs[k].url}
                    onChange={(e) =>
                      setKindInputs((m) => ({ ...m, [k]: { ...m[k], url: e.target.value } }))
                    }
                  />
                  <Input
                    type="password"
                    placeholder="API key"
                    value={kindInputs[k].key}
                    onChange={(e) =>
                      setKindInputs((m) => ({ ...m, [k]: { ...m[k], key: e.target.value } }))
                    }
                  />
                  <Input
                    placeholder="Service ID"
                    value={kindInputs[k].serviceId}
                    onChange={(e) =>
                      setKindInputs((m) => ({ ...m, [k]: { ...m[k], serviceId: e.target.value } }))
                    }
                  />
                  <div className="flex items-center gap-2 px-2 py-1 rounded bg-slate-50 text-xs border">
                    {st?.loading ? (
                      <span className="text-blue-600 animate-pulse">Checking…</span>
                    ) : st?.healthy ? (
                      <>
                        <span className="text-green-600 font-semibold">✓ Healthy</span>
                        <span className="text-slate-500">₹{st.balance ?? "—"}</span>
                      </>
                    ) : (
                      <>
                        <span className="text-red-600 font-semibold">✗ Down</span>
                        <span className="text-slate-500">₹{st.balance ?? "—"}</span>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={connect} disabled={busy}>
            {busy ? "Working…" : "Connect & Test"}
          </Button>
          <Button
            onClick={fetchProvidersStatus}
            disabled={busy || !configured}
            className="bg-blue-50 text-blue-700 hover:bg-blue-100 border border-blue-200"
          >
            Check All Status
          </Button>
          <Button onClick={importServices} disabled={busy || !configured} className="bg-slate-200 text-slate-800 hover:bg-slate-300">
            Import services
          </Button>
          <Button onClick={() => persist(true)} className="bg-slate-100 text-slate-700 hover:bg-slate-200">
            Save
          </Button>
        </div>

        {balance && (
          <div className="rounded-xl bg-slate-50 px-4 py-3 text-sm">
            <span className="text-slate-500">Provider balance: </span>
            <span className="font-semibold">{balance}</span>
          </div>
        )}

        {imported.length > 0 && (
          <p className="text-xs text-slate-500">
            {imported.length} services import hui hain — ye <strong>Services</strong> page par
            dikhengi aur Naya Order me use ho sakti hain.
          </p>
        )}
      </Card>

      <Card className="p-6 text-sm text-slate-600">
        <h2 className="mb-2 font-semibold text-slate-800">Yeh kaise kaam karta hai</h2>
        <p>
          <strong>Connect & Test</strong> provider par <code className="rounded bg-slate-100 px-1.5 py-0.5">action=balance</code>{" "}
          bhejta hai — balance aaye to connection sahi hai.
        </p>
        <p className="mt-2">
          <strong>Import services</strong> <code className="rounded bg-slate-100 px-1.5 py-0.5">action=services</code>{" "}
          se provider ki services laata hai aur New Order me jodta hai. Sab requests
          aapke server-side proxy ({`/api/smm`}) se jaati hain — isliye CORS block nahi aata.
        </p>
      </Card>
    </div>
  );
}
