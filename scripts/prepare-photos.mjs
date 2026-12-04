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
// Design & Motion: a folder called "Design" (or "Design & Motion") holds the albums for that page,
// one sub-folder each (Graphic Design, Videos, 3D Renders...). Besides images they can hold:
//   video files (.mp4 .webm .mov)         - a same-named image next to it is used as the thumbnail
//   YouTube/Vimeo shortcuts (.url files)  - drag the link from the browser into the folder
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
const VIDEO_EXT = new Set(['.mp4', '.webm', '.mov', '.m4v']);
const LINK_EXT = new Set(['.url', '.webloc']);
const PLACEHOLDER = '/video-placeholder.svg';
const DESIGN_DIR = /^(design|design\s*(&|and)\s*motion|motion\s*(&|and)\s*design)$/i;
const FILM_CAMERA = 'Nikon F3 + 50mm f/1.8'; // default camera for 35mm film; edit afterwards if different

// A folder counts as film if it is called film/analog/35mm/120, or names a film stock.
const FILM_WORD = /^(film|films|analog|analogue|35mm|120|medium[ -]?format)$/i;
const STOCK_WORD = /\b(portra|ektar|gold|ultramax|colorplus|kodacolor|ektachrome|tri-?x|t-?max|double-?x|cinestill|velvia|provia|superia|fujicolor|c200|acros|ilford|hp5|fp4|delta|kentmere|agfa|apx|vista|lomo|rollei|foma)\b/i; // whole words only, so 'Portraits' is not 'Portra'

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
const sortNames = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
const subDirs = (dir) => fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort(sortNames);
const designDir = singleAlbum ? null : topDirs.find((d) => DESIGN_DIR.test(d.replace(/^\d+[\s._-]+/, '').trim()));
const albumRoots = singleAlbum
  ? [[inName, IN, 'photo']]
  : topDirs.flatMap((d) => d === designDir
      ? subDirs(path.join(IN, d)).map((sd) => [sd, path.join(IN, d, sd), 'design'])
      : [[d, path.join(IN, d), 'photo']]);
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
const stem = (f) => path.join(path.dirname(f), path.parse(f).name).toLowerCase();
for (const [folder, albumDir, group] of albumRoots) {
  const files = walk(albumDir).sort();
  // images that share a name with a video or link are its thumbnail, not separate items
  const mediaStems = new Set(files.filter((f) => VIDEO_EXT.has(path.extname(f).toLowerCase()) || LINK_EXT.has(path.extname(f).toLowerCase())).map(stem));
  const posterFor = (f) => files.find((x) => EXT.has(path.extname(x).toLowerCase()) && stem(x) === stem(f)) ?? null;
  for (const file of files) {
    const ext = path.extname(file).toLowerCase();
    const kind = VIDEO_EXT.has(ext) ? 'video' : LINK_EXT.has(ext) ? 'link' : EXT.has(ext) ? 'image' : null;
    if (!kind) { if (/\.(nef|cr2|cr3|arw|raf|dng|orf|rw2)$/i.test(file)) rawSkipped++; continue; }
    if (kind === 'image' && mediaStems.has(stem(file))) continue;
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
    if (kind !== 'image' || group === 'design') { medium = 'digital'; stock = ''; }
    jobs.push({ folder, file, segs, medium, stock, kind, group, poster: kind === 'image' ? null : posterFor(file) });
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
for (const { folder, file, segs, medium, stock, kind, group, poster } of jobs) {
  let slug = albumSlugFor(folder);
  // a design album may not share a name with a photo album
  if (group === 'design' && jobs.some((j) => j.group === 'photo' && albumSlugFor(j.folder) === slug)) slug = `design-${slug}`;
  if (!folderOrder.includes(slug)) folderOrder.push(slug);
  if (!albumBySlug.has(slug)) {
    const isHome = slug === 'home';
    const album = { slug, title: cleanName(folder), group: isHome ? 'home' : group, description: '' };
    albums.push(album);
    albumBySlug.set(slug, album);
    newAlbums.push(folder);
  }

  // Unique name built from sub-folders + original filename, so DSC_0001 in two folders can't clash
  const name = slugify([...segs, path.parse(file).name].join('-'));
  const id = `${slug}--${name}`;
  scanned.add(id);
  const order = path.parse(file).name.toLowerCase();
  // A photo that has since become a video's or link's thumbnail (or the other way round) is redone from scratch
  const prev = existing.has(id) ? manifest.find((p) => p.id === id) : null;
  const prevIsMedia = !!prev && (prev.type === 'video' || !!prev.video || !!prev.embed);
  // ...and so is a video or link that has just been given its own thumbnail image
  const newThumb = prevIsMedia && kind !== 'image' && poster && !/-thumb\.jpg$/.test(prev.file);
  if (prev && ((kind !== 'image') !== prevIsMedia || newThumb)) {
    manifest.splice(manifest.indexOf(prev), 1);
    existing.delete(id);
  }
  if (existing.has(id)) {
    // Already on the site. If its folder now says film, update the entry (no re-upload needed).
    const e = manifest.find((p) => p.id === id);
    e.order = order;
    if (medium === 'film' && e.medium !== 'film') {
      const ratio = Math.max(e.w, e.h) / Math.min(e.w, e.h);
      Object.assign(e, { medium: 'film', format: ratio < 1.4 ? '120' : '35mm', stock: e.stock || stock, camera: e.camera ?? '' });
      if (!e.camera && e.format === '35mm') e.camera = FILM_CAMERA;
    } else if (medium === 'digital' && e.medium === 'film') {
      e.medium = 'digital'; delete e.format; delete e.stock; delete e.camera;
    } else if (medium === 'film' && stock && !e.stock) e.stock = stock;
    skipped++;
    continue;
  }

  if (kind !== 'image') {
    const entry = { id, type: 'video', file: PLACEHOLDER, w: 1600, h: 900, album: slug, tags: [], title: titleCase(path.parse(file).name.replace(/^\d+[\s._-]*/, '')), order };
    if (kind === 'video') {
      entry.video = `${slug}/${name}${path.extname(file).toLowerCase()}`;
      fs.mkdirSync(path.join(OUT, slug), { recursive: true });
      fs.copyFileSync(file, path.join(OUT, entry.video));
    } else {
      const text = fs.readFileSync(file, 'utf8');
      const url = (text.match(/^URL=(.+)$/m)?.[1] ?? text.match(/<string>(https?:[^<]+)<\/string>/)?.[1] ?? text.match(/https?:\/\/\S+/)?.[0] ?? '').trim();
      if (!url) { console.warn(`!!  no link found in ${file}`); continue; }
      entry.embed = url;
      const yt = url.match(/(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/)|youtu\.be\/)([\w-]{11})/);
      if (yt && !poster) Object.assign(entry, { file: `https://img.youtube.com/vi/${yt[1]}/hqdefault.jpg`, w: 480, h: 360 });
    }
    if (poster) {
      entry.file = `${slug}/${name}-thumb.jpg`;
      fs.mkdirSync(path.join(OUT, slug), { recursive: true });
      const info = await sharp(poster).rotate()
        .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: QUALITY, mozjpeg: true }).toFile(path.join(OUT, entry.file));
      Object.assign(entry, { w: info.width, h: info.height });
    } else if (entry.file === PLACEHOLDER) {
      console.log(`    (tip: put an image called "${path.parse(file).name}.jpg" next to ${path.basename(file)} to use as its thumbnail)`);
    }
    manifest.push(entry);
    existing.add(id);
    added++;
    console.log(`ok  ${entry.video ?? entry.embed}  [${kind}]`);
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

  const entry = { id, file: rel, w: info.width, h: info.height, album: slug, tags: [], medium, title: '', featured: false, order };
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
  // Full sync manages photo albums (and Design & Motion only when a Design folder exists)
  const groupOf = (slug) => albumBySlug.get(slug)?.group ?? 'photo';
  const managed = (p) => {
    const g = groupOf(p.album);
    return g === 'design' || g === 'video' ? !!designDir : true;
  };
  const inScope = (p) =>
    !p.file.startsWith('sample/') && (scopeAlbums ? scopeAlbums.has(p.album) : managed(p));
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
    const keysOf = (p) => [p.file, p.video].filter((k) => k && !/^(https?:)?\//.test(k));
    for (const p of removed) for (const k of keysOf(p)) fs.rmSync(path.join(OUT, k), { force: true });
    const pending = fs.existsSync(PENDING) ? JSON.parse(fs.readFileSync(PENDING, 'utf8')) : [];
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(PENDING, JSON.stringify([...new Set([...pending, ...removed.flatMap(keysOf)])], null, 2));
  }
}

fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2) + '\n');

// Full sync: the albums are exactly your folders, in folder order.
// Design & Motion albums follow the Design folder if there is one; otherwise they're left as they are.
if (SYNC && !singleAlbum) {
  const used = new Set(manifest.map((p) => p.album));
  const titles = new Map();
  for (const j of jobs) {
    let sl = albumSlugFor(j.folder);
    if (j.group === 'design' && jobs.some((k) => k.group === 'photo' && albumSlugFor(k.folder) === sl)) sl = `design-${sl}`;
    titles.set(sl, [cleanName(j.folder), j.group]);
  }
  const fromFolders = (g) => folderOrder.filter((sl) => sl !== 'home' && titles.get(sl)?.[1] === g)
    .map((sl) => ({ ...albumBySlug.get(sl), title: titles.get(sl)[0], group: g }));
  const design = designDir ? fromFolders('design') : albums.filter((a) => a.group === 'design' || a.group === 'video');
  const home = albums.filter((a) => a.group === 'home' && used.has('home'));
  albums.length = 0;
  albums.push(...fromFolders('photo'), ...design, ...home);
}
fs.writeFileSync(ALBUMS, JSON.stringify(albums, null, 2) + '\n');

console.log(`\n${added} photos added, ${skipped} already on the site${SYNC ? `, ${removed.length} removed` : ''}.`);
if (newAlbums.length) console.log(`New albums: ${newAlbums.join(', ')}`);
if (rawSkipped) console.log(`${rawSkipped} RAW files skipped - export JPEGs from Lightroom for those.`);
if (!SYNC) console.log('Next: npm run upload');
