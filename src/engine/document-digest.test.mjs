import test from 'node:test';
import assert from 'node:assert/strict';
import { splitCorpusIntoParts, digestCorpusInParts } from './document-digest.mjs';

function corpus(files, charsEach) {
  return 'ATTACHED FOLDER / TEXT DOCUMENTS:' + Array.from({ length: files }, (_, i) =>
    `\n=== file-${i + 1}.pdf [Extracted PDF] ===\n` + `Line ${i + 1}. `.repeat(Math.ceil(charsEach / 9)).slice(0, charsEach)
  ).join('');
}

test('splitting keeps every character, respects the size, and prefers file boundaries', () => {
  const text = corpus(7, 25000) + '\n\nTAIL-MARKER at the very end';
  const parts = splitCorpusIntoParts(text, 60000);
  assert.equal(parts.join(''), text);
  assert.ok(parts.every(p => p.length <= 60000));
  assert.ok(parts.slice(1).every(p => p.startsWith('\n=== file-')), 'later parts start at a file header');

  const single = 'x '.repeat(100000);
  const pieces = splitCorpusIntoParts(single, 30000);
  assert.equal(pieces.join(''), single);
  assert.ok(pieces.every(p => p.length <= 30000));
});

test('a long record and many pictures are read in full, part by part', async () => {
  const text = corpus(10, 30000) + '\nLAST-FACT: hearing on 09.01.2027';
  const images = Array.from({ length: 21 }, (_, i) => ({ name: `img-${i + 1}.jpg`, dataUrl: 'data:image/jpeg;base64,AA==' }));
  const seenText = [];
  const seenImages = [];
  const result = await digestCorpusInParts({
    text,
    images,
    question: 'What is the next date?',
    callModel: async ({ kind, userPrompt, images: imgs }) => {
      if (kind === 'part') {
        seenText.push(userPrompt);
        seenImages.push(...imgs.map(i => i.name));
      }
      return { content: `summary(${userPrompt.length})`, incomplete: false };
    }
  });
  assert.ok(result.partCount >= 5);
  assert.equal(result.imageBatchCount, 3);
  assert.ok(seenText.some(p => p.includes('LAST-FACT: hearing on 09.01.2027')), 'the end of the record is read');
  assert.deepEqual(seenImages.sort(), images.map(i => i.name).sort(), 'every picture is read exactly once');
});

test('a part whose summary is cut short is split and read again; huge summaries are merged', async () => {
  const text = corpus(1, 50000);
  let calls = 0;
  const result = await digestCorpusInParts({
    text,
    maxChars: 50000,
    callModel: async ({ userPrompt }) => {
      calls++;
      return { content: 'ok', incomplete: userPrompt.length > 30000 };
    }
  });
  assert.ok(calls >= 3, `retried in smaller pieces (${calls} calls)`);
  assert.deepEqual(result.shortParts, []);

  let merges = 0;
  const big = await digestCorpusInParts({
    text: corpus(12, 20000),
    maxChars: 20000,
    mergeThreshold: 30000,
    callModel: async ({ kind }) => {
      if (kind === 'merge') { merges++; return { content: 'merged', incomplete: false }; }
      return { content: 'y'.repeat(6000), incomplete: false };
    }
  });
  assert.ok(merges > 0);
  assert.ok(big.digest.length <= 30000, `merged down to ${big.digest.length} chars`);
});
