import { memo } from "react";
import InlineChart from "./InlineChart";
import StatusCard from "./StatusCard";
import ReadableContent from "../content/ReadableContent";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface Block {
  type: "text" | "chart" | "status";
  content: string;
  data?: Record<string, unknown>;
}

interface MessageRendererProps {
  content: string;
}

// ---------------------------------------------------------------------------
// Block parser -- splits message into text / chart / status blocks
// ---------------------------------------------------------------------------

const TAG_RE = /\[(CHART|STATUS):([^|]+)\|/g;

// Where a tag's payload ends: at the first `]` that is outside the payload's
// own strings and brackets. A chart's JSON always holds arrays, so the first
// `]` in the text is not the end of the tag. -1 when the tag never closes.
function payloadEnd(raw: string, from: number): number {
  let depth = 0;
  let quoted = false;
  for (let i = from; i < raw.length; i += 1) {
    const c = raw[i];
    if (quoted) {
      if (c === "\\") i += 1;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "{" || c === "[") depth += 1;
    else if (c === "}") depth -= 1;
    else if (c === "]") {
      if (depth <= 0) return i;
      depth -= 1;
    }
  }
  return -1;
}

function parseBlocks(raw: string): Block[] {
  const blocks: Block[] = [];
  let lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = TAG_RE.exec(raw)) !== null) {
    const payloadStart = match.index + match[0].length;
    const end = payloadEnd(raw, payloadStart);
    // A tag that never closes stays in the text
    if (end < 0) continue;

    // Text before the tag
    if (match.index > lastIndex) {
      blocks.push({ type: "text", content: raw.slice(lastIndex, match.index) });
    }

    const kind = match[1].toLowerCase() as "chart" | "status";
    const subType = match[2].trim();
    let data: Record<string, unknown> = {};
    try {
      data = JSON.parse(raw.slice(payloadStart, end));
    } catch {
      // If JSON is invalid, keep empty data
    }

    blocks.push({ type: kind, content: subType, data });
    lastIndex = end + 1;
    TAG_RE.lastIndex = lastIndex;
  }

  // Remaining text
  if (lastIndex < raw.length) {
    blocks.push({ type: "text", content: raw.slice(lastIndex) });
  }

  // Reset regex state
  TAG_RE.lastIndex = 0;

  if (blocks.length === 0) {
    blocks.push({ type: "text", content: raw });
  }

  return blocks;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

function MessageRendererInner({ content }: MessageRendererProps) {
  const blocks = parseBlocks(content);

  return (
    <div style={containerStyle}>
      {blocks.map((block, i) => {
        if (block.type === "chart" && block.data) {
          return (
            <InlineChart
              key={i}
              chartType={block.content}
              data={block.data as Record<string, unknown>}
            />
          );
        }

        if (block.type === "status" && block.data) {
          return (
            <StatusCard
              key={i}
              statusType={block.content}
              data={block.data as Record<string, unknown>}
            />
          );
        }

        return (
          <ReadableContent key={i} text={block.content} />
        );
      })}
    </div>
  );
}

const MessageRenderer = memo(MessageRendererInner);
export default MessageRenderer;

// ---------------------------------------------------------------------------
// Styles
// ---------------------------------------------------------------------------

const containerStyle: React.CSSProperties = {
  lineHeight: 1.55,
  fontSize: 14,
  fontFamily: "var(--font-sans)",
  color: "var(--text-primary)",
};
