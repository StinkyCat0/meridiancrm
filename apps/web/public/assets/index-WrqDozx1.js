// Legacy CRM entry chunk from the previous build. Clients that cached that
// HTML still request this file; send them to the current website-login flow
// instead of letting the removed direct-login page boot.
window.location.replace(`/login?from=crm&upgraded=${Date.now()}`);
