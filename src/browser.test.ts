// Run: npx tsx --test src/browser.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeFrames, encodeFrame } from "./browser.ts";

/** A frame as the browser sends it: masked, as RFC 6455 requires of clients. */
function clientFrame(text: string): Buffer {
  const plain = encodeFrame(text);
  const headLen = plain.length - Buffer.byteLength(text);
  const mask = Buffer.from([1, 2, 3, 4]);
  const body = Buffer.from(plain.subarray(headLen));
  for (let i = 0; i < body.length; i++) body[i] ^= mask[i % 4];
  const head = Buffer.from(plain.subarray(0, headLen));
  head[1] |= 0x80;
  return Buffer.concat([head, mask, body]);
}

test("frames of every length size survive a round trip, masked or not", () => {
  // 7-bit, 16-bit and 64-bit lengths: a screenshot result is far over 64 KB.
  for (const size of [5, 300, 70_000, 3_000_000]) {
    const text = "x".repeat(size);
    assert.deepEqual(decodeFrames(encodeFrame(text)).frames, [{ opcode: 1, text }]);
    assert.deepEqual(decodeFrames(clientFrame(text)).frames, [{ opcode: 1, text }]);
  }
});

test("partial frames wait for the rest, and back-to-back frames all come out", () => {
  const two = Buffer.concat([clientFrame('{"type":"ext_hello"}'), clientFrame("y".repeat(70_000))]);
  const cut = 30_000;
  const first = decodeFrames(two.subarray(0, cut));
  assert.deepEqual(first.frames.map((f) => f.text), ['{"type":"ext_hello"}']);
  const second = decodeFrames(Buffer.concat([first.rest, two.subarray(cut)]));
  assert.equal(second.frames.length, 1);
  assert.equal(second.frames[0].text.length, 70_000);
  assert.equal(second.rest.length, 0);
});
