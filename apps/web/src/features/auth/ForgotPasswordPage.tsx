import { api, ApiError } from "@meridian/api-client";
import { forgotPasswordSchema } from "@meridian/contracts";
import { ShieldCheck } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Button } from "../../components/ui/Button";
import { Field } from "../../components/ui/Field";
import { Input } from "../../components/ui/Input";
import { WEBSITE_LOGIN_URL, goToWebsiteLogin } from "../../lib/website";
import { AuthLayout } from "./AuthLayout";

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const [pending, setPending] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError(null);

    const parsed = forgotPasswordSchema.safeParse({ email });
    if (!parsed.success) {
      setError("Enter a valid email address.");
      return;
    }
    setError(null);

    setPending(true);
    try {
      await api.auth.forgotPassword(parsed.data);
      setSent(true);
    } catch (cause) {
      setFormError(
        cause instanceof ApiError
          ? cause.message
          : "Could not request a password reset. Check your connection and try again.",
      );
    } finally {
      setPending(false);
    }
  }

  if (sent) {
    return (
      <AuthLayout>
        <div>
          <span
            className="mb-5 flex size-10 items-center justify-center rounded-full border border-accent/25 bg-accent/10 text-accent"
            aria-hidden="true"
          >
            <ShieldCheck className="size-5" />
          </span>
          <p className="label-micro">Check your inbox</p>
          <h1 className="mt-2 text-2xl font-light tracking-tight text-fg">
            Reset link sent
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-muted">
            If an account exists for {email.trim().toLowerCase()}, we sent a
            single-use link to reset the password. The link expires in 30
            minutes.
          </p>
          <div className="mt-6 space-y-3">
            <Button
              variant="primary"
              fullWidth
              onClick={() => {
                setSent(false);
                setEmail("");
              }}
            >
              Use a different email
            </Button>
            <Button variant="ghost" fullWidth onClick={goToWebsiteLogin}>
              Continue to website sign in
            </Button>
          </div>
          <p className="mt-8 text-center text-xs text-muted">
            Check spam if the email does not arrive.
          </p>
        </div>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout>
      <div className="mb-8">
        <p className="label-micro">Account recovery</p>
        <h1 className="mt-2 text-3xl font-light tracking-tight text-fg">
          Forgot password?
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-muted">
          Enter the email for your CRM account. If it matches an account, we
          will email a single-use reset link that expires in 30 minutes.
        </p>
      </div>

      <form
        className="space-y-4"
        onSubmit={(event) => void handleSubmit(event)}
        noValidate
      >
        <Field label="Email" htmlFor="forgot-email" error={error} required>
          <Input
            id="forgot-email"
            name="email"
            type="email"
            autoComplete="email"
            placeholder="you@studio.com"
            value={email}
            onChange={(event) => {
              setEmail(event.target.value);
              if (error) setError(null);
            }}
            invalid={Boolean(error)}
            required
          />
        </Field>

        {formError ? (
          <p role="alert" className="text-sm leading-relaxed text-danger">
            {formError}
          </p>
        ) : null}

        <Button type="submit" variant="primary" fullWidth loading={pending}>
          Send reset link
        </Button>
      </form>

      <p className="mt-8 text-center text-sm text-muted">
        <a
          href={WEBSITE_LOGIN_URL}
          className="font-medium text-fg underline decoration-border underline-offset-4 transition-colors hover:text-accent hover:decoration-accent/40"
        >
          Back to website sign in
        </a>
      </p>
    </AuthLayout>
  );
}
