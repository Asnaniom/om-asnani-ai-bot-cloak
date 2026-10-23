const path = require('node:path');
const fs = require('node:fs');
function configure(root, env = process.env) {
  const defaults = {
    MANAGER_HOST: env.RENDER ? '0.0.0.0' : '127.0.0.1', MANAGER_PORT: env.PORT || '8011',
    BRIDGE_PORT_RANGE_START: '8900', BRIDGE_PORT_RANGE_END: '8920',
    BRIDGE_DATA_DIR: path.join(root, 'bridge/data'),
    BOT_BROWSER_ENGINE: 'cloak', BOT_HEADLESS: 'false', ZOOM_BACKEND: 'bridge',
    CLOAKBROWSER_CACHE_DIR: path.join(root, 'browser-cache'),
    BROWSER_PROFILE_DIR: path.join(root, 'profiles'),
    CLOAKBROWSER_AUTO_UPDATE: 'false',
    WEBINAR_STATE_PATH: path.join(root, 'bridge/data/webinar_messages_state.json'),
  };
  for (const [key, value] of Object.entries(defaults)) if (!env[key]) env[key] = value;
  if (env.ZOOM_BACKEND !== 'bridge') throw new Error('This dashboard requires ZOOM_BACKEND=bridge.');
  if (!['cloak', 'stock'].includes(env.BOT_BROWSER_ENGINE)) throw new Error('Unknown browser engine.');
  return env;
}
function readiness(root, env = process.env) {
  const enabled = (key, fallback = true) => env[key] === undefined ? fallback : /^(true|1|yes|on)$/i.test(env[key]);
  let llmCheck = null;
  try { llmCheck = JSON.parse(fs.readFileSync(path.join(root, '.local/llm-check.json'), 'utf8')); } catch {}
  return {
    llmCheck,
    browser: 'CloakBrowser',
    aiKeyConfigured: Boolean(env.OPENROUTER_API_KEY?.trim()),
    answersEnabled: enabled('ANSWER_QUESTIONS'),
    greetingsEnabled: enabled('GREET_NEW_ATTENDEES'),
    scheduledMessagesConfigured: fs.existsSync(path.resolve(root, env.WEBINAR_MESSAGES_PATH || 'webinar_messages.yaml')),
    ragConfigured: fs.existsSync(path.join(path.resolve(root, env.VECTOR_STORE_PATH || 'vector_store'), 'chunks.pkl')) &&
      ((env.RAG_BACKEND || 'lexical') === 'lexical' || fs.existsSync(path.join(path.resolve(root, env.VECTOR_STORE_PATH || 'vector_store'), 'index.faiss'))),
    slackConfigured: Boolean(env.SLACK_WEBHOOK_URL?.trim()),
    rtmsConfigured: Boolean(env.ZOOM_CLIENT_ID?.trim() && env.ZOOM_CLIENT_SECRET?.trim() && env.ZOOM_WEBHOOK_SECRET_TOKEN?.trim()),
  };
}
module.exports = {configure, readiness};
