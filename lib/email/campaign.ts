// Shared by the API routes and the admin page. Limits match the CHECK
// constraints on public."EmailCampaign".
export const SUBJECT_MAX = 200;
export const BODY_MAX = 20000;
export const TERMS_VERSION_MAX = 50;

export type EmailCategory = "MARKETING" | "SERVICE" | "TERMS";
export type CampaignStatus = "DRAFT" | "QUEUED" | "SENDING" | "SENT" | "FAILED";

export const EMAIL_CATEGORIES: Record<
  EmailCategory,
  { label: string; from: string; audience: string }
> = {
  MARKETING: {
    label: "Marketing",
    from: "no-reply@ritefolio.in",
    audience: "Users who opted in to marketing emails and haven't unsubscribed. Includes an unsubscribe link.",
  },
  SERVICE: {
    label: "Service announcement",
    from: "no-reply@ritefolio.in",
    audience:
      "All users, including those who unsubscribed from marketing. Don't include promotional content.",
  },
  TERMS: {
    label: "Terms & conditions update",
    from: "no-reply@ritefolio.in",
    audience:
      "All users, including those who unsubscribed from marketing. Don't include promotional content.",
  },
};

export interface EmailCampaign {
  Id: string;
  Category: EmailCategory;
  TermsVersion: string | null;
  Subject: string;
  Body: string;
  Status: CampaignStatus;
  Version: number;
  CreatedOn: number;
  UpdatedOn: number | null;
  QueuedOn: number | null;
  CompletedOn: number | null;
  LastError: string | null;
  RecipientCount: number;
  SentCount: number;
  FailedCount: number;
  SkippedCount: number;
}

export interface CampaignInput {
  category: EmailCategory;
  termsVersion: string | null;
  subject: string;
  body: string;
}

export function isEmailCategory(value: unknown): value is EmailCategory {
  return typeof value === "string" && Object.hasOwn(EMAIL_CATEGORIES, value);
}

export function isVersion(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) > 0 && Number(value) < 2 ** 31;
}

/** Validates untrusted input. Exactly one of the fields is set. */
export function parseCampaignInput(
  raw: unknown,
): { input: CampaignInput; error: null } | { input: null; error: string } {
  const fail = (error: string) => ({ input: null, error });
  const { category, termsVersion, subject, body } = (raw ?? {}) as Record<
    string,
    unknown
  >;

  if (!isEmailCategory(category)) return fail("Select an email type");

  const cleanSubject = typeof subject === "string" ? subject.trim() : "";
  if (!cleanSubject) return fail("Enter a subject");
  if (cleanSubject.length > SUBJECT_MAX) {
    return fail(`Subject must be ${SUBJECT_MAX} characters or fewer`);
  }
  // Line breaks in a subject could inject extra email headers.
  if (/[\u0000-\u001f\u007f]/.test(cleanSubject)) {
    return fail("Subject must be a single line of text");
  }

  const cleanBody =
    typeof body === "string" ? body.replace(/\r\n?/g, "\n").trim() : "";
  if (!cleanBody) return fail("Enter a message");
  if (cleanBody.length > BODY_MAX) {
    return fail(`Message must be ${BODY_MAX} characters or fewer`);
  }
  if (cleanBody.includes("\u0000")) {
    return fail("Message contains an invalid character");
  }

  let cleanTerms: string | null = null;
  if (category === "TERMS") {
    cleanTerms = typeof termsVersion === "string" ? termsVersion.trim() : "";
    if (!cleanTerms) return fail("Enter the terms version");
    if (cleanTerms.length > TERMS_VERSION_MAX) {
      return fail(
        `Terms version must be ${TERMS_VERSION_MAX} characters or fewer`,
      );
    }
    if (/[\u0000-\u001f\u007f]/.test(cleanTerms)) {
      return fail("Terms version must be a single line of text");
    }
  }

  return {
    input: {
      category,
      termsVersion: cleanTerms,
      subject: cleanSubject,
      body: cleanBody,
    },
    error: null,
  };
}
