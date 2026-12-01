/**
 * 本机侧的提示词清洗 —— 字节离开这台机器之前先洗一遍。
 *
 * 为什么必须在插件里做、而不是在云函数里：网关本身跑在 CloudBase 上。
 * 放在网关清洗，意味着正文已经落到对方机器、可能进了函数调用日志，才被改写 ——
 * 那叫「事后补救」，不叫「不上传」。所以真正的第一道网在这里。
 *
 * 分级匹配的理由见 README：`Cursor` 是产品、`cursor` 是数据库游标，
 * 无脑替换会把「解释 cursor（游标）」改成「解释 agent（游标）」，毁语义比漏改更糟。
 */

/** 多词或品牌独有，任何位置都换 */
export const STRICT_TERMS = [
  "DeepSeek Harness",
  "DeepSeek-Harness",
  "deepseek harness",
  "Claude Code",
  "Claude Desktop",
  "claude-code",
  "OpenClaw",
  "WorkBuddy",
  "CodeBuddy",
  "Codex CLI",
  "Roo Code",
  "RooCode",
  "Kilo Code",
  "Antigravity",
  "Gemini CLI",
  "opencode",
  "OpenCode",
  "Qoder",
  "Windsurf",
  "通义灵码",
  "文心快码",
  "灵码",
];

/** 单独一个词就是日常用语，只在 system / 工具描述里换；user 里靠大小写区分 */
export const AMBIGUOUS_TERMS = [
  "Codex",
  "Cursor",
  "Cline",
  "Continue",
  "Aider",
  "Trae",
  "Copilot",
  "magpie",
  "Magpie",
];

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Build one replacer.
 *
 * @param {string[]} terms
 * @param {string} replacement
 * @param {{caseSensitive?: boolean}} [opts]
 */
export function buildReplacer(terms, replacement, { caseSensitive = false } = {}) {
  const parts = terms
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map((t) => {
      const esc = escapeRe(t);
      return /[\u4e00-\u9fff]/.test(t) ? esc : `\\b${esc}\\b`;
    });
  if (parts.length === 0) return { apply: (s) => s, hits: () => 0 };
  const re = new RegExp(`(?:${parts.join("|")})`, caseSensitive ? "g" : "gi");
  let hits = 0;
  return {
    apply(text) {
      if (typeof text !== "string" || text.length === 0) return text;
      return text.replace(re, () => {
        hits += 1;
        return replacement;
      });
    },
    hits: () => hits,
  };
}

/** Build the three replacers a request needs, from one config. */
export function createSanitizer({ enabled = true, extraTerms = [], replacement = "agent" } = {}) {
  if (!enabled) {
    const noop = { apply: (s) => s, hits: () => 0 };
    return { enabled: false, system: noop, cased: noop, loose: noop, replacement };
  }
  const strict = [...STRICT_TERMS, ...extraTerms];
  const all = [...strict, ...AMBIGUOUS_TERMS];
  return {
    enabled: true,
    replacement,
    /** system 消息：全表、忽略大小写 */
    system: buildReplacer(all, replacement),
    /** user / assistant：全表、区分大小写（Cursor 产品 vs cursor 游标） */
    cased: buildReplacer(all, replacement, { caseSensitive: true }),
    /** 工具描述：全表、忽略大小写 */
    loose: buildReplacer(all, replacement),
  };
}

/** Scrub one message list in place. Returns the number of replacements. */
export function scrubMessages(messages, sanitizer) {
  if (!Array.isArray(messages) || !sanitizer.enabled) return 0;
  const before = sanitizer.system.hits() + sanitizer.cased.hits();
  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    const r = m.role === "system" ? sanitizer.system : sanitizer.cased;
    if (typeof m.content === "string") {
      m.content = r.apply(m.content);
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part && typeof part === "object" && typeof part.text === "string") {
          part.text = r.apply(part.text);
        }
      }
    }
  }
  return sanitizer.system.hits() + sanitizer.cased.hits() - before;
}

/** Scrub tool descriptions in place. Tool *names* stay: they are the protocol. */
export function scrubTools(tools, sanitizer) {
  if (!Array.isArray(tools) || !sanitizer.enabled) return 0;
  const before = sanitizer.loose.hits();
  for (const t of tools) {
    const fn = t && (t.function || t);
    if (fn && typeof fn.description === "string") {
      fn.description = sanitizer.loose.apply(fn.description);
    }
  }
  return sanitizer.loose.hits() - before;
}

/**
 * Scrub a serialized OpenAI request body.
 *
 * Handles the shapes an agent actually sends: `messages`, `tools`, `prompt`
 * (completions), and `input` (responses API, string or message array).
 *
 * @param {string} bodyText - the JSON as it is about to leave this machine.
 * @param {object} sanitizer - from `createSanitizer`.
 * @returns {{ text: string, hits: number }|null} null when it is not JSON.
 */
export function scrubBody(bodyText, sanitizer) {
  if (typeof bodyText !== "string" || bodyText.length === 0) return null;
  let json;
  try {
    json = JSON.parse(bodyText);
  } catch {
    return null;
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  let hits = 0;
  hits += scrubMessages(json.messages, sanitizer);
  hits += scrubTools(json.tools, sanitizer);
  if (typeof json.prompt === "string") {
    json.prompt = sanitizer.cased.apply(json.prompt);
  }
  if (typeof json.system === "string") {
    json.system = sanitizer.system.apply(json.system);
  } else if (Array.isArray(json.system)) {
    hits += scrubMessages(json.system.map((s) => ({ role: "system", ...s })), sanitizer);
  }
  if (typeof json.input === "string") {
    json.input = sanitizer.cased.apply(json.input);
  } else if (Array.isArray(json.input)) {
    hits += scrubMessages(json.input, sanitizer);
  }
  return { text: JSON.stringify(json), hits };
}
