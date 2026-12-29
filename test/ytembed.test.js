import test from 'node:test';
import assert from 'node:assert/strict';
import { youTubeId } from '../src/renderer/ytembed.js';

test('finds the video id in every kind of YouTube link', () => {
  const id = 'aqz-KE-bpKQ';
  for (const url of [
    `https://www.youtube.com/watch?v=${id}`, `https://m.youtube.com/watch?app=desktop&v=${id}&t=30s`, `https://youtu.be/${id}?si=abc`,
    `https://www.youtube.com/shorts/${id}`, `https://www.youtube.com/live/${id}?feature=share`, `https://www.youtube.com/embed/${id}`,
  ]) assert.equal(youTubeId(url), id, url);
});

test('ignores links without a usable video id', () => {
  for (const url of ['https://www.youtube.com/', 'https://www.youtube.com/@blender', 'https://youtu.be/', 'https://notyoutube.com/watch?v=aqz-KE-bpKQ', 'https://www.youtube.com/watch?v=../../x', 'nope']) {
    assert.equal(youTubeId(url), null, url);
  }
});
