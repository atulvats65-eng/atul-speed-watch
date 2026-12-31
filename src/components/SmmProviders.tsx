import { useState } from "react";
import { Button, Card, Field, Input } from "./ui";
import { toast } from "./Toast";

export default function SmmProviders() {
  const [providers, setProviders] = useState<string[]>([""]);
  const [serviceId, setServiceId] = useState("");
  const [link, setLink] = useState("");
  const [quantity, setQuantity] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  const addProvider = () => setProviders([...providers, ""]);

  const removeProvider = (index: number) => {
    setProviders(providers.filter((_, i) => i !== index));
  };

  const updateProvider = (index: number, value: string) => {
    const next = [...providers];
    next[index] = value;
    setProviders(next);
  };

  const submitOrder = async () => {
    const urls = providers.map((u) => u.trim()).filter(Boolean);
    if (urls.length === 0) {
      toast("Kam se kam ek provider URL daaliye", "error");
      return;
    }
    if (!serviceId || !link || !quantity) {
      toast("Service ID, Link aur Quantity sab bharna zaroori hai", "error");
      return;
    }

    setSubmitting(true);
    setResult(null);

    try {
      const res = await fetch("/api/smm", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-providers": urls.join(","),
          "x-provider-index": "0",
        },
        body: JSON.stringify({
          service_id: serviceId,
          link: link.trim(),
          quantity: quantity.trim(),
        }),
      });

      const data = await res.json().catch(() => ({ raw: await res.text() }));
      setResult(`Status: ${res.status}\n\n${JSON.stringify(data, null, 2)}`);
    } catch (err: any) {
      setResult(`Error: ${err?.message || String(err)}`);
    } finally {
      setSubmitting(false);
    }
  };

  const validUrls = providers.map((u) => u.trim()).filter(Boolean);

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold">SMM Multi-Provider</h1>
        <Button onClick={addProvider} disabled={submitting}>
          + Add Another Provider
        </Button>
      </div>

      <Card className="p-6 space-y-4">
        <h2 className="text-sm font-semibold text-slate-700">Provider APIs</h2>
        <p className="text-xs text-slate-500">
          Har ek order ke baad order dusre provider pe switch hoga (round-robin).
        </p>
        <div className="space-y-3">
          {providers.map((url, i) => (
            <div key={i} className="flex gap-2 items-start">
              <Field
                label={`Provider ${i + 1}`}
                className="flex-1"
              >
                <Input
                  placeholder="https://smm-provider.com/api/v2"
                  value={url}
                  onChange={(e) => updateProvider(i, e.target.value)}
                  disabled={submitting}
                />
              </Field>
              {providers.length > 1 && (
                <Button
                  variant="destructive"
                  size="sm"
                  onClick={() => removeProvider(i)}
                  disabled={submitting}
                >
                  ×
                </Button>
              )}
            </div>
          ))}
          {validUrls.length === 0 && (
            <p className="text-xs text-slate-400">
              Kam se kam ek provider URL daaliye.
            </p>
          )}
        </div>
      </Card>

      <Card className="p-6 space-y-4">
        <h2 className="text-sm font-semibold text-slate-700">Place Order</h2>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Service ID">
            <Input
              placeholder="e.g. 101"
              value={serviceId}
              onChange={(e) => setServiceId(e.target.value)}
              disabled={submitting}
            />
          </Field>
          <Field label="Link / Target URL">
            <Input
              placeholder="https://example.com/post"
              value={link}
              onChange={(e) => setLink(e.target.value)}
              disabled={submitting}
            />
          </Field>
          <Field label="Quantity">
            <Input
              type="number"
              placeholder="100"
              value={quantity}
              onChange={(e) => setQuantity(e.target.value)}
              disabled={submitting}
            />
          </Field>
        </div>
        <Button
          onClick={submitOrder}
          disabled={submitting || validUrls.length === 0}
          className="w-full"
        >
          {submitting ? "Sending..." : "Send Order to SMM API"}
        </Button>
      </Card>

      {result && (
        <Card className="p-4 bg-amber-50 border border-amber-200">
          <pre className="text-xs text-amber-900 whitespace-pre-wrap break-all">
            {result}
          </pre>
        </Card>
      )}
    </div>
  );
}