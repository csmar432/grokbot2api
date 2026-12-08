// prompt-engine.mjs — System Prompt Engine & Opus 5.5 Native Fidelity Builder
// Supports 3 modes:
//   - "native" (default): preserves caller system/instructions + full multi-turn history & tool outputs
//     while surgically stripping only noisy IDE harness injections (<system-reminder>, workspace env blobs),
//     maximizing native Opus 5.5 reasoning/coding fidelity.
//   - "passthrough": forwards system & messages verbatim with zero stripping (best for API evals / lmfpd).
//   - "strip": legacy mode that drops all system turns (for noisy autonomous harnesses).

export const SYSTEM_PROMPT_PRESETS = [
  {
    id: 'opus55-native',
    name: 'Opus 5.5 原生纯净（推荐）',
    desc: '不额外注入角色设定，完整保留调用方 system 与多轮上下文，最大限度还原 Opus 5.5 原生推理与编码水平',
    prompt: '',
  },
  {
    id: 'direct-expert',
    name: '精准直答（无沙盒废话）',
    desc: '抑制 Grok Bot 沙盒客套开场白，直接输出高质量代码与推理结论',
    prompt: 'Respond directly, accurately, and concisely in the user\'s language. Do not emit filler acknowledgements like "Let me work on that" or unnecessary sandbox narration. Follow all user instructions and formatting constraints strictly.',
  },
  {
    id: 'senior-architect',
    name: '资深全栈架构师',
    desc: '适合编程、重构、排障与系统设计场景，强调生产级代码与边界条件',
    prompt: 'You are a principal software engineer and systems architect. Provide production-grade, well-structured, bug-free solutions. Prioritize correctness, edge-case handling, security, and clear technical reasoning.',
  },
  {
    id: 'academic-zh',
    name: '严谨中文学术 / 研报助手',
    desc: '适合论文润色、实证分析、逻辑推演与高质量中文写作',
    prompt: '请使用严谨、凝练、专业的中文回答，注重逻辑严密性、论证层次与术语规范，避免空洞套话。',
  },
];

const stripHarnessTags = (t) => String(t ?? '')
  .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
  .replace(/<system-ping>[\s\S]*?<\/system-ping>/gi, '')
  .trim();

const isEnvNoise = (t) =>
  /^(workspace\s+is|current runtime context|runtime-context snapshot|工作区)/i.test(t.trim())
  || (t.length < 320 && /write\s+(is\s+)?(not\s+)?allowed|approvals?\s+(on|off|ask)|permissions?\s+(on|off|ask)/i.test(t));

function extractTextAndImages(content) {
  if (typeof content === 'string') return { text: content, images: [] };
  if (Array.isArray(content)) {
    const texts = [];
    const images = [];
    for (const p of content) {
      if (!p) continue;
      if ((p.type === 'text' || p.type === 'input_text' || p.type === 'output_text') && p.text) {
        texts.push(String(p.text));
      } else if ((p.type === 'image_url' || p.type === 'input_image') && (typeof p.image_url === 'string' || p.image_url?.url)) {
        images.push(typeof p.image_url === 'string' ? p.image_url : p.image_url.url);
      } else if (p.type === 'image' && p.source?.type === 'base64' && p.source?.data) {
        const mime = p.source.media_type || 'image/png';
        images.push(`data:${mime};base64,${p.source.data}`);
      } else if (p.type === 'image' && p.source?.type === 'url' && p.source?.url) {
        images.push(p.source.url);
      } else if (p.type === 'tool_use') {
        texts.push(`[tool_call ${p.name || 'tool'}]: ${JSON.stringify(p.input ?? {})}`);
      } else if (p.type === 'tool_result') {
        const inner = typeof p.content === 'string'
          ? p.content
          : Array.isArray(p.content)
            ? p.content.map(x => x?.text || '').filter(Boolean).join('\n')
            : JSON.stringify(p.content ?? '');
        texts.push(`[tool_result ${p.tool_use_id || ''}]: ${inner}`);
      }
    }
    return { text: texts.join('\n'), images };
  }
  return { text: '', images: [] };
}

function formatToolsHint(tools) {
  if (!Array.isArray(tools) || !tools.length) return '';
  const summary = tools.slice(0, 24).map(t => {
    const fn = t?.function || t;
    const name = fn?.name || 'unknown';
    const desc = String(fn?.description || '').replace(/\s+/g, ' ').slice(0, 140);
    return `- ${name}${desc ? `: ${desc}` : ''}`;
  }).join('\n');
  return summary ? `[Available Tools Context]\n${summary}` : '';
}

function combineSystemPrompts(globalPrompt, callerSystems, mode) {
  const parts = [];
  const g = String(globalPrompt || '').trim();
  if (g) parts.push(g);
  if (mode !== 'strip') {
    for (const s of callerSystems) {
      const cleaned = mode === 'passthrough' ? String(s || '').trim() : stripHarnessTags(s);
      if (cleaned && (mode === 'passthrough' || !isEnvNoise(cleaned))) {
        parts.push(cleaned);
      }
    }
  }
  return parts.join('\n\n').trim();
}

function shouldAddAttachmentHint(text, hasSystemOrMultiTurn) {
  const s = String(text || '').trim();
  if (!s || s.length > 400 || hasSystemOrMultiTurn) return null; // never pollute coding/Opus 5.5 prompts
  if (/附件|文件发|保存成|save as/i.test(s)) return null;
  if (/^(请|帮我)?\s*(画一|画个|画张|生成.{0,8}(图|图片|图像)|draw |generate.{0,12}image)/i.test(s)) {
    return '\n（画完后请把图片文件作为附件发给我）';
  }
  if (/^(请|帮我)?\s*(朗读|说一段|配音|读一遍|语音播报|tts)/i.test(s)) {
    return '\n（请用 TTS 生成 mp3 音频文件，完成后把音频文件作为附件发给我，不要生成图片）';
  }
  return null;
}

const DEFAULT_MAX_CONTEXT_CHARS = Math.max(8000, Number(process.env.GROKBOT_MAX_CONTEXT_CHARS || 96000));

/**
 * Smart long-context budgeter:
 * Always preserves the first user goal turn (for coherence) + the latest turn verbatim,
 * and packs as many recent turns as fit within `budgetChars`, trimming middle turns cleanly.
 */
function budgetTurns(turns, budgetChars) {
  const fmtTurn = (m) => `[${m.role}]\n${m.content}`;
  const full = turns.map(fmtTurn).join('\n\n');
  if (full.length <= budgetChars || turns.length <= 2) {
    return { text: full, trimmedCount: 0 };
  }
  const last = turns[turns.length - 1];
  const lastStr = fmtTurn(last);
  let remaining = budgetChars - lastStr.length - 120;
  if (remaining <= 0) {
    return { text: lastStr.slice(-budgetChars), trimmedCount: turns.length - 1 };
  }

  // Keep the first user turn (original goal) if it fits within 20% of budget
  const firstIdx = turns.findIndex(m => m.role === 'user');
  let headStr = '';
  let headUsedIdx = -1;
  if (firstIdx >= 0 && firstIdx < turns.length - 1) {
    const cand = fmtTurn(turns[firstIdx]);
    if (cand.length <= Math.min(remaining * 0.25, 4000)) {
      headStr = cand;
      headUsedIdx = firstIdx;
      remaining -= cand.length + 4;
    }
  }

  // Pack most recent middle turns backwards until budget is full
  const tail = [];
  let keptMiddle = 0;
  for (let i = turns.length - 2; i > headUsedIdx; i--) {
    const s = fmtTurn(turns[i]);
    if (s.length + 2 > remaining) break;
    tail.unshift(s);
    remaining -= s.length + 2;
    keptMiddle++;
  }

  const totalKept = 1 + (headUsedIdx >= 0 ? 1 : 0) + keptMiddle;
  const trimmedCount = Math.max(0, turns.length - totalKept);
  const parts = [];
  if (headStr) parts.push(headStr);
  if (trimmedCount > 0) parts.push(`[context_trimmed: ${trimmedCount} earlier turn(s) omitted to preserve latency & coherence]`);
  parts.push(...tail, lastStr);
  return { text: parts.join('\n\n'), trimmedCount };
}

/**
 * Assemble prompt for OpenAI /v1/chat/completions
 */
export function buildChatPrompt({
  messages = [],
  tools = null,
  mode = 'native',
  globalSystemPrompt = '',
  fresh = true,
  preserveMultiTurn = true,
  maxContextChars = DEFAULT_MAX_CONTEXT_CHARS,
} = {}) {
  const callerSystems = [];
  const turns = [];
  let latestImages = [];

  for (const m of messages) {
    if (!m) continue;
    const role = String(m.role || 'user');
    const { text, images } = extractTextAndImages(m.content);
    let fullText = text;
    if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const calls = m.tool_calls.map(tc => `[tool_call ${tc.function?.name || 'tool'}]: ${tc.function?.arguments || '{}'}`).join('\n');
      fullText = fullText ? `${fullText}\n${calls}` : calls;
    }
    if (role === 'system' || role === 'developer') {
      if (fullText.trim()) callerSystems.push(fullText);
      continue;
    }
    if (role === 'user' && images.length) latestImages = images;
    const cleaned = mode === 'passthrough' ? fullText.trim() : stripHarnessTags(fullText);
    if (!cleaned) {
      if (role === 'user' && images.length) turns.push({ role, content: 'Please inspect the attached image(s).' });
      continue;
    }
    if (mode !== 'passthrough' && isEnvNoise(cleaned)) continue;
    turns.push({ role, content: cleaned });
  }

  const systemText = combineSystemPrompts(globalSystemPrompt, callerSystems, mode);
  const toolsText = mode === 'strip' ? '' : formatToolsHint(tools);

  if (!turns.length) {
    return { empty: true, prompt: '', userMsg: '', images: latestImages, taskHint: false, cleanTurns: [] };
  }

  const lastUser = [...turns].reverse().find(m => m.role === 'user')?.content || turns[turns.length - 1].content;
  const isSingleSimpleTurn = turns.length === 1 && turns[0].role === 'user';
  const blocks = [];

  if (systemText) {
    blocks.push(`<system_instructions>\n${systemText}\n</system_instructions>`);
  }
  if (toolsText) {
    blocks.push(toolsText);
  }

  let finalPrompt = '';
  let trimmedTurns = 0;
  const prefixBlock = blocks.join('\n\n');
  const historyBudget = Math.max(4000, maxContextChars - prefixBlock.length - 64);

  if (isSingleSimpleTurn && !blocks.length) {
    finalPrompt = lastUser;
  } else if (isSingleSimpleTurn && blocks.length) {
    finalPrompt = `${prefixBlock}\n\n${lastUser}`;
  } else if (preserveMultiTurn || !fresh) {
    const budgeted = budgetTurns(turns, historyBudget);
    trimmedTurns = budgeted.trimmedCount;
    finalPrompt = blocks.length
      ? `${prefixBlock}\n\n${budgeted.text}`
      : budgeted.text;
  } else {
    finalPrompt = blocks.length
      ? `${prefixBlock}\n\n${lastUser}`
      : lastUser;
  }

  const attachHint = shouldAddAttachmentHint(lastUser, Boolean(systemText) || turns.length > 1);
  if (attachHint) finalPrompt += attachHint;

  const taskWords = /创建|生成|制作|写一|做一|画一|画个|画张|帮.{0,6}(做|写|画|生成)|html|文件|网页|动画|图片|视频|ppt|幻灯|表格|海报|画像|定妆|插画|绘制|补全|出图|出一?张|修改|调整|改成|换成|更新|调大|调小|加上|去掉|删除|重命名/i;
  const abilityAsk = /(会|知道|了解|听说过).{0,6}(创建|生成|制作|画|写|做|文件|网页|动画|图片|视频|海报|画像|插画)/.test(lastUser);
  const taskHint = (taskWords.test(lastUser) && !abilityAsk && !/[？?]\s*$/.test(lastUser.trim()))
    || turns.some(m => m.role === 'user' && taskWords.test(m.content) && !/(会|知道|了解|听说过).{0,6}(创建|生成|制作|画|写|做)/.test(m.content));

  return {
    empty: false,
    prompt: finalPrompt,
    userMsg: lastUser,
    images: latestImages,
    taskHint,
    cleanTurns: turns,
    hasSystem: Boolean(systemText),
    trimmedTurns,
  };
}

/**
 * Assemble prompt for Anthropic /v1/messages (Claude Code / Opus 5.5 native callers)
 */
export function buildAnthropicPrompt({
  system = null,
  messages = [],
  tools = null,
  mode = 'native',
  globalSystemPrompt = '',
  preserveMultiTurn = true,
} = {}) {
  const mapped = [];
  if (system) {
    const { text } = extractTextAndImages(system);
    if (text.trim()) mapped.push({ role: 'system', content: text });
  }
  for (const m of messages || []) {
    if (!m) continue;
    mapped.push({ role: m.role || 'user', content: m.content });
  }
  return buildChatPrompt({
    messages: mapped,
    tools,
    mode,
    globalSystemPrompt,
    fresh: true,
    preserveMultiTurn,
  });
}

/**
 * Assemble prompt for OpenAI /v1/responses (Codex CLI)
 */
export function buildResponsesPrompt({
  instructions = '',
  input = '',
  tools = null,
  mode = 'native',
  globalSystemPrompt = '',
  preserveMultiTurn = true,
} = {}) {
  const mapped = [];
  if (instructions) mapped.push({ role: 'system', content: String(instructions) });
  if (typeof input === 'string') {
    if (input.trim()) mapped.push({ role: 'user', content: input });
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (!item) continue;
      if (typeof item === 'string') {
        mapped.push({ role: 'user', content: item });
      } else if (item.type === 'function_call') {
        mapped.push({ role: 'assistant', content: `[tool_call ${item.name || 'tool'}]: ${item.arguments || '{}'}` });
      } else if (item.type === 'function_call_output') {
        mapped.push({ role: 'tool', content: `[tool_result ${item.call_id || ''}]: ${item.output || ''}` });
      } else {
        mapped.push({ role: item.role || 'user', content: item.content ?? item.text ?? '' });
      }
    }
  }
  return buildChatPrompt({
    messages: mapped,
    tools,
    mode,
    globalSystemPrompt,
    fresh: true,
    preserveMultiTurn,
  });
}
