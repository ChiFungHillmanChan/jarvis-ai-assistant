import { Component, useState } from "react";
import type { ErrorInfo, ReactNode } from "react";
import { getUiLocale, useUiLocale } from "../i18n";
import { reportProblem, SUPPORT_EMAIL } from "../lib/reportProblem";
import WindowControls from "./WindowControls";

interface ErrorBoundaryProps {
  children: ReactNode;
  /**
   * What the failed part owned. Left out: an area of its own (a tab page, a
   * Settings section, the docked assistant), which gets the panel. "part": a
   * strip next to working ones (the sidebar, the tab strip, a notice), which
   * gets one line. "window": the last resort around the whole app.
   */
  scope?: "part" | "window";
}

interface ErrorBoundaryState {
  error: Error | null;
}

// The window runs with decorations disabled, so an uncaught render error would
// unmount the title bar and window controls along with everything else. This
// keeps a reachable recovery panel on screen instead of a blank window.
export default class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Render error:", error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    if (this.props.scope === "window") {
      return <WindowFallback error={error} onRetry={() => this.setState({ error: null })} />;
    }
    if (this.props.scope === "part") {
      return (
        <div role="alert" style={styles.part}>
          <span>{getUiLocale() === "zh-HK" ? "未能顯示此部分。" : "This part of JARVIS could not be shown."}</span>
          <button
            type="button"
            style={{ ...styles.button, alignSelf: "center" }}
            onClick={() => this.setState({ error: null })}
          >
            {getUiLocale() === "zh-HK" ? "重試" : "Try again"}
          </button>
        </div>
      );
    }

    return (
      <div data-tauri-drag-region style={styles.container}>
        <div style={styles.panel}>
          <div style={styles.label}>{getUiLocale() === "zh-HK" ? "未能載入此工作區" : "This workspace could not load"}</div>
          <div style={styles.message}>{error.message || String(error)}</div>
          <button
            type="button"
            style={styles.button}
            onClick={() => this.setState({ error: null })}
          >
            {getUiLocale() === "zh-HK" ? "重試" : "Try again"}
          </button>
        </div>
      </div>
    );
  }
}

// Nothing else of the app is on screen when this shows, so it carries the
// window controls itself and offers every way out: the same screen again, the
// app loaded again, and a report to the team.
function WindowFallback({ error, onRetry }: { error: Error; onRetry: () => void }) {
  const { text } = useUiLocale();
  const [noEmailApp, setNoEmailApp] = useState(false);
  return (
    <div style={styles.window}>
      <header data-tauri-drag-region style={styles.titlebar}><WindowControls /></header>
      <div style={styles.content}>
        <div style={styles.panel}>
          <div style={styles.label}>{text("JARVIS ran into a problem and could not show this screen.", "JARVIS 發生問題，未能顯示此畫面。")}</div>
          <div style={styles.message}>{error.message || String(error)}</div>
          <div style={styles.actions}>
            <button type="button" style={styles.button} onClick={onRetry}>{text("Try again", "重試")}</button>
            <button type="button" style={styles.button} onClick={() => window.location.reload()}>{text("Reload JARVIS", "重新載入 JARVIS")}</button>
            <button type="button" style={styles.button} onClick={() => { void reportProblem(text).catch(() => setNoEmailApp(true)); }}>{text("Report a problem", "回報問題")}</button>
          </div>
          {noEmailApp && <div role="alert" style={styles.message}>{text(`Could not open your email app. Please write to ${SUPPORT_EMAIL}.`, `未能開啟電郵程式，請電郵至 ${SUPPORT_EMAIL}。`)}</div>}
        </div>
      </div>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  window: {
    height: "100dvh",
    display: "flex",
    flexDirection: "column",
    background: "var(--bg-primary)",
  },
  titlebar: {
    display: "flex",
    alignItems: "center",
    height: 44,
    flexShrink: 0,
    padding: "0 15px",
    borderBottom: "1px solid var(--border-primary)",
    background: "var(--sidebar-bg)",
  },
  content: {
    flex: 1,
    minHeight: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
  },
  actions: {
    display: "flex",
    flexWrap: "wrap",
    gap: 8,
  },
  part: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    alignContent: "flex-start",
    gap: 8,
    padding: "8px 12px",
    fontFamily: "var(--font-sans)",
    fontSize: 12,
    lineHeight: 1.6,
    color: "var(--text-secondary)",
  },
  container: {
    height: "100%",
    minHeight: "100%",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
    background: "var(--bg-primary)",
  },
  panel: {
    maxWidth: 460,
    width: "100%",
    display: "flex",
    flexDirection: "column",
    gap: 12,
    padding: 20,
    borderRadius: 12,
    border: "1px solid var(--border-primary)",
    background: "var(--surface)",
  },
  label: {
    fontFamily: "var(--font-sans)",
    fontSize: 17,
    fontWeight: 600,
    color: "var(--text-primary)",
  },
  message: {
    fontFamily: "var(--font-sans)",
    fontSize: 12,
    lineHeight: 1.6,
    color: "var(--text-secondary)",
    wordBreak: "break-word",
  },
  button: {
    alignSelf: "flex-start",
    background: "var(--surface-solid)",
    border: "1px solid var(--border-strong)",
    borderRadius: 8,
    padding: "6px 14px",
    color: "var(--text-primary)",
    fontFamily: "var(--font-sans)",
    fontSize: 13,
    cursor: "pointer",
  },
};
