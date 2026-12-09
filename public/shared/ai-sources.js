// Assistants IA qui envoient des visiteurs : reconnus par la « source de la session » de Google Analytics 4
// (domaine référent, ou valeur de utm_source). Ce sont des visites humaines arrivées par un lien cité dans une
// réponse — à ne pas confondre avec les robots des IA, vus dans les journaux serveur (src/logs/bots.mjs).
export const AI_SOURCES = [
  { id: 'chatgpt', name: 'ChatGPT', re: /(^|\.)chatgpt\.com$|^chat\.openai\.com$|^(chatgpt|openai)$/ },
  { id: 'claude', name: 'Claude', re: /(^|\.)claude\.ai$|^claude$/ },
  { id: 'perplexity', name: 'Perplexity', re: /(^|\.)perplexity\.ai$|^perplexity$/ },
  { id: 'gemini', name: 'Gemini', re: /^(gemini|bard)\.google\.com$|^gemini$/ },
  { id: 'copilot', name: 'Copilot', re: /^copilot\.microsoft\.com$|(^|\.)copilot\.com$|^copilot$/ },
  { id: 'mistral', name: 'Le Chat (Mistral)', re: /^chat\.mistral\.ai$/ },
  { id: 'deepseek', name: 'DeepSeek', re: /(^|\.)deepseek\.com$/ },
  { id: 'grok', name: 'Grok', re: /(^|\.)grok\.com$|^grok$/ },
  { id: 'meta', name: 'Meta AI', re: /(^|\.)meta\.ai$/ },
  { id: 'you', name: 'You.com', re: /^you\.com$/ },
  { id: 'phind', name: 'Phind', re: /(^|\.)phind\.com$/ },
  { id: 'poe', name: 'Poe', re: /^poe\.com$/ },
];

const BY_ID = new Map(AI_SOURCES.map((s) => [s.id, s]));
export const aiSourceName = (id) => BY_ID.get(id)?.name || id;

// « chatgpt.com », « ChatGPT.com / referral », « www.perplexity.ai » → identifiant de l'assistant, sinon null.
export function aiSourceOf(source) {
  const s = String(source || '').split(' / ')[0].trim().toLowerCase().replace(/^www\./, '');
  if (!s) return null;
  for (const a of AI_SOURCES) if (a.re.test(s)) return a.id;
  return null;
}

// Filtre côté Google (syntaxe RE2, correspondance partielle, insensible à la casse) : volontairement large,
// chaque ligne reçue est ensuite classée précisément par aiSourceOf().
export const AI_SOURCE_FILTER = 'chatgpt|openai|claude|perplexity|gemini|bard\\.google|copilot|mistral\\.ai|deepseek|grok|meta\\.ai|you\\.com|phind\\.com|poe\\.com';

// Additionne { chatgpt: 3 } dans un total par assistant.
export function addAiBy(into, by) {
  for (const [k, n] of Object.entries(by || {})) if (n) into[k] = (into[k] || 0) + n;
  return into;
}
