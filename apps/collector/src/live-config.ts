/**
 * The config as it is now. `stillwatch mode` and `stillwatch install` change
 * config.json while the collector runs, so the collector reads the mode and
 * the install record from the file, again only when the file changed.
 */
import { stat } from 'node:fs/promises';
import { stillwatchPaths, type StillwatchConfig } from '@stillwatch/schema';
import { readConfig } from './config';
import { describeError } from './fs-safe';
import type { Logger } from './types';

export class LiveConfig {
  private readonly file: string;
  private readonly home: string;
  private readonly logger: Logger;
  private config: StillwatchConfig;
  private stamp = '';

  constructor(stillwatchHome: string, initial: StillwatchConfig, logger: Logger) {
    this.home = stillwatchHome;
    this.file = stillwatchPaths(stillwatchHome).config;
    this.config = initial;
    this.logger = logger;
  }

  /**
   * The current config. A file that cannot be read or parsed keeps the last
   * good config, so a half-edited file never changes what the guard does.
   */
  async current(): Promise<StillwatchConfig> {
    let stamp: string;
    try {
      const info = await stat(this.file, { bigint: true });
      stamp = `${String(info.ino)}:${String(info.mtimeNs)}:${String(info.size)}`;
    } catch (err) {
      this.logger.warn('config could not be checked', { error: describeError(err) });
      return this.config;
    }
    if (stamp === this.stamp) return this.config;
    try {
      const read = await readConfig(this.home);
      if (read !== null) this.config = read;
      this.stamp = stamp;
    } catch (err) {
      this.logger.warn('config could not be read; keeping the last good one', {
        error: describeError(err),
      });
    }
    return this.config;
  }
}
