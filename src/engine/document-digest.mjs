/**
 * Reads a case record of any length by splitting it into parts, summarising each part, and (when the combined
 * summaries are still very long) merging them, so nothing is cut off before the model sees it.
 * Pictures are read in batches for the same reason.
 */

export const DIGEST_PART_CHARS = 60000;
export const DIGEST_IMAGES_PER_CALL = 8;
// Combined summaries above this size are merged further so the final answer prompt stays readable for the model.
export const DIGEST_MERGE_THRESHOLD_CHARS = 80000;
const MIN_SPLIT_CHARS = 6000;

function hardSplit(text, maxChars) {
  const pieces = [];
  let rest = text;
  while (rest.length > maxChars) {
    let cut = rest.lastIndexOf('\n\n', maxChars);
    if (cut < maxChars * 0.5) cut = rest.lastIndexOf('\n', maxChars);
    if (cut < maxChars * 0.5) cut = rest.lastIndexOf(' ', maxChars);
    if (cut < maxChars * 0.5) cut = maxChars;
    pieces.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) pieces.push(rest);
  return pieces;
}

/**
 * Splits text into consecutive parts of at most maxChars, preferring file boundaries ("=== name ==="), then
 * paragraphs, then lines. Joining the parts gives back the original text exactly.
 */
export function splitCorpusIntoParts(text = '', maxChars = DIGEST_PART_CHARS) {
  const source = String(text || '');
  if (!source) return [];
  if (source.length <= maxChars) return [source];
  const blocks = source.split(/(?=\n=== [^\n]+ ===)/);
  const parts = [];
  let current = '';
  for (const block of blocks) {
    const pieces = block.length > maxChars ? hardSplit(block, maxChars) : [block];
    for (const piece of pieces) {
      if (current && current.length + piece.length > maxChars) {
        parts.push(current);
        current = '';
      }
      current += piece;
    }
  }
  if (current) parts.push(current);
  return parts;
}

function chunkList(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

async function runWithConcurrency(tasks, limit, worker) {
  const results = new Array(tasks.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (next < tasks.length) {
      const index = next++;
      results[index] = await worker(tasks[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * callModel({ kind: 'part' | 'merge', userPrompt, images, onChunk }) must resolve to { content, incomplete }.
 * Returns { digest, partCount, imageBatchCount, mergeRounds, shortParts }.
 */
export async function digestCorpusInParts({
  text = '',
  images = [],
  question = '',
  callModel,
  onProgress = () => {},
  onChunk = null,
  maxChars = DIGEST_PART_CHARS,
  imagesPerCall = DIGEST_IMAGES_PER_CALL,
  mergeThreshold = DIGEST_MERGE_THRESHOLD_CHARS,
  concurrency = 3
} = {}) {
  const allImages = Array.isArray(images) ? images : [];
  const textParts = splitCorpusIntoParts(text, maxChars);
  const imageBatches = chunkList(allImages, imagesPerCall);
  const shortParts = [];
  const context = question ? `CURRENT QUESTION (context only; summarise the record, do not answer it):\n${question}\n\n` : '';

  // Small records keep the original single call (text and pictures together, streamed live).
  if (textParts.length <= 1 && imageBatches.length <= 1) {
    const res = await callModel({ kind: 'part', userPrompt: textParts[0] || question, images: imageBatches[0] || [], onChunk });
    if (!res.incomplete) {
      return { digest: res.content, partCount: 1, imageBatchCount: imageBatches.length, mergeRounds: 0, shortParts };
    }
    // The summary was cut short: read the text and the pictures separately, in smaller pieces.
  }

  async function readPart(partText, partImages, label) {
    const prompt = partImages.length
      ? `${context}PICTURES: ${label}. Transcribe and summarise them.`
      : `${context}RECORD SECTION: ${label}. Other sections are summarised separately.\n\n${partText}`;
    const res = await callModel({ kind: 'part', userPrompt: prompt, images: partImages });
    if (!res.incomplete) return res.content;
    if (partImages.length > 1) {
      const half = Math.ceil(partImages.length / 2);
      const a = await readPart('', partImages.slice(0, half), `${label} (first half)`);
      const b = await readPart('', partImages.slice(half), `${label} (second half)`);
      return `${a}\n\n${b}`;
    }
    if (!partImages.length && partText.length > MIN_SPLIT_CHARS) {
      const halves = splitCorpusIntoParts(partText, Math.ceil(partText.length / 2) + 1);
      const out = [];
      for (let i = 0; i < halves.length; i++) out.push(await readPart(halves[i], [], `${label}, piece ${i + 1} of ${halves.length}`));
      return out.join('\n\n');
    }
    shortParts.push(label);
    return `${res.content}\n\n(The summary of ${label} was cut short; check the original for the rest of it.)`;
  }

  const tasks = [
    ...textParts.map((part, i) => ({ text: part, images: [], label: `record part ${i + 1} of ${textParts.length}` })),
    ...imageBatches.map((batch, i) => ({
      text: '',
      images: batch,
      label: `pictures ${i * imagesPerCall + 1}–${i * imagesPerCall + batch.length} of ${allImages.length}`
    }))
  ];
  let done = 0;
  onProgress({ done, total: tasks.length, stage: 'parts' });
  let items = await runWithConcurrency(tasks, concurrency, async (task) => {
    const content = await readPart(task.text, task.images, task.label);
    done++;
    onProgress({ done, total: tasks.length, stage: 'parts' });
    return `### Summary of ${task.label}\n${content}`;
  });

  let mergeRounds = 0;
  const groupLimit = Math.floor(mergeThreshold * 0.75);
  while (items.join('\n\n').length > mergeThreshold && items.length > 1) {
    mergeRounds++;
    const groups = [];
    for (const item of items) {
      const last = groups[groups.length - 1];
      if (last && last.join('\n\n').length + item.length <= groupLimit) last.push(item);
      else groups.push([item]);
    }
    let merged = 0;
    onProgress({ done: 0, total: groups.length, stage: 'merge', round: mergeRounds });
    const next = await runWithConcurrency(groups, concurrency, async (group) => {
      const joined = group.join('\n\n');
      const res = group.length > 1
        ? await callModel({ kind: 'merge', userPrompt: `${context}PARTIAL SUMMARIES OF ONE CASE RECORD (merge them into one):\n\n${joined}`, images: [] })
        : { content: joined, incomplete: false };
      merged++;
      onProgress({ done: merged, total: groups.length, stage: 'merge', round: mergeRounds });
      return res.incomplete ? joined : res.content;
    });
    if (next.length >= items.length) break;
    items = next;
  }

  return { digest: items.join('\n\n'), partCount: textParts.length, imageBatchCount: imageBatches.length, mergeRounds, shortParts };
}