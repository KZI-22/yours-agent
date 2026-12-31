import { credentialFile, FileCredentialStore } from "./credentials.js";
import { SETTINGS_FILE } from "./env.js";
import { ARK_BASE_URL, ARK_ID } from "./providers/ark.models.js";
import {
  CUSTOM_PROVIDER_ID, customCredential, normalizeBaseUrl, readSettingsSync,
  settingsModels, validateSettings, writeSettings,
} from "./settings.js";

// Only the exact v1 preset is eligible. Never infer the provider of a newly
// configured relay, a proxy path, a plan endpoint, or a keyless server.
export async function migrateProviderSettings(
  file = SETTINGS_FILE, store = new FileCredentialStore(credentialFile()),
): Promise<boolean> {
  const saved = readSettingsSync(file);
  if (saved?.version !== 1 || saved.provider !== CUSTOM_PROVIDER_ID || saved.allowNoKey ||
      saved.api !== "openai-completions" || normalizeBaseUrl(saved.baseUrl) !== ARK_BASE_URL) return false;
  const credential = customCredential(saved.baseUrl, saved, store.file);
  if (credential?.type !== "api_key" || !credential.key) return false;

  const next = validateSettings({
    ...saved, provider: ARK_ID, api: undefined, baseUrl: undefined, modelApi: saved.api,
    models: settingsModels(saved).map((entry) => ({ ...entry, api: saved.api })),
  }, (id) => id === ARK_ID);
  // Preserve the old key for rollback. Never overwrite a separately configured
  // provider account or silently switch the user's selection to its credential.
  const result = await store.modify(ARK_ID, async (current) => {
    if (current) return undefined;
    return { type: "api_key", key: credential.key };
  });
  const active = result ?? await store.read(ARK_ID);
  if (active?.type !== "api_key" || active.key !== credential.key) return false;
  await writeSettings(next, file);
  return true;
}
