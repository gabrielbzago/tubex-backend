import { requireUser, consumeQuota } from "./_auth.js";
// ======================================================
// 🎨 TubeX — Image Generator ULTRA (OpenAI + Stability)
// ======================================================

function tubexThumbOutputSize() {
  return tubexThumbOutputSizeFor(tubexThumbImageModel());
}

function tubexThumbOutputSizeFor(model) {
  // GPT Image 2 supports native 16:9 sizes in multiples of 16.
  // 1280x720 keeps the exact YouTube 16:9 target while avoiding unnecessary output pixels.
  // [v4.4.87 2026-12-10] gpt-image-2.5/2.6 (sunburst/flare) também aceitam
  // WIDTHxHEIGHT (múltiplos de 16). 1280x720 = tamanho da capa do YouTube,
  // ~41% menos pixels que 1536x1024 (mais barato) e sem o canvas 3:2 que
  // fazia a IA encolher a capa no meio de um fundo degradê.
  // Se o modelo recusar o tamanho, o fallback para gpt-image-2 continua valendo.
  if (/^gpt-image-2\.[56](?:$|-)/i.test(model)) return "1280x720";
  return /^gpt-image-2(?:$|-\d{4})/i.test(model) ? "1280x720" : "1536x1024";
}

// [custo 2026-12-09] Padrão = gpt-image-2.5-flare em "medium" (o mesmo do site):
// ~US$0,01-0,02 por thumb contra ~US$0,17-0,45 do gpt-image-2 "high".
// TUBEX_THUMB_MODEL / TUBEX_THUMB_QUALITY mudam sem mexer no código.
// Se o modelo principal recusar (400/404 que não seja filtro de segurança),
// tenta de novo com o gpt-image-2 em "medium" (fail-open: ninguém fica sem thumb).
const TUBEX_THUMB_DEFAULT_MODEL = 'gpt-image-2.5-flare';
const TUBEX_THUMB_SAFE_MODEL = 'gpt-image-2';

function tubexThumbImageModel() {
  const configured = String(process.env.TUBEX_THUMB_MODEL || '').trim();
  if (!configured || configured.toLowerCase() === 'gpt-image-1') return TUBEX_THUMB_DEFAULT_MODEL;
  return configured;
}

function tubexThumbQuality() {
  const q = String(process.env.TUBEX_THUMB_QUALITY || '').trim().toLowerCase();
  return ['low', 'medium', 'high', 'xhigh', 'max', 'auto'].includes(q) ? q : 'medium';
}

// Erro de parâmetro/modelo (não de segurança): vale tentar o modelo reserva.
function tubexThumbShouldRetrySafe(model, message) {
  if (model === TUBEX_THUMB_SAFE_MODEL) return false;
  const msg = String(message || '');
  if (/safety|moderation|content_policy/i.test(msg)) return false;
  return /^http_(400|404)\b/.test(msg);
}

// Só registra tokens e custo estimado (nunca o prompt). Preço por 1M tokens
// (gpt-image-2 / 2.5): texto US$5, imagem de entrada US$8, saída US$30.
function tubexThumbLogUsage(where, model, quality, usage) {
  try {
    if (!usage) return;
    const inDet = usage.input_tokens_details || {};
    const textIn = Number(inDet.text_tokens) || 0;
    const imageIn = Number(inDet.image_tokens) || Math.max(0, (Number(usage.input_tokens) || 0) - textIn);
    const out = Number(usage.output_tokens) || 0;
    const usd = (textIn * 5 + imageIn * 8 + out * 30) / 1e6;
    console.info('[thumb-cost]', where, model, quality, `in_text=${textIn}`, `in_img=${imageIn}`, `out=${out}`, `usd~${usd.toFixed(4)}`);
  } catch {}
}

function tubexGeminiAvailable() {
  return Boolean(String(process.env.GEMINI_API_KEY || '').trim());
}

// Gemini primeiro só com TUBEX_THUMB_PROVIDER=gemini (custa ~US$0,034, mais que o
// gpt-image-2.5 medium). Em "auto" ele vira reserva da OpenAI quando houver chave.
function tubexGeminiPreferred() {
  const provider = String(process.env.TUBEX_THUMB_PROVIDER || 'auto').trim().toLowerCase();
  return tubexGeminiAvailable() && provider === 'gemini';
}

function tubexGeminiAsFallback() {
  const provider = String(process.env.TUBEX_THUMB_PROVIDER || 'auto').trim().toLowerCase();
  return tubexGeminiAvailable() && provider !== 'openai' && provider !== 'gemini';
}

// Gemini 3.1 Flash Lite Image (Nano Banana 2 Lite): low-cost 16:9 output.
// The OpenAI path remains a fallback for production continuity.
async function tubexGeminiImage(prompt, sourceImage = null) {
  const apiKey = String(process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) throw new Error('gemini_key_missing');
  const parts = [{ text: String(prompt || '').slice(0, 3800) }];
  if (sourceImage?.buf?.length) {
    parts.push({ inlineData: { mimeType: sourceImage.type || 'image/jpeg', data: sourceImage.buf.toString('base64') } });
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 90000);
  let response;
  try {
    response = await fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite-image:generateContent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: { responseModalities: ['TEXT', 'IMAGE'], imageConfig: { aspectRatio: '16:9' } }
      }),
      signal: controller.signal
    });
  } finally { clearTimeout(timeout); }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`gemini_http_${response.status} ${tubexClean(data?.error?.message || '', 220)}`.trim());
  const imagePart = (data?.candidates || []).flatMap(candidate => candidate?.content?.parts || []).find(part => part?.inlineData?.data);
  if (!imagePart) throw new Error('gemini_empty_image');
  const mime = /^image\/(png|jpeg|webp)$/i.test(imagePart.inlineData.mimeType || '') ? imagePart.inlineData.mimeType : 'image/png';
  return `data:${mime};base64,${imagePart.inlineData.data}`;
}
export default async function handler(req, res) {

 // ======================================================
  // CORS
  // ======================================================

  res.setHeader("Access-Control-Allow-Origin", "*");

  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, x-api-key, authorization, x-client, x-tubex-version, x-tubex-principal-pass"
  );

  res.setHeader(
    "Access-Control-Allow-Methods",
    "POST, OPTIONS"
  );

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({
      success: false,
      error: "method_not_allowed"
    });
  }

  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "method_not_allowed" });
  }

  try {

    // ======================================================
    // 📦 BODY SAFE
    // ======================================================
    let body;
    try {
      body = typeof req.body === "string"
        ? JSON.parse(req.body)
        : req.body;
    } catch {
      return res.status(400).json({ success: false, error: "invalid_json" });
    }

    // [auth 2026-12-04] Login verificado: com token, email/plano vêm do servidor.
    // Sem token: igual antes (transição) ou 401 com TUBEX_REQUIRE_AUTH=1.
    if (!body || typeof body !== "object") body = {};
    const auth = await requireUser(req, res, { route: "image", body });
    if (!auth.ok) return;

    const { prompt, email, plan = "free", n } = body;

    if (!email) {
      return res.status(401).json({ success: false, error: "unauthorized" });
    }

    if (!prompt || typeof prompt !== "string" || prompt.length < 3) {
      return res.status(400).json({ success: false, error: "invalid_prompt" });
    }

    // ======================================================
    // 🖼️ v4.4.35 — MODOS COM IMAGEM (Criador de thumbnails no Studio)
    // improve = melhora a thumbnail atual | frame = parte de um frame
    // edit = edita uma imagem gerada | prompt + image = conceito com o rosto
    // Sem imagem, segue o fluxo antigo de texto (Stability → OpenAI).
    // ======================================================
    const mode = String(body.mode || "").toLowerCase();
    if (body.image && ["improve", "frame", "edit", "prompt"].includes(mode)) {
      const modeQuota = await consumeQuota(auth, "image");
      if (!modeQuota.allowed) return res.status(429).json({ success: false, error: "daily_limit", limit: modeQuota.limit, plan: auth?.plan || "free" });
      return handleImageMode(req, res, body, mode, email);
    }

   

  



    // ======================================================
    // 🎯 QUANTIDADE
    // ======================================================
  // Uma geração por chamada: previne chamadas diretas pedirem 2–3 imagens
  // cobrando só uma quota. Variações exigem uma solicitação explícita separada.
  const quantidade = 1;
     

     // ======================================================
    // 🧠 NORMALIZA
    // ======================================================
    const rawPrompt = String(prompt || "").trim();
const creatorRequest = tubexExtractCreatorRequest(rawPrompt);
const safePrompt = (creatorRequest
  ? "CREATOR'S EXACT REQUEST (highest priority): " + creatorRequest + ". Do not replace the requested subject or add PIX, payments, money, QR codes, or unrelated brands unless requested. "
  : "") + tubexClean(rawPrompt, 2200);

// ======================================================
// 🎯 DETECTOR DE CENA
// ======================================================

const p = safePrompt.toLowerCase();

let camera = "Automatically choose the best camera angle.";
let framing = "Automatically choose the best framing while keeping every important subject fully visible.";
if (
    /(ovni|ufo|nave|spaceship|castelo|cidade|avião|airplane|trex|t-rex|tiranossauro|spinossauro|dinossauro|megalodon|mosasaurus|navio|ship|montanha|mountain|prédio|building)/i.test(p)
) {
    camera = "wide angle shot";
    framing = "entire subject visible with generous margins";
}

if (
    /(rosto|face|homem|mulher|person|man|woman|selfie)/i.test(p)
) {
camera = "portrait medium shot";
framing = "person fully visible with generous margins";
}

     // ======================================================
    // 🧠 Key
    // ======================================================
const key = safePrompt.toLowerCase() + "_" + quantidade + "_" + plan;

  // ======================================================
    // ⚡ CACHE
    // ======================================================
    global.__tubexCache = global.__tubexCache || {};
    if (global.__tubexCache[key]) {
      console.log("⚡ CACHE HIT");
      return res.status(200).json({
        success: true,
        images: global.__tubexCache[key],
        cached: true
      });
    }



 // [auth 2026-12-04] Cota diária de imagens no servidor (cache não conta).
 const imageQuota = await consumeQuota(auth, "image");
 if (!imageQuota.allowed) {
   return res.status(429).json({ success: false, error: "daily_limit", limit: imageQuota.limit, plan: auth?.plan || "free" });
 }

 // ======================================================
// 🔁 DEDUPE (CORRIGIDO)
// ======================================================
global.__tubexPending = global.__tubexPending || {};

if (global.__tubexPending[key]) {
  console.log("♻️ REQ DUPLICADA - aguardando");

  return res.status(202).json({
    success: false,
    error: "processing"
  });
}

// ======================================================
// 🎯 TUBEX UNIVERSAL PROMPT ENGINE v3 (FINAL)
// ======================================================

const enhancedPrompt = `
ROLE

You are TubeX AI, an elite image generation system specialized in understanding natural language and creating high-quality images.

MISSION

Understand the user's request exactly as written and generate the best possible image.

The user's request is the highest priority.

Never change its meaning.

Never reinterpret it.

Never replace the requested subject.

Never simplify the requested scene.

INTELLIGENCE

Before generating the image, automatically determine:

• Primary subject
• Secondary subjects
• Environment
• Action
• Camera angle
• Camera distance
• Composition
• Visual style
• Lighting
• Perspective
• Materials
• Mood

Infer all of these naturally from the user's request.

VISUAL STYLE

Automatically choose the rendering style that best matches the user's request.

Examples include but are not limited to:

• photograph
• cinematic photography
• wildlife photography
• macro photography
• digital art
• concept art
• realistic illustration
• anime
• watercolor
• oil painting
• pencil drawing
• comic
• 3D render
• logo
• software interface
• analytics dashboard
• isometric illustration
• pixel art
• blueprint
• infographic

If the user specifies a style, follow it exactly.

If no style is specified, infer the most appropriate professional style.

FIDELITY

The user's prompt is the specification.

Every requested element must appear.

Do not omit requested elements.

Do not add unrelated elements.

Do not replace requested elements.

Do not invent people unless requested.

Do not invent text unless requested.

Do not invent logos unless requested.

Do not invent interface elements unless requested.

Respect the semantic meaning of every word in the user's request.

QUALITY

Improve only the technical quality of the image:

• lighting
• composition
• perspective
• realism when appropriate
• materials
• textures
• shadows
• reflections
• depth
• sharpness
• color grading
• visual clarity

Never change the content.

COMPOSITION

Camera:

${camera}

Framing:

${framing}

Automatically choose the most appropriate framing.

Keep all important subjects completely visible.

Never crop the primary subject.

Leave safe margins around important elements.

Avoid unnecessary close-up shots.

Avoid important elements touching image borders.

If the request is intended for YouTube, render a precise 16:9 landscape thumbnail at 1280x720 when using GPT Image 2. Keep every subject and text line fully inside an 8% safe margin. Never clip, overflow, crop, overlap, or hide text below the frame. If text is requested, reproduce its exact wording and spelling; fit it by reducing font size and using clean line breaks instead of enlarging or clipping it. Never add unrequested slogans, logos, or extra text.

Otherwise, compose the image according to the requested content.

OUTPUT

Produce a single polished, production-quality image.

The image must look like it was created by an experienced professional designer.

USER REQUEST

${safePrompt}
`.trim();


   // ======================================================
    // 🥇 Gemini Flash-Lite primeiro quando há chave; OpenAI mantém fallback estratégico em 16:9.
// Stability fica como fallback de disponibilidade.
global.__tubexPending[key] = (async () => {
  const fails = [];
  if (tubexGeminiPreferred()) {
    try {
      const image = await tubexGeminiImage(enhancedPrompt.trim());
      const images = [image];
      console.log('✅ Gemini thumbnail OK: 1 image, 16:9');
      global.__tubexCache[key] = images;
      return images;
    } catch (e) {
      fails.push('gemini=' + e.message);
      console.warn('⚠️ Gemini thumbnail falhou; usando fallback:', e.message);
    }
  }
  try {
    const images = await tubexOpenAIGenerate(enhancedPrompt.trim(), quantidade);
    global.__tubexCache[key] = images;
    return images;
  } catch (e) {
    fails.push("openai=" + e.message);
    console.warn("⚠️ OpenAI thumbnail falhou:", e.message);
  }
  if (tubexGeminiAsFallback()) {
    try {
      const image = await tubexGeminiImage(enhancedPrompt.trim());
      const images = [image];
      console.log('✅ Gemini thumbnail (reserva) OK');
      global.__tubexCache[key] = images;
      return images;
    } catch (e) {
      fails.push('gemini=' + e.message);
      console.warn('⚠️ Gemini thumbnail (reserva) falhou:', e.message);
    }
  }
  if (process.env.STABILITY_API_KEY) {
    try {
      const images = [];
      for (let i = 0; i < quantidade; i++) images.push(await tubexStabilityText(tubexShortPrompt(safePrompt)));
      console.log("✅ Stability fallback OK:", images.length);
      global.__tubexCache[key] = images;
      return images;
    } catch (e) {
      fails.push("stability=" + e.message);
      console.warn("⚠️ Stability fallback falhou:", e.message);
    }
  } else fails.push("stability=sem_chave");
  const err = new Error("all_engines_failed");
  err.detail = tubexClean(fails.join(" | "), 300);
  throw err;
})(); // pipeline concluído

    // ======================================================
    // 📤 RESPONSE FINAL (FORA DO PIPELINE)
    // ======================================================
    let images;
    try {
      images = await global.__tubexPending[key];
    } finally {
      // antes ficava preso quando a geração falhava e o mesmo prompt
      // respondia "processing" para sempre nesta instância
      delete global.__tubexPending[key];
    }

    return res.status(200).json({
      success: true,
      images
    });

  } catch (err) {

    console.error("💥 FINAL ERROR:", err);

    return res.status(500).json({
      success: false,
      error: err.message || "internal_error",
      detail: err.detail || ""
    });
  }
}

// ======================================================
// 🖼️ v4.4.35 — GERAÇÃO A PARTIR DE IMAGEM (OpenAI images/edits → Stability)
// Custo: 1 imagem por pedido, qualidade "medium", saída JPEG (resposta
// menor e menos CPU para serializar). A imagem de entrada já chega em
// 1280x720 JPEG da extensão; aqui só decodifica o base64 e repassa.
// ======================================================

const TUBEX_IMG_MAX_BYTES = 2_500_000;

function tubexImageRateLimit(key) {
  // anti-abuso por instância: no máximo 4 gerações por minuto por conta
  global.__tubexImgRate = global.__tubexImgRate || {};
  const now = Date.now();
  const list = (global.__tubexImgRate[key] || []).filter(t => now - t < 60000);
  if (list.length >= 4) { global.__tubexImgRate[key] = list; return false; }
  list.push(now);
  global.__tubexImgRate[key] = list;
  const keys = Object.keys(global.__tubexImgRate);
  if (keys.length > 500) keys.slice(0, keys.length - 500).forEach(k => delete global.__tubexImgRate[k]);
  return true;
}

function tubexDecodeDataUrl(dataUrl) {
  const m = /^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ""));
  if (!m) return null;
  const buf = Buffer.from(m[2], "base64");
  if (!buf.length) return null;
  const type = m[1] === "image/jpg" ? "image/jpeg" : m[1];
  return { buf, type, ext: type === "image/png" ? "png" : type === "image/webp" ? "webp" : "jpg" };
}

function tubexClean(text, max) {
  return String(text || "").replace(/[\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}
function tubexExtractCreatorRequest(text) {
  const raw = String(text || "");
  const exact = raw.match(/IDEIA EXATA DO CRIADOR[^:\n]*:\s*["“]([^"”\n]+)["”]/i);
  if (exact) return tubexClean(exact[1], 500);
  const labelled = raw.match(/(?:Ideia do criador|Pedido adicional do criador|Pedido extra|Edição pedida|Creator's extra request)\s*:\s*([\s\S]*)$/i);
  return labelled ? tubexClean(labelled[1], 500) : "";
}


function tubexThumbPrompt(mode, prompt, title, currentScoreRaw) {
  const t = tubexClean(title, 120);
  const raw = String(prompt || "");
  const creatorRequest = tubexExtractCreatorRequest(raw);
  const user = tubexClean(raw, 2500);
  const currentScore = Number(currentScoreRaw);
  const alreadyStrong = Number.isFinite(currentScore) && currentScore >= 75;
  const common = [
    "Rules for a high-CTR YouTube thumbnail (16:9): one clear focal point, strong contrast, saturated but coherent colors, simple background, sharp and readable on a phone.",
    "Use at most one short headline of up to four words, derived from the requested idea or video context; do not add unrelated wording.",
    "Keep any provided person's identity unchanged. Never copy unrelated text, logos, payment screens, QR codes, or objects from a reference image."
  ].join("\n");

  if (mode === "improve") {
    const preservation = alreadyStrong
      ? "This source thumbnail already has a strong estimated visual score (" + currentScore + "/100). Make a conservative polish pass only: preserve the exact same face/person, pose, crop, camera angle, background, colors, objects, text, typography, layout, and story. Do not add, remove, replace, move, or redraw any element. Only subtly improve sharpness, lighting, contrast, and readability."
      : "Improve the existing thumbnail, but preserve the same face/person, scene, key objects, colors, text, and visual identity. Make restrained clarity, lighting, contrast, and readability improvements; do not invent a new scene or replace elements.";
    return "Optimize the supplied image itself; do not create a different cover. " + preservation +
      "\nCreator's exact additional request: " + (creatorRequest || "no additional changes") +
      "\nVideo title (context only): " + t + "\n" + common;
  }
  if (mode === "frame") {
    return "Turn the supplied video frame into a professional YouTube thumbnail. Preserve its actual scene and person; do not replace them. Creator's exact request: " +
      (creatorRequest || user) + "\nVideo title: " + t + "\n" + common;
  }
  if (mode === "edit") {
    return "Edit this thumbnail and apply only the creator's requested change: " + (creatorRequest || user) +
      "\nKeep the rest identical. If asked to fix oversized or clipped text, preserve the exact words, make the type smaller, wrap lines cleanly, and keep every word inside the safe area. Never enlarge text unless explicitly asked. Keep exact 16:9, sharp, and phone-readable.";
  }
  return "Create a precise 16:9 YouTube thumbnail. Follow the creator's exact requested subject literally. Keep all subjects and requested text fully inside an 8% safe margin. Copy requested text exactly, fit it with smaller type and clean line breaks, and never clip it. Do not add PIX, payment, money, QR codes, logos, slogans, or interface elements unless requested.\n" +
    "Creator's exact idea (highest priority): " + (creatorRequest || user) + "\n" +
    "Video title (context only; never overrides the exact idea): " + t + "\n" +
    "Additional video context: " + user + "\n" + common;
}

async function handleImageMode(req, res, body, mode, email) {
  const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "ip";
  const who = email && email !== "guest" ? `e:${String(email).toLowerCase()}` : `i:${ip}`;

  const img = tubexDecodeDataUrl(body.image);
  if (!img) return res.status(400).json({ success: false, error: "invalid_image" });
  if (img.buf.length > TUBEX_IMG_MAX_BYTES) return res.status(413).json({ success: false, error: "image_too_large" });

  // um pedido por conta de cada vez (o clique repetido não gera 2x)
  global.__tubexImgBusy = global.__tubexImgBusy || {};
  if (global.__tubexImgBusy[who] && Date.now() - global.__tubexImgBusy[who] < 150000) {
    return res.status(202).json({ success: false, error: "processing" });
  }
  if (!tubexImageRateLimit(who)) {
    return res.status(429).json({ success: false, error: "rate_limit" });
  }

  const finalPrompt = tubexThumbPrompt(mode, body.prompt, body.title, body.currentScore);
  global.__tubexImgBusy[who] = Date.now();

  const fails = [];
  try {
    if (tubexGeminiPreferred()) {
      try {
        const image = await tubexGeminiImage(finalPrompt, img);
        console.log('✅ thumb', mode, 'gemini flash-lite ok');
        return res.status(200).json({ success: true, images: [image], mode, engine: 'gemini' });
      } catch (e) {
        fails.push('gemini=' + e.message);
        console.warn('⚠️ Gemini thumbnail edit falhou; usando fallback:', e.message);
      }
    }
    // 1) OpenAI images/edits (fallback de compatibilidade/qualidade)
    try {
      const images = await tubexOpenAIEdit(img, finalPrompt);
      console.log("✅ thumb", mode, "openai ok");
      return res.status(200).json({ success: true, images, mode, engine: "openai" });
    } catch (e) {
      fails.push("openai=" + e.message);
      console.error("❌ OpenAI edits:", e.message);
      if (/safety|moderation|content_policy/i.test(e.message)) {
        return res.status(400).json({ success: false, error: "safety_blocked", detail: tubexClean(e.message, 200) });
      }
    }

    // 1b) Gemini como reserva (só em "auto" e com GEMINI_API_KEY)
    if (tubexGeminiAsFallback()) {
      try {
        const image = await tubexGeminiImage(finalPrompt, img);
        console.log('✅ thumb', mode, 'gemini (reserva) ok');
        return res.status(200).json({ success: true, images: [image], mode, engine: 'gemini' });
      } catch (e) {
        fails.push('gemini=' + e.message);
        console.warn('⚠️ Gemini thumbnail edit (reserva) falhou:', e.message);
      }
    }

    // 2) Stability image-to-image (não escreve texto tão bem, mas não exige
    //    verificação da organização na OpenAI)
    if (process.env.STABILITY_API_KEY) {
      try {
        const strength = { improve: 0.55, frame: 0.6, edit: 0.4, prompt: 0.75 }[mode] || 0.55;
        const image = await tubexStabilityImg2Img(img, tubexShortPrompt(`${body.title ? body.title + ". " : ""}${body.prompt}`), strength);
        console.log("✅ thumb", mode, "stability ok");
        return res.status(200).json({ success: true, images: [image], mode, engine: "stability" });
      } catch (e) {
        fails.push("stability=" + e.message);
        console.error("❌ Stability img2img:", e.message);
      }
    } else {
      fails.push("stability=sem_chave");
    }

    return res.status(502).json({ success: false, error: "image_engines_failed", detail: tubexClean(fails.join(" | "), 300) });

  } catch (err) {
    console.error("💥 thumb image mode:", err?.message);
    return res.status(500).json({ success: false, error: "internal_error", detail: tubexClean(err?.message, 200) });
  } finally {
    delete global.__tubexImgBusy[who];
  }
}


// ======================================================
// 🔧 v4.4.37 — chamadas às IAs de imagem
// ======================================================

function tubexShortPrompt(text) {
  // Stability não segue instruções longas: prompt curto e visual.
  return tubexClean(`Professional 16:9 YouTube thumbnail. Exact creator request: ${tubexClean(text, 1250)}. Keep all text and subjects inside an 8% safe margin. Copy requested wording exactly, never clip or enlarge it until it overflows. One focal point, clean background, sharp focus, high contrast.`, 1800);
}

async function tubexReadError(r) {
  const raw = await r.text().catch(() => "");
  let msg = raw;
  try {
    const j = JSON.parse(raw);
    msg = j?.error?.message || j?.message || (Array.isArray(j?.errors) ? j.errors.join("; ") : "") || j?.name || raw;
    if (j?.error?.code) msg = `${j.error.code}: ${msg}`;
  } catch {}
  return `http_${r.status} ${tubexClean(msg, 220)}`.trim();
}

// 1536x1024 (3:2) vira 16:9 na extensão cortando ~8% em cima e embaixo.
function tubexThumbCropNote(size) {
  return size === "1536x1024"
    ? "\nCANVAS NOTE: the canvas is 3:2 but it will be center-cropped to 16:9 (about 8% removed at the top and 8% at the bottom). Keep every face, subject and text line inside the central 16:9 band, with extra margin from the top and bottom edges."
    : "";
}

async function tubexOpenAIEditOnce(img, prompt, model, quality) {
  const form = new FormData();
  form.append("model", model);
  const size = tubexThumbOutputSizeFor(model);
  const cropNote = tubexThumbCropNote(size);
  const fillNote = "\nOUTPUT: the result must BE the thumbnail itself, filling the entire canvas edge to edge. Never shrink the source image or place it as a smaller picture, card, mockup or frame on top of a plain or gradient background.";
  form.append("prompt", String(prompt).slice(0, 3800 - cropNote.length - fillNote.length) + fillNote + cropNote);
  form.append("image", new Blob([img.buf], { type: img.type }), `thumb.${img.ext}`);
  form.append("size", size);
  form.append("quality", quality);
  form.append("output_format", "jpeg");
  form.append("output_compression", "88");
  form.append("n", "1");
  const r = await fetch("https://api.openai.com/v1/images/edits", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    body: form
  });
  if (!r.ok) throw new Error(await tubexReadError(r));
  const data = await r.json().catch(() => ({}));
  tubexThumbLogUsage("edit", model, quality, data?.usage);
  const images = (data?.data || []).map(x => x?.b64_json ? `data:image/jpeg;base64,${x.b64_json}` : null).filter(Boolean);
  if (!images.length) throw new Error("openai_empty");
  return images;
}

async function tubexOpenAIEdit(img, prompt) {
  if (!process.env.OPENAI_API_KEY) throw new Error("sem_chave");
  const model = tubexThumbImageModel();
  try {
    return await tubexOpenAIEditOnce(img, prompt, model, tubexThumbQuality());
  } catch (e) {
    if (!tubexThumbShouldRetrySafe(model, e.message)) throw e;
    console.warn("⚠️ thumb edit: modelo", model, "recusou; tentando", TUBEX_THUMB_SAFE_MODEL, e.message);
    return await tubexOpenAIEditOnce(img, prompt, TUBEX_THUMB_SAFE_MODEL, "medium");
  }
}

async function tubexOpenAIGenerateOnce(prompt, n, model, quality) {
  const r = await fetch("https://api.openai.com/v1/images/generations", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${process.env.OPENAI_API_KEY}` },
    body: JSON.stringify({ model, prompt: prompt + tubexThumbCropNote(tubexThumbOutputSizeFor(model)), size: tubexThumbOutputSizeFor(model), quality, output_format: "jpeg", output_compression: 88, n })
  });
  if (!r.ok) throw new Error(await tubexReadError(r));
  const data = await r.json().catch(() => ({}));
  tubexThumbLogUsage("generate", model, quality, data?.usage);
  const images = (data.data || []).map(img => img?.b64_json ? `data:image/jpeg;base64,${img.b64_json}` : null).filter(Boolean);
  if (!images.length) throw new Error("openai_empty");
  console.log("✅ OpenAI thumbnail OK:", images.length, model, quality, tubexThumbOutputSizeFor(model));
  return images;
}

async function tubexOpenAIGenerate(prompt, n = 1) {
  if (!process.env.OPENAI_API_KEY) throw new Error("sem_chave");
  const model = tubexThumbImageModel();
  try {
    return await tubexOpenAIGenerateOnce(prompt, n, model, tubexThumbQuality());
  } catch (e) {
    if (!tubexThumbShouldRetrySafe(model, e.message)) throw e;
    console.warn("⚠️ thumb: modelo", model, "recusou; tentando", TUBEX_THUMB_SAFE_MODEL, e.message);
    return await tubexOpenAIGenerateOnce(prompt, n, TUBEX_THUMB_SAFE_MODEL, "medium");
  }
}

async function tubexStabilityText(prompt) {
  const form = new FormData();
  form.append("prompt", prompt);
  form.append("aspect_ratio", "16:9");
  form.append("output_format", "jpeg");
  const r = await fetch("https://api.stability.ai/v2beta/stable-image/generate/core", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.STABILITY_API_KEY}`, Accept: "application/json" },
    body: form
  });
  if (!r.ok) throw new Error(await tubexReadError(r));
  const data = await r.json().catch(() => ({}));
  if (data?.finish_reason === "CONTENT_FILTERED") throw new Error("safety_filtered");
  if (!data?.image) throw new Error("stability_empty");
  return `data:image/jpeg;base64,${data.image}`;
}

async function tubexStabilityImg2Img(img, prompt, strength) {
  const form = new FormData();
  form.append("image", new Blob([img.buf], { type: img.type }), `thumb.${img.ext}`);
  form.append("prompt", prompt);
  form.append("mode", "image-to-image");
  form.append("strength", String(strength));
  form.append("model", process.env.TUBEX_STABILITY_MODEL || "sd3.5-large-turbo");
  form.append("output_format", "jpeg");
  const r = await fetch("https://api.stability.ai/v2beta/stable-image/generate/sd3", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.STABILITY_API_KEY}`, Accept: "application/json" },
    body: form
  });
  if (!r.ok) throw new Error(await tubexReadError(r));
  const data = await r.json().catch(() => ({}));
  if (data?.finish_reason === "CONTENT_FILTERED") throw new Error("safety_filtered");
  if (!data?.image) throw new Error("stability_empty");
  return `data:image/jpeg;base64,${data.image}`;
}
