const fs = require('fs');
const Parser = require('rss-parser');
const axios = require('axios');

// ===== الإعدادات =====
const SOURCES_FILE = 'sources.json';   // ملف المصادر
const OUTPUT_FILE = 'articles.json';   // ملف المنشورات
const DELAY_MS = 1500;                 // انتظار ثانية ونصف بين كل مصدر
const MAX_RETRIES = 3;                 // عدد إعادة المحاولة عند الرفض
const MAX_ARTICLES = 1500;             // أقصى عدد منشورات يتم حفظه
const MAX_AGE_DAYS = 7;                // حذف المنشورات الأقدم من 7 أيام

// Reddit يفضّل User-Agent واضحاً وفريداً بدلاً من انتحال متصفح
const USER_AGENT = 'github-actions:amazon-trend-rss:v2.0 (by /u/strictdog2350)';

const parser = new Parser({
  timeout: 15000,
  customFields: { item: ['media:content', 'media:thumbnail'] }
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchFeedContent(url) {
  let targetUrl = url.trim();
  if (targetUrl.includes('reddit.com')) {
    targetUrl = targetUrl.replace(/\/$/, '');
    if (!targetUrl.endsWith('.rss')) targetUrl += '/.rss';
  }

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const response = await axios.get(targetUrl, {
        headers: {
          'User-Agent': USER_AGENT,
          'Accept': 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*'
        },
        timeout: 15000,
        responseType: 'text'
      });
      return response.data;
    } catch (e) {
      const status = e.response && e.response.status;
      if (status === 429 && attempt < MAX_RETRIES) {
        // احترام مدة الانتظار التي يطلبها Reddit إن وُجدت
        const retryAfter = parseInt(e.response.headers['retry-after'], 10);
        const wait = (retryAfter > 0 ? retryAfter * 1000 : 30000 * attempt);
        console.warn(`⏳ 429 من ${targetUrl} — انتظار ${Math.round(wait / 1000)} ثانية ثم إعادة المحاولة (${attempt}/${MAX_RETRIES})`);
        await sleep(wait);
        continue;
      }
      console.warn(`⚠️ فشل جلب (${targetUrl}): ${e.message}`);
      return null;
    }
  }
  return null;
}

function loadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

async function run() {
  const sources = loadJson(SOURCES_FILE, null);
  if (!Array.isArray(sources)) {
    console.error(`❌ ملف ${SOURCES_FILE} غير موجود أو تنسيقه غير صحيح.`);
    process.exit(1);
  }

  // تحميل المنشورات القديمة حتى لا تضيع إذا فشلت بعض المصادر
  const oldArticles = loadJson(OUTPUT_FILE, []);
  const articlesMap = new Map();
  if (Array.isArray(oldArticles)) {
    for (const a of oldArticles) if (a && a.id && a.title) articlesMap.set(a.id, a);
  }

  // إزالة المصادر المكررة
  const seen = new Set();
  const uniqueSources = sources.filter((s) => {
    if (!s.url || seen.has(s.url)) return false;
    seen.add(s.url);
    return true;
  });

  console.log(`🚀 بدء الجلب من ${uniqueSources.length} مصدر (انتظار ${DELAY_MS / 1000} ثوانٍ بين كل مصدر)...`);
  let ok = 0, failed = 0, newCount = 0;

  for (let i = 0; i < uniqueSources.length; i++) {
    const source = uniqueSources[i];
    if (i > 0) await sleep(DELAY_MS);

    const xml = await fetchFeedContent(source.url);
    if (!xml) { failed++; continue; }

    try {
      const feed = await parser.parseString(xml);
      const items = (feed.items || []).map((item) => ({
        id: item.guid || item.id || item.link || item.title,
        title: item.title || '',
        link: item.link || '',
        pubDate: item.isoDate || item.pubDate || new Date().toISOString(),
        description: (item.contentSnippet || '').slice(0, 500),
        sourceName: source.name,
        category: source.category || 'عام',
        media: { image: extractImage(item), video: null }
      })).filter((a) => a.title && a.link);

      for (const a of items) {
        if (!articlesMap.has(a.id)) newCount++;
        articlesMap.set(a.id, a);
      }
      ok++;
      console.log(`✓ [${i + 1}/${uniqueSources.length}] ${items.length} منشور من: ${source.name}`);
    } catch (err) {
      failed++;
      console.error(`✗ خطأ في تحليل (${source.name}): ${err.message}`);
    }
  }

  // حذف القديم، ترتيب، وتحديد العدد
  const cutoff = Date.now() - MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
  const all = [...articlesMap.values()]
    .filter((a) => new Date(a.pubDate).getTime() >= cutoff)
    .sort((a, b) => new Date(b.pubDate) - new Date(a.pubDate))
    .slice(0, MAX_ARTICLES);

  console.log(`\n📊 نجح: ${ok} | فشل: ${failed} | منشورات جديدة: ${newCount} | الإجمالي: ${all.length}`);

  if (all.length > 0) {
    fs.writeFileSync(OUTPUT_FILE, JSON.stringify(all, null, 2), 'utf8');
    fs.writeFileSync('feed.json', JSON.stringify(all, null, 2), 'utf8'); // الصفحة تعرض المنشورات من feed.json
    console.log(`✅ تم الحفظ في ${OUTPUT_FILE} و feed.json`);
  } else {
    console.error('❌ لم يتم جلب أي منشور، لم يتم تعديل الملف.');
  }
}

function extractImage(item) {
  const mc = item['media:content'];
  if (mc && mc.$ && mc.$.url) return mc.$.url;
  const mt = item['media:thumbnail'];
  if (mt && mt.$ && mt.$.url) return mt.$.url;
  const html = item.content || item['content:encoded'] || item.summary || '';
  const m = html.match(/<img[^>]+src=["']([^"']+)["']/i);
  if (m && !m[1].includes('award_images')) return m[1].replace(/&amp;/g, '&');
  return null;
}

run();
