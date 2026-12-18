import { describe, expect, it } from 'vitest';
import { WHATS_NEW } from '../changelog.js';
import { DiscordBot } from '../discord.js';

interface EmbedJson {
  title?: string;
  description?: string;
  footer?: { text?: string };
}

function bot(): DiscordBot {
  return Object.assign(Object.create(DiscordBot.prototype), {
    themeColor: () => 0x112233,
    privacyUrl: () => null,
  }) as DiscordBot;
}

function render(method: 'updatesEmbed' | 'welcomeEmbed', ...args: unknown[]): EmbedJson {
  const fn = (bot() as unknown as Record<string, (...a: unknown[]) => { toJSON(): EmbedJson }>)[method];
  return fn.apply(bot(), args).toJSON();
}

describe('/updates and V@updates', () => {
  it('renders every changelog entry with its version', () => {
    const embed = render('updatesEmbed');
    expect(embed.title).toContain("What's new");
    for (const item of WHATS_NEW.items) {
      expect(embed.description).toContain(item.title);
      expect(embed.description).toContain(item.body);
    }
    expect(embed.footer?.text).toContain(WHATS_NEW.version);
  });

  it('shares the same entries with the welcome embed on server join', () => {
    const embed = render('welcomeEmbed', { name: 'Neon Guild' });
    expect(embed.description).toContain("**What's new:**");
    for (const item of WHATS_NEW.items.slice(0, 3)) {
      expect(embed.description).toContain(item.title);
    }
  });
});
