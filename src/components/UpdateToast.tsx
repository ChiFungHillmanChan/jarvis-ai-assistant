import { useEffect, useSyncExternalStore } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { relaunch } from "@tauri-apps/plugin-process";
import { RotateCw, X } from "lucide-react";
import { useUiLocale } from "../i18n";
import { createUpdateRunner, isToastVisible, type UpdateRunner } from "../lib/update";

// Check, download and install run in Rust (src-tauri/src/commands/update.rs),
// which also sets their timeouts and keeps a finished download for the next launch.
interface DownloadProgress { downloaded: number; total: number | null }

// PaywallGate and the workspace each render this toast; both share one runner
// so an update is only ever downloaded and installed once.
let runner: UpdateRunner | null = null;
function sharedRunner(): UpdateRunner {
  runner ??= createUpdateRunner({
    async check() {
      const version = await invoke<string | null>("update_check");
      return version === null ? null : {
        version,
        download(progress) {
          const channel = new Channel<DownloadProgress>();
          channel.onmessage = ({ downloaded, total }) => progress(total ? downloaded / total : null);
          return invoke<void>("update_download", { progress: channel });
        },
        install: () => invoke<void>("update_install"),
        close: async () => {},
      };
    },
    relaunch,
  });
  return runner;
}

/**
 * Bottom-left notification for an update.
 *
 * Shows the download's progress as soon as an update is found; then offers a
 * restart that installs it and relaunches into the new version. All of the
 * rules live in lib/update.ts so they can be tested without rendering.
 */
export default function UpdateToast() {
  const { t } = useUiLocale();
  const updates = sharedRunner();
  const state = useSyncExternalStore(updates.subscribe, updates.getState);

  useEffect(() => {
    // `tauri dev` runs src-tauri/target/debug/jarvis, outside any .app. The
    // updater installs into the executable's folder, so it would replace the
    // build folder with the release and delete the dev binary.
    if (!import.meta.env.DEV) updates.start();
  }, [updates]);

  if (!isToastVisible(state)) return null;

  const busy = state.phase === "restarting";
  const downloading = state.phase === "downloading";
  const failed = state.phase === "install-failed";
  const downloadFailed = state.phase === "download-failed";
  const heading =
    failed ? t("updateFailed")
      : downloadFailed ? t("updateDownloadFailed", { version: state.version ?? "" })
        : state.phase === "restart-failed" ? t("updateReopen")
          : downloading ? t("updateDownloading", { version: state.version ?? "" })
            : t("updateReady", { version: state.version ?? "" });
  const percent = state.progress === null ? null : Math.round(state.progress * 100);

  return (
    <div className={`update-toast${failed || downloadFailed ? " is-error" : ""}`} role="status" aria-live="polite">
      <span className={busy || downloading ? "update-toast-dot" : "update-toast-dot animate-glow"} aria-hidden="true" />
      <div className="update-toast-body">
        <strong>{heading}</strong>
        {downloading && (
          <div className="update-toast-progress">
            <div
              className={`update-toast-bar${percent === null ? " is-unknown" : ""}`}
              role="progressbar"
              aria-label={t("updateDownloading", { version: state.version ?? "" })}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent ?? undefined}
            >
              <span style={percent === null ? undefined : { width: `${percent}%` }} />
            </div>
            {percent !== null && <span className="update-toast-percent">{percent}%</span>}
          </div>
        )}
        {state.phase !== "restart-failed" && !downloadFailed && !downloading && (
          <button type="button" className="update-toast-action" onClick={() => void updates.restart()} disabled={busy}>
            <RotateCw size={13} aria-hidden="true" />{busy ? t("restartingUpdate") : t("restartToUpdate")}
          </button>
        )}
        {failed && state.message && <span className="update-toast-error">{state.message}</span>}
      </div>
      {!busy && (
        <button
          type="button"
          className="update-toast-close"
          aria-label={t("dismissUpdate")}
          title={t("dismissUpdate")}
          onClick={() => updates.dismiss()}
        >
          <X size={13} />
        </button>
      )}
    </div>
  );
}
