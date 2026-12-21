import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { useAuth } from "@/features/auth/AuthContext";
import { useEffect, useId, useState } from "react";
import { Navigate, useLocation, useNavigate } from "react-router-dom";
import logo from "../../media/logo.png";

export function LoginPage() {
  const { login, status, loading } = useAuth();
  const nav = useNavigate();
  const pinId = useId();
  const loc = useLocation();
  const [pin, setPin] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: setErr is a stable setState identity
  useEffect(() => setErr(null), [pin]);

  // Where the person was going when they were asked to sign in. The Texts
  // app opens /texts: sent to "/" after the PIN, it showed the dashboard.
  useEffect(() => {
    document.title = "Sign in · Edmund Harness";
  }, []);
  const dest = (loc.state as { from?: string } | null)?.from ?? "/";
  if (loading) return null;
  if (status?.authenticated) {
    return <Navigate to={dest} replace />;
  }

  const pinConfigured = status?.pinConfigured ?? false;

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    try {
      await login(pin);
      nav(dest, { replace: true });
    } catch (e) {
      setErr(e instanceof Error ? e.message : "login failed");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="min-h-dvh grid place-items-center px-5 py-12">
      <form onSubmit={onSubmit} className="w-full max-w-sm panel p-7 sm:p-9">
        <img src={logo} alt="Edmund" className="mb-8 w-40" width="160" height="48" />
        <h1 className="font-heading font-semibold text-3xl tracking-tight">Operator dashboard</h1>
        <p className="text-sm text-muted mt-1 mb-6">Enter your PIN to continue.</p>
        {!pinConfigured ? (
          <div className="mb-4 rounded-md border border-warn/40 bg-warn/10 p-3 text-xs text-warn">
            PIN not configured. Run{" "}
            <code className="font-mono">bun run dashboard:set-pin &lt;pin&gt;</code>.
          </div>
        ) : null}
        <label className="block text-sm font-medium mb-1.5" htmlFor={pinId}>
          PIN
        </label>
        <Input
          id={pinId}
          type="password"
          className="text-base py-2.5 tracking-[0.3em]"
          inputMode="numeric"
          autoComplete="one-time-code"
          autoFocus
          value={pin}
          onChange={(e) => setPin(e.target.value)}
          disabled={!pinConfigured || submitting}
        />
        {err ? <p className="text-xs text-danger mt-2">{err}</p> : null}
        <Button
          type="submit"
          variant="primary"
          size="lg"
          className="w-full mt-4"
          disabled={!pinConfigured || submitting || !pin}
        >
          {submitting ? "Signing in…" : "Sign in"}
        </Button>
      </form>
    </div>
  );
}
