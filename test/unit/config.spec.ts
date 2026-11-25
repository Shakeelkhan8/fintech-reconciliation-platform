import { loadConfig, loadDeskConfig } from '../../src/core/config.js';

const base = {
  DATABASE_URL: 'postgresql://x',
  REDIS_URL: 'redis://localhost:6379',
  UPLOAD_DIR: './u',
  WEBHOOK_SECRET_KEY: Buffer.alloc(32, 7).toString('base64'),
};

describe('loadConfig: the exception desk', () => {
  it('uses the rules by default, also when the variables are passed through empty', () => {
    const config = loadConfig({ ...base, DESK_API_KEY: '', DESK_MODEL: '', DESK_BASE_URL: '', DESK_API: '' });
    expect(config).toMatchObject({ DESK_PROVIDER: 'rules', DESK_DAILY_BUDGET_USD: 0.35, desk: null });
  });

  it('fills the openai preset, which keeps nothing at the provider and has a known price', () => {
    expect(loadConfig({ ...base, DESK_PROVIDER: 'openai', DESK_API_KEY: 'sk-x' }).desk).toEqual({
      api: 'responses',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-x',
      model: 'gpt-6-luna',
      price: { input: 0.1, cachedInput: 0.01, output: 0.5 },
      reasoningEffort: 'low',
      sendStoreFalse: true,
    });
  });

  it('refuses a hosted preset without a key', () => {
    expect(() =>
      loadConfig({ ...base, DESK_PROVIDER: 'groq', DESK_API_KEY: '', DESK_PRICE_PER_M: '0,0,0' }),
    ).toThrow(/DESK_PROVIDER=groq needs DESK_API_KEY/);
  });

  it('never guesses a price: a model without a known one needs DESK_PRICE_PER_M', () => {
    expect(() => loadConfig({ ...base, DESK_PROVIDER: 'groq', DESK_API_KEY: 'gsk-x' })).toThrow(
      /no known price for openai\/gpt-oss-120b/,
    );
    expect(() =>
      loadConfig({ ...base, DESK_PROVIDER: 'groq', DESK_API_KEY: 'gsk-x', DESK_PRICE_PER_M: 'free' }),
    ).toThrow(/input,cached_input,output/);

    const groq = loadConfig({
      ...base,
      DESK_PROVIDER: 'groq',
      DESK_API_KEY: 'gsk-x',
      DESK_PRICE_PER_M: '0,0,0',
    });
    expect(groq.desk).toMatchObject({
      baseUrl: 'https://api.groq.com/openai/v1',
      api: 'responses',
      model: 'openai/gpt-oss-120b',
      price: { input: 0, cachedInput: 0, output: 0 },
      sendStoreFalse: false,
    });
  });

  it('lets a price override a known one', () => {
    const config = loadConfig({
      ...base,
      DESK_PROVIDER: 'openai',
      DESK_API_KEY: 'sk-x',
      DESK_PRICE_PER_M: '1,0.5,2',
    });
    expect(config.desk?.price).toEqual({ input: 1, cachedInput: 0.5, output: 2 });
  });

  it('takes any model through custom, which needs the endpoint, the wire format and the model but no key', () => {
    expect(() => loadConfig({ ...base, DESK_PROVIDER: 'custom' })).toThrow(
      /needs DESK_BASE_URL[\s\S]*needs DESK_API[\s\S]*needs DESK_MODEL/,
    );
    const local = loadConfig({
      ...base,
      DESK_PROVIDER: 'custom',
      DESK_BASE_URL: 'http://localhost:11434/v1',
      DESK_API: 'chat_completions',
      DESK_MODEL: 'qwen3:8b',
      DESK_PRICE_PER_M: '0,0,0',
      DESK_REASONING_EFFORT: 'omit',
    });
    expect(local.desk).toMatchObject({ api: 'chat_completions', apiKey: undefined, sendStoreFalse: false });
    expect(() => loadConfig({ ...base, DESK_PROVIDER: 'custom', DESK_BASE_URL: 'ftp://x' })).toThrow(
      /DESK_BASE_URL/,
    );
  });

  it('loads the desk alone for the eval, with the same rules', () => {
    expect(loadDeskConfig({ DESK_PROVIDER: 'openai', DESK_API_KEY: 'sk-x' })?.model).toBe('gpt-6-luna');
    expect(loadDeskConfig({})).toBeNull();
    expect(() => loadDeskConfig({ DESK_PROVIDER: 'openai' })).toThrow(/needs DESK_API_KEY/);
  });
});
