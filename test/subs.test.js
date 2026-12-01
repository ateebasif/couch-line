import test from 'node:test';
import assert from 'node:assert/strict';
// subs.js imports ui.js, which only touches the DOM inside functions, so parsing can be tested in Node.
globalThis.Intl ??= Intl;
const { parseSubtitles, langName } = await import('../src/renderer/subs.js');

test('parses SRT with tags, multi-line and CRLF', () => {
  const cues = parseSubtitles('﻿1\r\n00:00:01,500 --> 00:00:03,000\r\n<i>Hello</i>\r\nthere\r\n\r\n2\r\n00:01:02,000 --> 00:01:04,250\r\n{\\an8}Top line\r\n');
  assert.equal(cues.length, 2);
  assert.equal(cues[0].start, 1.5);
  assert.equal(cues[0].text, '<i>Hello</i>\nthere');
  assert.equal(cues[1].start, 62);
  assert.equal(cues[1].end, 64.25);
  assert.equal(cues[1].text, 'Top line');
});

test('parses WebVTT with header and short timestamps', () => {
  const cues = parseSubtitles('WEBVTT\n\n00:05.000 --> 00:07.500 align:center\nHi\n\nNOTE skip me\n\n01:00:00.000 --> 01:00:01.000\nLate');
  assert.deepEqual(cues.map((c) => [c.start, c.end, c.text]), [[5, 7.5, 'Hi'], [3600, 3601, 'Late']]);
});

test('language names from OpenSubtitles codes', () => {
  assert.equal(langName('eng'), 'English');
  assert.equal(langName('fre'), 'French');
  assert.equal(langName('pob'), 'Portuguese (Brazil)');
});
