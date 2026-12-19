// Copies the app in ../site into ./public for the Worker's static assets.
import { readdirSync, mkdirSync, copyFileSync } from 'node:fs';
const src = new URL('../site/', import.meta.url), out = new URL('./public/', import.meta.url);
mkdirSync(out, { recursive: true });
for (const f of readdirSync(src)) copyFileSync(new URL(f, src), new URL(f, out));
console.log('copied', readdirSync(src).join(', '));