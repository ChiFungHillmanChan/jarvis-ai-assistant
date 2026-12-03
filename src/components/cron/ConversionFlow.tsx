import { FormEvent, useEffect, useState } from "react";
import { useWorkspaceValue } from "../../workspace/WorkspaceContext";
import { useUiLocale, type MessageKey } from "../../i18n";
import type { CronJobView } from "../../lib/types";
import { createReviewedCron, getUpcomingRuns, previewCustomCron, type CronInterpretation } from "../../lib/commands";

interface ConversionFlowProps { onJobCreated: (job: CronJobView) => void; }

/** The label for each job an automation can run; anything else shows its id. */
const ACTION_LABELS: Record<string, MessageKey> = {
  email_sync: "automationActionEmailSync", calendar_sync: "automationActionCalendarSync", deadline_monitor: "automationActionDeadlineMonitor",
  notion_sync: "automationActionNotionSync", github_digest: "automationActionGithubDigest", auto_archive_emails: "automationActionAutoArchiveEmails",
};

export default function ConversionFlow({ onJobCreated }: ConversionFlowProps) {
  const { t } = useUiLocale();
  const [description, setDescription] = useWorkspaceValue("automationDescription", "");
  const [preview, setPreview] = useWorkspaceValue<CronInterpretation | null>("automationPreview", null);
  const [upcoming, setUpcoming] = useState<string[]>([]);
  const [phase, setPhase] = useState<"idle" | "interpreting" | "saving">("idle");
  const [error, setError] = useState<string | null>(null);
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || t("localTime");

  useEffect(() => {
    let current = true;
    if (!preview) { setUpcoming([]); return; }
    getUpcomingRuns(preview.schedule, 3).then(values => { if (current) setUpcoming(values); }).catch(error => { if (current) setError(String(error)); });
    return () => { current = false; };
  }, [preview]);

  async function interpret(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = description.trim();
    if (!value || phase !== "idle") return;
    setPhase("interpreting"); setError(null); setPreview(null);
    try { setPreview(await previewCustomCron(value)); } catch (error) { setError(String(error)); } finally { setPhase("idle"); }
  }

  async function create() {
    if (!preview || phase !== "idle") return;
    setPhase("saving"); setError(null);
    try {
      const job = await createReviewedCron(preview);
      onJobCreated(job); setDescription(""); setPreview(null);
    } catch (error) { setError(String(error)); } finally { setPhase("idle"); }
  }

  const action = preview && (ACTION_LABELS[preview.action_type] ? t(ACTION_LABELS[preview.action_type]) : preview.action_type.replace(/_/g, " "));
  return <section className="tool-panel automation-create">
    <div><h2>{t("automationCreateTitle")}</h2><p>{t("automationCreateHint")}</p></div>
    <form onSubmit={interpret}><label htmlFor="automation-description">{t("automationRequestLabel")}</label><div><input id="automation-description" value={description} onChange={event => { setDescription(event.target.value); setPreview(null); setError(null); }} placeholder={t("automationRequestExample")} disabled={phase !== "idle"} /><button className="tool-button" disabled={phase !== "idle" || !description.trim()}>{phase === "interpreting" ? t("automationInterpreting") : t("automationReview")}</button></div></form>
    {preview && <div className="automation-preview"><div><strong>{preview.name}</strong><span>{preview.description}</span></div><dl><dt>{t("automationAction")}</dt><dd>{action}</dd><dt>{t("automationSchedule")}</dt><dd><details><summary>{t("automationScheduleExpression")}</summary><code>{preview.schedule}</code></details></dd><dt>{t("automationTimezone")}</dt><dd>{timezone}</dd><dt>{t("automationNextRuns")}</dt><dd>{upcoming.length ? upcoming.join(", ") : t("automationCalculating")}</dd></dl><div className="automation-preview__actions"><button className="tool-button tool-button--quiet" onClick={() => setPreview(null)} disabled={phase !== "idle"}>{t("automationEdit")}</button><button className="tool-button" onClick={create} disabled={phase !== "idle"}>{phase === "saving" ? t("automationCreating") : t("automationCreate")}</button></div></div>}
    {error && <p className="tool-alert tool-alert--error" role="alert">{error}</p>}
  </section>;
}
