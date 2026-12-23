import { api, ApiError } from "@meridian/api-client";
import { resetPasswordSchema } from "@meridian/contracts";
import { AlertCircle, ShieldCheck } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Link, useParams } from "react-router-dom";
import { Button } from "../../components/ui/Button";
import { Field } from "../../components/ui/Field";
import { PasswordInput } from "./PasswordInput";
import { WEBSITE_LOGIN_URL, goToWebsiteLogin } from "../../lib/website";
import { AuthLayout } from "./AuthLayout";

interface ResetFieldErrors {
  password?: string;
  confirm?: string;
}

function ResetUnavailable({
  title,
  description,
}: {
  title: string;
  description: string;
}) {
  return (
    <div>
      <span
        className="mb-5 flex size-10 items-center justify-center rounded-full border border-danger/25 bg-danger/10 text-danger"
        aria-hidden="true"
      >
        <AlertCircle className="size-5" />
      </span>
      <h1 className="text-2xl font-light tracking-tight text-fg">{title}</h1>
      <p className="mt-2 text-sm leading-relaxed text-muted">{description}</p>
      <div className="mt-5 space-y-2">
        <Link
          to="/forgot-password"
          className="block text-sm font-medium text-accent underline decoration-accent/30 underline-offset-4 hover:decoration-accent"
        >
          Request a new reset link
        </Link>
      </div>
      <p className="mt-8 text-sm text-muted">
        <a
          href={WEBSITE_LOGIN_URL}
          className="font-medium text-fg underline decoration-border underline-offset-4 transition-colors hover:text-accent hover:decoration-accent/40"
        >
          Back to website sign in
        </a>
      </p>
    </div>
  );
}

export default function ResetPasswordPage() {
  const { token = "" } = useParams<{ token: string }>();
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [errors, setErrors] = useState<ResetFieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [done, setDone] = useState(false);
  const [unavailable, setUnavailable] = useState<{
    title: string;
    description: string;
  } | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError(null);

    const passwordResult =
      resetPasswordSchema.shape.password.safeParse(password);
    const passwordError = passwordResult.success
      ? undefined
      : passwordResult.error.issues[0]?.message;
    const confirmError =
      password === confirm ? undefined : "Passwords do not match.";
    setErrors({ password: passwordError, confirm: confirmError });
    if (!passwordResult.success || confirmError) return;

    setPending(true);
    try {
      await api.auth.resetPassword({
        token,
        password: passwordResult.data,
      });
      setPassword("");
      setConfirm("");
      setDone(true);
    } catch (cause) {
      if (cause instanceof ApiError) {
        if (cause.status === 409) {
          setUnavailable({
            title: "Reset link already used",
            description:
              "This password reset link has already been used. Request a new one if you still need to change your password.",
          });
          return;
        }
        if (cause.status === 410) {
          setUnavailable({
            title: "Reset link expired",
            description:
              "This password reset link has expired. Request a new one to continue.",
          });
          return;
        }
        if (cause.status === 400 || cause.status === 404) {
          setUnavailable({
            title: "Reset link invalid",
            description:
              "This password reset link is invalid. Open the newest link from your email or request a new one.",
          });
          return;
        }
        setFormError(cause.message);
        return;
      }
      setFormError(
        "Could not reset your password. Check your connection and try again.",
      );
    } finally {
      setPending(false);
    }
  }

  if (!token) {
    return (
      <AuthLayout>
        <ResetUnavailable
          title="Reset link missing"
          description="Open the link from your password reset email, or request a new one."
        />
      </AuthLayout>
    );
  }

  if (unavailable) {
    return (
      <AuthLayout>
        <ResetUnavailable
          title={unavailable.title}
          description={unavailable.description}
        />
      </AuthLayout>
    );
  }

  if (done) {
    return (
      <AuthLayout>
        <div>
          <span
            className="mb-5 flex size-10 items-center justify-center rounded-full border border-accent/25 bg-accent/10 text-accent"
            aria-hidden="true"
          >
            <ShieldCheck className="size-5" />
          </span>
          <p className="label-micro">Password updated</p>
          <h1 className="mt-2 text-2xl font-light tracking-tight text-fg">
            Password reset
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-muted">
            Your password was changed and other active sessions were signed out.
            Continue to the Meridian website to sign in.
          </p>
          <div className="mt-6">
            <Button variant="primary" fullWidth onClick={goToWebsiteLogin}>
              Continue to website sign in
            </Button>
          </div>
          <p className="mt-8 text-center text-sm text-muted">
            <a
              href={WEBSITE_LOGIN_URL}
              className="font-medium text-fg underline decoration-border underline-offset-4 transition-colors hover:text-accent hover:decoration-accent/40"
            >
              Open website sign in
            </a>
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
          Set a new password
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-muted">
          Choose a new password for your CRM account. This single-use link
          expires 30 minutes after it was requested.
        </p>
      </div>

      <form
        className="space-y-4"
        onSubmit={(event) => void handleSubmit(event)}
        noValidate
      >
        <Field
          label="New password"
          htmlFor="reset-password"
          error={errors.password}
          hint="10+ characters, with at least one letter and one number."
          required
        >
          <PasswordInput
            id="reset-password"
            name="password"
            autoComplete="new-password"
            placeholder="Choose a password"
            value={password}
            onChange={(event) => {
              setPassword(event.target.value);
              if (errors.password)
                setErrors((current) => ({
                  ...current,
                  password: undefined,
                }));
            }}
            invalid={Boolean(errors.password)}
            required
          />
        </Field>

        <Field
          label="Confirm new password"
          htmlFor="reset-confirm"
          error={errors.confirm}
          required
        >
          <PasswordInput
            id="reset-confirm"
            name="confirm-password"
            autoComplete="new-password"
            placeholder="Repeat the password"
            value={confirm}
            onChange={(event) => {
              setConfirm(event.target.value);
              if (errors.confirm)
                setErrors((current) => ({ ...current, confirm: undefined }));
            }}
            invalid={Boolean(errors.confirm)}
            required
          />
        </Field>

        {formError ? (
          <p role="alert" className="text-sm leading-relaxed text-danger">
            {formError}
          </p>
        ) : null}

        <Button type="submit" variant="primary" fullWidth loading={pending}>
          Reset password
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
