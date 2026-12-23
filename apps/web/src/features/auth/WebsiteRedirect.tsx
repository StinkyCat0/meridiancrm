import { useEffect } from "react";
import {
  WEBSITE_LOGIN_URL,
  WEBSITE_REGISTER_URL,
  goToWebsiteLogin,
  goToWebsiteRegister,
} from "../../lib/website";

/**
 * Legacy CRM login routes hand off to the single Meridian website login.
 * The website page owns credential login, email MFA, and the CRM handoff.
 */
export default function WebsiteRedirect({
  destination = "login",
}: {
  destination?: "login" | "register";
}) {
  const isRegister = destination === "register";

  useEffect(() => {
    if (isRegister) goToWebsiteRegister();
    else goToWebsiteLogin();
  }, [isRegister]);

  return (
    <a
      href={isRegister ? WEBSITE_REGISTER_URL : WEBSITE_LOGIN_URL}
      className="sr-only"
    >
      Continue to Meridian website login
    </a>
  );
}
