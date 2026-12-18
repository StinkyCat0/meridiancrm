import { useQuery, useQueryClient } from "@tanstack/react-query";
import { LogOut, ShieldCheck } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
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
import { OtpInput } from "../../components/ui/OtpInput";
import { useAuth } from "../../lib/auth";
import { goToWebsiteLogin } from "../../lib/website";
import { queryKeys } from "../../lib/query";

/** Matches the six-digit codes emailed for two-factor verification. */
const MFA_CODE_PATTERN = /^\d{6}$/;

function messageFor(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

export function ProfileSection() {
  const { user, refreshMe, logout } = useAuth();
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
  const [mfaPurpose, setMfaPurpose] = useState<"enable" | "disable" | null>(
    null,
  );
  const [mfaExpiresIn, setMfaExpiresIn] = useState<number | null>(null);
  const [mfaCode, setMfaCode] = useState("");
  const [disableCode, setDisableCode] = useState("");
  const [mfaError, setMfaError] = useState<string | null>(null);
  const [sendingMfaCode, setSendingMfaCode] = useState(false);
  const [enablingMfa, setEnablingMfa] = useState(false);
  const [disablingMfa, setDisablingMfa] = useState(false);
  const sendingMfaCodeRef = useRef(false);
  const enablingMfaRef = useRef(false);
  const disablingMfaRef = useRef(false);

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

  async function handleSendMfaCode(purpose: "enable" | "disable") {
    if (sendingMfaCodeRef.current) return;
    sendingMfaCodeRef.current = true;
    setMfaError(null);
    setSendingMfaCode(true);
    try {
      const result = await api.auth.mfaEmailRequest(purpose);
      setMfaPurpose(purpose);
      setMfaExpiresIn(result.expiresIn);
      if (purpose === "enable") {
        setMfaCode("");
      } else {
        setDisableCode("");
      }
      toast.success("Verification code sent to your email");
    } catch (cause) {
      const message = messageFor(cause, "Could not send a verification code.");
      setMfaError(message);
      toast.error(message);
    } finally {
      sendingMfaCodeRef.current = false;
      setSendingMfaCode(false);
    }
  }

  function cancelMfaChallenge() {
    setMfaPurpose(null);
    setMfaExpiresIn(null);
    setMfaCode("");
    setDisableCode("");
    setMfaError(null);
  }

  async function enableMfa(rawCode: string) {
    if (enablingMfaRef.current) return;
    setMfaError(null);

    const code = rawCode.trim();
    if (!MFA_CODE_PATTERN.test(code)) {
      setMfaError("Enter the 6-digit code emailed to you.");
      setMfaCode("");
      return;
    }

    enablingMfaRef.current = true;
    setEnablingMfa(true);
    try {
      const status = await api.auth.mfaEnable(code);
      queryClient.setQueryData(queryKeys.auth.mfaStatus, status);
      cancelMfaChallenge();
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
      setMfaCode("");
      toast.error(message);
    } finally {
      enablingMfaRef.current = false;
      setEnablingMfa(false);
    }
  }

  async function disableMfa(rawCode: string) {
    if (disablingMfaRef.current) return;
    setMfaError(null);

    const code = rawCode.trim();
    if (!MFA_CODE_PATTERN.test(code)) {
      setMfaError("Enter the 6-digit code emailed to you.");
      setDisableCode("");
      return;
    }

    disablingMfaRef.current = true;
    setDisablingMfa(true);
    try {
      const status = await api.auth.mfaDisable(code);
      queryClient.setQueryData(queryKeys.auth.mfaStatus, status);
      cancelMfaChallenge();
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
      setDisableCode("");
      toast.error(message);
    } finally {
      disablingMfaRef.current = false;
      setDisablingMfa(false);
    }
  }

  async function handleSignOut() {
    setSigningOut(true);
    try {
      await logout();
      goToWebsiteLogin();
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
              Require a 6-digit code emailed to your account when you sign in.
              No authenticator app is required.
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
                  Sign-in requires a 6-digit code emailed to your account. No
                  authenticator app is required.
                </p>
              </div>

              {mfaPurpose === "disable" ? (
                <div className="space-y-3">
                  <p className="text-sm text-fg">
                    We emailed a 6-digit code to{" "}
                    <span className="font-medium">
                      {user?.email ?? "your email address"}
                    </span>
                    . It expires in{" "}
                    {mfaExpiresIn
                      ? Math.max(1, Math.ceil(mfaExpiresIn / 60))
                      : 10}{" "}
                    minutes. Check your spam or junk folder if it does not
                    arrive.
                  </p>
                  <form
                    className="max-w-sm space-y-3"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void disableMfa(disableCode);
                    }}
                    noValidate
                  >
                    <Field
                      label="Email code"
                      htmlFor="mfa-disable-code"
                      hint="Enter the 6-digit code we emailed you."
                      error={mfaError}
                      required
                    >
                      <OtpInput
                        id="mfa-disable-code"
                        aria-label="Email verification code"
                        value={disableCode}
                        onChange={setDisableCode}
                        onComplete={(code) => void disableMfa(code)}
                        disabled={disablingMfa || sendingMfaCode}
                        invalid={Boolean(mfaError)}
                        autoFocus
                      />
                    </Field>

                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="submit"
                        variant="danger"
                        loading={disablingMfa}
                        disabled={sendingMfaCode}
                      >
                        Verify and disable
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        loading={sendingMfaCode}
                        disabled={disablingMfa}
                        onClick={() => void handleSendMfaCode("disable")}
                      >
                        Resend code
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        disabled={disablingMfa || sendingMfaCode}
                        onClick={cancelMfaChallenge}
                      >
                        Cancel
                      </Button>
                    </div>
                  </form>
                </div>
              ) : (
                <div className="space-y-3">
                  <p className="text-sm text-muted">
                    To turn two-factor authentication off, we will email a
                    6-digit code to{" "}
                    <span className="font-medium">
                      {user?.email ?? "your email address"}
                    </span>
                    . Check your spam or junk folder if it does not arrive.
                  </p>
                  {mfaError ? (
                    <p
                      role="alert"
                      className="text-sm leading-relaxed text-danger"
                    >
                      {mfaError}
                    </p>
                  ) : null}
                  <Button
                    variant="danger"
                    loading={sendingMfaCode}
                    disabled={sendingMfaCode}
                    onClick={() => void handleSendMfaCode("disable")}
                  >
                    Send code to disable
                  </Button>
                </div>
              )}
            </div>
          ) : mfaPurpose === "enable" ? (
            <div className="space-y-3">
              <p className="text-sm text-fg">
                We emailed a 6-digit code to{" "}
                <span className="font-medium">
                  {user?.email ?? "your email address"}
                </span>
                . It expires in{" "}
                {mfaExpiresIn ? Math.max(1, Math.ceil(mfaExpiresIn / 60)) : 10}{" "}
                minutes. No authenticator app is required. Check your spam or
                junk folder if it does not arrive.
              </p>
              <form
                className="max-w-sm space-y-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  void enableMfa(mfaCode);
                }}
                noValidate
              >
                <Field
                  label="Email code"
                  htmlFor="mfa-enable-code"
                  hint="Enter the 6-digit code we emailed you."
                  error={mfaError}
                  required
                >
                  <OtpInput
                    id="mfa-enable-code"
                    aria-label="Email verification code"
                    value={mfaCode}
                    onChange={setMfaCode}
                    onComplete={(code) => void enableMfa(code)}
                    disabled={enablingMfa || sendingMfaCode}
                    invalid={Boolean(mfaError)}
                    autoFocus
                  />
                </Field>

                <div className="flex flex-wrap gap-2">
                  <Button
                    type="submit"
                    variant="primary"
                    loading={enablingMfa}
                    disabled={sendingMfaCode}
                  >
                    Verify and enable
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    loading={sendingMfaCode}
                    disabled={enablingMfa}
                    onClick={() => void handleSendMfaCode("enable")}
                  >
                    Resend code
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={enablingMfa || sendingMfaCode}
                    onClick={cancelMfaChallenge}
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
                protection with a 6-digit code emailed to your account when you
                sign in. No authenticator app is required.
              </p>
              {mfaError ? (
                <p role="alert" className="text-sm leading-relaxed text-danger">
                  {mfaError}
                </p>
              ) : null}
              <Button
                variant="primary"
                loading={sendingMfaCode}
                disabled={sendingMfaCode}
                onClick={() => void handleSendMfaCode("enable")}
              >
                <ShieldCheck className="size-4" aria-hidden="true" />
                Send code to verify email
              </Button>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
