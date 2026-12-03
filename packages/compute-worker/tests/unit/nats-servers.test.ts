import { describe, expect, test } from 'vitest';
import { parseNatsServers } from '../../src/infrastructure/config';

describe('parseNatsServers', () => {
  test('keeps a single server as is', () => {
    expect(parseNatsServers('tls://nats.example.com:4222')).toEqual(['tls://nats.example.com:4222']);
  });

  test('splits a comma-separated list and drops whitespace and empty entries', () => {
    expect(parseNatsServers(' nats://a:4222, nats://b:4222 ,,nats://c:4222,')).toEqual([
      'nats://a:4222',
      'nats://b:4222',
      'nats://c:4222',
    ]);
  });

  test('rejects a value with no servers', () => {
    expect(() => parseNatsServers(' , ')).toThrow('NATS_URL must contain at least one server');
  });
});
