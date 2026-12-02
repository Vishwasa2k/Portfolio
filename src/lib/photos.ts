import photosData from '../data/photos.json';
import albumsData from '../data/albums.json';
import site from '../data/site.json';

export type Medium = 'film' | 'digital';

/** One item in an album: a photo, or a video (file = its thumbnail/poster image). */
export interface Photo {
  id: string;
  type?: 'photo' | 'video';
  file: string;
  w: number;
  h: number;
  album: string;
  tags: string[];
  medium?: Medium;
  title?: string;
  format?: string;
  stock?: string;
  camera?: string;
  featured?: boolean;
  /** Video file in your R2 bucket, e.g. "renders/porsche.mp4" */
  video?: string;
  /** Or a YouTube / Vimeo link */
  embed?: string;
  /** Sort key: the original file name (set by the photo sync) */
  order?: string;
}

export interface Album {
  slug: string;
  title: string;
  /** photo = Photography page; design (or old 'video') = Design & Motion page; home = hidden */
  group: 'photo' | 'design' | 'video' | 'home';
  /** Optional short line under the title on the album tile */
  subtitle?: string;
  description?: string;
  cover?: string;
}

export const photos = photosData as Photo[];
export const albums = albumsData as Album[];

/** Where photos are served from: PUBLIC_IMAGE_BASE if set, otherwise "imageBase" in site.json. */
const base = (import.meta.env.PUBLIC_IMAGE_BASE || (site as Record<string, string>).imageBase || '').replace(/\/$/, '');

export const imageUrl = (file: string) =>
  /^https?:\/\//.test(file) || file.startsWith('/') ? file : `${base}/${file.replace(/^\//, '')}`;

export const isVideo = (p: Photo) => p.type === 'video' || !!p.video || !!p.embed;
export const isFilm = (p: Photo) => !isVideo(p) && p.medium === 'film';

/** An item belongs to its primary album and to any album listed in tags. */
const isCover = (p: Photo) => p.order === 'cover' || /--cover$/.test(p.id);
const byName = (a: Photo, b: Photo) =>
  Number(isCover(b)) - Number(isCover(a)) ||
  (a.order ?? a.id).localeCompare(b.order ?? b.id, undefined, { numeric: true, sensitivity: 'base' });

/** Items in an album: the "cover" photo first, then by file name (01_, 02_... works across Film sub-folders). */
export const photosInAlbum = (slug: string) =>
  photos.filter((p) => p.album === slug || p.tags.includes(slug)).sort(byName);

/** Albums that have at least one photo or video (empty ones stay out of the menu). */
export const visibleAlbums = () =>
  albums.filter((a) => a.group !== 'home' && photosInAlbum(a.slug).length > 0);

export type Section = 'photo' | 'design';
export const sectionOf = (a: Album): Section => (a.group === 'design' || a.group === 'video' ? 'design' : 'photo');

/** Albums for a page, in menu order. Design & Motion also lists empty albums (shown as "coming soon"). */
export const albumsFor = (section: Section) =>
  albums.filter((a) => a.group !== 'home' && sectionOf(a) === section &&
    (section === 'design' || photosInAlbum(a.slug).length > 0));

/** Tile image: a file named "cover" in the album folder, else album.cover, else the first item. */
export const coverFor = (album: Album) =>
  photosInAlbum(album.slug).find(isCover) ??
  photos.find((p) => p.id === album.cover) ?? photosInAlbum(album.slug)[0];

export const mediumLabel = (p: Photo) =>
  isFilm(p) ? (p.format ? p.format.toUpperCase() : 'FILM') : '';

export const captionFor = (p: Photo) =>
  isFilm(p) ? [p.stock, p.camera].filter(Boolean).join(' - ') : p.camera ?? '';

/** Turn a YouTube or Vimeo link into an autoplaying embed URL. */
export const embedUrl = (url: string) => {
  const yt = url.match(/(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/)|youtu\.be\/)([\w-]{11})/);
  if (yt) return `https://www.youtube-nocookie.com/embed/${yt[1]}?autoplay=1&rel=0`;
  const vm = url.match(/vimeo\.com\/(?:video\/)?(\d+)/);
  if (vm) return `https://player.vimeo.com/video/${vm[1]}?autoplay=1`;
  return url;
};

/**
 * Home page, in order of preference:
 * 1. photos from the "Home" folder (album slug "home"),
 * 2. otherwise photos marked "featured": true,
 * 3. otherwise every photo. Videos never show here.
 */
export const homePhotos = () => {
  const stills = photos.filter((p) => !isVideo(p));
  const home = stills.filter((p) => p.album === 'home');
  if (home.length) return home;
  const f = stills.filter((p) => p.featured);
  return f.length ? f : stills;
};
