// Acesso à API pública do Deezer. SÓ roda no servidor (rotas /api/deezer/*):
// o Deezer bloqueia chamadas diretas do navegador por CORS.
import "server-only";
import { versesFor } from "./lyrics";
import { mbYear, recordingsByIsrc, searchRecordings } from "./musicbrainz";
import { adminRpc } from "./bibliotecaServer";
import { supabaseServer } from "./supabaseServer";
import type { ArtistLevel, MusicSource, PickedTrack, SourceRef, TrackMeta } from "./types";

const API = "https://api.deezer.com";

/** Playlists prontas. IDs conferidos na API (GET /playlist/{id}). */
export const PRESETS: Record<string, { playlistId: string; label: string }> = {
  // "Top Brasil" — Deezer Charts, 100 faixas
  top_brasil: { playlistId: "1111141961", label: "Top Brasil" },
};

type DzArtist = { id: number; name: string; picture_medium?: string; nb_fan?: number };
type DzTrack = {
  id: number;
  readable?: boolean;
  title: string;
  title_short?: string;
  title_version?: string;
  isrc?: string;
  duration?: number;
  preview?: string;
  artist: DzArtist;
  contributors?: DzArtist[];
  album?: { id?: number; title?: string; cover_medium?: string; cover_big?: string };
};
type DzAlbum = {
  id?: number;
  title?: string;
  record_type?: string;
  release_date?: string;
  genres?: { data?: { name?: string }[] };
  artist?: { id?: number; name?: string };
};

type DzList<T> = { data?: T[]; next?: string; total?: number; error?: { message: string } };

async function dz<T>(pathOrUrl: string): Promise<T> {
  const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${API}${pathOrUrl}`;
  const res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`Deezer respondeu ${res.status}`);
  const json = (await res.json()) as T & { error?: { message?: string } };
  if (json && typeof json === "object" && "error" in json && json.error) {
    throw new Error(`Deezer: ${json.error.message ?? "erro"}`);
  }
  return json;
}

/** Extrai o ID de um link de playlist (deezer.com/.../playlist/ID ou link curto). */
export async function resolvePlaylistId(input: string): Promise<string> {
  const text = input.trim();
  if (/^\d{3,}$/.test(text)) return text;
  const direct = text.match(/deezer\.com\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?playlist\/(\d+)/i);
  if (direct) return direct[1];

  let url: URL;
  try {
    url = new URL(text.startsWith("http") ? text : `https://${text}`);
  } catch {
    throw new Error("Link inválido");
  }
  const allowed = ["link.deezer.com", "deezer.page.link", "dzr.page.link", "www.deezer.com", "deezer.com"];
  if (!allowed.includes(url.hostname)) throw new Error("Esse link não é do Deezer");

  // link curto: segue o redirecionamento e procura o ID na URL final ou no HTML
  const res = await fetch(url, { redirect: "follow", cache: "no-store", signal: AbortSignal.timeout(10000) });
  const found = res.url.match(/playlist\/(\d+)/);
  if (found) return found[1];
  const body = await res.text().catch(() => "");
  const inBody = body.match(/deezer\.com\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?playlist\/(\d+)/i);
  if (inBody) return inBody[1];
  throw new Error("Não achei uma playlist nesse link");
}

export async function getPlaylistInfo(id: string) {
  const p = await dz<{ id: number; title: string; nb_tracks: number; picture_medium?: string; public?: boolean }>(
    `/playlist/${id}`,
  );
  return { id: String(p.id), title: p.title, nbTracks: p.nb_tracks, picture: p.picture_medium ?? null };
}

export async function searchArtists(q: string) {
  const r = await dz<DzList<DzArtist>>(`/search/artist?q=${encodeURIComponent(q)}&limit=8`);
  // a busca do Deezer às vezes põe homônimos pequenos na frente: ordena por fãs
  return (r.data ?? [])
    .map((a) => ({ id: String(a.id), name: a.name, picture: a.picture_medium ?? null, fans: a.nb_fan ?? 0 }))
    .sort((a, b) => b.fans - a.fans);
}

async function getPlaylistTracks(id: string, max = 400): Promise<DzTrack[]> {
  const out: DzTrack[] = [];
  let next: string | undefined = `/playlist/${id}/tracks?limit=100&index=0`;
  while (next && out.length < max) {
    const page: DzList<DzTrack> = await dz<DzList<DzTrack>>(next);
    out.push(...(page.data ?? []));
    next = page.next;
  }
  return out;
}

/**
 * Fonte "artista": conjunto de onde as músicas são sorteadas.
 *  - head = quantas do começo da lista entram no sorteio; o resto fica na ordem
 *    (só entra se faltar música depois dos filtros: "completa com as seguintes do top").
 */
type SourcePool = { tracks: DzTrack[]; head: number };

/** Nível de popularidade: Sucessos = top 15, Conhecidas = top 50, Fã = catálogo inteiro. */
const LEVEL_HEAD: Record<ArtistLevel, number> = { hits: 15, known: 50, fan: Infinity };
/** Fã de carteirinha: no máximo 20 álbuns/singles consultados. */
const FAN_MAX_ALBUMS = 20;

type DzAlbumItem = { id: number; title?: string; record_type?: string; cover_medium?: string; cover_big?: string };

async function getArtistTracks(id: string, level: ArtistLevel): Promise<SourcePool> {
  if (level !== "fan") {
    // top 100 em ordem de popularidade: sorteia entre as N primeiras, as demais completam
    const r = await dz<DzList<DzTrack>>(`/artist/${id}/top?limit=100`);
    return { tracks: r.data ?? [], head: LEVEL_HEAD[level] };
  }
  // catálogo: álbuns, singles e EPs do artista (sem coletâneas), até 20, sorteados
  const list = await dz<DzList<DzAlbumItem>>(`/artist/${id}/albums?limit=100`);
  const albums = shuffle((list.data ?? []).filter((a) => a.record_type !== "compile")).slice(0, FAN_MAX_ALBUMS);
  const perAlbum = await Promise.all(
    albums.map(async (a) => {
      const t = await dz<DzList<DzTrack>>(`/album/${a.id}/tracks?limit=100`).catch(() => ({ data: [] }) as DzList<DzTrack>);
      // as faixas do álbum não trazem o álbum: completa (capa, título, id)
      return (t.data ?? []).map((x) => ({ ...x, album: { id: a.id, title: a.title, cover_medium: a.cover_medium, cover_big: a.cover_big } }));
    }),
  );
  return { tracks: perAlbum.flat(), head: Infinity };
}

export async function getTrack(id: string) {
  const t = await dz<DzTrack>(`/track/${id}`);
  const artists = [t.artist?.name, ...(t.contributors ?? []).map((c) => c.name)].filter(Boolean) as string[];
  return {
    id: String(t.id),
    preview: t.preview || null,
    title: t.title,
    titleShort: t.title_short ?? t.title,
    duration: t.duration,
    cover: t.album?.cover_medium ?? null,
    artist: t.artist?.name ?? "",
    artists: [...new Set(artists)],
  };
}

const norm = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, "")
    .replace(/\s+-\s+.*$/, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

// ---------------------------------------------------------------------
// Filtro de versões (ao vivo, acústico, remix, karaokê, cover, regravação…)
// ---------------------------------------------------------------------
/** Minúsculas, sem acentos, pontuação vira espaço. */
const fold = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

const VERSION_WORDS_RE =
  /\b(ao vivo|live|acustico|acoustic|unplugged|remix|mix|karaoke|instrumental|cover|tributo|tribute|versao|version|regravacao|re ?recorded|sped up|slowed)\b/;
/**
 * "Version" que não é outra gravação: edições do mesmo álbum ("Fearless
 * (International Version)", "Deluxe Version"…) e remasters ("Versão Remasterizada").
 */
const SAME_RECORDING_RE =
  /\b(deluxe|super deluxe|international|expanded|bonus tracks?|special|standard|explicit|clean|edited|album|original|single|radio|anniversary|remaster\w*)( edition)? (version|versao)\b|\b(versao|version) (remaster\w*|original|do album|deluxe)\b/g;
const VERSION_RE = { test: (text: string) => VERSION_WORDS_RE.test(text.replace(SAME_RECORDING_RE, " ")) };

/**
 * Trecho do título que indica a versão: o que está entre parênteses/colchetes,
 * depois de " - " e o title_version do Deezer. (Assim "Live Forever" não cai.)
 */
function titleVersionText(t: Pick<DzTrack, "title" | "title_version">) {
  const title = t.title ?? "";
  const bits = [...title.matchAll(/\(([^)]*)\)|\[([^\]]*)\]/g)].map((m) => m[1] ?? m[2] ?? "");
  const dash = title.match(/\s[-–—]\s(.*)$/);
  if (dash) bits.push(dash[1]);
  if (t.title_version) bits.push(t.title_version);
  return fold(bits.join(" "));
}

/** Título do álbum sem o nome da própria música (o single "Live Forever" não conta como ao vivo). */
function albumVersionText(albumTitle: string | undefined, trackTitle: string) {
  const a = fold(albumTitle ?? "");
  const t = fold(trackTitle);
  return t && a.startsWith(t) ? a.slice(t.length) : a;
}

const versionText = (t: DzTrack) =>
  `${titleVersionText(t)} | ${albumVersionText(t.album?.title, t.title_short ?? t.title)}`;
/** Faixa é outra versão (ao vivo, remix, cover…)? */
export const isOtherVersion = (t: DzTrack) => VERSION_RE.test(versionText(t));

/** Álbuns já consultados (record_type, data, gênero). Compartilhado entre as rotas. */
const albumCache = new Map<number, Promise<DzAlbum | null>>();
function getAlbum(id: number | undefined): Promise<DzAlbum | null> {
  if (!id) return Promise.resolve(null);
  let p = albumCache.get(id);
  if (!p) {
    p = dz<DzAlbum>(`/album/${id}`).catch(() => null);
    albumCache.set(id, p);
    // falhou (ex.: limite de pedidos do Deezer): não guarda, tenta de novo na próxima
    p.then((a) => a || albumCache.delete(id));
    if (albumCache.size > 3000) albumCache.delete(albumCache.keys().next().value!);
  }
  return p;
}

const VARIOUS_ARTISTS_ID = 5080;
const isCompilationAlbum = (a: DzAlbum | null) =>
  !!a &&
  (a.record_type === "compile" || a.artist?.id === VARIOUS_ARTISTS_ID || /various artists|v[aá]rios artistas/i.test(a.artist?.name ?? ""));

function yearOf(date: string | undefined) {
  const y = Number((date ?? "").slice(0, 4));
  return y >= 1900 && y <= new Date().getFullYear() + 1 ? y : null;
}
/**
 * Ano de um álbum. O Deezer costuma guardar a data do relançamento digital
 * (remaster), então um ano escrito no título ("Roberto Carlos 1971
 * Remasterizado") vale se for mais antigo. Remasters contam no menor ano:
 * nunca são mais antigos que o original, então só podem ajudar.
 */
function albumYear(a: DzAlbum) {
  const date = yearOf(a.release_date);
  const inTitle = [...(a.title ?? "").matchAll(/\b(19\d\d|20\d\d)\b/g)].map((m) => Number(m[1]));
  const all = [date, ...inTitle.filter((y) => !date || y <= date)].filter((y): y is number => !!y);
  return all.length ? Math.min(...all) : null;
}
const genreOf =(a: DzAlbum | null) =>
  a?.genres?.data?.map((g) => g.name?.trim()).find((g) => g && g.toLowerCase() !== "all") ?? null;

// ---------------------------------------------------------------------
// Dica "Gênero e ano" do Leilão: ano ORIGINAL da música
// ---------------------------------------------------------------------
const metaCache = new Map<string, Promise<TrackMeta>>();

/**
 * Ano original da música = o MENOR entre:
 *  - MusicBrainz pelo ISRC da faixa (a gravação exata; remasters costumam
 *    apontar para a gravação original, com a data de 1º lançamento);
 *  - MusicBrainz por título + artista (gravações de estúdio do mesmo artista);
 *  - Deezer: álbuns/singles com a mesma música do mesmo artista principal,
 *    sem coletâneas e sem outras versões (ao vivo, remix…).
 * Sem resultado confiável -> year null (a rodada usa a dica "Artista").
 */
export function getAuctionMeta(id: string): Promise<TrackMeta> {
  let p = metaCache.get(id);
  if (!p) {
    p = computeAuctionMeta(id);
    p.catch(() => metaCache.delete(id));
    metaCache.set(id, p);
    if (metaCache.size > 500) metaCache.delete(metaCache.keys().next().value!);
  }
  return p;
}

async function computeAuctionMeta(id: string): Promise<TrackMeta> {
  const t = await dz<DzTrack>(`/track/${id}`);
  const own = await getAlbum(t.album?.id);
  const name = t.artist?.name ?? "";
  const short = t.title_short ?? t.title;
  const mbYearP = musicBrainzYear(t.isrc, short, name); // em paralelo com o Deezer
  const q = `artist:"${name.replace(/"/g, "")}" track:"${short.replace(/"/g, "")}"`;
  const search = (query: string) =>
    dz<DzList<DzTrack>>(`/search/track?q=${encodeURIComponent(query)}&limit=50`).catch(() => ({ data: [] }) as DzList<DzTrack>);
  // a busca avançada (artist:"" track:"") do Deezer tem voltado vazia: busca simples
  // "artista música" primeiro (o filtro abaixo garante título e artista iguais)
  let found = await search(`${name} ${short}`);
  if (!found.data?.length) found = await search(q);

  // mesma música (título normalizado) do mesmo artista principal, versão "normal"
  const key = norm(short);
  const artistKey = norm(name);
  const same = (found.data ?? []).filter(
    (x) =>
      norm(x.title_short ?? x.title) === key &&
      (x.artist?.id === t.artist?.id || norm(x.artist?.name ?? "") === artistKey) &&
      !isOtherVersion(x),
  );
  const albumIds = [...new Set(same.map((x) => x.album?.id).filter((v): v is number => !!v))].slice(0, 12);
  const albums = (await Promise.all(albumIds.map(getAlbum))).filter(
    (a): a is DzAlbum =>
      !!a && !isCompilationAlbum(a) && !VERSION_RE.test(albumVersionText(a.title, short)),
  );
  const dated = albums
    .map((a) => ({ a, year: albumYear(a) }))
    .filter((x): x is { a: DzAlbum; year: number } => x.year !== null)
    .sort((x, y) => x.year - y.year);
  // MusicBrainz lento/fora do ar: no máximo 8 s de espera (a TV desiste em 12 s)
  const mbYearOrNull = await Promise.race([mbYearP, new Promise<null>((r) => setTimeout(() => r(null), 8000))]);
  const years = [dated[0]?.year ?? null, mbYearOrNull].filter((y): y is number => y !== null);
  const year = years.length ? Math.min(...years) : null;
  // gênero: o do álbum da faixa (se não for coletânea); senão o do lançamento mais antigo
  const genre = (!isCompilationAlbum(own) ? genreOf(own) : null) ?? dated.map((x) => genreOf(x.a)).find(Boolean) ?? null;
  return { genre, year, compilation: false, track_year: yearOf(own?.release_date) };
}

/** Gravação ao vivo/acústica/cover pelo ISRC: não é a original. ("international mix" vale.) */
const MB_LIVE_RE = /\b(live|ao vivo|acoustic|acustico|unplugged|cover|karaoke|instrumental|re ?recorded|demo)\b/;

/** Menor ano de 1º lançamento no MusicBrainz (null se não achou nada confiável). */
async function musicBrainzYear(isrc: string | undefined, title: string, artist: string): Promise<number | null> {
  const [byIsrc, bySearch] = await Promise.all([isrc ? recordingsByIsrc(isrc) : [], searchRecordings(title, artist)]);
  const key = norm(title);
  const artistKey = norm(artist);
  const fromIsrc = byIsrc.filter((r) => !MB_LIVE_RE.test(fold(r.disambiguation ?? "")));
  const fromSearch = bySearch.filter(
    (r) =>
      !r.video &&
      norm(r.title) === key &&
      !VERSION_RE.test(titleVersionText({ title: r.title })) &&
      !VERSION_RE.test(fold(r.disambiguation ?? "")) &&
      (r["artist-credit"] ?? []).some((c) => norm(c.name) === artistKey || norm(c.artist?.name ?? "") === artistKey),
  );
  const years = [...fromIsrc, ...fromSearch].map(mbYear).filter((y): y is number => y !== null);
  return years.length ? Math.min(...years) : null;
}

function shuffle<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function toPicked(t: DzTrack, source?: SourceRef): PickedTrack {
  return {
    ...(source ? { source } : {}),
    deezer_id: t.id,
    title: t.title,
    title_short: t.title_short ?? t.title,
    artist: t.artist?.name ?? "?",
    artists: [t.artist?.name ?? "?"],
    cover: t.album?.cover_big ?? t.album?.cover_medium ?? null,
    album: t.album?.title ?? null,
    album_id: t.album?.id ?? null,
    artist_id: t.artist?.id || null, // 0 = desconhecido (músicas do cache sem o ID)
  };
}

/** Dados guardados de cada música do cache (npl_stems_cache.meta). */
type CachedMeta = {
  title: string;
  title_short?: string;
  artist: string;
  artist_id?: number;
  album?: string;
  album_id?: number;
  cover?: string;
  duration?: number;
};
/** Músicas sem dados (pedidas antes da 022): no máximo tantas consultas ao Deezer por vez. */
const CACHE_META_LOOKUPS = 60;

/**
 * Fonte "Músicas já preparadas": todas as músicas do cache dos Instrumentos.
 * Os dados vêm do banco; as que ainda não têm são buscadas no Deezer e
 * gravadas (npl_stems_fill_meta), para não consultar de novo.
 */
async function getCachedTracks(collection?: string): Promise<DzTrack[]> {
  const sb = supabaseServer();
  const { data, error } = await sb.rpc("npl_stems_cached", collection ? { p_collection: collection } : {});
  if (error) throw new Error(`cache dos instrumentos: ${error.message}`);
  const rows = ((data ?? []) as { deezer_id: number; meta: CachedMeta | null }[]).map((r) => ({ ...r, deezer_id: Number(r.deezer_id) }));
  await completeCacheMeta(rows);
  return rows
    .filter((r): r is { deezer_id: number; meta: CachedMeta } => !!r.meta)
    .map((r) => ({
      id: r.deezer_id,
      readable: true,
      title: r.meta.title,
      title_short: r.meta.title_short ?? r.meta.title,
      duration: r.meta.duration,
      preview: "cache", // o jogo busca a prévia atualizada na hora de tocar
      artist: { id: r.meta.artist_id ?? 0, name: r.meta.artist },
      album: { id: r.meta.album_id, title: r.meta.album, cover_big: r.meta.cover },
    }));
}

/**
 * Músicas do cache sem dados (pedidas antes da 022): busca no Deezer (no
 * máximo CACHE_META_LOOKUPS por vez), completa as linhas e grava no banco.
 * Usado pela fonte do cache e pela biblioteca.
 */
export async function completeCacheMeta(rows: { deezer_id: number; meta: CachedMeta | null }[]) {
  const missing = rows.filter((r) => !r.meta).slice(0, CACHE_META_LOOKUPS);
  if (missing.length) {
    const found: (PickedTrack & { duration?: number })[] = [];
    for (let i = 0; i < missing.length; i += 6) {
      const got = await Promise.all(missing.slice(i, i + 6).map((r) => dz<DzTrack>(`/track/${r.deezer_id}`).catch(() => null)));
      for (const t of got) if (t?.id) found.push({ ...toPicked(t), duration: t.duration });
    }
    const byId = new Map(found.map((t) => [t.deezer_id, t]));
    for (const r of missing) {
      const t = byId.get(r.deezer_id);
      if (t)
        r.meta = {
          title: t.title,
          title_short: t.title_short,
          artist: t.artist,
          artist_id: t.artist_id ?? undefined,
          album: t.album ?? undefined,
          album_id: t.album_id ?? undefined,
          cover: t.cover ?? undefined,
          duration: t.duration,
        };
    }
    // só o servidor grava (service_role): a chave pública não chama mais npl_stems_fill_meta
    if (found.length && process.env.SUPABASE_SERVICE_ROLE_KEY)
      await adminRpc("npl_stems_fill_meta", { p_tracks: found }).catch(() => {});
  }
}

async function loadSource(src: MusicSource): Promise<SourcePool> {
  if (src.type === "cache") return { tracks: await getCachedTracks(), head: Infinity };
  if (src.type === "collection") {
    if (!/^[0-9a-f-]{36}$/i.test(src.id)) throw new Error("Coleção inválida");
    return { tracks: await getCachedTracks(src.id), head: Infinity };
  }
  if (src.type === "preset") {
    const preset = PRESETS[src.id];
    if (!preset) throw new Error(`Playlist pronta desconhecida: ${src.id}`);
    return { tracks: await getPlaylistTracks(preset.playlistId), head: Infinity };
  }
  if (src.type === "playlist") return { tracks: await getPlaylistTracks(src.id), head: Infinity };
  if (src.type === "artist") {
    const level: ArtistLevel = src.level === "hits" || src.level === "fan" ? src.level : "known";
    return getArtistTracks(src.id, level);
  }
  throw new Error("Fonte desconhecida");
}

/** Limite de músicas consultadas na LRCLIB por lista (para não demorar demais). */
const MAX_LYRICS_LOOKUPS = 220;
/** Consultas de letra em paralelo (a LRCLIB é gratuita: sem exagero). */
const LYRICS_PARALLEL = 12;

/** Promise.all com no máximo n ao mesmo tempo. */
async function mapLimit<T, R>(items: T[], n: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

/** Gêneros consultados por sorteio (álbuns no Deezer; ficam no cache de álbuns). */
const GENRE_LOOKUPS = 100;
/** Álbuns consultados em paralelo (o Deezer limita ~50 pedidos a cada 5 s). */
const GENRE_PARALLEL = 6;
/** Mesmo artista: no mínimo tantas músicas entre uma e outra (ou todos os artistas antes, se forem menos). */
const ARTIST_GAP = 5;

/** Chave da fonte no histórico: "type:id" (ex.: "playlist:1111141961"). */
export const sourceKey = (s: Pick<MusicSource, "type" | "id">) => `${s.type}:${s.id}`;

/** Tocadas nos últimos 30 dias, por fonte: "type:id" -> (deezer_id -> quando, ms). */
async function recentPlays(keys: string[]): Promise<Map<string, Map<number, number>>> {
  const out = new Map<string, Map<number, number>>();
  if (!keys.length) return out;
  try {
    const { data, error } = await supabaseServer().rpc("npl_historico_recentes", { p_playlists: keys });
    if (error) throw error;
    for (const h of (data ?? []) as { p: string; t: number; at: string }[]) {
      let m = out.get(h.p);
      if (!m) out.set(h.p, (m = new Map()));
      m.set(Number(h.t), Date.parse(h.at));
    }
  } catch {
    // sem histórico (banco fora do ar): sorteia como se todas fossem novas
  }
  return out;
}

/**
 * Intercala grupos na proporção do tamanho de cada um: 20 de pagode, 20 de
 * sertanejo e 20 de rock saem misturados, sem sequência de um só. A ordem
 * dentro de cada grupo é mantida.
 */
function interleave<T>(groups: T[][]): T[] {
  const placed: { x: T; pos: number }[] = [];
  for (const g of groups) {
    const off = Math.random();
    g.forEach((x, i) => placed.push({ x, pos: (i + off + (Math.random() - 0.5) * 0.8) / g.length }));
  }
  return placed.sort((a, b) => a.pos - b.pos).map((p) => p.x);
}

function groupBy<T>(items: T[], keyOf: (x: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const x of items) {
    const k = keyOf(x);
    const g = groups.get(k);
    if (g) g.push(x);
    else groups.set(k, [x]);
  }
  return [...groups.values()];
}

const artistKeyOf = (t: DzTrack) => norm(t.artist?.name ?? "") || String(t.artist?.id ?? "?");

/** Quantas músicas, no mínimo, entre duas do mesmo artista (menos artistas que isso: todos antes de repetir). */
const artistGapFor = (tracks: DzTrack[]) => Math.min(ARTIST_GAP, Math.max(0, new Set(tracks.map(artistKeyOf)).size - 1));

/** Reordena (o mínimo possível) para não repetir artista antes do intervalo. */
function keepArtistGap(tracks: DzTrack[]): DzTrack[] {
  const gap = artistGapFor(tracks);
  if (!gap) return tracks;
  const rest = [...tracks];
  const out: DzTrack[] = [];
  while (rest.length) {
    const recent = new Set(out.slice(Math.max(0, out.length - gap)).map(artistKeyOf));
    const i = Math.max(0, rest.findIndex((t) => !recent.has(artistKeyOf(t))));
    out.push(rest.splice(i, 1)[0]);
  }
  return out;
}

/**
 * Ordem de uma fonte: gêneros (do álbum no Deezer) alternados na proporção de
 * cada um e artistas espalhados dentro de cada gênero. Sem gênero: só o artista.
 */
function varied(tracks: DzTrack[], genres: Map<number, string | null>): DzTrack[] {
  const byGenre = groupBy(shuffle(tracks), (t) => genres.get(t.id) ?? "?");
  const mixed = interleave(byGenre.map((g) => interleave(groupBy(g, artistKeyOf))));
  return keepArtistGap(mixed);
}

/**
 * Sorteio de N músicas das fontes da sala:
 *  - Fontes revezando: a cada volta, uma música de cada fonte, numa ordem
 *    sorteada de novo a cada volta (uma playlist de 200 não engole uma de 20).
 *    Se uma fonte acaba, seguem as outras.
 *  - Dentro de cada fonte: gêneros alternados na proporção e artistas
 *    espalhados; o mesmo artista só volta depois de 5 músicas (ou de todos os
 *    artistas, se forem menos de 5).
 *  - Tocadas nos últimos 30 dias com aquela fonte ficam por último (só entram
 *    se faltar música nova; as tocadas há mais tempo primeiro).
 *  - Sem repetidas (mesmo ID ou mesmo título+artista) e, com o filtro de
 *    versões, sem ao vivo, acústico, remix, karaokê, covers, regravações… nem
 *    faixas de coletâneas.
 *
 * Letras (modo "Só pela letra"): lyricsNeed = quantas músicas COM letra a
 * partida precisa (as rodadas de letra). As sem letra só entram até completar
 * as outras (count - lyricsNeed); depois disso, só entram músicas com letra.
 */
export async function buildTrackList(sources: MusicSource[], count: number, versionFilter = true, lyricsNeed = 0) {
  const need = Math.max(0, Math.min(count, Math.floor(lyricsNeed)));
  const warnings: string[] = [];
  const loaded: { tracks: DzTrack[]; head: number; src: SourceRef; key: string }[] = [];
  const [results, history] = await Promise.all([
    Promise.allSettled(sources.map(loadSource)),
    recentPlays(sources.map(sourceKey)),
  ]);
  results.forEach((r, i) => {
    if (r.status === "fulfilled") {
      const ok = r.value.tracks.filter((t) => t.preview && t.readable !== false && !(versionFilter && isOtherVersion(t)));
      loaded.push({
        tracks: ok,
        head: r.value.head,
        src: { type: sources[i].type, id: String(sources[i].id), label: String(sources[i].label ?? "").slice(0, 200) },
        key: sourceKey(sources[i]),
      });
    } else warnings.push(`Não consegui carregar "${sources[i].label}": ${(r.reason as Error).message}`);
  });

  // de quais fontes veio cada música (mesmo ID ou mesmo título+artista): histórico das tocadas
  const songKey = (t: DzTrack) => `${norm(t.title_short ?? t.title)}|${norm(t.artist?.name ?? "")}`;
  const keysBySong = new Map<string, Set<string>>();
  const keysById = new Map<number, Set<string>>();
  for (const l of loaded)
    for (const t of l.tracks) {
      for (const [map, k] of [[keysById, t.id], [keysBySong, songKey(t)]] as [Map<number | string, Set<string>>, number | string][]) {
        const set = map.get(k) ?? new Set<string>();
        set.add(l.key);
        map.set(k, set);
      }
    }
  const originsOf = (t: DzTrack) => [...new Set([...(keysById.get(t.id) ?? []), ...(keysBySong.get(songKey(t)) ?? [])])];

  // cada fonte: novas (gêneros e artistas variados) e, por último, as tocadas há pouco (mais antigas primeiro)
  const lookN = Math.max(15, Math.min(Math.ceil(count / Math.max(1, loaded.length)) * 2 + 10, Math.floor(GENRE_LOOKUPS / Math.max(1, loaded.length))));
  const tiers = await Promise.all(
    loaded.map(async (l) => {
      const played = history.get(l.key) ?? new Map<number, number>();
      const fresh = l.tracks.filter((t) => !played.has(t.id));
      const head = shuffle(fresh.slice(0, l.head));
      const tail = fresh.slice(l.head); // artista: completa com as seguintes do top, na ordem
      const look = head.slice(0, lookN);
      const albums = await mapLimit(look, GENRE_PARALLEL, (t) => getAlbum(t.album?.id));
      const genres = new Map(look.map((t, i) => [t.id, genreOf(albums[i])]));
      const old = l.tracks.filter((t) => played.has(t.id)).sort((a, b) => played.get(a.id)! - played.get(b.id)!);
      return {
        fresh: [...varied(look, genres), ...keepArtistGap(head.slice(lookN)), ...tail],
        old: keepArtistGap(old),
      };
    }),
  );

  // rodízio entre as fontes (ordem sorteada a cada volta), sem repetidas: primeiro as novas de
  // todas as fontes, depois as tocadas há pouco. Na emenda das fontes também respeita o artista.
  const seenIds = new Set<number>();
  const seenKeys = new Set<string>();
  const globalGap = artistGapFor(loaded.flatMap((l) => l.tracks));
  const recentArtists: string[] = [];
  function* candidates(): Generator<{ t: DzTrack; src: SourceRef }> {
    for (const phase of ["fresh", "old"] as const) {
      const queues = tiers.map((x) => [...x[phase]]);
      for (;;) {
        let any = false;
        for (const i of shuffle(queues.map((_, k) => k))) {
          const q = queues[i];
          // tira da fila as que já saíram (por outra fonte)
          for (let j = q.length - 1; j >= 0; j--) if (seenIds.has(q[j].id) || seenKeys.has(songKey(q[j]))) q.splice(j, 1);
          if (!q.length) continue;
          const recent = new Set(recentArtists.slice(Math.max(0, recentArtists.length - globalGap)));
          const j = Math.max(0, q.slice(0, 8).findIndex((t) => !recent.has(artistKeyOf(t))));
          const t = q.splice(j, 1)[0];
          seenIds.add(t.id);
          seenKeys.add(songKey(t));
          recentArtists.push(artistKeyOf(t));
          any = true;
          yield { t, src: loaded[i].src };
        }
        if (!any) break;
      }
    }
  }

  // coletânea só dá para saber consultando o álbum: confere em lotes, em paralelo
  const picked: PickedTrack[] = [];
  const gen = candidates();
  let lookups = 0;
  let without = 0; // aceitas sem letra
  const srcOf = new Map<number, SourceRef>();
  while (picked.length < count && lookups < MAX_LYRICS_LOOKUPS) {
    const batch: DzTrack[] = [];
    while (batch.length < count - picked.length) {
      const n = gen.next();
      if (n.done) break;
      batch.push(n.value.t);
      srcOf.set(n.value.t.id, n.value.src);
    }
    if (!batch.length) break;
    const keep = versionFilter
      ? await Promise.all(batch.map(async (t) => (await getAlbum(t.album?.id))?.record_type !== "compile"))
      : batch.map(() => true);
    const verses = await mapLimit(batch, LYRICS_PARALLEL, async (t, i) => {
      if (need === 0 || !keep[i]) return null;
      lookups++;
      return versesFor({ title: t.title, titleShort: t.title_short ?? t.title, artist: t.artist?.name ?? "", duration: t.duration }).catch(() => null);
    });
    batch.forEach((t, i) => {
      if (!keep[i] || picked.length >= count) return;
      const base = { ...toPicked(t, srcOf.get(t.id)), origins: originsOf(t) };
      if (verses[i]) picked.push({ ...base, lyrics: verses[i]! });
      else if (without < count - need) {
        without++;
        picked.push(base);
      }
    });
  }

  if (picked.length < count && picked.length > 0 && need === 0) {
    warnings.push(`Só encontrei ${picked.length} músicas com prévia nas fontes escolhidas.`);
  }
  // na ordem do sorteio (fontes revezando, gêneros e artistas variados, tocadas há pouco por último)
  return { tracks: picked, warnings, withLyrics: picked.filter((t) => t.lyrics).length };
}

// Usados pelo gerador de perguntas do quiz (src/lib/quiz.ts)
export { dz as dzGet, getAlbum, isCompilationAlbum, genreOf, norm as normTitle, fold, shuffle, VERSION_RE, albumVersionText };
export type { DzTrack, DzAlbum, DzList, DzArtist };
