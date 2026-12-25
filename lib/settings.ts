import { createHash } from 'node:crypto';
import type { Sql } from 'postgres';
import { db } from './db';
import { type KeyInput, type KeyRow, listKeys, syncProviderKeys, toPublicKey } from './keys';
import { providerById, providers } from './providers';
import type { OptionDef, Options, PublicProvider, PublicSettings, StopRule } from './types';
import { validatorById, validators } from './validators';

export const STOP_RULES: Record<StopRule, string> = {
  email: 'Stop once an email is found',
  email_and_phone: 'Stop once an email AND a phone are found',
  never: 'Always query every provider',
};

interface General {
  /** Per user. */
  stopWhen: StopRule;
  /** App-wide (admins only): overrides the auto-detected public URL used for provider callbacks. */
  publicUrl: string;
}
const DEFAULT_STOP: StopRule = 'email';

/** Who the settings belong to. */
export interface SettingsOwner {
  id: number;
  role: string;
}

/** What Settings needs from a provider or a validator. */
interface Service {
  id: string;
  name: string;
  website: string;
  docs: string;
  keyHelp: string;
  options: OptionDef[];
  credits?: unknown;
}

/** Contact finders and email validators are configured the same way, each list under its own user_settings key. */
const KINDS = {
  providers: { list: providers as Service[], byId: providerById as Record<string, Service> },
  validators: { list: validators as Service[], byId: validatorById as Record<string, Service> },
};
type Kind = keyof typeof KINDS;

/** Stored in user_settings.providers / user_settings.validators (API keys live in the api_keys table). */
interface SavedProvider {
  id: string;
  enabled: boolean;
  options: Options;
}

export interface ProviderConfig extends SavedProvider {
  /** Number of enabled API keys. */
  activeKeys: number;
}

/** App-wide value. */
async function getSetting<T>(key: string, fallback: T): Promise<T> {
  const sql = await db();
  const [row] = await sql`SELECT value FROM settings WHERE key = ${key}`;
  return row ? (row.value as T) : fallback;
}

/** One user's value. */
async function getUserSetting<T>(userId: number, key: string, fallback: T): Promise<T> {
  const sql = await db();
  const [row] = await sql`SELECT value FROM user_settings WHERE user_id = ${userId} AND key = ${key}`;
  return row ? (row.value as T) : fallback;
}

/** The user's stop rule plus the app-wide public URL. */
export async function getGeneralSettings(userId: number): Promise<General> {
  const [global, own] = await Promise.all([
    getSetting<Partial<General>>('general', {}),
    getUserSetting<Partial<General>>(userId, 'general', {}),
  ]);
  const stopWhen = own.stopWhen && own.stopWhen in STOP_RULES ? own.stopWhen : DEFAULT_STOP;
  return { stopWhen, publicUrl: String(global.publicUrl ?? '') };
}

/**
 * Public base URL that providers can reach for callbacks.
 * Settings override > APP_URL > Vercel production domain. Null on localhost.
 */
export function resolvePublicUrl(general: General): string | null {
  const vercel = process.env.VERCEL_PROJECT_PRODUCTION_URL;
  const url = general.publicUrl || process.env.APP_URL || (vercel ? `https://${vercel}` : '');
  const clean = url.trim().replace(/\/+$/, '');
  if (!clean || /^https?:\/\/(localhost|127\.|0\.0\.0\.0|\[::1\])/i.test(clean)) return null;
  return clean;
}

function buildConfigs(kind: Kind, saved: SavedProvider[], keys: KeyRow[]) {
  const { list, byId } = KINDS[kind];
  const savedById = Object.fromEntries(saved.map((s) => [s.id, s]));
  const order = [...new Set([...saved.map((s) => s.id).filter((id) => byId[id]), ...list.map((p) => p.id)])];
  return order.map((id) => {
    const p = byId[id];
    const s: Partial<SavedProvider> = savedById[id] || {};
    const defaults = Object.fromEntries(p.options.map((o) => [o.key, o.default]));
    const own = keys.filter((k) => k.provider === id);
    return {
      config: {
        id,
        enabled: s.enabled ?? true,
        options: { ...defaults, ...(s.options || {}) },
        activeKeys: own.filter((k) => k.enabled).length,
      } satisfies ProviderConfig,
      keys: own,
    };
  });
}

/** A user's provider config in waterfall order (server side). */
export async function getProviderConfigs(userId: number): Promise<ProviderConfig[]> {
  const [saved, keys] = await Promise.all([getUserSetting<SavedProvider[]>(userId, 'providers', []), listKeys(userId)]);
  return buildConfigs('providers', saved, keys).map((x) => x.config);
}

/** A user's email validators in the order they are tried (server side). */
export async function getValidatorConfigs(userId: number): Promise<ProviderConfig[]> {
  const [saved, keys] = await Promise.all([getUserSetting<SavedProvider[]>(userId, 'validators', []), listKeys(userId)]);
  return buildConfigs('validators', saved, keys).map((x) => x.config);
}

function toPublic(kind: Kind, saved: SavedProvider[], keys: KeyRow[]): PublicProvider[] {
  return buildConfigs(kind, saved, keys).map(({ config: c, keys: own }) => {
    const p = KINDS[kind].byId[c.id];
    return {
      id: c.id,
      name: p.name,
      website: p.website,
      docs: p.docs,
      keyHelp: p.keyHelp,
      enabled: c.enabled,
      keys: own.map(toPublicKey),
      canCheckCredits: typeof p.credits === 'function',
      optionDefs: p.options,
      options: c.options,
    };
  });
}

/** Fingerprint of what a settings save overwrites. Leaves out key health (credits, errors), which changes on its own. */
async function settingsVersion(sql: Pick<Sql, 'unsafe'>, userId: number): Promise<string> {
  const saved = await sql.unsafe('SELECT key, value FROM user_settings WHERE user_id = $1 ORDER BY key', [userId]);
  const keys = await sql.unsafe('SELECT id, label, enabled, position FROM api_keys WHERE user_id = $1 ORDER BY id', [userId]);
  return createHash('sha256').update(JSON.stringify([[...saved], [...keys]])).digest('hex');
}

/** A user's settings, safe to send to the browser (API keys masked). */
export async function publicSettings(user: SettingsOwner, knownVersion?: string): Promise<PublicSettings> {
  // Read before the data: if a save lands in between, the version is the stale part and the next save is refused.
  const version = knownVersion ?? (await settingsVersion(await db(), user.id));
  const [general, saved, savedValidators, keys] = await Promise.all([
    getGeneralSettings(user.id),
    getUserSetting<SavedProvider[]>(user.id, 'providers', []),
    getUserSetting<SavedProvider[]>(user.id, 'validators', []),
    listKeys(user.id),
  ]);
  return {
    version,
    general,
    canEditPublicUrl: user.role === 'admin',
    stopRules: STOP_RULES,
    publicUrl: resolvePublicUrl(general),
    providers: toPublic('providers', saved, keys),
    validators: toPublic('validators', savedValidators, keys),
  };
}

type ServiceInput = { id: string; enabled?: boolean; options?: Options; keys?: KeyInput[] };

export interface SettingsInput {
  /** The version the edits are based on. If given and out of date, the save is refused (409). */
  version?: string;
  general?: Partial<General>;
  /** Array order = waterfall order. `keys` (if present) replaces the provider's key list, in order. */
  providers?: ServiceInput[];
  /** Array order = the order validators are tried. Same shape as providers. */
  validators?: ServiceInput[];
}

export async function saveSettings(user: SettingsOwner, input: SettingsInput): Promise<PublicSettings> {
  const prevGeneral = await getGeneralSettings(user.id);
  const prevSaved = {
    providers: await getUserSetting<SavedProvider[]>(user.id, 'providers', []),
    validators: await getUserSetting<SavedProvider[]>(user.id, 'validators', []),
  };
  const sql = await db();

  const version = await sql.begin(async (tx) => {
    // The user and an admin may edit the same settings. A save replaces whole key lists, so one based on
    // outdated data would delete keys the other just added.
    await tx`SELECT 1 FROM users WHERE id = ${user.id} FOR NO KEY UPDATE`;
    if (input.version !== undefined && input.version !== (await settingsVersion(tx, user.id))) {
      throw Object.assign(new Error('These settings were changed somewhere else. Reload them to continue.'), { status: 409 });
    }

    if (input.general) {
      const g = input.general;
      const stopWhen = (g.stopWhen && g.stopWhen in STOP_RULES ? g.stopWhen : prevGeneral.stopWhen) as StopRule;
      await tx`
        INSERT INTO user_settings (user_id, key, value) VALUES (${user.id}, 'general', ${{ stopWhen } as any}::jsonb)
        ON CONFLICT (user_id, key) DO UPDATE SET value = excluded.value`;

      // The callback URL is shared by everyone, so only admins may change it.
      if (user.role === 'admin' && g.publicUrl !== undefined) {
        let publicUrl = String(g.publicUrl ?? '').trim().replace(/\/+$/, '');
        if (publicUrl && !/^https:\/\//i.test(publicUrl)) publicUrl = `https://${publicUrl.replace(/^https?:\/\//i, '')}`;
        await tx`
          INSERT INTO settings (key, value) VALUES ('general', ${{ publicUrl } as any}::jsonb)
          ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
      }
    }

    for (const kind of Object.keys(KINDS) as Kind[]) {
      const items = input[kind];
      if (!Array.isArray(items)) continue;
      const { byId } = KINDS[kind];
      const prevById = Object.fromEntries(prevSaved[kind].map((s) => [s.id, s]));
      const list = items.filter((x) => byId[x.id]);
      const next: SavedProvider[] = list.map((x) => {
        const prev: Partial<SavedProvider> = prevById[x.id] || {};
        const options: Options = {};
        for (const d of byId[x.id].options) {
          const v = x.options?.[d.key] ?? prev.options?.[d.key] ?? d.default;
          if (d.type === 'boolean') options[d.key] = Boolean(v);
          else if (d.type === 'number') options[d.key] = Math.min(d.max ?? Infinity, Math.max(d.min ?? -Infinity, Number(v) || d.default));
          else options[d.key] = String(v ?? '').trim();
        }
        return { id: x.id, enabled: x.enabled ?? prev.enabled ?? true, options };
      });
      await tx`
        INSERT INTO user_settings (user_id, key, value) VALUES (${user.id}, ${kind}, ${next as any}::jsonb)
        ON CONFLICT (user_id, key) DO UPDATE SET value = excluded.value`;

      for (const x of list) {
        if (Array.isArray(x.keys)) await syncProviderKeys(tx, user.id, x.id, byId[x.id].name, x.keys);
      }
    }
    return settingsVersion(tx, user.id);
  });
  return publicSettings(user, version);
}
