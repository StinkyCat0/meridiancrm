import { Globe2 } from "lucide-react";
import { useEffect } from "react";
import { AuthLayout } from "./AuthLayout";
import {
  WEBSITE_LOGIN_URL,
  WEBSITE_REGISTER_URL,
  goToWebsiteLogin,
  goToWebsiteRegister,
} from "../../lib/website";

export default function WebsiteRedirect({
  destination = "login",
}: {
  destination?: "login" | "register";
}) {
  const isRegister = destination === "register";
  const target = isRegister ? WEBSITE_REGISTER_URL : WEBSITE_LOGIN_URL;

  useEffect(() => {
    if (isRegister) goToWebsiteRegister();
    else goToWebsiteLogin();
  }, [isRegister]);

  return (
    <AuthLayout>
      <div className="text-center">
        <span className="mx-auto flex size-11 items-center justify-center rounded-full border border-accent/25 bg-accent/10 text-accent">
          <Globe2 className="size-5" aria-hidden="true" />
        </span>
        <p className="label-micro mt-5">Meridian website</p>
        <h1 className="mt-2 text-2xl font-light tracking-tight text-fg">
          {isRegister
            ? "Create your website account"
            : "Sign in on the website"}
        </h1>
        <p className="mt-3 text-sm leading-relaxed text-muted">
          The CRM uses your Meridian website identity. Staff with CRM access
          return here automatically after sign-in.
        </p>
        <a
          href={target}
          className="mt-6 inline-flex items-center justify-center text-sm font-medium text-accent underline decoration-accent/30 underline-offset-4 hover:decoration-accent"
        >
          Continue to the website
        </a>
      </div>
    </AuthLayout>
  );
}
