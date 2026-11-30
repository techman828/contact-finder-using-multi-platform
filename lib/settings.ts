import { db } from './db';
import { type KeyInput, type KeyRow, listKeys, syncProviderKeys, toPublicKey } from './keys';
import { providerById, providers } from './providers';
import type { Options, PublicSettings, StopRule } from './types';

export const STOP_RULES: Record<StopRule, string> = {
  email_and_phone: 'Stop once an email AND a phone are found',
  email: 'Stop once an email is found',
  never: 'Always query every provider',
};

interface General {
  /** Per user. */
  stopWhen: StopRule;
  /** App-wide (admins only): overrides the auto-detected public URL used for provider callbacks. */
  publicUrl: string;
}
const DEFAULT_STOP: StopRule = 'email_and_phone';

/** Who the settings belong to. */
export interface SettingsOwner {
  id: number;
  role: string;
}

/** Stored in user_settings.providers (API keys live in the api_keys table). */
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

function buildConfigs(saved: SavedProvider[], keys: KeyRow[]) {
  const savedById = Object.fromEntries(saved.map((s) => [s.id, s]));
  const order = [...new Set([...saved.map((s) => s.id).filter((id) => providerById[id]), ...providers.map((p) => p.id)])];
  return order.map((id) => {
    const p = providerById[id];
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
  return buildConfigs(saved, keys).map((x) => x.config);
}

/** A user's settings, safe to send to the browser (API keys masked). */
export async function publicSettings(user: SettingsOwner): Promise<PublicSettings> {
  const [general, saved, keys] = await Promise.all([
    getGeneralSettings(user.id),
    getUserSetting<SavedProvider[]>(user.id, 'providers', []),
    listKeys(user.id),
  ]);
  return {
    general,
    canEditPublicUrl: user.role === 'admin',
    stopRules: STOP_RULES,
    publicUrl: resolvePublicUrl(general),
    providers: buildConfigs(saved, keys).map(({ config: c, keys: own }) => {
      const p = providerById[c.id];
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
    }),
  };
}

export interface SettingsInput {
  general?: Partial<General>;
  /** Array order = waterfall order. `keys` (if present) replaces the provider's key list, in order. */
  providers?: { id: string; enabled?: boolean; options?: Options; keys?: KeyInput[] }[];
}

export async function saveSettings(user: SettingsOwner, input: SettingsInput): Promise<PublicSettings> {
  const prevGeneral = await getGeneralSettings(user.id);
  const prevProviders = Object.fromEntries((await getUserSetting<SavedProvider[]>(user.id, 'providers', [])).map((s) => [s.id, s]));
  const sql = await db();

  await sql.begin(async (tx) => {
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

    if (Array.isArray(input.providers)) {
      const list = input.providers.filter((x) => providerById[x.id]);
      const next: SavedProvider[] = list.map((x) => {
        const prev: Partial<SavedProvider> = prevProviders[x.id] || {};
        const options: Options = {};
        for (const d of providerById[x.id].options) {
          const v = x.options?.[d.key] ?? prev.options?.[d.key] ?? d.default;
          if (d.type === 'boolean') options[d.key] = Boolean(v);
          else if (d.type === 'number') options[d.key] = Math.min(d.max ?? Infinity, Math.max(d.min ?? -Infinity, Number(v) || d.default));
          else options[d.key] = String(v ?? '').trim();
        }
        return { id: x.id, enabled: x.enabled ?? prev.enabled ?? true, options };
      });
      await tx`
        INSERT INTO user_settings (user_id, key, value) VALUES (${user.id}, 'providers', ${next as any}::jsonb)
        ON CONFLICT (user_id, key) DO UPDATE SET value = excluded.value`;

      for (const x of list) {
        if (Array.isArray(x.keys)) await syncProviderKeys(tx, user.id, x.id, providerById[x.id].name, x.keys);
      }
    }
  });
  return publicSettings(user);
}
