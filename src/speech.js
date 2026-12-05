// Turns a model's token stream into text that is safe to speak.
// - <think>...</think> (reasoning models) is dropped.
// - <tool>{...}</tool> (TOOL_MODE=tags) is captured as a tool call and never spoken.
// - Markdown that sounds wrong out loud (*, #, `, bullets) is removed.
// Tags may arrive split across any number of chunks.

const TAGS = ["think", "tool"];

export class SpeechFilter {
  constructor() {
    this.buf = "";
    this.inside = null; // "think" | "tool" | null
    this.captured = "";
    this.atLineStart = true;
    this.spokenAny = false;
  }

  /** @returns {{speak: string, tools: string[]}} */
  push(delta) {
    this.buf += delta;
    return this.#drain(false);
  }

  flush() {
    const out = this.#drain(true);
    // An unclosed <tool> at the end still counts: models sometimes stop before the closing tag.
    if (this.inside === "tool" && this.captured.trim()) out.tools.push(this.captured.trim());
    this.inside = null;
    this.captured = "";
    return out;
  }

  #drain(final) {
    let speak = "";
    const tools = [];
    while (this.buf.length) {
      if (this.inside) {
        const close = `</${this.inside}>`;
        const idx = this.buf.indexOf(close);
        if (idx === -1) {
          // Keep a possible partial closing tag in the buffer.
          const keep = partialSuffix(this.buf, close);
          this.captured += this.buf.slice(0, this.buf.length - keep);
          this.buf = this.buf.slice(this.buf.length - keep);
          if (final) this.buf = "";
          break;
        }
        this.captured += this.buf.slice(0, idx);
        if (this.inside === "tool") tools.push(this.captured.trim());
        this.buf = this.buf.slice(idx + close.length);
        this.inside = null;
        this.captured = "";
        continue;
      }
      const lt = this.buf.indexOf("<");
      if (lt === -1) {
        speak += this.#clean(this.buf);
        this.buf = "";
        break;
      }
      speak += this.#clean(this.buf.slice(0, lt));
      const rest = this.buf.slice(lt);
      const tag = TAGS.find((t) => rest.startsWith(`<${t}>`));
      if (tag) {
        this.inside = tag;
        this.buf = rest.slice(tag.length + 2);
        continue;
      }
      const maybe = TAGS.some((t) => `<${t}>`.startsWith(rest));
      if (maybe && !final) {
        this.buf = rest;
        break;
      }
      // A stray "<" (or a closing tag with no opener): not speakable, drop that character.
      this.buf = rest.slice(1).replace(/^\/(think|tool)>/, "");
    }
    if (speak) this.spokenAny = true;
    return { speak, tools };
  }

  #clean(text) {
    let out = "";
    for (const ch of text) {
      if (ch === "\n" || ch === "\r") {
        if (!this.atLineStart) out += " ";
        this.atLineStart = true;
        continue;
      }
      if (ch === "*" || ch === "#" || ch === "`" || ch === "_") continue;
      if (this.atLineStart && (ch === "-" || ch === "•") ) continue;
      if (this.atLineStart && ch === " ") continue;
      this.atLineStart = false;
      out += ch;
    }
    return out.replace(/ {2,}/g, " ");
  }
}

function partialSuffix(text, token) {
  for (let n = Math.min(token.length - 1, text.length); n > 0; n--) {
    if (token.startsWith(text.slice(text.length - n))) return n;
  }
  return 0;
}

/** Parses a tags-mode tool call: {"name": "...", "arguments": {...}}. Returns null when it is not valid. */
export function parseTagToolCall(raw) {
  try {
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start === -1 || end <= start) return null;
    const obj = JSON.parse(raw.slice(start, end + 1));
    if (!obj || typeof obj.name !== "string") return null;
    const args = obj.arguments ?? obj.args ?? obj.parameters ?? {};
    return { name: obj.name, arguments: typeof args === "string" ? safeJson(args) : args };
  } catch {
    return null;
  }
}

export function safeJson(s) {
  try {
    const v = JSON.parse(s);
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

/** Rough speaking time, used to let a goodbye finish before the call is ended. */
export function speakingMs(text) {
  const words = String(text).trim().split(/\s+/).filter(Boolean).length;
  return Math.min(15000, 800 + words * 380);
}
