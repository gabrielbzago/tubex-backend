const DEFAULT_GROQ_MODELS = ['openai/gpt-oss-20b', 'openai/gpt-oss-120b'];
const RETIRED_MODELS = new Set(['llama-3.3-70b-versatile', 'llama-3.1-8b-instant']);

function getTokenLimit() {
  const n = Number(process.env.GROQ_TPM_LIMIT || 6800);
  return Number.isFinite(n) && n >= 1000 ? Math.min(8000, Math.floor(n)) : 6800;
}

function estimateTokens(messages) {
  return Math.ceil(messages.reduce((n, m) => n + String(m.content || '').length, 0) / 3.5);
}

function reserveLocal(model, tokens, limit) {
  const state = globalThis.__tubexGroqTpmState || (globalThis.__tubexGroqTpmState = Object.create(null));
  const now = Date.now();
  const rows = (state[model] || []).filter((row) => row.at > now - 60_000);
  state[model] = rows;
  const used = rows.reduce((n, row) => n + row.tokens, 0);
  if (used + tokens > limit) return null;
  const id = now + ':' + Math.random();
  rows.push({ id, at: now, tokens });
  return id;
}

function settleLocal(model, id, tokens) {
  if (!id) return;
  const state = globalThis.__tubexGroqTpmState || {};
  const rows = state[model] || [];
  const row = rows.find((item) => item.id === id);
  if (!row) return;
  if (tokens <= 0) state[model] = rows.filter((item) => item.id !== id);
  else row.tokens = Math.max(1, Math.ceil(tokens));
}

function retrySeconds(response, message) {
  const header = Number(response.headers.get('retry-after') || 0);
  if (header > 0) return Math.ceil(header);
  const match = String(message || '').match(/(?:try again in|retry after)\s*((?:\d+(?:\.\d+)?\s*(?:ms|s|m|h|d)\s*)+)/i);
  if (!match) return 0;
  const factors = { ms: 0.001, s: 1, m: 60, h: 3600, d: 86400 };
  return Math.ceil([...match[1].matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h|d)/gi)].reduce((sum, part) => sum + Number(part[1]) * factors[part[2].toLowerCase()], 0));
}

async function fetchWithTimeout(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 22_000);
  try { return await fetch(url, { ...options, signal: controller.signal }); }
  finally { clearTimeout(timer); }
}

export async function generateTubeXText(finalPrompt, systemPrompt = 'Você é estrategista especialista em YouTube e crescimento de canais. Siga o pedido com precisão e não invente dados.') {
  const messages = [{ role: 'system', content: systemPrompt }, { role: 'user', content: String(finalPrompt).slice(0, 12_000) }];
  const inputTokens = estimateTokens(messages);
  const tokenLimit = getTokenLimit();
  const requestedMax = Math.max(256, Math.min(1800, Number(process.env.GROQ_MAX_OUTPUT_TOKENS || 1400)));
  const maxTokens = Math.min(requestedMax, Math.max(0, tokenLimit - inputTokens - 120));
  const models = [...new Set([process.env.GROQ_CHAT_MODEL || DEFAULT_GROQ_MODELS[0], ...(process.env.GROQ_FALLBACK_MODELS || DEFAULT_GROQ_MODELS[1]).split(',').map((m) => m.trim())])].filter((m) => m && !RETIRED_MODELS.has(m));
  const groqKey = process.env.GROQ_API_KEY;
  let lastError = '';

  if (groqKey && maxTokens >= 128) {
    for (const model of models) {
      const reservation = reserveLocal(model, inputTokens + maxTokens + 120, tokenLimit);
      if (!reservation) { lastError = 'Groq atingiu o orçamento local de tokens por minuto.'; continue; }
      try {
        const response = await fetchWithTimeout('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST', headers: { Authorization: 'Bearer ' + groqKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, messages, temperature: 0.6, max_completion_tokens: maxTokens }),
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
          settleLocal(model, reservation, 0);
          lastError = String(payload?.error?.message || ('Groq HTTP ' + response.status));
          const retry = retrySeconds(response, lastError);
          console.warn('[TubeX AI] Groq ' + model + ' indisponível (HTTP ' + response.status + ')' + (retry ? '; retry-after ' + retry + 's' : '') + '; tentando contingência.');
          continue;
        }
        const text = String(payload?.choices?.[0]?.message?.content || '').trim();
        if (!text) { settleLocal(model, reservation, 0); lastError = 'Groq retornou resposta vazia.'; continue; }
        settleLocal(model, reservation, Number(payload?.usage?.total_tokens || inputTokens + maxTokens));
        console.info('[TubeX AI] resposta atendida pela Groq (' + model + ').');
        return { text, provider: 'groq', model };
      } catch (error) {
        // Em timeout/rede incerta, mantém reserva até a janela expirar para evitar ultrapassar a cota.
        lastError = error?.message || 'Falha de rede na Groq.';
        console.warn('[TubeX AI] Groq ' + model + ' falhou; tentando contingência.');
      }
    }
  }

  const openAiKey = process.env.OPENAI_API_KEY;
  if (openAiKey) {
    const model = process.env.OPENAI_CHAT_MODEL || 'gpt-4o-mini';
    try {
      const response = await fetchWithTimeout('https://api.openai.com/v1/chat/completions', {
        method: 'POST', headers: { Authorization: 'Bearer ' + openAiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, messages, temperature: 0.6, max_tokens: requestedMax }),
      });
      const payload = await response.json().catch(() => ({}));
      if (response.ok) {
        const text = String(payload?.choices?.[0]?.message?.content || '').trim();
        if (text) { console.info('[TubeX AI] contingência atendida pela OpenAI (' + model + ').'); return { text, provider: 'openai', model }; }
        lastError = 'OpenAI retornou resposta vazia.';
      } else lastError = String(payload?.error?.message || ('OpenAI HTTP ' + response.status));
    } catch (error) { lastError = error?.message || 'Falha de rede na OpenAI.'; }
  } else if (!groqKey) lastError = 'GROQ_API_KEY não configurada no projeto do backend.';

  const error = new Error(lastError || 'Provedores de IA temporariamente indisponíveis.');
  error.code = 'AI_TEMPORARILY_UNAVAILABLE';
  throw error;
}