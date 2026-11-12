import { DeliveryError, isPrivateAddress, postJson, sign } from '../../src/webhooks/delivery.js';

describe('sign', () => {
  it('matches the Standard Webhooks reference vector', () => {
    const signature = sign(
      'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
      'msg_p5jXN8AQM9LWM0D4loKWxJek',
      1614265330,
      '{"test": 2432232314}',
    );
    expect(signature).toBe('v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=');
  });
});

describe('isPrivateAddress', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    'fe80::1',
    'fd00::1',
    '::ffff:127.0.0.1',
  ])('blocks %s', (address) => {
    expect(isPrivateAddress(address)).toBe(true);
  });

  it.each(['8.8.8.8', '93.184.216.34', '2606:4700:4700::1111'])('allows %s', (address) => {
    expect(isPrivateAddress(address)).toBe(false);
  });
});

describe('postJson', () => {
  const options = { allowPrivate: false, timeoutMs: 1_000 };

  it('refuses a private IP literal without connecting', async () => {
    await expect(
      postJson('http://169.254.169.254/latest/meta-data', '{}', {}, options),
    ).rejects.toBeInstanceOf(DeliveryError);
  });

  it('refuses a hostname that resolves to a private address', async () => {
    await expect(postJson('http://localhost:9/hook', '{}', {}, options)).rejects.toThrow(/private address/);
  });
});
