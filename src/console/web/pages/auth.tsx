import { browserSupportsWebAuthn, startAuthentication, startRegistration } from '@simplewebauthn/browser';
import { useState } from 'preact/hooks';
import { errorMessage, post } from '../api';
import type { Status } from '../main';
import { Field } from '../ui';

type RegOptions = Parameters<typeof startRegistration>[0]['optionsJSON'];
type AuthOptions = Parameters<typeof startAuthentication>[0]['optionsJSON'];

function AuthCard(props: { title: string; children: preact.ComponentChildren }) {
  return (
    <div class="center-page">
      <div class="card auth-card">
        <div class="brand brand-lg">
          <span class="brand-mark" aria-hidden="true" />
          AppHarbor <span class="muted">console</span>
        </div>
        <h1>{props.title}</h1>
        {props.children}
      </div>
    </div>
  );
}

export function DeniedPage({ email }: { email?: string | undefined }) {
  return (
    <AuthCard title="Access denied">
      <p>
        {email ? (
          <>
            <strong>{email}</strong> is not an administrator of this console.
          </>
        ) : (
          'Your identity is not allowed to use this console.'
        )}
      </p>
      <p class="muted">Ask an existing administrator for an invitation.</p>
    </AuthCard>
  );
}

export function LoginPage({ status, onDone }: { status: Status; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const supported = browserSupportsWebAuthn();
  const login = async () => {
    setBusy(true);
    setError(null);
    try {
      const optionsJSON = await post<AuthOptions>('/auth/login/options');
      const response = await startAuthentication({ optionsJSON });
      await post('/auth/login/verify', { response });
      onDone();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <AuthCard title="Sign in">
      <p>
        Signed in to Cloudflare Access as <strong>{status.email}</strong>. Confirm with your passkey.
      </p>
      {!status.has_passkeys ? (
        <div class="alert alert-warning">
          No passkey is registered for this account yet. Use the enrollment link you received (it starts with
          <code> /enroll#code=</code>).
        </div>
      ) : !supported ? (
        <div class="alert alert-critical">This browser does not support passkeys (WebAuthn).</div>
      ) : (
        <button
          type="button"
          class="btn btn-primary btn-block"
          onClick={login}
          disabled={busy}
          aria-busy={busy}
        >
          {busy ? 'Waiting for your passkey…' : 'Sign in with a passkey'}
        </button>
      )}
      {error && (
        <div class="alert alert-critical" role="alert">
          {error}
        </div>
      )}
    </AuthCard>
  );
}

function codeFromFragment(): string {
  const m = /(?:^|[#&])code=([A-Za-z0-9_-]{43})(?:&|$)/.exec(location.hash);
  return m ? m[1]! : '';
}

export function EnrollPage({ status, onDone }: { status: Status; onDone: () => void }) {
  const [code] = useState(codeFromFragment);
  const [name, setName] = useState('My passkey');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const enroll = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const optionsJSON = await post<RegOptions>('/auth/enroll/options', { code });
      const response = await startRegistration({ optionsJSON });
      await post('/auth/enroll/verify', { code, response, name });
      // onDone navigates to "/" with replaceState: the code leaves the address bar and history.
      onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <AuthCard title="Register your passkey">
      <p>
        Enrolling <strong>{status.email}</strong>. Your passkey (Touch ID, Windows Hello, a security key or
        your phone) will be required to sign in, together with Cloudflare Access.
      </p>
      {!code ? (
        <div class="alert alert-critical">This enrollment link is incomplete. Ask for a new one.</div>
      ) : (
        <form onSubmit={enroll} class="stack">
          <Field label="Passkey name" hint="Helps you recognise it later, e.g. “MacBook Touch ID”.">
            <input
              value={name}
              maxLength={60}
              required
              onInput={(e) => setName((e.target as HTMLInputElement).value)}
              autoComplete="off"
            />
          </Field>
          <button type="submit" class="btn btn-primary btn-block" disabled={busy} aria-busy={busy}>
            {busy ? 'Waiting for your passkey…' : 'Create passkey'}
          </button>
        </form>
      )}
      {error && (
        <div class="alert alert-critical" role="alert">
          {error} The link is valid 15 minutes and works once.
        </div>
      )}
    </AuthCard>
  );
}
