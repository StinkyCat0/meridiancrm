// The website is the only identity provider for the CRM. Staff sign in on the
// Meridian website and return through the one-time handoff.
const configuredOrigin = (
  (import.meta.env.VITE_WEBSITE_URL as string | undefined) ??
  (import.meta.env.VITE_WEBSITE_PUBLIC_URL as string | undefined) ??
  ""
).trim();

// Local development must never fall back to the live website; point at the
// local website dev server instead. Production builds keep the public origin.
const defaultOrigin = import.meta.env.DEV
  ? "http://localhost:5174"
  : "https://meridianstudios.org";

export const WEBSITE_ORIGIN = (configuredOrigin || defaultOrigin).replace(
  /\/+$/,
  "",
);

// The query string also avoids a stale HTML entry cached before the website
// removed its own CRM sign-in link.
export const WEBSITE_LOGIN_URL = `${WEBSITE_ORIGIN}/login?from=crm`;
export const WEBSITE_REGISTER_URL = `${WEBSITE_ORIGIN}/register?from=crm`;

export function goToWebsiteLogin(): void {
  window.location.assign(WEBSITE_LOGIN_URL);
}

export function goToWebsiteRegister(): void {
  window.location.assign(WEBSITE_REGISTER_URL);
}
