import obgyn from './obgyn.js';
import peds from './peds.js';
import im from './im.js';
import fm from './fm.js';
import surg from './surg.js';

export const CATEGORIES = [
  { id: 'obgyn', name: 'OB/GYN', data: obgyn },
  { id: 'peds', name: 'Pediatrics', data: peds },
  { id: 'im', name: 'Internal Medicine', data: im },
  { id: 'fm', name: 'Family Medicine', data: fm },
  { id: 'surg', name: 'Surgery', data: surg },
];

// Server-side only. `choices[0]` in source is the correct answer; shuffled per round at runtime.
export const QUESTIONS = CATEGORIES.flatMap((c) =>
  c.data.map(([topic, ask, clues, choices, explanation], i) => ({
    id: `${c.id}-${String(i + 1).padStart(2, '0')}`,
    category: c.id,
    categoryName: c.name,
    topic, ask, clues, choices, explanation,
  }))
);

for (const q of QUESTIONS) {
  if (q.clues.length !== 4 || q.choices.length !== 5 || new Set(q.choices).size !== 5)
    throw new Error('Malformed question ' + q.id);
}
