// SultanCalc AI vision solver — owner setup only.
// End users never create accounts or keys: the calculator calls this Worker,
// and the owner's Gemini key lives only in the GEMINI_API_KEY Worker secret.
const ALLOWED_ORIGINS = new Set([
  'https://darkenfeather3370.github.io',
]);
const MAX_IMAGE_BASE64_CHARS = 5_500_000; // ~4 MB image after browser compression
const memoryHits = new Map(); // best-effort fallback if the rate-limit binding is absent
let dailyCount = { day: '', count: 0 };

function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '';
  const allowed = ALLOWED_ORIGINS.has(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  return {
    'Access-Control-Allow-Origin': allowed ? origin : 'https://darkenfeather3370.github.io',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
  };
}
function json(request, body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders(request) },
  });
}
async function checkRateLimit(request, env) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  // Preferred: Cloudflare rate-limit binding declared in wrangler.toml.
  if (env.AI_RATE_LIMITER && typeof env.AI_RATE_LIMITER.limit === 'function') {
    const { success } = await env.AI_RATE_LIMITER.limit({ key: ip });
    return success;
  }
  // Fallback: per-isolate in-memory limit (10 requests / 10 minutes / IP).
  const now = Date.now(), windowMs = 10 * 60 * 1000;
  const hits = (memoryHits.get(ip) || []).filter(t => now - t < windowMs);
  if (hits.length >= 10) { memoryHits.set(ip, hits); return false; }
  hits.push(now); memoryHits.set(ip, hits);
  return true;
}
function checkDailyCap(env) {
  // Best-effort daily ceiling to protect the owner's quota. The hard protection
  // is Gemini's own free-tier quota (no billing = no charges) plus the
  // Cloudflare rate-limit binding; see worker/README.md.
  const cap = Math.max(1, parseInt(env.DAILY_AI_LIMIT || '200', 10) || 200);
  const day = new Date().toISOString().slice(0, 10);
  if (dailyCount.day !== day) dailyCount = { day, count: 0 };
  if (dailyCount.count >= cap) return false;
  dailyCount.count++;
  return true;
}

const PROMPT = `أنت خبير رياضيات ومعلم. انظر إلى الصورة وتعرّف على المسألة الرياضية كما هي مكتوبة، مطبوعة أو بخط اليد، بالعربية أو الإنجليزية، وبكل أشكالها: قسمة مطولة بقوس (المقسوم عليه خارج القوس والمقسوم داخله، مثل 7 خارج القوس و2128 داخله تعني 2128÷7)، كسور، جذور، معادلات، متباينات، أنظمة، مثلثات، لوغاريتمات، تفاضل وتكامل، هندسة، ومسائل كلامية.
أعد كتابة المسألة بصيغة قياسية واضحة في حقل problem، ثم حلها بدقة مع خطوات عربية مرتبة في steps، والنتيجة النهائية في answer.
resultValue: القيمة العددية الواحدة كنص إذا كانت النتيجة عددًا واحدًا، وإلا سلسلة فارغة.
إذا لم تكن الصورة مسألة رياضية أو كانت غير مقروءة، اجعل readable=false ولا تخمّن.
تحقق من حسابك قبل الإجابة، ولا تضف أي نص خارج JSON.`;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(request) });

    if (url.pathname === '/health' && request.method === 'GET') {
      return json(request, {
        ok: true,
        service: 'sultancalc-solver',
        aiConfigured: Boolean(env.GEMINI_API_KEY),
        model: env.GEMINI_MODEL || 'gemini-3.5-flash',
      });
    }
    if (url.pathname !== '/solve' || request.method !== 'POST') {
      return json(request, { error: 'NOT_FOUND' }, 404);
    }
    if (!env.GEMINI_API_KEY) {
      // Owner has not finished one-time setup; calculator falls back to local OCR.
      return json(request, { error: 'AI_NOT_CONFIGURED', readable: false }, 503);
    }
    if (!(await checkRateLimit(request, env))) {
      return json(request, { error: 'RATE_LIMITED', readable: false }, 429);
    }
    if (!checkDailyCap(env)) {
      return json(request, { error: 'DAILY_LIMIT', readable: false }, 429);
    }

    let payload;
    try { payload = await request.json(); }
    catch { return json(request, { error: 'BAD_JSON', readable: false }, 400); }
    const mimeType = payload && payload.mimeType;
    const imageBase64 = payload && payload.imageBase64;
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(mimeType) ||
        typeof imageBase64 !== 'string' || !imageBase64 ||
        imageBase64.length > MAX_IMAGE_BASE64_CHARS ||
        !/^[A-Za-z0-9+/=]+$/.test(imageBase64)) {
      return json(request, { error: 'BAD_IMAGE', readable: false }, 400);
    }

    const model = env.GEMINI_MODEL || 'gemini-3.5-flash';
    let upstream;
    try {
      upstream = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
          body: JSON.stringify({
            contents: [{
              parts: [
                { inlineData: { mimeType, data: imageBase64 } },
                { text: PROMPT },
              ],
            }],
            generationConfig: {
              temperature: 0.1,
              responseMimeType: 'application/json',
              responseSchema: {
                type: 'OBJECT',
                properties: {
                  readable: { type: 'BOOLEAN' },
                  problem: { type: 'STRING' },
                  answer: { type: 'STRING' },
                  steps: { type: 'ARRAY', items: { type: 'STRING' } },
                  resultValue: { type: 'STRING' },
                },
                required: ['readable', 'problem', 'answer', 'steps', 'resultValue'],
              },
            },
          }),
        },
      );
    } catch {
      return json(request, { error: 'AI_UNREACHABLE', readable: false }, 502);
    }
    if (!upstream.ok) {
      // Quota exhausted / model unavailable etc. Never leak upstream body or key.
      const status = upstream.status === 429 ? 429 : 502;
      return json(request, { error: upstream.status === 429 ? 'AI_QUOTA' : 'AI_ERROR', readable: false }, status);
    }
    let data;
    try { data = await upstream.json(); }
    catch { return json(request, { error: 'AI_BAD_RESPONSE', readable: false }, 502); }
    const text = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
    let result;
    try { result = JSON.parse(text); }
    catch { return json(request, { error: 'AI_BAD_RESPONSE', readable: false }, 502); }
    if (typeof result.readable !== 'boolean' ||
        typeof result.problem !== 'string' || typeof result.answer !== 'string' ||
        !Array.isArray(result.steps)) {
      return json(request, { error: 'AI_BAD_RESPONSE', readable: false }, 502);
    }
    return json(request, {
      readable: result.readable,
      problem: result.problem.slice(0, 2000),
      answer: result.answer.slice(0, 2000),
      steps: result.steps.slice(0, 30).map(s => String(s).slice(0, 1000)),
      resultValue: typeof result.resultValue === 'string' ? result.resultValue.slice(0, 100) : '',
    });
  },
};
