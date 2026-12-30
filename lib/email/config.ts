export const EMAIL_QUEUE = "email-campaigns";

/**
 * Keep this off until the send worker is deployed. Otherwise campaigns would
 * sit in the queue and all go out unexpectedly when the worker first starts.
 */
export function isEmailSendingEnabled() {
  return process.env.EMAIL_SENDING_ENABLED === "true";
}
