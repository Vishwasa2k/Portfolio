// Resize photos for the web and add them to the site automatically.
// Works with your existing folders and filenames - nothing needs renaming.
//
//   npm run photos                      reads from the incoming/ folder in this project
//   npm run photos -- "D:\Exports"      or reads straight from any folder on your PC
//   npm run sync -- "D:\Exports"        adds new photos, removes ones you deleted or moved, uploads - all in one
//
// Every folder inside it becomes an album, named after the folder. A folder called "Home"
// is special: its photos make up the home page and it doesn't appear as an album. You can also point at a
// single album folder (npm run photos -- "D:\Exports\Portraits").
//   Exports\Formula Student\DSC_0412.jpg            -> album "Formula Student", digital
//   Exports\Berlin\Film\Cinestill 800T\0001.jpg     -> album "Berlin", film, stock "Cinestill 800T"
//   Exports\Berlin\Portra 400\scan12.jpg             -> film too (a film stock name in the path counts)
// Anything else is treated as digital. Sub-folders that aren't film are fine and are ignored.
//
// Then run:  npm run upload
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import readline from 'node:readline/promises';

const args = process.argv.slice(2);
const IN = args.find((a) => !a.startsWith('--')) ?? 'incoming';
const SYNC = args.includes('--sync'); // also remove photos whose source file is gone
const YES = args.includes('--yes');   // skip the confirmation for large removals
const PENDING = path.join('out', 'pending-deletes.json');
const OUT = 'out';
const MANIFEST = 'src/data/photos.json';
const ALBUMS = 'src/data/albums.json';
const SITE = 'src/data/site.json';
const MAX_EDGE = 2400;
const QUALITY = 82;
const EXT = new Set(['.jpg', '.jpeg', '.png', '.tif', '.tiff', '.webp']);
const FILM_CAMERA = 'Nikon F3 + 50mm f/1.8'; // default camera for 35mm film; edit afterwards if different

// A folder counts as film if it is called film/analog/35mm/120, or names a film stock.
const FILM_WORD = /^(film|films|analog|analogue|35mm|120|medium[ -]?format)$/i;
const STOCK_WORD = /(portra|ektar|gold|ultramax|colorplus|kodacolor|ektachrome|tri-?x|t-?max|double-?x|cinestill|velvia|provia|superia|fujicolor|c200|acros|ilford|hp5|fp4|delta|kentmere|agfa|apx|vista|lomo|rollei|foma)/i;

if (!fs.existsSync(IN)) {
  console.error(`Folder not found: ${IN}`);
  process.exit(1);
}

const slugify = (s) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const titleCase = (s) => s.replace(/[-_]+/g, ' ').replace(/\b[a-z]/g, (c) => c.toUpperCase());

const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
const albums = JSON.parse(fs.readFileSync(ALBUMS, 'utf8'));

const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
  d.isDirectory() ? walk(path.join(dir, d.name)) : [path.join(dir, d.name)]);

// Which folders are albums?
// - Normally every folder inside IN is an album (loose files next to them are ignored,
//   except one named "profile"/"portrait"/"about", which becomes the About page photo).
// - If IN has no album sub-folders (only photos, or only Film/stock sub-folders), IN itself
//   is a single album - e.g. you pointed at "...\Portraits".
const isImage = (f) => EXT.has(path.extname(f).toLowerCase());
const isFilmFolder = (n) => FILM_WORD.test(n) || STOCK_WORD.test(n);
const inName = path.basename(path.resolve(IN));
const topEntries = fs.readdirSync(IN, { withFileTypes: true });
const topDirs = topEntries.filter((d) => d.isDirectory()).map((d) => d.name)
  .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
const topImages = topEntries.filter((d) => d.isFile() && isImage(d.name)).map((d) => d.name);
const singleAlbum = topDirs.length === 0 || topDirs.every(isFilmFolder);
const albumRoots = singleAlbum ? [[inName, IN]] : topDirs.map((d) => [d, path.join(IN, d)]);
if (singleAlbum) console.log(`Importing "${inName}" as one album.\n`);

// Loose photos next to album folders
let portraitFile = null;
if (!singleAlbum) {
  for (const f of topImages) {
    if (/^(profile|portrait|about|me)$/i.test(path.parse(f).name)) portraitFile = path.join(IN, f);
    else console.log(`(ignored loose file ${f} - put it inside an album folder to show it)`);
  }
}

// Folder names: an optional number prefix sets the menu order and is hidden ("01 Formula Student")
const cleanName = (n) => n.replace(/^\d+[\s._-]+/, '').trim();
const albumSlugFor = (n) => (/^home[\s_-]*(page)?$/i.test(cleanName(n)) ? 'home' : slugify(cleanName(n)));
// An album folder whose own name says film (BW Film, Colour film, 35mm...) makes all its photos film
const FILM_ALBUM = /\bfilm\b|\b35mm\b|\b120\b|analog/i;

// Gather jobs
const jobs = [];
let rawSkipped = 0;
for (const [folder, albumDir] of albumRoots) {
  for (const file of walk(albumDir).sort()) {
    const ext = path.extname(file).toLowerCase();
    if (!EXT.has(ext)) { if (/\.(nef|cr2|cr3|arw|raf|dng|orf|rw2)$/i.test(file)) rawSkipped++; continue; }
    const segs = path.relative(albumDir, path.dirname(file)).split(path.sep).filter(Boolean);
    const filmIdx = segs.findIndex((s) => FILM_WORD.test(s) || STOCK_WORD.test(s));
    let medium = 'digital', stock = '';
    if (FILM_ALBUM.test(folder) || STOCK_WORD.test(folder)) {
      medium = 'film';
      const stockSeg = [folder, ...segs].find((s) => STOCK_WORD.test(s));
      stock = stockSeg ? titleCase(cleanName(stockSeg)) : '';
    } else if (filmIdx >= 0) {
      medium = 'film';
      const stockSeg = segs.slice(filmIdx).find((s) => STOCK_WORD.test(s));
      stock = stockSeg ? titleCase(stockSeg) : '';
    }
    jobs.push({ folder, file, segs, medium, stock });
  }
}
if (!jobs.length) {
  console.log(`No photos found in ${IN}.`);
  if (rawSkipped) console.log(`${rawSkipped} RAW files were skipped - export JPEGs from Lightroom first.`);
  const exts = {};
  for (const f of walk(IN)) { const e = path.extname(f).toLowerCase() || '(none)'; exts[e] = (exts[e] ?? 0) + 1; }
  console.log('File types found:', Object.keys(exts).length ? exts : 'none');
  process.exit(SYNC ? 1 : 0);
}

// First real batch: drop the placeholder sample entries
const before = manifest.length;
for (let i = manifest.length - 1; i >= 0; i--) if (manifest[i].file.startsWith('sample/')) manifest.splice(i, 1);
if (manifest.length < before) console.log(`Removed ${before - manifest.length} placeholder entries.\n`);

const existing = new Set(manifest.map((p) => p.id));
const albumBySlug = new Map(albums.map((a) => [a.slug, a]));
let added = 0, skipped = 0;
const newAlbums = [];
const scanned = new Set();

const folderOrder = [];
for (const { folder, file, segs, medium, stock } of jobs) {
  const slug = albumSlugFor(folder);
  if (!folderOrder.includes(slug)) folderOrder.push(slug);
  if (!albumBySlug.has(slug)) {
    const isHome = slug === 'home';
    const album = { slug, title: cleanName(folder), group: isHome ? 'home' : 'photo', description: '' };
    const firstVideo = albums.findIndex((a) => a.group === 'video');
    albums.splice(firstVideo < 0 ? albums.length : firstVideo, 0, album);
    albumBySlug.set(slug, album);
    newAlbums.push(folder);
  }

  // Unique name built from sub-folders + original filename, so DSC_0001 in two folders can't clash
  const name = slugify([...segs, path.parse(file).name].join('-'));
  const id = `${slug}--${name}`;
  scanned.add(id);
  if (existing.has(id)) {
    // Already on the site. If its folder now says film, update the entry (no re-upload needed).
    const e = manifest.find((p) => p.id === id);
    if (medium === 'film' && e.medium !== 'film') {
      const ratio = Math.max(e.w, e.h) / Math.min(e.w, e.h);
      Object.assign(e, { medium: 'film', format: ratio < 1.4 ? '120' : '35mm', stock: e.stock || stock, camera: e.camera ?? '' });
      if (!e.camera && e.format === '35mm') e.camera = FILM_CAMERA;
    }
    skipped++;
    continue;
  }

  const rel = `${slug}/${name}.jpg`;
  const dest = path.join(OUT, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  let info;
  try {
    info = await sharp(file)
      .rotate()
      .resize({ width: MAX_EDGE, height: MAX_EDGE, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: QUALITY, mozjpeg: true })
      .toFile(dest);
  } catch (e) {
    console.warn(`!!  could not read ${file}: ${e.message}`);
    continue;
  }

  const entry = { id, file: rel, w: info.width, h: info.height, album: slug, tags: [], medium, title: '', featured: false };
  if (medium === 'film') {
    const ratio = Math.max(info.width, info.height) / Math.min(info.width, info.height);
    entry.format = ratio < 1.4 ? '120' : '35mm';
    entry.stock = stock;
    entry.camera = entry.format === '35mm' ? FILM_CAMERA : '';
  }
  manifest.push(entry);
  existing.add(id);
  added++;
  console.log(`ok  ${rel}${medium === 'film' ? `  [film ${entry.format}${stock ? ', ' + stock : ''}]` : ''}`);
}

// About page photo (a loose "profile.jpg" next to the album folders)
if (portraitFile) {
  fs.mkdirSync(OUT, { recursive: true });
  await sharp(portraitFile).rotate()
    .resize({ width: 1400, height: 1400, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: QUALITY, mozjpeg: true })
    .toFile(path.join(OUT, 'profile.jpg'));
  const site = JSON.parse(fs.readFileSync(SITE, 'utf8'));
  if (site.portrait !== 'profile.jpg') {
    site.portrait = 'profile.jpg';
    fs.writeFileSync(SITE, JSON.stringify(site, null, 2) + '\n');
  }
  console.log(`About page photo: ${path.basename(portraitFile)}`);
}

// --sync: anything on the site that is no longer in the folders gets removed
let removed = [];
if (SYNC) {
  const inSlug = /^home[\s_-]*(page)?$/i.test(inName.trim()) ? 'home' : slugify(inName);
  const scopeAlbums = singleAlbum ? new Set([inSlug]) : null; // null = every photo album
  const inScope = (p) =>
    p.type !== 'video' && !p.video && !p.embed && !p.file.startsWith('sample/') &&
    (scopeAlbums ? scopeAlbums.has(p.album) : true);
  const scope = manifest.filter(inScope);
  removed = scope.filter((p) => !scanned.has(p.id));

  if (removed.length) {
    console.log(`\n${removed.length} photo(s) are on the site but no longer in ${IN}:`);
    removed.slice(0, 15).forEach((p) => console.log(`  -  ${p.file}`));
    if (removed.length > 15) console.log(`  ... and ${removed.length - 15} more`);

    const big = removed.length > 20 || removed.length > scope.length * 0.3;
    if (big && !YES) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const answer = await rl.question(`\nRemove these ${removed.length} from the site AND delete them from R2? Type yes to continue: `);
      rl.close();
      if (answer.trim().toLowerCase() !== 'yes') {
        console.log('Nothing removed. (New photos were still added.)');
        removed = [];
      }
    }
  }

  if (removed.length) {
    const gone = new Set(removed.map((p) => p.id));
    for (let i = manifest.length - 1; i >= 0; i--) if (gone.has(manifest[i].id)) manifest.splice(i, 1);
    for (const p of removed) fs.rmSync(path.join(OUT, p.file), { force: true });
    const pending = fs.existsSync(PENDING) ? JSON.parse(fs.readFileSync(PENDING, 'utf8')) : [];
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(PENDING, JSON.stringify([...new Set([...pending, ...removed.map((p) => p.file)])], null, 2));
  }
}

fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2) + '\n');

// Full sync: the photo albums are exactly your folders, in folder order. Video albums are kept.
if (SYNC && !singleAlbum) {
  const used = new Set(manifest.map((p) => p.album));
  const titles = new Map(jobs.map((j) => [albumSlugFor(j.folder), cleanName(j.folder)]));
  const photoAlbums = folderOrder.filter((sl) => sl !== 'home')
    .map((sl) => ({ ...albumBySlug.get(sl), title: titles.get(sl), group: 'photo' }));
  const rest = albums.filter((a) => a.group === 'video' || (a.group === 'home' && used.has('home')));
  albums.length = 0;
  albums.push(...photoAlbums, ...rest);
}
fs.writeFileSync(ALBUMS, JSON.stringify(albums, null, 2) + '\n');

console.log(`\n${added} photos added, ${skipped} already on the site${SYNC ? `, ${removed.length} removed` : ''}.`);
if (newAlbums.length) console.log(`New albums: ${newAlbums.join(', ')}`);
if (rawSkipped) console.log(`${rawSkipped} RAW files skipped - export JPEGs from Lightroom for those.`);
if (!SYNC) console.log('Next: npm run upload');
