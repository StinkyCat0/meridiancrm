import { config } from "../src/config.js";
import {
  EmailDeliveryError,
  emailTransportStatus,
  sendEmail,
} from "../src/lib/email.js";

const status = emailTransportStatus();
console.log(
  JSON.stringify(
    {
      provider: status.provider,
      configured: status.configured,
      fromConfigured: config.emailFrom.length > 0,
    },
    null,
    2,
  ),
);

if (status.provider === "log") {
  console.log(
    "Log transport sends no email; configure EMAIL_PROVIDER=http for delivery.",
  );
}

const to = process.env.EMAIL_VERIFY_TO?.trim();
if (!to) {
  console.log("No EMAIL_VERIFY_TO set; configuration check only.");
  process.exit(0);
}
if (process.env.EMAIL_VERIFY_CONFIRM !== "1") {
  console.error("Set EMAIL_VERIFY_CONFIRM=1 to send a verification email.");
  process.exit(2);
}
if (!status.configured) {
  console.error("Email transport is not configured for real delivery.");
  process.exit(2);
}

try {
  const result = await sendEmail({
    to,
    subject: "Meridian CRM email delivery verification",
    text: "This is a verification message from the Meridian CRM deployment runbook.",
    tag: "staging-verify",
  });
  console.log(
    JSON.stringify({
      sent: true,
      provider: result.provider,
      id: result.id,
      tag: "staging-verify",
    }),
  );
} catch (error) {
  console.error(
    JSON.stringify({
      sent: false,
      reason: error instanceof EmailDeliveryError ? error.reason : "unknown",
      status: error instanceof EmailDeliveryError ? error.status : null,
    }),
  );
  process.exit(1);
}
