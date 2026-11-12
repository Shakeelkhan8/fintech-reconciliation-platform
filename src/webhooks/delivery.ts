import { createHmac, randomBytes } from 'node:crypto';
import { lookup, type LookupAddress } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';

// Standard Webhooks (standardwebhooks.com): secret "whsec_<base64>", signature
// "v1,<base64 HMAC-SHA256 of id.timestamp.body>".
export function newSecret(): string {
  return `whsec_${randomBytes(32).toString('base64')}`;
}

export function sign(secret: string, id: string, timestamp: number, body: string): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  return `v1,${createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64')}`;
}

const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // includes cloud metadata at 169.254.169.254
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
] as const) {
  blocked.addSubnet(network, prefix, 'ipv6');
}

export function isPrivateAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return blocked.check(mapped[1], 'ipv4');
  return blocked.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');
}

export class DeliveryError extends Error {
  override readonly name = 'DeliveryError';
}

interface PostOptions {
  allowPrivate: boolean;
  timeoutMs: number;
}

/**
 * POSTs a JSON body and resolves with the status code. The address check runs inside the
 * socket's own DNS lookup, so a hostname can't pass the check and then resolve somewhere
 * else (DNS rebinding). Redirects are not followed.
 */
export function postJson(
  url: string,
  body: string,
  headers: Record<string, string>,
  { allowPrivate, timeoutMs }: PostOptions,
): Promise<number> {
  const target = new URL(url);
  const host = target.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && !allowPrivate && isPrivateAddress(host)) {
    return Promise.reject(new DeliveryError(`refusing to deliver to private address ${host}`));
  }

  const safeLookup = (
    hostname: string,
    options: { all?: boolean; family?: number },
    callback: (err: Error | null, address: string | LookupAddress[], family?: number) => void,
  ) => {
    lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, '');
      const bad = addresses.find((a) => isPrivateAddress(a.address));
      if (bad && !allowPrivate) {
        return callback(new DeliveryError(`${hostname} resolves to private address ${bad.address}`), '');
      }
      if (options.all) return callback(null, addresses);
      callback(null, addresses[0].address, addresses[0].family);
    });
  };

  const client = target.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const request = client.request(
      target,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          ...headers,
        },
        lookup: safeLookup as never,
      },
      (response) => {
        response.resume(); // drain and ignore the body
        response.on('end', () => resolve(response.statusCode ?? 0));
      },
    );
    request.setTimeout(timeoutMs, () =>
      request.destroy(new DeliveryError(`timed out after ${timeoutMs} ms`)),
    );
    request.on('error', reject);
    request.end(body);
  });
}
