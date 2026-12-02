'use client';

import { Suspense, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { api, storeTokens } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { ErrorBanner, Field } from '../../components/ui';

// Registration → straight into the app. Email verification was removed:
// new accounts are created verified and the backend returns a session
// immediately. The only no-session case is an email that already has an
// account, which surfaces as an error pointing at sign-in.
export default function Register() {
  return (
    <Suspense fallback={null}>
      <RegisterInner />
    </Suspense>
  );
}

function RegisterInner() {
  const router = useRouter();
  const params = useSearchParams();
  const { setUser } = useAuth();
  // ?next=/invite/<token> etc. — an invite link that bounced here because the
  // invited person had no account yet. After registering they should land
  // straight on the invite accept, skipping onboarding. Sanitized to an
  // app-relative path.
  const next = params.get('next');
  const dest = next && next.startsWith('/') && !next.startsWith('//') ? next : '/onboarding';

  const [form, setForm] = useState({ firstName: '', lastName: '', email: '', password: '', acceptTerms: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function register(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      const data = await api<{ user?: unknown; accessToken?: string; refreshToken?: string; message?: string }>('/api/auth/register', {
        method: 'POST',
        body: { ...form, acceptTerms: true },
      });
      // The backend creates verified accounts and returns a session
      // immediately — go straight into the app, no email needed.
      if (data.accessToken && data.refreshToken) {
        storeTokens({ accessToken: data.accessToken, refreshToken: data.refreshToken });
        router.replace(dest);
        return;
      }
      // No session back: this email already has a verified account. Nothing
      // was emailed — point the user at sign-in instead of a code screen.
      setError(data.message ?? 'An account with this email already exists. Please sign in.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Registration failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-wrap">
      <div className="auth-card">
        <div className="auth-brand"><span className="mark">L</span> Lumen</div>
        <div className="card card-pad">
          <div className="auth-title">Create your account</div>
          <div className="auth-sub" style={{ marginBottom: 22 }}>Upload credit agreements and borrower financials — Lumen reads, extracts, and tests them, with citations for every number.</div>
          <ErrorBanner message={error} />
          {params.get('invite') ? (
            <div className="badge badge-blue" style={{ marginBottom: 14 }}>You have a pending team invitation</div>
          ) : null}
          <form onSubmit={register} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <Field label="First name">
                <input className="input" required maxLength={60} value={form.firstName}
                  onChange={(e) => setForm({ ...form, firstName: e.target.value })} autoComplete="given-name" />
              </Field>
              <Field label="Last name">
                <input className="input" required maxLength={60} value={form.lastName}
                  onChange={(e) => setForm({ ...form, lastName: e.target.value })} autoComplete="family-name" />
              </Field>
            </div>
            <Field label="Email">
              <input className="input" type="email" required value={form.email}
                onChange={(e) => setForm({ ...form, email: e.target.value })} autoComplete="email" />
            </Field>
            <Field label="Password" hint="At least 10 characters.">
              <input className="input" type="password" required minLength={10} value={form.password}
                onChange={(e) => setForm({ ...form, password: e.target.value })} autoComplete="new-password" />
            </Field>
            <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 13, color: 'var(--text-secondary)', cursor: 'pointer' }}>
              <input type="checkbox" required checked={form.acceptTerms}
                onChange={(e) => setForm({ ...form, acceptTerms: e.target.checked })} style={{ accentColor: 'var(--blue)', marginTop: 2 }} />
              <span>I agree to the <Link href="/terms">Terms of Service</Link> and <Link href="/privacy">Privacy Policy</Link>.</span>
            </label>
            <button className="btn btn-primary btn-lg btn-block" disabled={busy || !form.acceptTerms} type="submit">
              {busy ? 'Creating account…' : 'Create account'}
            </button>
          </form>
          <div style={{ height: 1, background: 'var(--border)', margin: '20px 0' }} />
          <div className="auth-foot" style={{ marginTop: 0 }}>
            Already have an account? <Link href="/sign-in">Sign in</Link>
          </div>
        </div>
        <div className="auth-foot">© 2026 Lumen — Covenant & Portfolio Intelligence</div>
      </div>
    </div>
  );
}
