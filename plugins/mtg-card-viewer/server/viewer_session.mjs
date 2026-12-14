import { createHash, randomBytes } from 'node:crypto';
import { CacheStore, cacheDirectory } from '../core/cache_store.mjs';
import { VaultClient } from '../core/vault_client.mjs';
import { Translator } from '../core/translator.mjs';
import { ScryfallClient } from '../core/scryfall_client.mjs';
import { createApi } from '../core/api_handlers.mjs';
import { SessionMentions } from './session_mentions.mjs';

export function createViewerSession(repoDir, { sessionId, translationEnv, binderAgent, binderReason, deckAgent, deckReason, allowCatalogFallback } = {}) {
  const projectId = createHash('sha256').update(repoDir).digest('hex').slice(0,12);
  const store = new CacheStore();
  store.scanCards();
  const vault = new VaultClient(repoDir, { binderAgent, binderReason, deckAgent, deckReason });
  const mentions = new SessionMentions(cacheDirectory(), projectId, sessionId);
  const scryfall = new ScryfallClient(store);
  const token = randomBytes(32).toString('hex');
  const session = { repoDir, projectId, store, vault, scryfall, token,
    ensureRefreshed() {
      return vault.checkInitialized() ? vault.refresh() : false;
    },
  };
  session.api = createApi({ writeToken: token, allowCatalogFallback, store, vault, scryfall, session: mentions,
    translator: new Translator(store, { env: translationEnv }), projectId, ensureReady: session.ensureRefreshed });
  return session;
}
