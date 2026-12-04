import type { RedisCommands } from './links.ts';

/**
 * The Redis commands the link store sends, kept in a Map. Each command runs
 * synchronously inside `send`, so GETDEL is atomic here as it is in Redis.
 * `data` is what a dump of the real store would contain.
 */
export class FakeRedis implements RedisCommands {
  readonly data = new Map<string, { value: string; expiresAt: number }>();
  readonly commands: string[][] = [];
  /** Simulates an unreachable server. */
  down = false;

  constructor(private readonly now: () => number = Date.now) {}

  send(command: string, args: string[]): Promise<unknown> {
    this.commands.push([command, ...args]);
    if (this.down) return Promise.reject(new Error('connect ECONNREFUSED 10.0.0.5:6379'));
    const key = args[0] ?? '';
    const live = (): string | null => {
      const entry = this.data.get(key);
      if (entry && entry.expiresAt > this.now()) return entry.value;
      this.data.delete(key);
      return null;
    };
    switch (command) {
      case 'SET': {
        if (args[4] === 'NX' && live() !== null) return Promise.resolve(null);
        this.data.set(key, { value: args[1] ?? '', expiresAt: this.now() + Number(args[3]) });
        return Promise.resolve('OK');
      }
      case 'GET':
        return Promise.resolve(live());
      case 'GETDEL': {
        const value = live();
        this.data.delete(key);
        return Promise.resolve(value);
      }
      case 'DEL':
        return Promise.resolve(this.data.delete(key) ? 1 : 0);
      case 'PING':
        return Promise.resolve('PONG');
      default:
        return Promise.reject(new Error(`FakeRedis does not implement ${command}.`));
    }
  }
}
