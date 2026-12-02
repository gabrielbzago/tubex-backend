import { generateTubeXText } from "../lib/tubex-ai-provider.js";
export default async function handler(req, res) {

  if (req.method !== "POST") {
    return res.status(405).json({ success:false });
  }

  try {

    const body = typeof req.body === "string"
      ? JSON.parse(req.body)
      : req.body;

    const { tipo, prompt } = body;

    if (!prompt) {
      return res.status(400).json({
        success:false,
        error:"prompt obrigatório"
      });
    }

    let finalPrompt = "";

    // =========================
    // 🎯 TÍTULOS
    // =========================
    if (tipo === "tituloSEO") {

      finalPrompt = `
Crie 4 títulos curtos, altamente clicáveis para YouTube.
Máx 70 caracteres.

Base:
"${prompt}"
`;

    }

    // =========================
    // 📝 DESCRIÇÃO
    // =========================
    else if (tipo === "descricao") {

      finalPrompt = `
Crie uma descrição otimizada para YouTube.

Inclua:
- introdução forte
- palavras-chave naturais
- CTA leve
- até 2 hashtags

Base:
"${prompt}"
`;

    } else {

      return res.status(400).json({
        success:false,
        error:"tipo inválido"
      });

    }

    // =========================
    // 🤖 OPENAI
    // =========================
   const generated = await generateTubeXText(finalPrompt, "Você é especialista em YouTube e SEO. Siga o tipo de geração pedido e o briefing sem acrescentar elementos não solicitados.");
   const text = String(generated.text || "").trim();
   if (!text) return res.status(503).json({ success:false, error:"ai_temporarily_unavailable", text:"" });
   console.info("[TubeX AI Editor] " + tipo + " atendido por " + generated.provider + "/" + generated.model);
   return res.status(200).json({ success:true, text });
  } catch (e) {

    console.error(e);

    return res.status(500).json({
      success:false,
      error:"erro interno"
    });

  }
}