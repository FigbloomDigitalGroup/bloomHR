// @vitest-environment node
//
// The ClamAV client, against a stand-in clamd that speaks INSTREAM: the file arrives whole, in length-prefixed
// chunks, and each answer clamd can give becomes the right result.
import { createServer, type Server } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { ClamdUnavailable, parseReply, scanBytes } from '../clamd.js';

let server: Server | null = null;
afterEach(() => new Promise<void>((done) => (server ? server.close(() => done()) : done())));

// a clamd that reassembles the stream and answers with answer(file)
function fakeClamd(answer: (file: Buffer, command: string) => string | null): Promise<number> {
  server = createServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on('data', (data) => {
      buffer = Buffer.concat([buffer, data]);
      const command = buffer.subarray(0, 10).toString();
      let at = 10;
      const parts: Buffer[] = [];
      while (at + 4 <= buffer.length) {
        const size = buffer.readUInt32BE(at);
        if (size === 0) {
          const reply = answer(Buffer.concat(parts), command);
          if (reply === null) return; // say nothing
          socket.end(`${reply}\0`);
          return;
        }
        if (at + 4 + size > buffer.length) return; // wait for the rest
        parts.push(buffer.subarray(at + 4, at + 4 + size));
        at += 4 + size;
      }
    });
  });
  return new Promise((resolve) => server!.listen(0, '127.0.0.1', () => resolve((server!.address() as AddressInfo).port)));
}

describe('scanBytes', () => {
  it('sends the whole file and reports a clean one', async () => {
    let received: Buffer | null = null;
    let command = '';
    const port = await fakeClamd((file, cmd) => {
      received = file;
      command = cmd;
      return 'stream: OK';
    });
    const file = Buffer.alloc(200 * 1024, 7); // several chunks
    await expect(scanBytes(file, { host: '127.0.0.1', port })).resolves.toEqual({ clean: true });
    expect(command).toBe('zINSTREAM\0');
    expect(received!.equals(file)).toBe(true);
  });

  it('reports what it found in an infected one', async () => {
    const port = await fakeClamd(() => 'stream: Eicar-Test-Signature FOUND');
    await expect(scanBytes(Buffer.from('X5O!P%@AP'), { host: '127.0.0.1', port })).resolves.toEqual({
      clean: false,
      signature: 'Eicar-Test-Signature',
    });
  });

  it('treats an error answer as unavailable, never as clean', async () => {
    const port = await fakeClamd(() => 'INSTREAM size limit exceeded. ERROR');
    await expect(scanBytes(Buffer.from('x'), { host: '127.0.0.1', port })).rejects.toBeInstanceOf(ClamdUnavailable);
  });

  it('treats no clamd as unavailable', async () => {
    const port = await fakeClamd(() => 'stream: OK');
    await new Promise<void>((done) => server!.close(() => done()));
    server = null;
    await expect(scanBytes(Buffer.from('x'), { host: '127.0.0.1', port })).rejects.toBeInstanceOf(ClamdUnavailable);
  });

  it('gives up when clamd does not answer', async () => {
    const port = await fakeClamd(() => null);
    await expect(scanBytes(Buffer.from('x'), { host: '127.0.0.1', port, timeoutMs: 200 })).rejects.toBeInstanceOf(ClamdUnavailable);
  });
});

describe('parseReply', () => {
  it('reads each answer', () => {
    expect(parseReply('stream: OK')).toEqual({ clean: true });
    expect(parseReply('stream: Doc.Dropper.Agent-1 FOUND')).toEqual({ clean: false, signature: 'Doc.Dropper.Agent-1' });
    expect(() => parseReply('')).toThrow(ClamdUnavailable);
    expect(() => parseReply('stream: OK and more')).toThrow(ClamdUnavailable);
  });
});
