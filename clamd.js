// Asks ClamAV (clamd, running next to the backend on its AWS host) whether a file holds malware. The file is streamed
// over TCP with clamd's INSTREAM command: "zINSTREAM\0", then chunks each led by their length (4 bytes, big-endian),
// then a chunk of length 0. clamd answers "stream: OK", "stream: <name> FOUND" or "... ERROR".
import net from "node:net";

const CHUNK = 64 * 1024;

export class ClamdUnavailable extends Error {}

/**
 * Scans the bytes. Resolves { clean: true } or { clean: false, signature } (the name of what was found). Rejects with
 * ClamdUnavailable when clamd can't be reached or answers with an error, so the caller tries again later.
 */
export function scanBytes(bytes, { host, port = 3310, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    const replies = [];
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      fn(value);
    };

    socket.setTimeout(timeoutMs, () => finish(reject, new ClamdUnavailable("clamd did not answer in time")));
    socket.on("error", (err) => finish(reject, new ClamdUnavailable(`clamd: ${err.message}`)));
    socket.on("data", (data) => replies.push(data));
    socket.on("end", () => {
      const reply = Buffer.concat(replies).toString("utf8").replace(/\0/g, "").trim();
      try {
        finish(resolve, parseReply(reply));
      } catch (err) {
        finish(reject, err);
      }
    });
    socket.on("connect", () => {
      socket.write("zINSTREAM\0");
      for (let at = 0; at < bytes.length; at += CHUNK) {
        const part = bytes.subarray(at, at + CHUNK);
        const size = Buffer.alloc(4);
        size.writeUInt32BE(part.length);
        socket.write(size);
        socket.write(part);
      }
      socket.end(Buffer.alloc(4)); // length 0: the file is complete
    });
  });
}

/** clamd's one-line answer as a result. */
export function parseReply(reply) {
  if (/^stream: OK$/.test(reply)) return { clean: true };
  const found = /^stream: (.+) FOUND$/.exec(reply);
  if (found) return { clean: false, signature: found[1] };
  throw new ClamdUnavailable(`clamd: ${reply || "no answer"}`);
}
