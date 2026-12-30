import type { EmailCategory } from "./campaign";

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Escapes plain text and turns http(s) URLs into links. Trailing punctuation
// stays outside the link.
function textToHtml(text: string) {
  return text
    .split(/(https?:\/\/[^\s<>"']*[^\s<>"'.,;:!?)\]])/g)
    .map((part, i) => {
      const safe = escapeHtml(part);
      return i % 2 === 1
        ? `<a href="${safe}" style="color:#2563eb">${safe}</a>`
        : safe.replace(/\n/g, "<br>");
    })
    .join("");
}

/**
 * Builds the final email from a campaign's plain-text body. Used for the admin
 * preview, and meant for the send worker too, so both produce the same email.
 * "{{name}}" becomes the recipient's name; a blank line starts a new paragraph.
 */
export function renderCampaignEmail({
  category,
  body,
  recipientName,
  unsubscribeUrl,
}: {
  category: EmailCategory;
  body: string;
  recipientName: string | null;
  unsubscribeUrl: string | null;
}): { html: string; text: string } {
  if (category === "MARKETING" && !unsubscribeUrl) {
    throw new Error("Marketing emails require an unsubscribe URL");
  }

  const name = recipientName?.trim() || "there";
  // A replacer function keeps "$&"-style patterns in names literal.
  const text = body.replace(/\{\{\s*name\s*\}\}/gi, () => name);
  const paragraphs = text
    .split(/\n{2,}/)
    .map((p) => `<p style="margin:0 0 16px">${textToHtml(p)}</p>`)
    .join("");

  const isMarketing = category === "MARKETING";
  const reason = isMarketing
    ? "You are receiving this email because you have a Ritefolio account."
    : "This is a service message about your Ritefolio account.";
  const unsubscribeHtml = isMarketing
    ? `<br><a href="${escapeHtml(unsubscribeUrl!)}" style="color:#6b7280">Unsubscribe from marketing emails</a>`
    : "";
  const unsubscribeText = isMarketing
    ? `\nUnsubscribe from marketing emails: ${unsubscribeUrl}`
    : "";

  return {
    html: `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>
<body style="margin:0;padding:24px 12px;background:#f3f4f6;font-family:Arial,Helvetica,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:8px">
<tr><td style="padding:24px 24px 8px;font-size:20px;font-weight:bold;color:#111827">Ritefolio</td></tr>
<tr><td style="padding:8px 24px;font-size:15px;line-height:1.6;color:#374151;word-break:break-word">${paragraphs}</td></tr>
<tr><td style="padding:16px 24px 24px;border-top:1px solid #e5e7eb;font-size:12px;line-height:1.6;color:#6b7280">${reason}${unsubscribeHtml}</td></tr>
</table>
</td></tr></table>
</body>
</html>`,
    text: `${text}\n\n--\n${reason}${unsubscribeText}\n`,
  };
}
