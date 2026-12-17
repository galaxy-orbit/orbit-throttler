import { describe, test, expect } from 'bun:test';
import { RespParser, encodeRespCommand } from './resp-parser';

describe('RespParser', () => {
  test('parses simple strings, errors, integers, bulk strings and arrays', () => {
    const parser = new RespParser();
    parser.append('+OK\r\n');
    expect(parser.parse()).toBe('OK');

    parser.append('-ERR unknown command\r\n');
    const err = parser.parse();
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('ERR unknown command');

    parser.append(':42\r\n');
    expect(parser.parse()).toBe(42);

    parser.append('$5\r\nhello\r\n');
    expect(parser.parse()).toBe('hello');

    parser.append('*2\r\n$1\r\na\r\n$1\r\nb\r\n');
    expect(parser.parse()).toEqual(['a', 'b']);
  });

  test('handles null bulk strings and null arrays', () => {
    const parser = new RespParser();
    parser.append('$-1\r\n');
    expect(parser.parse()).toBeNull();
    parser.append('*-1\r\n');
    expect(parser.parse()).toBeNull();
    expect(parser.parse()).toBeUndefined(); // empty buffer -> incomplete sentinel
  });

  test('waits for fragmented frames and resumes without corruption', () => {
    const parser = new RespParser();
    const full = '*2\r\n$3\r\nfoo\r\n$3\r\nbar\r\n';
    for (const ch of full.slice(0, -1)) {
      parser.append(ch);
      expect(parser.parse()).toBeUndefined();
    }
    parser.append(full.slice(-1));
    expect(parser.parse()).toEqual(['foo', 'bar']);
  });

  test('parses multiple coalesced frames from one chunk', () => {
    const parser = new RespParser();
    parser.append(':1\r\n:2\r\n$3\r\nabc\r\n+END\r\n');
    expect(parser.parseAll()).toEqual([1, 2, 'abc', 'END']);
    expect(parser.parse()).toBeUndefined();
  });

  test('bulk strings may contain CRLF and are length-delimited', () => {
    const parser = new RespParser();
    parser.append('$7\r\na\r\nb\r\nc\r\n');
    expect(parser.parse()).toBe('a\r\nb\r\nc');
  });

  test('nested arrays and empty arrays parse', () => {
    const parser = new RespParser();
    parser.append('*2\r\n*2\r\n:1\r\n:2\r\n$1\r\nx\r\n');
    expect(parser.parse()).toEqual([[1, 2], 'x']);
    parser.append('*0\r\n');
    expect(parser.parse()).toEqual([]);
  });

  test('handles UTF-8 multi-byte bulk lengths in bytes', () => {
    const parser = new RespParser();
    const payload = 'héllo-🚀';
    const bytes = Buffer.byteLength(payload);
    parser.append(`$${bytes}\r\n${payload}\r\n`);
    expect(parser.parse()).toBe(payload);
  });

  test('rejects malformed frames and unknown types', () => {
    const parser = new RespParser();
    parser.append('?bad\r\n');
    expect(() => parser.parse()).toThrow('Unknown RESP type');
    // recover after an unknown-type error
    parser.reset();
    parser.append('$abc\r\n');
    expect(() => parser.parse()).toThrow('Invalid RESP bulk length');
  });

  test('partial frame followed by invalid data is not lost', () => {
    const parser = new RespParser();
    parser.append('+partial');
    expect(parser.parse()).toBeUndefined();
    parser.append('\r\n');
    expect(parser.parse()).toBe('partial');
  });

  test('reset clears buffered bytes', () => {
    const parser = new RespParser();
    parser.append('$10\r\nabc');
    expect(parser.parse()).toBeUndefined();
    parser.reset();
    parser.append('+ok\r\n');
    expect(parser.parse()).toBe('ok');
  });

  test('encodeRespCommand is binary-safe and length-prefixed', () => {
    const encoded = encodeRespCommand(['SET', 'k', 'hello\r\nworld']);
    expect(encoded).toBe('*3\r\n$3\r\nSET\r\n$1\r\nk\r\n$12\r\nhello\r\nworld\r\n');
    const parser = new RespParser();
    parser.append(encoded);
    expect(parser.parse()).toEqual(['SET', 'k', 'hello\r\nworld']);
  });
});