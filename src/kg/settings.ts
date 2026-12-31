/**
 * kg's settings: paths, ports and models. Each comes from an environment
 * variable, else the config file ($KG_CONFIG, default
 * ~/.config/knowledge-graph/kg.json), else a default. Nothing here is
 * specific to one machine.
 */
import { promises as fs } from 'fs';
import * as path from 'path';
import { positiveInt, withoutTrailingSlash } from '../env';

export interface KgSettings {
  /** Holds the vault, the service log and sandboxes. */
  dataDir: string;
  /** kg's own bookkeeping, apart from the notes: the local-session registry and the egress logs. */
  stateDir: string;
  vaultPath: string;
  /** The main service's port, on 127.0.0.1. */
  servicePort: number;
  /** Sandboxes get the first free port in base..base+count-1, kept once picked. */
  sandboxPorts: { base: number; count: number };
  /** Ollama, for the service, the Reader and `kg local`. Must be loopback. */
  ollamaUrl: string;
  /** The model `kg local` runs Claude Code on. */
  localModel: string;
  /** The context window `kg local` gives it (num_ctx), and tells Claude Code. */
  localContext: number;
  /** The Ollama model `kg local` creates from localModel with that window. */
  localModelTag: string;
  /** The egress proxy's port; 0 picks a free one. */
  proxyPort: number;
  /** How often kg local looks for traffic that skips the proxy. */
  watchIntervalMs: number;
  /** The service's chat and embeddings models. */
  serviceModel: string;
  embedModel: string;
  /** The Reader's model for `kg ask`. */
  readerModel: string;
}

/** What the config file may hold: any setting, by its name above. */
export type KgConfigFile = Partial<Record<keyof KgSettings, unknown>>;

export class KgError extends Error {}

const DEFAULT_LOCAL_MODEL = 'qwen3.6:35b-a3b-coding';

function home(env: NodeJS.ProcessEnv): string {
  if (!env.HOME) throw new KgError('HOME is not set, so there is no default data folder; set KG_DATA_DIR.');
  return env.HOME;
}

/** Where the config file is. */
export function configPath(env: NodeJS.ProcessEnv): string {
  if (env.KG_CONFIG) return env.KG_CONFIG;
  const base = env.XDG_CONFIG_HOME || path.join(home(env), '.config');
  return path.join(base, 'knowledge-graph', 'kg.json');
}

/** Reads the config file; null when there is none. */
export async function readConfigFile(env: NodeJS.ProcessEnv): Promise<KgConfigFile | null> {
  const file = configPath(env);
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new KgError(`Can't read ${file}: ${String(err)}`);
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return parsed as KgConfigFile;
  } catch {
    throw new KgError(`${file} isn't valid JSON (an object of settings); fix it first.`);
  }
}

/** A model tag Ollama accepts, named after the model and its window. */
function tagFor(model: string, context: number): string {
  return `${model.replace(/[^A-Za-z0-9._-]+/g, '-')}-kg-${context}`;
}

export function loadKgSettings(env: NodeJS.ProcessEnv, file: KgConfigFile | null): KgSettings {
  const f = file ?? {};
  const str = (envName: string, key: keyof KgSettings, fallback: () => string): string =>
    env[envName] || (typeof f[key] === 'string' && f[key] ? (f[key] as string) : fallback());
  const int = (envName: string, key: keyof KgSettings | 'sandboxPortBase' | 'sandboxPortCount', fallback: number) =>
    positiveInt(env[envName], positiveInt(String((f as Record<string, unknown>)[key] ?? ''), fallback));

  const dataDir = str('KG_DATA_DIR', 'dataDir', () =>
    path.join(env.XDG_DATA_HOME || path.join(home(env), '.local', 'share'), 'knowledge-graph'),
  );
  const localModel = str('KG_LOCAL_MODEL', 'localModel', () => DEFAULT_LOCAL_MODEL);
  const localContext = int('KG_LOCAL_CONTEXT', 'localContext', 131072);
  const proxyRaw = env.KG_LOCAL_PROXY_PORT ?? (f.proxyPort !== undefined ? String(f.proxyPort) : '');
  return {
    dataDir,
    stateDir: str('KG_STATE_DIR', 'stateDir', () =>
      path.join(env.XDG_STATE_HOME || path.join(home(env), '.local', 'state'), 'knowledge-graph'),
    ),
    vaultPath: str('KG_VAULT', 'vaultPath', () => path.join(dataDir, 'vault')),
    servicePort: int('KG_SERVICE_PORT', 'servicePort', 5678),
    sandboxPorts: {
      base: int('KG_SANDBOX_PORT_BASE', 'sandboxPortBase', 5680),
      count: int('KG_SANDBOX_PORT_COUNT', 'sandboxPortCount', 20),
    },
    ollamaUrl: withoutTrailingSlash(str('KG_OLLAMA_URL', 'ollamaUrl', () => 'http://127.0.0.1:11434')),
    localModel,
    localContext,
    localModelTag: str('KG_LOCAL_MODEL_TAG', 'localModelTag', () => tagFor(localModel, localContext)),
    proxyPort: positiveInt(proxyRaw, 0),
    watchIntervalMs: int('KG_LOCAL_WATCH_MS', 'watchIntervalMs', 500),
    serviceModel: str('KG_SERVICE_MODEL', 'serviceModel', () => 'qwen3.5:9b'),
    embedModel: str('KG_EMBED_MODEL', 'embedModel', () => 'bge-large'),
    readerModel: str('KG_READER_MODEL', 'readerModel', () => localModel),
  };
}

/** Settings from the environment and the config file. */
export async function settingsFrom(env: NodeJS.ProcessEnv): Promise<KgSettings> {
  return loadKgSettings(env, await readConfigFile(env));
}

/** The repository kg runs from (dist/kg/ or src/kg/ is two folders down). */
export const REPO_DIR = path.resolve(__dirname, '..', '..');
