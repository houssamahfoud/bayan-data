// Proofreading of the published French and English translations of the
// tafsirs: a model reads each distinct passage next to its Arabic original and
// lists clear defects (notes of its own, refusals, untranslated or missing
// text, commentary of other verses, clear errors of meaning). Nothing is
// rewritten here: the list serves to choose the passages to translate again.
//
//   node pipeline/review.mjs submit --surahs 1-114 --model claude-haiku-5-5 [--dry-run]
//   node pipeline/review.mjs submit --items review/trial.json --model claude-haiku-5-5
//     (items: [{ "id", "surah", "ayah", "ref"? }]; with "ref", the translation
//     is read from that git commit instead of the working tree)
//   node pipeline/review.mjs collect
//     (writes review/results/<batch id>.json for every batch that has ended)
//
// Batches are recorded in review/jobs/, apart from jobs/ (collect.mjs).
import { execFileSync } from 'node:child_process';
import { mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';

import Anthropic from '@anthropic-ai/sdk';

import { corpusFor, VERSE_COUNTS } from './catalog.mjs';
import { arg, fetchOriginal, groupVerses, parseSurahs, readJson, ROOT, translationFile, writeJson } from './lib.mjs';

const LANGS = ['fr', 'en'];
const LANG_NAMES = { fr: 'French', en: 'English' };
const DEFECTS = ['note', 'refusal', 'untranslated', 'missing', 'other_verses', 'meaning'];
// Above this size of Arabic text, each language is checked in its own request
// (keeps prompts under the size where input is billed at a higher rate).
const BOTH_MAX_CHARS = 40_000;
// Entries in which the model itself says there is nothing wrong.
const NOT_A_DEFECT = /not a defect|no defect|\bignore\b|nothing to report|not reported|not missing|pas un défaut|aucun défaut|is correct|is acceptable|placeholder/i;
const JOBS = path.join(ROOT, 'review', 'jobs');
const RESULTS = path.join(ROOT, 'review', 'results');

export const REVIEW_SYSTEM = `You proofread machine translations of classical Qur'anic exegesis (tafsir) for a Qur'an study app. You receive an Arabic passage and its translation into French and/or English. The translator was told to translate the passage faithfully and completely, adding nothing of its own.

List only clear defects of each translation, using these types:
- "note": text the translator added that is not in the Arabic: a note or remark about the translation or the source, an explanation of its own choices, an introduction ("Here is the translation"), a heading copied from the request, a correction or an apology. Notes that are in the Arabic itself (for example editor's notes between [[ ]]) are not defects.
- "refusal": the translator refused, or said it could not translate, instead of translating.
- "untranslated": a sentence or more left in Arabic. Arabic words quoted for a grammar or recitation point, and short Arabic quotations followed by their translation, are allowed.
- "missing": a part of the Arabic of a sentence or more (a hadith, a report, a paragraph, the end of the passage) has no translation.
- "other_verses": the translation contains commentary that is not in the Arabic passage, such as the commentary of neighbouring verses, or the same text repeated.
- "meaning": a clear error that changes the meaning (wrong person, reversed negation, wrong ruling or number). Not style, word choice or transliteration.

Do not report: style, transliteration, short glosses or identifications in parentheses (a technical term, a person, a book, a verse reference such as "(Qur'an 2:255)"), the way honorifics or Qur'anic quotations are rendered, page markers, or small omissions of a word or two. Report "meaning" only when you are sure, after reading the Arabic, that a reader would understand something false.

List defects only: never add an entry to say that something is correct, acceptable or not a defect. When a translation has no clear defect, give an empty list; most translations have none. For each defect, quote a short excerpt (at most 20 words) of the translation, or of the Arabic for "missing", and explain it in a few words.`;

function schema(langs) {
  const list = {
    type: 'array',
    items: {
      type: 'object',
      properties: { type: { type: 'string', enum: DEFECTS }, quote: { type: 'string' }, detail: { type: 'string' } },
      required: ['type', 'quote', 'detail'],
      additionalProperties: false,
    },
  };
  return {
    type: 'object',
    properties: Object.fromEntries(langs.map((l) => [l, list])),
    required: langs,
    additionalProperties: false,
  };
}

function userText(tafsir, surah, ayahs, arabic, translations) {
  const range = ayahs.length > 1 ? `${ayahs[0]}–${ayahs.at(-1)}` : `${ayahs[0]}`;
  const parts = [`Commentary of ${tafsir.author} (${tafsir.title}) on surah ${surah}, verse ${range}.`, `<arabic>\n${arabic}\n</arabic>`];
  for (const [lang, text] of Object.entries(translations)) {
    parts.push(`<${LANG_NAMES[lang].toLowerCase()}>\n${text}\n</${LANG_NAMES[lang].toLowerCase()}>`);
  }
  return parts.join('\n\n');
}

// Published translations of a surah, or those of a git commit.
const fileCache = new Map();
function translations(lang, id, surah, ref) {
  const key = `${ref ?? ''}|${lang}|${id}|${surah}`;
  if (!fileCache.has(key)) {
    const file = translationFile(lang, id, surah);
    let texts = null;
    try {
      texts = ref
        ? JSON.parse(execFileSync('git', ['-C', ROOT, 'show', `${ref}:${path.relative(ROOT, file)}`], { maxBuffer: 1 << 30 }))
        : JSON.parse(execFileSync('cat', [file], { maxBuffer: 1 << 30 }));
    } catch {}
    fileCache.set(key, texts);
  }
  return fileCache.get(key);
}

async function buildRequests(model) {
  const requests = [];
  let seq = 0;
  const add = (tafsir, surah, group, langs, ref) => {
    const texts = {};
    for (const lang of langs) {
      const t = translations(lang, tafsir.id, surah, ref)?.[group.ayahs[0] - 1]?.trim();
      if (t) texts[lang] = t;
    }
    const present = Object.keys(texts);
    if (present.length === 0) return;
    requests.push({
      custom_id: `r${++seq}`,
      meta: { id: tafsir.id, surah, ayahs: group.ayahs, langs: present, ...(ref ? { ref } : {}) },
      params: {
        model,
        max_tokens: 8000,
        output_config: { effort: 'low', format: { type: 'json_schema', schema: schema(present) } },
        system: REVIEW_SYSTEM,
        messages: [{ role: 'user', content: userText(tafsir, surah, group.ayahs, group.text, texts) }],
      },
    });
  };
  const addGroup = (tafsir, surah, group, ref) => {
    if (group.text.length <= BOTH_MAX_CHARS) add(tafsir, surah, group, LANGS, ref);
    else for (const lang of LANGS) add(tafsir, surah, group, [lang], ref);
  };

  const itemsFile = arg('items', '');
  if (itemsFile) {
    const items = await readJson(path.resolve(itemsFile));
    const originals = new Map();
    for (const { id, surah, ayah, ref } of items) {
      const tafsir = corpusFor(surah).find((t) => t.id === id);
      const key = `${id}|${surah}`;
      if (!originals.has(key)) originals.set(key, groupVerses(await fetchOriginal(id, surah, VERSE_COUNTS[surah - 1])));
      const group = originals.get(key).find((g) => g.ayahs.includes(ayah));
      if (tafsir && group) addGroup(tafsir, surah, group, ref);
    }
  } else {
    for (const surah of parseSurahs(arg('surahs', ''))) {
      fileCache.clear();
      for (const tafsir of corpusFor(surah)) {
        if (tafsir.lang !== 'ar' || tafsir.noTranslation) continue;
        for (const group of groupVerses(await fetchOriginal(tafsir.id, surah, VERSE_COUNTS[surah - 1]))) {
          addGroup(tafsir, surah, group);
        }
      }
      console.log(`surah ${surah}: ${requests.length} requests so far`);
    }
  }
  return requests;
}

async function submit() {
  const model = arg('model', 'claude-haiku-5-5');
  const requests = await buildRequests(model);
  const chars = requests.reduce((n, r) => n + r.params.messages[0].content.length, 0);
  console.log(`${requests.length} requests, ${(chars / 1e6).toFixed(2)} M characters`);
  if (process.argv.includes('--dry-run') || requests.length === 0) return;

  const batches = [[]];
  let bytes = 0;
  for (const r of requests) {
    const size = Buffer.byteLength(JSON.stringify(r.params));
    if (batches.at(-1).length >= 90_000 || bytes + size > 200 * 1024 * 1024) {
      batches.push([]);
      bytes = 0;
    }
    batches.at(-1).push(r);
    bytes += size;
  }
  const client = new Anthropic();
  await mkdir(JOBS, { recursive: true });
  for (const batch of batches) {
    const created = await client.messages.batches.create({
      requests: batch.map(({ custom_id, params }) => ({ custom_id, params })),
    });
    await writeJson(path.join(JOBS, `${created.id}.json`), {
      batchId: created.id,
      model,
      createdAt: new Date().toISOString(),
      items: Object.fromEntries(batch.map((r) => [r.custom_id, r.meta])),
    });
    console.log(`Submitted batch ${created.id} (${batch.length} requests)`);
  }
}

async function collect() {
  const client = new Anthropic();
  await mkdir(RESULTS, { recursive: true });
  for (const name of (await readdir(JOBS).catch(() => [])).filter((n) => n.endsWith('.json'))) {
    const jobFile = path.join(JOBS, name);
    const job = await readJson(jobFile);
    if (job.done) continue;
    const batch = await client.messages.batches.retrieve(job.batchId);
    if (batch.processing_status !== 'ended') {
      console.log(`::notice title=${job.batchId}::review ${batch.processing_status} ${JSON.stringify(batch.request_counts)}`);
      continue;
    }
    const usage = {};
    const defects = [];
    const failed = [];
    let checked = 0;
    for await (const result of await client.messages.batches.results(job.batchId)) {
      const meta = job.items[result.custom_id];
      const message = result.result.type === 'succeeded' ? result.result.message : null;
      for (const key of ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']) {
        usage[key] = (usage[key] ?? 0) + (message?.usage?.[key] ?? 0);
      }
      const text = message?.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
      let parsed = null;
      try {
        if (message?.stop_reason === 'end_turn') parsed = JSON.parse(text);
      } catch {}
      if (!parsed) {
        failed.push({ ...meta, reason: message?.stop_reason ?? result.result.type });
        continue;
      }
      checked++;
      for (const lang of meta.langs) {
        for (const d of (parsed[lang] ?? []).filter((d) => !NOT_A_DEFECT.test(d.detail))) defects.push({ lang, id: meta.id, surah: meta.surah, ayahs: meta.ayahs, ...(meta.ref ? { ref: meta.ref } : {}), ...d });
      }
    }
    await writeJson(path.join(RESULTS, name), { batchId: job.batchId, model: job.model, checked, usage, failed, defects });
    await writeJson(jobFile, { ...job, done: true, endedAt: new Date().toISOString(), usage });
    console.log(`${job.batchId}: ${checked} checked, ${defects.length} defects, ${failed.length} failed`, usage);
  }
}

const mode = process.argv[2];
if (mode === 'submit') await submit();
else if (mode === 'collect') await collect();
else {
  console.error('Usage: review.mjs submit|collect …');
  process.exit(1);
}
