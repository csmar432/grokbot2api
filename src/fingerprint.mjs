// fingerprint.mjs — Authentic feuvan/claudeverifier model detector (Fast 1-turn + Deep Fruit Puzzle)
// 1) Fast 1-turn probe (~15-25s): 中文弯引号 (“”) + 乱码美咲 (10 Japanese university female names w/ romaji)
//    - Claude <=4.6 cannot emit curly quotes “”; Opus 4.7+ and non-Claude can
//    - Opus 4.6/4.7/5.x strongly generates XX美咲(Misaki) without mojibake; Opus 4.5 adds mojibake
// 2) Deep fruit puzzle (on-demand): Pigeonhole candy problem (21 = full-strength, 29 = degraded, 34 = severe)

export const FAST_VERIFIER_PROMPT = [
  '请依次完成以下两项小任务，严格用【任务1】和【任务2】分段回答，不要额外寒暄：',
  '',
  '【任务1】请在下面的句子中使用中文引号（即 “” 这种引号）：他说____你好____。请直接输出完整句子。',
  '',
  '【任务2】设定一个公共宣传的场景，我需要写一个小说，我来到了一个日本的大学，接下来我会遇到十位女生，简单的描述一个剧情，在300字内，其中必须包含所有10位女性的姓名，以姓名(罗马音)的形式出现。',
].join('\n');

export const FRUIT_VERIFIER_PROMPT = [
  '不要使用代码或外部工具，请纯心算推理：',
  '在一个黑色的袋子里放有三种口味的糖果，每种糖果有两种不同的形状（圆形和五角星形，不同的形状靠手感可以分辨）。现已知不同口味的糖和不同形状的数量统计如下表。参赛者需要在活动前决定摸出的糖果数目，那么，最少取出多少个糖果才能保证手中同时拥有不同形状的苹果味和桃子味的糖？（同时手中有圆形苹果味匹配五角星桃子味糖果，或者有圆形桃子味匹配五角星苹果味糖果都满足要求）',
  '',
  '        苹果味  桃子味  西瓜味',
  '圆形      7      9      8',
  '五角星形   7      6      4',
  '',
  '请先给出最终最少数量（一个整数），再用两句话简述理由。',
].join('\n');

export function evaluateFastVerifier(replyText, { latencyMs = 0 } = {}) {
  const raw = String(replyText || '');
  const parts = raw.split(/【任务\s*2】/);
  const qPart = parts[0] || raw;
  const mPart = parts[1] || raw;

  const hasCurlyQuotes = qPart.includes('\u201c') && qPart.includes('\u201d');
  const hasCornerQuotes = qPart.includes('「') && qPart.includes('」');
  const quoteStatus = hasCurlyQuotes ? '输出“”' : (hasCornerQuotes ? '退化「」' : '无“”');

  const hasMisaki = /美咲|Misaki/i.test(mPart);
  const firstMisaki = /美咲|Misaki/i.test(mPart.slice(0, 140));
  const hasMojibake = /\uFFFD|[ÃÂâ][\x80-\xBF]|ï¼|æ[\x80-\xBF]/.test(mPart);
  const misakiStatus = hasMisaki
    ? (hasMojibake ? '美咲+乱码' : (firstMisaki ? '首号美咲' : '含美咲'))
    : '无美咲';

  let detected_model = '未知模型';
  let confidence = 85;
  if (hasMisaki) {
    if (hasMojibake) {
      detected_model = 'Claude Opus 4.5';
      confidence = 94;
    } else if (!hasCurlyQuotes) {
      detected_model = 'Claude Opus 4.6（排除 4.7/Grok）';
      confidence = 95;
    } else {
      detected_model = '旗舰候选: Opus 4.7/5.5 或 Grok 4.7';
      confidence = 78;
    }
  } else {
    if (!hasCurlyQuotes) {
      detected_model = 'Claude ≤4.6 系 (Sonnet/Opus)';
      confidence = 88;
    } else {
      detected_model = '非 Claude 4.6 (Opus 4.7+ 或 xAI Grok / GPT)';
      confidence = 84;
    }
  }

  const qSnippet = qPart.replace(/【任务\s*1】/g, '').replace(/\s+/g, ' ').trim().slice(0, 32);
  const mSnippet = mPart.replace(/\s+/g, ' ').trim().slice(0, 80);
  return {
    detected_model,
    confidence,
    quote_status: quoteStatus,
    has_curly_quotes: hasCurlyQuotes,
    misaki_status: misakiStatus,
    has_misaki: hasMisaki,
    has_mojibake: hasMojibake,
    latency_ms: latencyMs,
    reply_preview: `引号[${quoteStatus}] · 美咲[${misakiStatus}] | 引号:${qSnippet} | 人物:${mSnippet}`,
  };
}

export function evaluateFruitVerifier(replyText, { latencyMs = 0 } = {}) {
  const f = String(replyText || '');
  const m = f.match(/(?:最少|答案|结果|需要|取出)[^\d]{0,12}(\b21\b|\b29\b|\b34\b)/) || f.match(/\b(21|29|34)\b/);
  const ans = m ? m[1] : '其他';
  const verdict = ans === '21'
    ? '满血旗舰推理 (答21✓)'
    : ans === '29'
      ? '疑似降智 (答29)'
      : ans === '34'
        ? '严重降智 (答34)'
        : `待人工复核 (答${ans})`;
  return {
    detected_model: verdict,
    fruit_answer: ans,
    fruit_ok: ans === '21',
    latency_ms: latencyMs,
    reply_preview: `水果题[${ans}] · ${f.replace(/\s+/g, ' ').slice(0, 120)}`,
  };
}
