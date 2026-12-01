import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { MfaSetup } from "@meridian/contracts";
import { LogOut, ShieldCheck } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { api, ApiError } from "@meridian/api-client";
import { Avatar } from "../../components/ui/Avatar";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "../../components/ui/Card";
import { Field } from "../../components/ui/Field";
import { Input } from "../../components/ui/Input";
import { useAuth } from "../../lib/auth";
import { queryKeys } from "../../lib/query";

/** Matches the six-digit codes authenticator apps generate. */
const MFA_CODE_PATTERN = /^\d{6}$/;

function messageFor(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

export function ProfileSection() {
  const { user, refreshMe, logout } = useAuth();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [name, setName] = useState(user?.name ?? "");
  const [avatarUrl, setAvatarUrl] = useState(user?.avatarUrl ?? "");
  const [profileError, setProfileError] = useState<string | null>(null);
  const [savingProfile, setSavingProfile] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [savingPassword, setSavingPassword] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [mfaSetup, setMfaSetup] = useState<MfaSetup | null>(null);
  const [mfaCode, setMfaCode] = useState("");
  const [disableCode, setDisableCode] = useState("");
  const [mfaError, setMfaError] = useState<string | null>(null);
  const [startingMfaSetup, setStartingMfaSetup] = useState(false);
  const [enablingMfa, setEnablingMfa] = useState(false);
  const [disablingMfa, setDisablingMfa] = useState(false);

  const mfaStatusQuery = useQuery({
    queryKey: queryKeys.auth.mfaStatus,
    queryFn: api.auth.mfaStatus,
  });
  const mfaEnabled = mfaStatusQuery.data?.enabled ?? false;

  useEffect(() => {
    setName(user?.name ?? "");
    setAvatarUrl(user?.avatarUrl ?? "");
  }, [user]);

  async function handleProfileSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setProfileError(null);
    const trimmedName = name.trim();
    if (trimmedName.length < 2 || trimmedName.length > 80) {
      setProfileError("Name must be between 2 and 80 characters.");
      return;
    }
    const trimmedAvatar = avatarUrl.trim();
    if (trimmedAvatar.length > 0) {
      try {
        new URL(trimmedAvatar);
      } catch {
        setProfileError("Avatar URL must be a complete https:// address.");
        return;
      }
    }

    setSavingProfile(true);
    try {
      await api.auth.updateProfile({
        name: trimmedName,
        avatarUrl: trimmedAvatar || null,
      });
      await refreshMe();
      await queryClient.invalidateQueries({ queryKey: queryKeys.auth.me });
      await queryClient.invalidateQueries({
        queryKey: queryKeys.workspace.members,
      });
      await queryClient.invalidateQueries({ queryKey: ["workspace", "audit"] });
      toast.success("Profile updated");
    } catch (cause) {
      const message = messageFor(cause, "Could not update your profile.");
      setProfileError(message);
      toast.error(message);
    } finally {
      setSavingProfile(false);
    }
  }

  async function handlePasswordSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPasswordError(null);
    if (newPassword.length < 10) {
      setPasswordError("Password must be at least 10 characters.");
      return;
    }
    if (!/[a-zA-Z]/.test(newPassword) || !/[0-9]/.test(newPassword)) {
      setPasswordError("Password must contain a letter and a number.");
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordError("New passwords do not match.");
      return;
    }

    setSavingPassword(true);
    try {
      await api.auth.changePassword({
        currentPassword,
        newPassword,
      });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      toast.success("Password updated");
    } catch (cause) {
      const message = messageFor(cause, "Could not change your password.");
      setPasswordError(message);
      toast.error(message);
    } finally {
      setSavingPassword(false);
    }
  }

  async function handleStartMfaSetup() {
    setMfaError(null);
    setStartingMfaSetup(true);
    try {
      const result = await api.auth.mfaSetup();
      setMfaSetup(result);
      setMfaCode("");
    } catch (cause) {
      const message = messageFor(cause, "Could not start two-factor setup.");
      setMfaError(message);
      toast.error(message);
    } finally {
      setStartingMfaSetup(false);
    }
  }

  function cancelMfaSetup() {
    setMfaSetup(null);
    setMfaCode("");
    setMfaError(null);
  }

  async function handleEnableMfa(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setMfaError(null);

    const trimmedCode = mfaCode.trim();
    if (!MFA_CODE_PATTERN.test(trimmedCode)) {
      setMfaError("Enter the 6-digit code from your authenticator app.");
      return;
    }

    setEnablingMfa(true);
    try {
      const status = await api.auth.mfaEnable(trimmedCode);
      queryClient.setQueryData(queryKeys.auth.mfaStatus, status);
      setMfaSetup(null);
      setMfaCode("");
      await queryClient.invalidateQueries({
        queryKey: queryKeys.auth.mfaStatus,
      });
      toast.success("Two-factor authentication enabled");
    } catch (cause) {
      const message = messageFor(
        cause,
        "Could not enable two-factor authentication.",
      );
      setMfaError(message);
      toast.error(message);
    } finally {
      setEnablingMfa(false);
    }
  }

  async function handleDisableMfa(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setMfaError(null);

    const trimmedCode = disableCode.trim();
    if (!MFA_CODE_PATTERN.test(trimmedCode)) {
      setMfaError("Enter the current 6-digit code to disable two-factor.");
      return;
    }

    setDisablingMfa(true);
    try {
      const status = await api.auth.mfaDisable(trimmedCode);
      queryClient.setQueryData(queryKeys.auth.mfaStatus, status);
      setDisableCode("");
      await queryClient.invalidateQueries({
        queryKey: queryKeys.auth.mfaStatus,
      });
      toast.success("Two-factor authentication disabled");
    } catch (cause) {
      const message = messageFor(
        cause,
        "Could not disable two-factor authentication.",
      );
      setMfaError(message);
      toast.error(message);
    } finally {
      setDisablingMfa(false);
    }
  }

  async function handleSignOut() {
    setSigningOut(true);
    try {
      await logout();
      navigate("/login", { replace: true });
    } catch {
      toast.error("Sign out failed. Check your connection and try again.");
    } finally {
      setSigningOut(false);
    }
  }

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card>
        <CardHeader>
          <div>
            <CardTitle>Profile</CardTitle>
            <CardDescription className="mt-1">
              How you appear across the workspace.
            </CardDescription>
          </div>
        </CardHeader>
        <CardContent>
          <form
            className="space-y-4"
            onSubmit={(event) => void handleProfileSubmit(event)}
          >
            <div className="flex items-center gap-3">
              <Avatar
                name={name || user?.name || "Unassigned"}
                src={avatarUrl || null}
                size="lg"
              />
              <div className="min-w-0">
                <p className="truncate text-sm font-medium text-fg">
                  {name || "Your name"}
                </p>
                <p className="truncate text-xs text-muted">
                  {user?.email ?? "—"}
                </p>
              </div>
            </div>

            <Field label="Name" htmlFor="profile-name" required>
              <Input
                id="profile-name"
                value={name}
                maxLength={80}
                onChange={(event) => setName(event.target.value)}
              />
            </Field>

            <Field
              label="Avatar URL"
              htmlFor="profile-avatar"
              hint="Optional. Use a full URL."
            >
              <Input
                id="profile-avatar"
                type="url"
                value={avatarUrl}
                maxLength={500}
                placeholder="https://…"
                onChange={(event) => setAvatarUrl(event.target.value)}
              />
            </Field>

            <Field
              label="Email"
              htmlFor="profile-email"
              hint="Email cannot be changed here."
            >
              <Input
                id="profile-email"
                value={user?.email ?? ""}
                readOnly
                className="opacity-60"
              />
            </Field>

            {profileError ? (
              <p role="alert" className="text-sm leading-relaxed text-danger">
                {profileError}
              </p>
            ) : null}

            <Button type="submit" variant="primary" loading={savingProfile}>
              Save profile
            </Button>
          </form>
        </CardContent>
      </Card>

      <div className="space-y-4">
        <Card>
          <CardHeader>
            <div>
              <CardTitle>Password</CardTitle>
              <CardDescription className="mt-1">
                Changing your password signs out other refresh sessions.
              </CardDescription>
            </div>
          </CardHeader>
          <CardContent>
            <form
              className="space-y-4"
              onSubmit={(event) => void handlePasswordSubmit(event)}
            >
              <Field
                label="Current password"
                htmlFor="password-current"
                required
              >
                <Input
                  id="password-current"
                  type="password"
                  autoComplete="current-password"
                  value={currentPassword}
                  onChange={(event) => setCurrentPassword(event.target.value)}
                />
              </Field>
              <Field
                label="New password"
                htmlFor="password-new"
                required
                hint="10+ characters with a letter and a number."
              >
                <Input
                  id="password-new"
                  type="password"
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(event) => setNewPassword(event.target.value)}
                />
              </Field>
              <Field
                label="Confirm new password"
                htmlFor="password-confirm"
                required
              >
                <Input
                  id="password-confirm"
                  type="password"
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(event) => setConfirmPassword(event.target.value)}
                />
              </Field>

              {passwordError ? (
                <p role="alert" className="text-sm leading-relaxed text-danger">
                  {passwordError}
                </p>
              ) : null}

              <Button
                type="submit"
                variant="secondary"
                loading={savingPassword}
              >
                <ShieldCheck className="size-4" aria-hidden="true" />
                Change password
              </Button>
            </form>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <div>
              <CardTitle>Session</CardTitle>
              <CardDescription className="mt-1">
                End this session and return to the sign-in screen.
              </CardDescription>
            </div>
          </CardHeader>
          <CardContent>
            <Button
              variant="danger"
              loading={signingOut}
              onClick={() => void handleSignOut()}
            >
              <LogOut className="size-4" aria-hidden="true" />
              Sign out
            </Button>
          </CardContent>
        </Card>
      </div>

      <Card className="lg:col-span-2">
        <CardHeader>
          <div>
            <CardTitle>Two-factor authentication</CardTitle>
            <CardDescription className="mt-1">
              Require a 6-digit code from your authenticator app when you sign
              in.
            </CardDescription>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          {mfaStatusQuery.isPending ? (
            <p role="status" className="text-sm text-muted">
              Checking two-factor status…
            </p>
          ) : mfaStatusQuery.isError ? (
            <div className="space-y-3">
              <p role="alert" className="text-sm leading-relaxed text-danger">
                Could not load your two-factor status.
              </p>
              <Button
                variant="secondary"
                onClick={() => void mfaStatusQuery.refetch()}
              >
                Try again
              </Button>
            </div>
          ) : mfaEnabled ? (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="success">Enabled</Badge>
                <p className="text-sm text-muted">
                  Sign-in requires a 6-digit code from your authenticator app.
                </p>
              </div>

              <form
                className="max-w-sm space-y-3"
                onSubmit={(event) => void handleDisableMfa(event)}
                noValidate
              >
                <Field
                  label="Current code"
                  htmlFor="mfa-disable-code"
                  hint="Enter the current 6-digit code to turn two-factor authentication off."
                  required
                >
                  <Input
                    id="mfa-disable-code"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    pattern="[0-9]*"
                    maxLength={6}
                    placeholder="000000"
                    value={disableCode}
                    onChange={(event) =>
                      setDisableCode(
                        event.target.value.replace(/\D/g, "").slice(0, 6),
                      )
                    }
                    invalid={Boolean(mfaError)}
                    required
                  />
                </Field>

                {mfaError ? (
                  <p
                    role="alert"
                    className="text-sm leading-relaxed text-danger"
                  >
                    {mfaError}
                  </p>
                ) : null}

                <Button type="submit" variant="danger" loading={disablingMfa}>
                  Disable two-factor authentication
                </Button>
              </form>
            </div>
          ) : mfaSetup ? (
            <div className="space-y-4">
              <div className="space-y-3">
                <p className="text-sm text-fg">
                  Add this account to your authenticator app, then enter the
                  code it shows.
                </p>
                <div className="space-y-1">
                  <p className="label-micro">Setup key</p>
                  <code
                    aria-label="Two-factor setup key"
                    className="block select-all break-all rounded-input border border-border bg-surface-2 px-3 py-2 font-mono text-xs text-fg"
                  >
                    {mfaSetup.secret}
                  </code>
                </div>
                <div className="space-y-1">
                  <p className="label-micro">otpauth URL</p>
                  <code
                    aria-label="Two-factor otpauth URL"
                    className="block select-all break-all rounded-input border border-border bg-surface-2 px-3 py-2 font-mono text-xs text-fg"
                  >
                    {mfaSetup.otpauthUrl}
                  </code>
                </div>
              </div>

              <form
                className="max-w-sm space-y-3"
                onSubmit={(event) => void handleEnableMfa(event)}
                noValidate
              >
                <Field
                  label="Verification code"
                  htmlFor="mfa-enable-code"
                  hint="Enter the 6-digit code from your authenticator app."
                  required
                >
                  <Input
                    id="mfa-enable-code"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    pattern="[0-9]*"
                    maxLength={6}
                    autoFocus
                    placeholder="000000"
                    value={mfaCode}
                    onChange={(event) =>
                      setMfaCode(
                        event.target.value.replace(/\D/g, "").slice(0, 6),
                      )
                    }
                    invalid={Boolean(mfaError)}
                    required
                  />
                </Field>

                {mfaError ? (
                  <p
                    role="alert"
                    className="text-sm leading-relaxed text-danger"
                  >
                    {mfaError}
                  </p>
                ) : null}

                <div className="flex flex-wrap gap-2">
                  <Button type="submit" variant="primary" loading={enablingMfa}>
                    Verify and enable
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={enablingMfa}
                    onClick={cancelMfaSetup}
                  >
                    Cancel
                  </Button>
                </div>
              </form>
            </div>
          ) : (
            <div className="space-y-3">
              <p className="text-sm text-muted">
                Two-factor authentication is off. Add an extra layer of
                protection with a code from your authenticator app.
              </p>
              {mfaError ? (
                <p role="alert" className="text-sm leading-relaxed text-danger">
                  {mfaError}
                </p>
              ) : null}
              <Button
                variant="primary"
                loading={startingMfaSetup}
                onClick={() => void handleStartMfaSetup()}
              >
                <ShieldCheck className="size-4" aria-hidden="true" />
                Set up authenticator
              </Button>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
