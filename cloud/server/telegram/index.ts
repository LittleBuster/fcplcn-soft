/**
 * @file index.ts
 * @brief Run Telegram long polling only from the cloud, with independent bot state per home.
 */
import { setTimeout as delay } from 'node:timers/promises';
import { TelegramBot, type TelegramBotOptions } from '../../../hub/server/telegram/bot.js';
import type { TelegramView } from '../../../hub/shared/telegram.js';
import type { CloudDatabase, SQL } from '../db.js';
import { CloudError } from '../errors.js';
import { CloudTelegramAlarmStore } from '../storage/telegram-alerts.js';
import { CloudTelegramActions, type TelegramHubOptions } from './actions.js';
import { CloudTelegramStore, importLegacyTelegram } from './store.js';

export interface CloudTelegramOptions extends TelegramHubOptions {
  db: CloudDatabase;
  masterKey: Buffer;
  productName: string;
  transportFactory?: TelegramBotOptions['transportFactory'];
}

interface HomeBot {
  store: CloudTelegramStore;
  bot: TelegramBot;
  recovery?: AbortController;
}

/** @brief Manage one Telegram bot runtime per configured cloud home. */
export class CloudTelegram {
  private readonly homes = new Map<string, Promise<HomeBot>>();
  private running = false;
  private stopped = false;

  /** @brief Keep worker dependencies ready until Telegram polling starts. */
  constructor(private readonly options: CloudTelegramOptions) {}

  /** @brief Start configured Telegram workers for cloud homes. */
  async start(): Promise<void> {
    if (this.running || this.stopped) return;
    const homes = await this.options.db.query<{ home_id: string }>(
      "SELECT home_id FROM cloud_telegram_settings WHERE state#>>'{config,enabled}'='true' ORDER BY home_id",
    );
    if (this.running || this.stopped) return;
    const initialized = [...this.homes.entries()];
    this.running = true;
    for (const [homeId, entry] of initialized) {
      const { bot } = await entry;
      if (!this.stopped && this.homes.get(homeId) === entry) bot.start();
    }
    for (const { home_id } of homes.rows) {
      if (this.stopped) break;
      await this.home(home_id);
    }
  }

  /** @brief Shut down all active bot instances. */
  async stop(): Promise<void> {
    this.running = false;
    this.stopped = true;
    await Promise.allSettled(
      [...this.homes.values()].map(async (entry) => this.stopHome(await entry)),
    );
    this.homes.clear();
  }

  /** @brief Read a home’s public settings and runtime state. */
  async snapshot(homeId: string): Promise<TelegramView> {
    return this.view(await this.home(homeId));
  }

  /** @brief Apply a Telegram configuration revision for the selected home. */
  async update(homeId: string, patch: unknown): Promise<TelegramView> {
    const home = await this.home(homeId);
    await home.store.update(patch);
    if (this.running) home.bot.reload();
    return this.view(home);
  }

  /** @brief Verify connectivity with the configured home bot. */
  async test(homeId: string) {
    return (await this.home(homeId)).bot.test();
  }

  /** @brief Accept bot settings transferred from a linked installation. */
  async importLegacy(
    input: unknown,
    authorize: (sql: SQL) => Promise<{ homeId: string; hubId: string }>,
  ): Promise<'imported' | 'existing'> {
    const imported = await importLegacyTelegram(
      this.options.db,
      this.options.masterKey,
      input,
      authorize,
    );
    if (imported.changed) {
      const existing = this.homes.get(imported.homeId);
      if (existing) {
        // A successful insert could only displace the in-memory default state for this home.
        await existing.then((home) => this.stopHome(home)).catch(() => {});
        if (this.homes.get(imported.homeId) === existing) this.homes.delete(imported.homeId);
      }
    }
    if (imported.state === 'imported' && !this.stopped) await this.home(imported.homeId);
    return imported.state;
  }

  /** @brief Project the current bot state for the settings page. */
  private view({ store, bot }: HomeBot): TelegramView {
    return { ...store.snapshot(), status: bot.snapshot() };
  }

  /** @brief Stop the worker associated with a home. */
  private stopHome({ bot, recovery }: HomeBot): Promise<void> {
    recovery?.abort();
    return bot.stop();
  }

  /** @brief Retry opening a home whose bot configuration was unavailable. */
  private async recover(homeId: string, entry: Promise<HomeBot>): Promise<void> {
    const home = await entry;
    const current = () => !this.stopped && this.homes.get(homeId) === entry;
    if (!current() || home.recovery) return;
    const recovery = new AbortController();
    const { signal } = recovery;
    home.recovery = recovery;
    if (this.running) home.bot.reload();
    try {
      for (let wait = 1000; current() && !signal.aborted; wait = Math.min(wait * 2, 30000)) {
        await delay(wait, undefined, { signal, ref: false });
        try {
          await home.store.recover();
        } catch {
          continue;
        }
        if (current() && !signal.aborted && this.running) home.bot.reload();
        return;
      }
    } finally {
      home.recovery = undefined;
    }
  }

  /** @brief Resolve the bot instance for a specific home. */
  private home(homeId: string): Promise<HomeBot> {
    if (this.stopped) throw new CloudError('Служба Telegram остановлена', 503);
    const current = this.homes.get(homeId);
    if (current) return current;
    const { db, masterKey, productName, transportFactory } = this.options;
    const entry = CloudTelegramStore.open(db, masterKey, homeId, () => {
      void this.recover(homeId, entry).catch(() => {});
    }).then((store) => {
      const gateway = new CloudTelegramActions(homeId, this.options);
      const bot = new TelegramBot(store, gateway.actions, {
        productName,
        transportFactory,
        settingsLocation: 'облака',
        withChat: gateway.withChat,
        alarms: new CloudTelegramAlarmStore(db, homeId),
      });
      if (this.running && this.homes.get(homeId) === entry) bot.start();
      return { store, bot };
    });
    this.homes.set(homeId, entry);
    void entry.catch(() => {
      if (this.homes.get(homeId) === entry) this.homes.delete(homeId);
    });
    return entry;
  }
}
