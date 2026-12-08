// 英文资讯翻译：调用阿里百炼 DashScope（OpenAI 兼容模式）批量翻译标题和摘要
// 需要环境变量 DASHSCOPE_API_KEY；未设置时跳过翻译并保留英文原文
// 翻译结果缓存在 src/data/translation-cache.json（随仓库提交），按 link 去重，只翻新增条目
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CACHE = join(__dirname, '..', 'src', 'data', 'translation-cache.json');

const API = 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions';
const MODEL = 'qwen-plus'; // qwen-turbo 对本账号返回 429 limit_requests（2026-10-22），改用 qwen-plus
const BATCH = 10;

async function translateBatch(texts, key) {
  const prompt = [
    '将下面 JSON 数组里的英文逐条翻译成自然流畅的中文新闻语言，保持数组顺序和长度不变。',
    '公司名、产品名、模型名保留原文（如 OpenAI、GPT-5）。仅输出 JSON 字符串数组，不要输出任何其他内容：',
    JSON.stringify(texts),
  ].join('\n');
  const res = await fetch(API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0,
    }),
    // 与 llm-classify 一致：避免单个请求挂起拖死整轮抓取
    signal: AbortSignal.timeout(90000),
  });
  if (!res.ok) throw new Error(`DashScope HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  const content = data.choices?.[0]?.message?.content || '';
  const m = content.match(/\[[\s\S]*\]/);
  if (!m) throw new Error('翻译响应不是 JSON 数组');
  const arr = JSON.parse(m[0]);
  if (!Array.isArray(arr) || arr.length !== texts.length) {
    throw new Error(`翻译条数不符：期望 ${texts.length}，实得 ${arr.length}`);
  }
  return arr.map((s) => String(s).trim());
}

// 把 list 按 BATCH 分批翻译；某批失败时保留原文（返回 null 占位）
// 2026-12-08 由串行改为并发：CI 实测翻译 54 条串行耗时 34s，与 llm-classify 的 3 并发对齐后约 12s。
// 每个批次写入 out 中互不重叠的区间，并发安全；失败语义与串行版完全一致（保留原文）。
const CONCURRENCY = 3;

async function translateAll(texts, key) {
  const out = new Array(texts.length).fill(null);
  const tasks = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    tasks.push({ offset: i, batch: texts.slice(i, i + BATCH), no: Math.floor(i / BATCH) + 1 });
  }

  async function runTask({ offset, batch, no }) {
    try {
      const zh = await translateBatch(batch, key);
      for (let j = 0; j < zh.length; j++) out[offset + j] = zh[j];
    } catch (err) {
      console.warn(`[warn] 翻译批次 ${no} 失败，保留原文: ${err.message}`);
    }
  }

  for (let i = 0; i < tasks.length; i += CONCURRENCY) {
    await Promise.all(tasks.slice(i, i + CONCURRENCY).map(runTask));
  }
  return out;
}

// 判断译文是否真的译成了中文：中文字符至少 6 个
// 不卡中文字数占比——技术类摘要里 OpenAI、Claude Fable 5.2 这类英文名词很多，
// 占比阈值会误杀正常译文；而没翻译的英文残渣中文字符数为 0，能准确拦下
function isChineseText(s = '') {
  return (s.match(/[\u4e00-\u9fff]/g) || []).length >= 6;
}

/**
 * 为 lang === 'en' 的资讯补充 titleZh / summaryZh（有缓存直接用缓存）
 * @param {Array<{link: string, lang: string, title: string, summary: string}>} items
 */
export async function translateEnglishItems(items) {
  const targets = items.filter((it) => it.lang === 'en');
  if (targets.length === 0) return;

  let cache = {};
  try {
    cache = JSON.parse(await readFile(CACHE, 'utf8'));
  } catch { /* 缓存不存在则从零开始 */ }

  const missing = [];
  for (const it of targets) {
    const c = cache[it.link];
    // 缓存摘要若不是中文（历史遗留的英文残渣），整条重翻
    const cacheSummaryOk = !c?.summaryZh || isChineseText(c.summaryZh);
    if (c && c.titleZh && cacheSummaryOk) {
      it.titleZh = c.titleZh;
      if (c.summaryZh) it.summaryZh = c.summaryZh;
    } else {
      missing.push(it);
    }
  }

  if (missing.length > 0) {
    const key = process.env.DASHSCOPE_API_KEY;
    if (!key) {
      console.warn(`[warn] 未设置 DASHSCOPE_API_KEY，${missing.length} 条英文资讯保留原文`);
    } else {
      console.log(`翻译 ${missing.length} 条英文资讯...`);
      const titles = await translateAll(missing.map((it) => it.title), key);
      // 摘要已经是中文的（arXiv 经 LLM 精筛时已生成中文摘要）直接复用，不再重复翻译
      const needSummary = missing.filter((it) => !isChineseText(it.summary || ''));
      const summaries = needSummary.length
        ? await translateAll(needSummary.map((it) => it.summary || ' '), key)
        : [];
      const summaryByLink = new Map(needSummary.map((it, i) => [it.link, (summaries[i] || '').trim()]));

      let rejected = 0;
      missing.forEach((it, i) => {
        if (!titles[i]) return;
        it.titleZh = titles[i];
        if (it.summary) {
          if (isChineseText(it.summary)) {
            it.summaryZh = it.summary;
          } else {
            const zh = summaryByLink.get(it.link) || '';
            if (zh && isChineseText(zh)) it.summaryZh = zh;
            else if (zh) rejected++; // 译文不像中文，丢弃，页面回退显示原文摘要
          }
        }
        cache[it.link] = { titleZh: it.titleZh, ...(it.summaryZh ? { summaryZh: it.summaryZh } : {}) };
      });
      if (rejected) console.warn(`[warn] ${rejected} 条摘要译文未通过中文校验，已丢弃并回退原文`);
    }
  }

  // 裁剪缓存，只保留当前仍存在的条目，并写回
  const keep = new Set(targets.map((it) => it.link));
  const pruned = Object.fromEntries(Object.entries(cache).filter(([k]) => keep.has(k)));
  await mkdir(dirname(CACHE), { recursive: true });
  await writeFile(CACHE, JSON.stringify(pruned, null, 2), 'utf8');
}
