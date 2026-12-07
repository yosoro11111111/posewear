#!/usr/bin/env node
/**
 * 从 PoseWear 官方公开目录补齐 7 个扩展图库 + CharaDB 动画服装：
 * - 发型 (122) 与 CharaDB 动画服装 (440)：标签写入 assets-raw/charadb/{hair,outfits}.json，图片热链 CharaDB
 * - 表情 / 历代服饰 / 场景 / 光影 / 道具 / 家具（共 339 条，CC0 / MIT）：
 *   写入 assets-raw/{sub}/data.json 并下载 w300/w900 webp 图片，供 build.py 原生打包。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { catalogIndex, readCatalog, publishedSite } from './catalog-source.mjs';

const RAW = process.env.POSEWEAR_RAW || 'assets-raw';
const META_ONLY = process.argv.includes('--meta-only');
const CONCURRENCY = 16;

const VIEW_MODULES = [
  ['expressions', 'expression'],
  ['dynasties', 'dynasty'],
  ['scenes', 'scene'],
  ['lights', 'light'],
  ['props', 'prop'],
  ['furniture', 'furn'],
];

const CORE_KEYS = new Set(['id', 'cat', 'ti', 'zh', 'en', 'ja', 'line', 'lineEn', 'no', 'angles']);

async function writeJson(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(data), 'utf8');
}

async function existsNonEmpty(file) {
  try {
    const st = await fs.stat(file);
    return st.size > 0;
  } catch {
    return false;
  }
}

async function downloadWithRetry(urls, dest) {
  if (await existsNonEmpty(dest)) return 'skip';
  await fs.mkdir(path.dirname(dest), { recursive: true });
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    for (const u of urls) {
      try {
        const res = await fetch(u, { signal: AbortSignal.timeout(25000) });
        if (!res.ok) {
          lastErr = new Error(`HTTP ${res.status} ${u}`);
          continue;
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (!buf.length) {
          lastErr = new Error(`Empty body ${u}`);
          continue;
        }
        await fs.writeFile(dest, buf);
        return 'ok';
      } catch (err) {
        lastErr = err;
      }
    }
    await new Promise(r => setTimeout(r, 400 * (attempt + 1)));
  }
  throw lastErr || new Error(`Failed to download ${dest}`);
}

function viewSlug(itemId, relPath) {
  const base = path.posix.basename(relPath).replace(/\.[^.]+$/, '');
  const prefix = itemId + '_';
  if (base.startsWith(prefix)) return base.slice(prefix.length);
  const idx = base.lastIndexOf('_');
  return idx >= 0 ? base.slice(idx + 1) : base;
}

function toCharaDbOutfits(animeItems) {
  return animeItems
    .filter(it => it.ext)
    .map(it => {
      const name = it.ti || '';
      const rawZh = (it.zh || '').replace(/。$/, '');
      const comma = rawZh.indexOf('，');
      const extraTags = comma >= 0 ? rawZh.slice(comma + 1).split('、').filter(Boolean) : [];
      return {
        id: it.id,
        cat: it.cat,
        catEn: it.catEn,
        kw: it.kw,
        name,
        tagsZh: [name, ...extraTags],
        t: it.t,
        m: it.m,
        i: it.i,
        sens: Boolean(it.a),
      };
    });
}

async function main() {
  const source = process.env.POSEWEAR_CATALOG_SOURCE || publishedSite;
  const idx = await catalogIndex(source);
  console.log(`Catalog source: ${idx.site} (assetHost: ${idx.assetHost})`);

  // 1. CharaDB: hair + anime outfits (hotlinked images, metadata only)
  const hair = await readCatalog(idx, 'hair');
  await writeJson(path.join(RAW, 'charadb', 'hair.json'), hair.items);
  const anime = await readCatalog(idx, 'anime');
  const outfits = toCharaDbOutfits(anime.items);
  await writeJson(path.join(RAW, 'charadb', 'outfits.json'), outfits);
  console.log(`charadb: hair=${hair.items.length}, outfits=${outfits.length}`);

  // 2. Six CC0/MIT view-modules
  const jobs = [];
  for (const [catalogName, sub] of VIEW_MODULES) {
    const { items } = await readCatalog(idx, catalogName);
    const records = [];
    for (const it of items) {
      const views = {};
      for (const ang of it.angles || []) {
        const v = viewSlug(it.id, ang.t || ang.i);
        const filename = `${it.id}_${v}.webp`;
        views[v] = filename;
        if (!META_ONLY) {
          jobs.push({
            urls: [new URL(ang.t, idx.assetHost).href, new URL(ang.t, idx.site).href],
            dest: path.join(RAW, sub, 'files', 'w300', filename),
          });
          jobs.push({
            urls: [new URL(ang.i, idx.site).href, new URL(ang.i, idx.assetHost).href],
            dest: path.join(RAW, sub, 'files', 'w900', filename),
          });
        }
      }
      const extra = {};
      for (const [k, val] of Object.entries(it)) {
        if (!CORE_KEYS.has(k)) extra[k] = val;
      }
      records.push({
        id: it.id,
        cat: it.cat,
        ti: it.ti,
        zh: it.zh,
        en: it.en,
        ja: it.ja || '',
        line: it.line,
        lineEn: it.lineEn,
        views,
        extra,
      });
    }
    await writeJson(path.join(RAW, sub, 'data.json'), records);
    console.log(`${sub}: ${records.length} items`);
  }

  if (META_ONLY || !jobs.length) return;

  let cursor = 0;
  let downloaded = 0;
  let skipped = 0;
  const worker = async () => {
    while (cursor < jobs.length) {
      const job = jobs[cursor++];
      const status = await downloadWithRetry(job.urls, job.dest);
      if (status === 'skip') skipped++;
      else downloaded++;
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  console.log(`extension images: ${downloaded} downloaded, ${skipped} cached (${jobs.length} total)`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
