import { loadConfig } from '../../src/core/config.js';

const base = { DATABASE_URL: 'postgresql://x', REDIS_URL: 'redis://localhost:6379', UPLOAD_DIR: './u' };

describe('loadConfig', () => {
  it('uses the rules desk by default, also when the key is passed through empty', () => {
    expect(loadConfig(base)).toMatchObject({ DESK_PROVIDER: 'rules', DESK_DAILY_BUDGET_USD: 0.35 });
    expect(loadConfig({ ...base, OPENAI_API_KEY: '' }).OPENAI_API_KEY).toBeUndefined();
  });

  it('refuses the openai desk without a key', () => {
    expect(() => loadConfig({ ...base, DESK_PROVIDER: 'openai', OPENAI_API_KEY: '' })).toThrow(
      /DESK_PROVIDER=openai needs OPENAI_API_KEY/,
    );
    expect(loadConfig({ ...base, DESK_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-x' }).DESK_PROVIDER).toBe(
      'openai',
    );
  });
});
