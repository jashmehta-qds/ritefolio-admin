"use client";

import { useEffect, useMemo, useState } from "react";
import {
  Table,
  TableHeader,
  TableBody,
  TableColumn,
  TableRow,
  TableCell,
} from "@heroui/table";
import { Button } from "@heroui/button";
import { Chip } from "@heroui/chip";
import { Pagination } from "@heroui/pagination";
import {
  Modal,
  ModalContent,
  ModalHeader,
  ModalBody,
  ModalFooter,
} from "@heroui/modal";
import { Input, Textarea } from "@heroui/input";
import { Select, SelectItem } from "@heroui/select";
import { Spinner } from "@heroui/spinner";
import { Tooltip } from "@heroui/tooltip";
import { FiEdit2, FiEye, FiPlus, FiSend, FiTrash2 } from "react-icons/fi";
import axiosInstance from "@/lib/axios";
import {
  BODY_MAX,
  type CampaignStatus,
  EMAIL_CATEGORIES,
  type EmailCampaign,
  type EmailCategory,
  parseCampaignInput,
  SUBJECT_MAX,
  TERMS_VERSION_MAX,
} from "@/lib/email/campaign";
import { renderCampaignEmail } from "@/lib/email/render";
import { formatEpochDate } from "@/utils/date";

const PAGE_SIZE = 20;

const STATUS_CHIP: Record<
  CampaignStatus,
  { label: string; color: "default" | "primary" | "success" | "danger" }
> = {
  DRAFT: { label: "Draft", color: "default" },
  QUEUED: { label: "Queued", color: "primary" },
  SENDING: { label: "Sending", color: "primary" },
  SENT: { label: "Sent", color: "success" },
  FAILED: { label: "Failed", color: "danger" },
};

const EMPTY_FORM = {
  category: "" as EmailCategory | "",
  termsVersion: "",
  subject: "",
  body: "Hi {{name}},\n\n",
};

interface TestState {
  id: string | null; // set while waiting for the worker
  isBusy: boolean;
  message: string | null;
  isError: boolean;
}

const NO_TEST: TestState = {
  id: null,
  isBusy: false,
  message: null,
  isError: false,
};
const TEST_POLL_MS = 2000;
// The worker checks for work every minute even if RabbitMQ is down
const TEST_TIMEOUT_MS = 90000;

function errorMessage(err: unknown, fallback: string) {
  return (
    (err as { response?: { data?: { message?: string } } }).response?.data
      ?.message ?? fallback
  );
}

function ErrorBox({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <div
      role="alert"
      className="rounded-lg bg-danger-50 px-4 py-3 text-sm text-danger"
    >
      {message}
    </div>
  );
}

function EmailPreview({
  category,
  subject,
  body,
}: {
  category: EmailCategory;
  subject: string;
  body: string;
}) {
  const html = useMemo(
    () =>
      renderCampaignEmail({
        category,
        body,
        recipientName: "Asha",
        unsubscribeUrl: "#",
      }).html,
    [category, body],
  );

  return (
    <div className="overflow-hidden rounded-lg border border-default-200">
      <div className="border-b border-default-200 px-4 py-3 text-sm">
        <p className="text-default-500">
          From: {EMAIL_CATEGORIES[category].from}
        </p>
        <p className="break-words font-semibold text-foreground">
          {subject || "(no subject)"}
        </p>
      </div>
      {/* An empty sandbox blocks scripts, forms and navigation */}
      <iframe
        title="Email preview"
        sandbox=""
        srcDoc={html}
        className="h-96 w-full bg-white"
      />
    </div>
  );
}

export default function EmailsPage() {
  const [campaigns, setCampaigns] = useState<EmailCampaign[]>([]);
  const [sendingEnabled, setSendingEnabled] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [reloadKey, setReloadKey] = useState(0);

  const [viewTarget, setViewTarget] = useState<EmailCampaign | null>(null);

  // Create / edit draft
  const [isEditorOpen, setIsEditorOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<EmailCampaign | null>(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  // Send and delete confirmations
  const [sendTarget, setSendTarget] = useState<EmailCampaign | null>(null);
  const [recipientCount, setRecipientCount] = useState<number | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [isSending, setIsSending] = useState(false);
  const [test, setTest] = useState<TestState>(NO_TEST);
  const [deleteTarget, setDeleteTarget] = useState<EmailCampaign | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  useEffect(() => {
    let cancelled = false;

    const fetchCampaigns = async () => {
      setIsLoading(true);
      setError(null);
      try {
        const response = await axiosInstance.get("/email-campaigns", {
          params: { page: currentPage, limit: PAGE_SIZE },
        });
        if (cancelled) return;
        setCampaigns(response.data.data);
        setSendingEnabled(response.data.sendingEnabled);
        // Deleting the last draft on a page leaves that page empty
        if (response.data.data.length === 0 && currentPage > 1) {
          setCurrentPage(currentPage - 1);
          return;
        }
        setTotalPages(response.data.pagination.totalPages);
      } catch (err) {
        if (cancelled) return;
        console.error("Error fetching email campaigns:", err);
        setError("Failed to load emails. Please try again.");
        setCampaigns([]);
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    };

    fetchCampaigns();
    return () => {
      cancelled = true;
    };
  }, [currentPage, reloadKey]);

  // Recipient count for the send confirmation
  useEffect(() => {
    if (!sendTarget) return;
    let cancelled = false;

    axiosInstance
      .get("/email-campaigns/audience", {
        params: { category: sendTarget.Category },
      })
      .then((response) => {
        if (!cancelled) setRecipientCount(response.data.data.count);
      })
      .catch((err) => {
        if (!cancelled) {
          setSendError(errorMessage(err, "Failed to count recipients."));
        }
      });

    return () => {
      cancelled = true;
    };
  }, [sendTarget]);

  // Wait for the worker to report on a test email
  useEffect(() => {
    if (!sendTarget || !test.id) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const deadline = Date.now() + TEST_TIMEOUT_MS;
    const finish = (message: string, isError: boolean) =>
      setTest({ id: null, isBusy: false, message, isError });

    const check = async () => {
      try {
        const response = await axiosInstance.get(
          `/email-campaigns/${sendTarget.Id}/test`,
          { params: { testId: test.id } },
        );
        if (cancelled) return;
        const { status, error: testError } = response.data.data;
        if (status === "SENT") {
          return finish("Test sent. Check your inbox and spam folder.", false);
        }
        if (status === "FAILED") {
          return finish(`Test failed. ${testError ?? ""}`, true);
        }
      } catch {
        // A single failed check isn't conclusive; keep trying until the deadline
        if (cancelled) return;
      }
      if (Date.now() > deadline) {
        return finish(
          "No response from the email worker. Check that it's running on Railway.",
          true,
        );
      }
      timer = setTimeout(check, TEST_POLL_MS);
    };

    timer = setTimeout(check, TEST_POLL_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [sendTarget, test.id]);

  const handleTest = async () => {
    if (!sendTarget) return;
    setTest({ ...NO_TEST, isBusy: true });
    try {
      const response = await axiosInstance.post(
        `/email-campaigns/${sendTarget.Id}/test`,
        { version: sendTarget.Version },
      );
      const { testId, email } = response.data.data;
      setTest({
        id: testId,
        isBusy: true,
        message: `Sending a test to ${email}...`,
        isError: false,
      });
    } catch (err) {
      setTest({
        ...NO_TEST,
        message: errorMessage(err, "Failed to send the test."),
        isError: true,
      });
    }
  };

  const openEditor = (campaign: EmailCampaign | null) => {
    setEditTarget(campaign);
    setForm(
      campaign
        ? {
            category: campaign.Category,
            termsVersion: campaign.TermsVersion ?? "",
            subject: campaign.Subject,
            body: campaign.Body,
          }
        : EMPTY_FORM,
    );
    setFormError(null);
    setIsEditorOpen(true);
  };

  const handleSave = async () => {
    const { input, error: invalid } = parseCampaignInput(form);
    if (invalid !== null) {
      setFormError(invalid);
      return;
    }

    setIsSaving(true);
    setFormError(null);
    try {
      if (editTarget) {
        await axiosInstance.put(`/email-campaigns/${editTarget.Id}`, {
          ...input,
          version: editTarget.Version,
        });
      } else {
        await axiosInstance.post("/email-campaigns", input);
        setCurrentPage(1);
      }
      setSuccessMessage("Draft saved");
      setIsEditorOpen(false);
      setReloadKey((k) => k + 1);
    } catch (err) {
      setFormError(errorMessage(err, "Failed to save draft."));
    } finally {
      setIsSaving(false);
    }
  };

  const openSend = (campaign: EmailCampaign) => {
    setRecipientCount(null);
    setSendError(null);
    setTest(NO_TEST);
    setSendTarget(campaign);
  };

  const handleSend = async () => {
    if (!sendTarget) return;
    setIsSending(true);
    setSendError(null);
    try {
      const response = await axiosInstance.post(
        `/email-campaigns/${sendTarget.Id}/queue`,
        { version: sendTarget.Version },
      );
      setSuccessMessage(`${sendTarget.Subject}: ${response.data.message}`);
      setSendTarget(null);
    } catch (err) {
      setSendError(errorMessage(err, "Failed to queue the email."));
    } finally {
      setIsSending(false);
      // Also refresh after an error: the draft may have changed or been queued
      setReloadKey((k) => k + 1);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setIsDeleting(true);
    setDeleteError(null);
    try {
      await axiosInstance.delete(`/email-campaigns/${deleteTarget.Id}`);
      setSuccessMessage("Draft deleted");
      setDeleteTarget(null);
      setReloadKey((k) => k + 1);
    } catch (err) {
      setDeleteError(errorMessage(err, "Failed to delete draft."));
    } finally {
      setIsDeleting(false);
    }
  };

  const renderProgress = (campaign: EmailCampaign) => {
    if (campaign.Status === "DRAFT") return "—";
    const problems = [
      campaign.FailedCount > 0 && `${campaign.FailedCount} failed`,
      campaign.SkippedCount > 0 && `${campaign.SkippedCount} skipped`,
    ].filter(Boolean);
    return (
      <div>
        <p>
          {campaign.SentCount.toLocaleString("en-IN")} of{" "}
          {campaign.RecipientCount.toLocaleString("en-IN")} sent
        </p>
        {problems.length > 0 && (
          <p className="text-danger">{problems.join(", ")}</p>
        )}
        {campaign.LastError && (
          <p className="max-w-xs break-words text-warning-700">
            Paused, retrying every minute: {campaign.LastError}
          </p>
        )}
      </div>
    );
  };

  return (
    <div className="p-6">
      <div className="mx-auto max-w-7xl">
        {/* Header */}
        <div className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h1 className="text-4xl font-bold text-foreground">Emails</h1>
            <p className="mt-2 text-default-500">
              Write emails to your users and track delivery
            </p>
          </div>
          <Button
            color="primary"
            startContent={<FiPlus />}
            onPress={() => openEditor(null)}
          >
            New email
          </Button>
        </div>

        {!isLoading && !error && !sendingEnabled && (
          <div className="mb-4 rounded-lg bg-warning-50 px-4 py-3 text-sm text-warning-700">
            Sending isn&apos;t enabled yet. You can write and preview drafts.
          </div>
        )}

        {error && (
          <div className="mb-4">
            <ErrorBox message={error} />
          </div>
        )}

        {successMessage && (
          <div className="mb-4 flex items-center justify-between gap-4 rounded-lg bg-success-50 px-4 py-3 text-sm text-success">
            <span>{successMessage}</span>
            <Button
              size="sm"
              variant="light"
              color="success"
              onPress={() => setSuccessMessage(null)}
            >
              Dismiss
            </Button>
          </div>
        )}

        {/* Campaigns table */}
        <Table
          aria-label="Emails table"
          isHeaderSticky
          className="glass-card rounded-xl shadow-lg overflow-hidden"
          classNames={{
            wrapper: "max-h-[calc(100vh-320px)] p-0",
            base: "p-0",
            th: "text-xs sm:text-sm",
            td: "text-xs sm:text-sm py-2",
          }}
          bottomContent={
            totalPages > 1 ? (
              <div className="flex w-full justify-center py-2">
                <Pagination
                  showControls
                  page={currentPage}
                  total={totalPages}
                  onChange={setCurrentPage}
                />
              </div>
            ) : null
          }
        >
          <TableHeader>
            <TableColumn>SUBJECT</TableColumn>
            <TableColumn>TYPE</TableColumn>
            <TableColumn>STATUS</TableColumn>
            <TableColumn>DELIVERY</TableColumn>
            <TableColumn>CREATED</TableColumn>
            <TableColumn>QUEUED</TableColumn>
            <TableColumn>ACTIONS</TableColumn>
          </TableHeader>
          <TableBody
            isLoading={isLoading}
            loadingContent={<Spinner label="Loading..." />}
            emptyContent={isLoading ? " " : "No emails yet"}
          >
            {campaigns.map((campaign) => (
              <TableRow key={campaign.Id}>
                <TableCell>
                  <span className="line-clamp-2 max-w-sm font-medium text-foreground">
                    {campaign.Subject}
                  </span>
                </TableCell>
                <TableCell>
                  {EMAIL_CATEGORIES[campaign.Category].label}
                  {campaign.TermsVersion && (
                    <p className="text-default-500">
                      Version {campaign.TermsVersion}
                    </p>
                  )}
                </TableCell>
                <TableCell>
                  <Chip
                    color={STATUS_CHIP[campaign.Status].color}
                    size="sm"
                    variant="flat"
                  >
                    {STATUS_CHIP[campaign.Status].label}
                  </Chip>
                </TableCell>
                <TableCell>{renderProgress(campaign)}</TableCell>
                <TableCell>{formatEpochDate(campaign.CreatedOn)}</TableCell>
                <TableCell>{formatEpochDate(campaign.QueuedOn)}</TableCell>
                <TableCell>
                  <div className="flex gap-2">
                    <Tooltip content="Preview">
                      <Button
                        size="sm"
                        variant="light"
                        isIconOnly
                        aria-label="Preview email"
                        onPress={() => setViewTarget(campaign)}
                      >
                        <FiEye className="text-lg" />
                      </Button>
                    </Tooltip>
                    {campaign.Status === "DRAFT" && (
                      <>
                        <Tooltip content="Edit">
                          <Button
                            size="sm"
                            variant="light"
                            isIconOnly
                            aria-label="Edit draft"
                            onPress={() => openEditor(campaign)}
                          >
                            <FiEdit2 className="text-lg" />
                          </Button>
                        </Tooltip>
                        <Tooltip content="Review and send">
                          <Button
                            size="sm"
                            variant="light"
                            color="primary"
                            isIconOnly
                            aria-label="Review and send"
                            onPress={() => openSend(campaign)}
                          >
                            <FiSend className="text-lg" />
                          </Button>
                        </Tooltip>
                        <Tooltip content="Delete" color="danger">
                          <Button
                            size="sm"
                            variant="light"
                            color="danger"
                            isIconOnly
                            aria-label="Delete draft"
                            onPress={() => {
                              setDeleteError(null);
                              setDeleteTarget(campaign);
                            }}
                          >
                            <FiTrash2 className="text-lg" />
                          </Button>
                        </Tooltip>
                      </>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      {/* Preview */}
      <Modal
        isOpen={viewTarget !== null}
        onClose={() => setViewTarget(null)}
        size="2xl"
        scrollBehavior="inside"
      >
        <ModalContent>
          <ModalHeader>Preview</ModalHeader>
          <ModalBody className="pb-6">
            {viewTarget && (
              <EmailPreview
                category={viewTarget.Category}
                subject={viewTarget.Subject}
                body={viewTarget.Body}
              />
            )}
          </ModalBody>
        </ModalContent>
      </Modal>

      {/* Create / edit draft */}
      <Modal
        isOpen={isEditorOpen}
        onClose={() => {
          if (!isSaving) setIsEditorOpen(false);
        }}
        size="5xl"
        scrollBehavior="inside"
        isDismissable={false}
      >
        <ModalContent>
          <ModalHeader>{editTarget ? "Edit draft" : "New email"}</ModalHeader>
          <ModalBody>
            <ErrorBox message={formError} />
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
              <div className="flex flex-col gap-4">
                <Select
                  label="Email type"
                  isRequired
                  selectedKeys={form.category ? [form.category] : []}
                  description={
                    form.category
                      ? EMAIL_CATEGORIES[form.category].audience
                      : "Decides who receives this email"
                  }
                  onSelectionChange={(keys) =>
                    setForm((f) => ({
                      ...f,
                      category: (Array.from(keys)[0] as EmailCategory) ?? "",
                    }))
                  }
                >
                  {Object.entries(EMAIL_CATEGORIES).map(([key, { label }]) => (
                    <SelectItem key={key}>{label}</SelectItem>
                  ))}
                </Select>
                {form.category === "TERMS" && (
                  <Input
                    label="Terms version"
                    isRequired
                    placeholder="e.g. 2.1"
                    maxLength={TERMS_VERSION_MAX}
                    value={form.termsVersion}
                    onValueChange={(termsVersion) =>
                      setForm((f) => ({ ...f, termsVersion }))
                    }
                  />
                )}
                <Input
                  label="Subject"
                  isRequired
                  maxLength={SUBJECT_MAX}
                  value={form.subject}
                  onValueChange={(subject) =>
                    setForm((f) => ({ ...f, subject }))
                  }
                />
                <Textarea
                  label="Message"
                  isRequired
                  minRows={12}
                  maxRows={20}
                  maxLength={BODY_MAX}
                  description="{{name}} becomes the user's name. Leave a blank line between paragraphs. Web addresses become links."
                  value={form.body}
                  onValueChange={(body) => setForm((f) => ({ ...f, body }))}
                />
              </div>
              <div>
                <p className="mb-2 text-sm text-default-500">Preview</p>
                {form.category ? (
                  <EmailPreview
                    category={form.category}
                    subject={form.subject}
                    body={form.body}
                  />
                ) : (
                  <p className="rounded-lg border border-default-200 p-6 text-sm text-default-500">
                    Select an email type to see the preview.
                  </p>
                )}
              </div>
            </div>
          </ModalBody>
          <ModalFooter>
            <Button
              variant="light"
              isDisabled={isSaving}
              onPress={() => setIsEditorOpen(false)}
            >
              Cancel
            </Button>
            <Button color="primary" isLoading={isSaving} onPress={handleSave}>
              Save draft
            </Button>
          </ModalFooter>
        </ModalContent>
      </Modal>

      {/* Send confirmation */}
      <Modal
        isOpen={sendTarget !== null}
        onClose={() => {
          if (!isSending) setSendTarget(null);
        }}
        size="2xl"
        scrollBehavior="inside"
        isDismissable={false}
      >
        <ModalContent>
          <ModalHeader>Review and send</ModalHeader>
          <ModalBody>
            <ErrorBox message={sendError} />
            {sendTarget && (
              <>
                <p className="text-sm text-default-600">
                  <strong>{EMAIL_CATEGORIES[sendTarget.Category].label}</strong>
                  {" · "}
                  {EMAIL_CATEGORIES[sendTarget.Category].audience}
                </p>
                <EmailPreview
                  category={sendTarget.Category}
                  subject={sendTarget.Subject}
                  body={sendTarget.Body}
                />
                <p className="text-sm text-default-600">
                  {sendingEnabled
                    ? "This can't be undone once sending starts."
                    : "Sending to users isn't enabled yet. You can still send yourself a test."}
                </p>
                {test.message && (
                  <p
                    role="status"
                    className={`break-words text-sm ${test.isError ? "text-danger" : "text-default-600"}`}
                  >
                    {test.message}
                  </p>
                )}
              </>
            )}
          </ModalBody>
          <ModalFooter>
            <Button
              variant="light"
              isDisabled={isSending}
              onPress={() => setSendTarget(null)}
            >
              Cancel
            </Button>
            <Button
              variant="flat"
              isLoading={test.isBusy}
              isDisabled={isSending}
              onPress={handleTest}
            >
              Send test to myself
            </Button>
            <Button
              color="primary"
              startContent={isSending ? null : <FiSend />}
              isLoading={isSending}
              isDisabled={!sendingEnabled || !recipientCount}
              onPress={handleSend}
            >
              {recipientCount === null
                ? sendError
                  ? "Send"
                  : "Counting recipients..."
                : `Send to ${recipientCount.toLocaleString("en-IN")} user${recipientCount === 1 ? "" : "s"}`}
            </Button>
          </ModalFooter>
        </ModalContent>
      </Modal>

      {/* Delete confirmation */}
      <Modal
        isOpen={deleteTarget !== null}
        onClose={() => {
          if (!isDeleting) setDeleteTarget(null);
        }}
      >
        <ModalContent>
          <ModalHeader>Delete draft</ModalHeader>
          <ModalBody>
            <ErrorBox message={deleteError} />
            <p>
              Delete &ldquo;{deleteTarget?.Subject}&rdquo;? This can&apos;t be
              undone.
            </p>
          </ModalBody>
          <ModalFooter>
            <Button
              variant="light"
              isDisabled={isDeleting}
              onPress={() => setDeleteTarget(null)}
            >
              Cancel
            </Button>
            <Button
              color="danger"
              isLoading={isDeleting}
              onPress={handleDelete}
            >
              Delete
            </Button>
          </ModalFooter>
        </ModalContent>
      </Modal>
    </div>
  );
}
