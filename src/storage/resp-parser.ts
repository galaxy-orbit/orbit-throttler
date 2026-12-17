/**
 * Minimal, incremental RESP2 parser used by the Redis-backed throttler
 * storage. Handles arbitrary TCP fragmentation/coalescing: callers append
 * raw socket chunks and drain complete frames with parse().
 *
 * Frames starting with '-' (RESP errors) are returned as Error instances so
 * the caller can reject the matching pending command; protocol errors throw.
 */
export type RespValue = string | number | null | Error | RespValue[];

class IncompleteDataError extends Error {
  constructor() {
    super('Incomplete RESP data');
    this.name = 'IncompleteDataError';
  }
}

export class RespParser {
  private buffer: Buffer = Buffer.alloc(0);
  private offset = 0;

  append(data: Uint8Array | string): void {
    const chunk = typeof data === 'string' ? Buffer.from(data) : Buffer.from(data);
    this.buffer = Buffer.concat([this.buffer.subarray(this.offset), chunk]);
    this.offset = 0;
  }

  /**
   * Parse the next complete RESP value. Returns `undefined` (not `null` — a
   * RESP null bulk/array is a valid value) when the buffered bytes are
   * incomplete; the buffer is kept so more data can be appended later.
   */
  parse(): RespValue | undefined {
    if (this.buffer.length === 0) return undefined;
    try {
      const value = this.parseValue();
      this.buffer = this.buffer.subarray(this.offset);
      this.offset = 0;
      return value;
    } catch (error) {
      if (error instanceof IncompleteDataError) {
        this.offset = 0;
        return undefined;
      }
      throw error;
    }
  }

  parseAll(): RespValue[] {
    const results: RespValue[] = [];
    let value: RespValue | undefined;
    while ((value = this.parse()) !== undefined) results.push(value);
    return results;
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
    this.offset = 0;
  }

  private parseValue(): RespValue {
    if (this.offset >= this.buffer.length) throw new IncompleteDataError();
    const type = String.fromCharCode(this.buffer[this.offset]);
    this.offset++;

    switch (type) {
      case '+': return this.readLine();
      case '-': return new Error(this.readLine());
      case ':': return this.parseInteger();
      case '$': return this.parseBulkString();
      case '*': return this.parseArray();
      default:
        throw new Error(`Unknown RESP type: ${type}`);
    }
  }

  private parseInteger(): number {
    const line = this.readLine();
    const value = Number.parseInt(line, 10);
    if (Number.isNaN(value)) throw new Error(`Invalid RESP integer: ${line}`);
    return value;
  }

  private parseBulkString(): string | null {
    const lengthLine = this.readLine();
    const length = Number.parseInt(lengthLine, 10);
    if (length === -1) return null;
    if (Number.isNaN(length) || length < 0) {
      throw new Error(`Invalid RESP bulk length: ${lengthLine}`);
    }
    if (this.offset + length + 2 > this.buffer.length) throw new IncompleteDataError();
    const value = this.buffer.subarray(this.offset, this.offset + length).toString('utf8');
    this.offset += length + 2;
    return value;
  }

  private parseArray(): RespValue[] | null {
    const lengthLine = this.readLine();
    const length = Number.parseInt(lengthLine, 10);
    if (length === -1) return null;
    if (Number.isNaN(length) || length < 0) {
      throw new Error(`Invalid RESP array length: ${lengthLine}`);
    }
    const array: RespValue[] = [];
    for (let i = 0; i < length; i++) array.push(this.parseValue());
    return array;
  }

  private readLine(): string {
    const start = this.offset;
    while (this.offset < this.buffer.length) {
      if (
        this.buffer[this.offset] === 0x0d &&
        this.offset + 1 < this.buffer.length &&
        this.buffer[this.offset + 1] === 0x0a
      ) {
        const line = this.buffer.subarray(start, this.offset).toString('utf8');
        this.offset += 2;
        return line;
      }
      this.offset++;
    }
    this.offset = start;
    throw new IncompleteDataError();
  }
}

/** Encode a command as a RESP2 array of bulk strings (binary-safe). */
export function encodeRespCommand(args: string[]): string {
  return `*${args.length}\r\n${args
    .map((arg) => `$${Buffer.byteLength(arg)}\r\n${arg}\r\n`)
    .join('')}`;
}