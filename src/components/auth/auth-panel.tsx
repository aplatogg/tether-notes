"use client";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import type { CloudflareTetherClient } from "@/lib/cloudflare/client";
import { ArrowRight, LoaderCircle } from "lucide-react";

interface AuthPanelProps {
  client: CloudflareTetherClient;
  initialError?: string | null;
  onContinueLocal?: () => void;
}

type AuthMode = "sign-in" | "sign-up" | "forgot" | "reset";

export function AuthPanel({ client, initialError = null, onContinueLocal }: AuthPanelProps) {
  const [mode, setMode] = useState<AuthMode>("sign-in");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [resetToken, setResetToken] = useState("");
  const [error, setError] = useState<string | null>(initialError);
  const [message, setMessage] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    const token = params.get("reset")?.trim();
    if (!token) return;
    queueMicrotask(() => {
      setResetToken(token);
      setMode("reset");
      setError(null);
      setMessage(null);
    });
    params.delete("reset");
    const nextSearch = params.toString();
    const cleanUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ""}${window.location.hash}`;
    window.history.replaceState(null, "", cleanUrl);
  }, []);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setMessage(null);

    if (mode === "forgot") {
      const trimmedEmail = email.trim();
      if (!trimmedEmail) {
        setError("Enter your account email.");
        return;
      }
      setIsSubmitting(true);
      try {
        const { message: info, error: resetErr } = await client.auth.requestPasswordReset(trimmedEmail);
        if (resetErr) throw resetErr;
        setMessage(info ?? "If an account exists for that email, a password reset link has been sent.");
      } catch (caughtError) {
        setError(caughtError instanceof Error ? caughtError.message : "Failed to send reset email.");
      } finally {
        setIsSubmitting(false);
      }
      return;
    }

    if (mode === "reset") {
      if (!resetToken.trim()) {
        setError("Paste the reset code from your email.");
        return;
      }
      if (password.length < 8) {
        setError("Use at least 8 characters for your new password.");
        return;
      }
      if (password !== confirmPassword) {
        setError("Passwords do not match.");
        return;
      }
      setIsSubmitting(true);
      try {
        const { error: resetErr } = await client.auth.resetPassword({
          token: resetToken.trim(),
          newPassword: password,
        });
        if (resetErr) throw resetErr;
        setPassword("");
        setConfirmPassword("");
        setResetToken("");
        setMode("sign-in");
        setMessage("Password updated. Sign in with your new password.");
      } catch (caughtError) {
        setError(caughtError instanceof Error ? caughtError.message : "Failed to reset password.");
      } finally {
        setIsSubmitting(false);
      }
      return;
    }

    if (password.length < 8) {
      setError("Use at least 8 characters for your password.");
      return;
    }

    setIsSubmitting(true);

    try {
      if (mode === "sign-up") {
        const { data, error: signUpError } = await client.auth.signUp({
          email: email.trim(),
          password,
        });

        if (signUpError) {
          throw signUpError;
        }

        if (!data.session) {
          setMessage("Check your email to confirm the account, then sign in.");
          setMode("sign-in");
        }
      } else {
        const { error: signInError } = await client.auth.signInWithPassword({
          email: email.trim(),
          password,
        });

        if (signInError) {
          throw signInError;
        }
      }
    } catch (caughtError) {
      setError(
        caughtError instanceof Error ? caughtError.message : "Authentication failed.",
      );
    } finally {
      setIsSubmitting(false);
    }
  }

  function switchMode(nextMode: AuthMode) {
    setMode(nextMode);
    setPassword("");
    setConfirmPassword("");
    setError(null);
    setMessage(null);
  }

  const titleText =
    mode === "sign-in"
      ? "Sign in"
      : mode === "sign-up"
        ? "Create an account"
        : mode === "forgot"
          ? "Reset password"
          : "Set new password";

  const subtitleText =
    mode === "sign-in"
      ? "Open the notes tethered to your account."
      : mode === "sign-up"
        ? "Keep local-first notes in sync across your devices."
        : mode === "forgot"
          ? "Enter your account email to receive a password reset link."
          : "Enter your reset code and choose a new password.";

  return (
    <main className="auth-frame">
      <section className="auth-sheet" aria-labelledby="auth-title">
        <div className="brand-lockup auth-brand">
          <span className="brand-mark" aria-hidden="true">
            <span />
            <span />
          </span>
          <span>Tether Notes</span>
        </div>
        <div className="auth-copy">
          <h1 id="auth-title">{titleText}</h1>
          <p>{subtitleText}</p>
        </div>
        {mode === "sign-in" || mode === "sign-up" ? (
          <div className="auth-tabs" role="tablist" aria-label="Authentication mode">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "sign-in"}
              className={mode === "sign-in" ? "is-active" : undefined}
              onClick={() => switchMode("sign-in")}
            >
              Sign in
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "sign-up"}
              className={mode === "sign-up" ? "is-active" : undefined}
              onClick={() => switchMode("sign-up")}
            >
              Sign up
            </button>
          </div>
        ) : null}
        <form className="auth-form" onSubmit={handleSubmit}>
          {mode === "reset" ? (
            <>
              <label htmlFor="reset-token">Reset code</label>
              <input
                id="reset-token"
                type="text"
                autoComplete="off"
                required
                placeholder="Paste reset code"
                value={resetToken}
                onChange={(event) => setResetToken(event.target.value)}
              />
              <label htmlFor="reset-new-password">New password</label>
              <input
                id="reset-new-password"
                type="password"
                autoComplete="new-password"
                minLength={8}
                required
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
              <label htmlFor="reset-confirm-password">Confirm new password</label>
              <input
                id="reset-confirm-password"
                type="password"
                autoComplete="new-password"
                minLength={8}
                required
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
              />
            </>
          ) : (
            <>
              <label htmlFor="email">Email</label>
              <input
                id="email"
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(event) => setEmail(event.target.value)}
              />
              {mode === "forgot" ? null : (
                <>
                  <label htmlFor="password">Password</label>
                  <input
                    id="password"
                    type="password"
                    autoComplete={mode === "sign-in" ? "current-password" : "new-password"}
                    minLength={8}
                    required
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                  />
                </>
              )}
            </>
          )}
          {error ? <p className="form-message form-error" role="alert">{error}</p> : null}
          {message ? <p className="form-message form-success" role="status">{message}</p> : null}
          <button className="primary-button auth-submit" type="submit" disabled={isSubmitting}>
            {isSubmitting ? (
              <LoaderCircle className="spin" aria-hidden="true" />
            ) : (
              <ArrowRight aria-hidden="true" />
            )}
            {mode === "sign-in"
              ? "Sign in"
              : mode === "sign-up"
                ? "Create account"
                : mode === "forgot"
                  ? "Send reset link"
                  : "Update password"}
          </button>
          {mode === "sign-in" ? (
            <button
              className="secondary-button auth-local"
              type="button"
              onClick={() => switchMode("forgot")}
            >
              Forgot password?
            </button>
          ) : mode === "forgot" ? (
            <>
              <button
                className="secondary-button auth-local"
                type="button"
                onClick={() => switchMode("reset")}
              >
                I have a reset code
              </button>
              <button
                className="secondary-button auth-local"
                type="button"
                onClick={() => switchMode("sign-in")}
              >
                Back to sign in
              </button>
            </>
          ) : mode === "reset" ? (
            <button
              className="secondary-button auth-local"
              type="button"
              onClick={() => switchMode("sign-in")}
            >
              Back to sign in
            </button>
          ) : null}
          {onContinueLocal && (mode === "sign-in" || mode === "sign-up") ? (
            <button
              className="secondary-button auth-local"
              type="button"
              onClick={onContinueLocal}
            >
              Continue locally without an account
            </button>
          ) : null}
        </form>
        <p className="auth-foot">
          <Link href="/privacy">Privacy</Link>
        </p>
      </section>
    </main>
  );
}
