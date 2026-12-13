import { readFileSync } from 'node:fs';

function readPluginVersion() {
  try {
    const manifest = JSON.parse(readFileSync(new URL('../.codebuddy-plugin/plugin.json', import.meta.url), 'utf8'));
    if (typeof manifest?.version === 'string' && manifest.version.trim()) return manifest.version.trim();
  } catch { /* Fall back to default version constant. */ }
  return '1.6.2';
}

export const PLUGIN_VERSION = readPluginVersion();
export const USER_AGENT = 'mtPlugin-mtg-card-viewer/' + PLUGIN_VERSION;
