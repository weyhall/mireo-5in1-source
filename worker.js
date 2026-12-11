/**
 * Mireo Open Source API v1 — 五平台聚合音源（Cloudflare Workers 单文件实现）
 *
 * 支持频道：网易云(wy) / 酷狗(kg) / 酷我(kw) / QQ(tx) / 咪咕(mg)
 * 实现能力：L1 全量（manifest / search / stream）+ L2 lyrics
 *
 * 部署：wrangler deploy  或 直接把本文件贴进 Cloudflare 控制台的 Worker 编辑器
 * 可选环境变量：API_KEY（设置后启用 X-API-Key 鉴权；不设则完全公开）
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
/** 酷狗移动端接口认移动 UA */
const UA_MOBILE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1';
const PAGE_SIZE = 30;
const TIMEOUT = 6000;

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

const CORS = { 'access-control-allow-origin': '*' };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...CORS, ...extra },
  });

const fail = (code, message, status = 400) => json({ error: { code, message } }, status);

const noContent = () => new Response(null, { status: 204, headers: CORS });

const clean = (s) =>
  String(s == null ? '' : s)
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();

/** 跨平回退用：去掉副标题/版本后缀，避免「花海 (DJ 阿若版)」搜成不相干的歌 */
function baseTitle(s) {
  return clean(s)
    .replace(/[（(【\[][^)）】\]]*[)）】\]]/g, ' ')
    .replace(/\s*(?:DJ|dj|Live|LIVE|Remix|remix|伴奏|纯音乐|现场版|演奏版|翻唱版)\b.*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const b64url = (str) => {
  const bytes = new TextEncoder().encode(String(str));
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const unb64url = (s) => {
  const norm = String(s).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(norm + '='.repeat((4 - (norm.length % 4)) % 4));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
};

/** 酷狗 ID 里编码歌名+歌手：解析接口在 Cloudflare 出口常被限流，需要自解释以便跨平台回退 */
const kgId = (hash, title, artist) => `kg_${hash}_${b64url(`${clean(title)}|${clean(artist)}`)}`;

async function req(url, opt = {}, timeout = TIMEOUT) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeout);
  try {
    return await fetch(url, {
      ...opt,
      signal: ac.signal,
      headers: { 'User-Agent': UA, ...(opt.headers || {}) },
    });
  } finally {
    clearTimeout(timer);
  }
}

async function jget(url, opt = {}, timeout = TIMEOUT) {
  const r = await req(url, opt, timeout);
  const text = await r.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`上游返回非 JSON (HTTP ${r.status})`);
  }
}

/** 宽松解析酷我那种单引号伪 JSON（逐字符扫描，避免正则误伤） */
function looseParse(text) {
  try {
    return JSON.parse(text);
  } catch {}

  let out = '';
  let inStr = false;
  let buf = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (c === '\\') {
        buf += c + (text[i + 1] || '');
        i++;
      } else if (c === "'") {
        out += JSON.stringify(buf);
        buf = '';
        inStr = false;
      } else {
        buf += c;
      }
    } else if (c === "'") {
      inStr = true;
    } else {
      out += c;
    }
  }
  if (inStr) out += JSON.stringify(buf);

  try {
    return JSON.parse(out);
  } catch {
    throw new Error('酷我响应解析失败');
  }
}

const MIME = {
  mp3: 'audio/mpeg',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  ape: 'audio/x-ape',
};

function extOf(url) {
  try {
    const p = new URL(url).pathname;
    const m = p.match(/\.([A-Za-z0-9]{2,5})$/);
    return m ? m[1].toLowerCase() : 'mp3';
  } catch {
    return 'mp3';
  }
}

function streamDesc(url, quality) {
  // 网易云 / 酷狗 / QQ 的解析接口常给 http:// 直链，iOS ATS 会直接拦掉
  const safeUrl = httpsUrl(url);
  const ext = extOf(safeUrl);
  // 上游偶尔「要 flac 给 mp3」，如实回报实际音质
  const actual = quality === 'flac' && ext !== 'flac' ? '320k' : quality;
  return {
    url: safeUrl,
    quality: actual,
    mimeType: MIME[ext] || 'audio/mpeg',
    fileExtension: MIME[ext] ? ext : 'mp3',
    requiresAuth: false,
  };
}

/** 上游 CDN 是第三方域名 → requiresAuth 必须 false（Mireo 硬约束） */
const QFALLBACK = {
  flac: ['flac', '320k', '128k'],
  '320k': ['320k', '128k'],
  '128k': ['128k'],
  hires: ['hires', 'flac', '320k', '128k'],
  original: ['original', 'flac', '320k', '128k'],
};

/** 封面统一走 https：iOS 的 ATS 会拦掉 http 图片，上游基本都支持 https */
function httpsUrl(u) {
  if (!u) return null;
  const s = String(u);
  return s.startsWith('http://') ? `https://${s.slice(7)}` : s;
}

/** 咪咕 MIGUM3.0 的封面常是 /data/oss/... 相对路径，补上官方图片域名 */
const mgPic = (p) => {
  if (!p) return null;
  const s = String(p);
  return httpsUrl(s.startsWith('/') ? `https://d.musicapp.migu.cn${s}` : s);
};

/** QQ 曲目统一映射（搜索结果与歌单曲目字段结构一致） */
function txTrack(s) {
  return {
    id: `tx_${s.mid || s.songmid}`,
    title: clean(s.title || s.name),
    artist: (s.singer || []).map((a) => clean(a.name)).join(' / '),
    album: clean(s.album?.name),
    duration: s.interval || null,
    artworkUrl: httpsUrl(
      s.album?.mid ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${s.album.mid}.jpg` : null
    ),
    albumId: s.album?.mid ? `tx_${s.album.mid}` : null,
  };
}

/** 网易云曲目映射（搜索接口用 artists/album，歌单接口用 ar/al） */
function wyTrack(s) {
  const artists = s.ar || s.artists || [];
  const album = s.al || s.album || {};
  const ms = s.dt || s.duration || 0;
  return {
    id: `wy_${s.id}`,
    title: clean(s.name),
    artist: artists.map((a) => clean(a.name)).join(' / '),
    album: clean(album.name),
    duration: ms ? Math.round(ms / 1000) : null,
    artworkUrl: httpsUrl(album.picUrl || album.artist?.img1v1Url),
    albumId: album.id ? `wy_${album.id}` : null,
  };
}

/** 酷我曲目映射（搜索用大写字段，歌单用小写字段） */
function kwTrack(s) {
  const rid = String(s.id || s.MUSICRID || s.DC_TARGETID || '').replace(/^MUSIC_/, '');
  const title = clean(s.name || s.SONGNAME);
  const artist = clean(s.artist || s.ARTIST);
  const pic = s.albumpic || null;
  const short = s.web_albumpic_short;
  return {
    // 编入歌名+歌手：yy 中转配额耗尽时才能跨平台回退
    id: rid ? `kw_${rid}_${b64url(`${title}|${artist}`)}` : `kw_${rid}`,
    title,
    artist,
    album: clean(s.album || s.ALBUM),
    // 榜单接口的 duration 是垃圾值（1/5 秒），真实时长在 song_duration
    duration: Number(s.song_duration || s.duration || s.DURATION || 0) || null,
    artworkUrl: httpsUrl(
      pic || (short ? `https://img2.kuwo.cn/star/albumcover/${String(short).replace(/^\//, '')}` : null)
    ),
    albumId: s.albumid && String(s.albumid) !== '0' ? `kw_${s.albumid}` : null,
  };
}

/** 酷狗歌单曲目映射：该接口只给 filename「歌手 - 歌名」 */
function kgPlaylistTrack(s) {
  const raw = String(s.filename || '');
  const i = raw.indexOf(' - ');
  const artist = i > 0 ? raw.slice(0, i) : '';
  const title = i > 0 ? raw.slice(i + 3) : raw;
  const niceTitle = clean(title) || clean(raw);
  const niceArtist = clean(artist);
  return {
    id: kgId(s.hash, niceTitle, niceArtist),
    title: niceTitle,
    artist: niceArtist,
    album: '',
    duration: s.duration || null,
    artworkUrl: null,
  };
}

/** QQ 榜单曲目映射（fcg_v8_toplist_cp 的老格式，字段名与搜索接口不同） */
function txChartTrack(s) {
  return {
    id: `tx_${s.songmid}`,
    title: clean(s.songname),
    artist: (s.singer || []).map((a) => clean(a.name)).join(' / '),
    album: clean(s.albumname),
    duration: s.interval || null,
    artworkUrl: httpsUrl(
      s.albummid ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${s.albummid}.jpg` : null
    ),
    albumId: s.albummid ? `tx_${s.albummid}` : null,
  };
}

/** 酷狗榜单曲目映射（rank/song 字段：songname + authors[] + album_sizable_cover） */
function kgRankTrack(s) {
  const cover = s.album_sizable_cover || s.album_cover;
  const title = clean(s.songname);
  const artist = (s.authors || []).map((a) => clean(a.author_name)).join(' / ');
  return {
    id: kgId(s.hash, title, artist),
    title,
    artist,
    album: clean(s.album_name),
    duration: s.duration || null,
    artworkUrl: httpsUrl(cover ? String(cover).replace('{size}', '240') : null),
    albumId: s.album_id && String(s.album_id) !== '0' ? `kg_${s.album_id}` : null,
  };
}

/** 已映射好的曲目数组 → 按条目偏移切片翻页 */
function pageOf(tracks, cursor) {
  const begin = Math.max(0, parseInt(cursor || '0', 10) || 0);
  const slice = tracks.slice(begin, begin + PAGE_SIZE);
  return {
    tracks: slice,
    nextCursor: begin + slice.length < tracks.length ? String(begin + slice.length) : null,
  };
}

/** 随机分区：从已拉全的池子里随机取一页，不提供翻页 */
function randomPageOf(tracks) {
  if (!tracks.length) return { tracks: [], nextCursor: null };
  const span = Math.max(1, tracks.length - PAGE_SIZE + 1);
  const start = Math.floor(Math.random() * span);
  return { tracks: tracks.slice(start, start + PAGE_SIZE), nextCursor: null };
}

/** 随机条目偏移（上游按 offset 取数、但没拉全池子时用） */
function randomOffset(total) {
  const span = Math.max(1, total - PAGE_SIZE + 1);
  return Math.floor(Math.random() * span);
}

/* ------------------------------------------------------------------ */
/* 各平台：搜索 + 解析                                                  */
/* ------------------------------------------------------------------ */

const WY_REF = { Referer: 'https://music.163.com/', Cookie: 'appver=2.0.2' };
const QQ_REF = { Referer: 'https://y.qq.com/' };
const KG_REF = { Referer: 'https://www.kugou.com/' };
const MG_REF = { Referer: 'https://music.migu.cn/' };

const PLATFORMS = {
  /* ---------------- 网易云 ---------------- */
  wy: {
    name: '网易云音乐',
    qualities: ['128k', '320k', 'flac'],
    hasLyrics: true,
    sections: ['recommendedSongs', 'hotSongs', 'newSongs', 'soaringSongs', 'randomSongs', 'playlists'],
    async search(q, page) {
      const offset = (page - 1) * PAGE_SIZE;
      const d = await jget(
        `https://music.163.com/api/search/get?s=${encodeURIComponent(q)}&type=1&limit=${PAGE_SIZE}&offset=${offset}`,
        { headers: WY_REF }
      );
      const list = d?.result?.songs || [];
      const total = Number(d?.result?.songCount || 0);
      return {
        tracks: list.map(wyTrack),
        nextPage: offset + list.length < total && list.length ? page + 1 : null,
      };
    },

    /** 推荐歌单：网易云歌单广场（全部分类 × 最热） */
    async discoverPlaylists(cursor) {
      const offset = Math.max(0, parseInt(cursor || '0', 10) || 0);
      const d = await jget(
        `https://music.163.com/api/playlist/list?cat=${encodeURIComponent(
          '全部'
        )}&order=hot&offset=${offset}&total=true&limit=${PAGE_SIZE}`,
        { headers: WY_REF }
      );
      const list = d?.playlists || [];
      return {
        playlists: list.map((p) => ({
          id: `wy_${p.id}`,
          title: clean(p.name),
          curator: clean(p.creator?.nickname),
          description: p.description ? clean(p.description) : null,
          trackCount: p.trackCount != null ? Number(p.trackCount) : null,
          artworkUrl: httpsUrl(p.coverImgUrl),
        })),
        nextCursor: d?.more && list.length ? String(offset + list.length) : null,
      };
    },

    /** 歌单曲目：一次拉全（n=1000），本地切片翻页，保证游标稳定 */
    async playlistTracks(id, cursor) {
      const d = await jget(`https://music.163.com/api/v6/playlist/detail?id=${id}&n=1000&s=0`, {
        headers: WY_REF,
      });
      const all = d?.playlist?.tracks;
      if (!all) throw new Error('歌单不存在');
      const begin = Math.max(0, parseInt(cursor || '0', 10) || 0);
      const slice = all.slice(begin, begin + PAGE_SIZE);
      return {
        tracks: slice.map(wyTrack),
        nextCursor: begin + slice.length < all.length ? String(begin + slice.length) : null,
      };
    },

    /**
     * 榜单类分区（网易云官方榜）：
     *   hotSongs        → 热歌榜（200 首）
     *   newSongs        → 新歌榜（100 首）
     *   soaringSongs    → 飙升榜（100 首）
     *   recommendedSongs→ 原创榜（100 首）
     *   randomSongs     → 热歌榜随机 30 首
     * 榜单是一次性拉全（n=1000）再本地切片，游标稳定、不受上游分页限制。
     */
    async discoverSongs(section, cursor) {
      const WY_CHART = {
        hotSongs: 3778678,
        newSongs: 3779629,
        soaringSongs: 19723756,
        recommendedSongs: 2884035,
      };
      const chartId = WY_CHART[section] || WY_CHART.hotSongs;
      const d = await jget(
        `https://music.163.com/api/v6/playlist/detail?id=${chartId}&n=1000`,
        { headers: WY_REF },
        15000
      );
      const all = (d?.playlist?.tracks || []).map(wyTrack);
      if (!all.length) throw new Error('榜单为空');
      return section === 'randomSongs' ? randomPageOf(all) : pageOf(all, cursor);
    },

    async stream(id, quality) {
      const q = quality === 'flac' ? 'flac' : quality;
      // 1) GD 是独立第三方通道，不占 yy 中转的每日配额，优先用
      const br = { '128k': '128', '320k': '320', flac: '740' }[q] || '320';
      try {
        const d = await jget(
          `https://music-api.gdstudio.xyz/api.php?use_xbridge3=true&loader_name=forest&need_sec_link=1&sec_link_scene=im&theme=light&types=url&source=netease&id=${id}&br=${br}`,
          { headers: { 'User-Agent': 'LX-Music-Mobile' } },
          10000
        );
        if (d?.url) return d.url;
      } catch {}
      // 2) yy 中转兜底（2026-12 起域名级 ECONNRESET，保留但基本不可用）
      try {
        const d = await jget(`https://yy.zddyr.top/lx/api/?source=wy&songmid=${id}&quality=${q}`);
        if (d?.url) return d.url;
      } catch {}
      // 3) meting 代理：Cloudflare 出口可达，返回支持 Range 206 的音频流。
      //    第三方代理音质不可控，保守标 128k（宁可低报不虚标）。
      try {
        const mu = `https://api.injahow.cn/meting/?server=netease&type=url&id=${id}`;
        const probe = await req(mu, { method: 'HEAD' }, 8000);
        // meting 对无资源 ID 返回 200 但 content-length 极小 / 为 0
        const len = Number(probe.headers.get('content-length') || 0);
        if (probe.ok && len !== 0) return { url: mu, quality: '128k' };
      } catch {}
      throw new Error('网易云解析失败');
    },
    async lyrics(id) {
      const d = await jget(
        `https://music.163.com/api/song/lyric?id=${id}&lv=1&kv=1&tv=-1`,
        { headers: WY_REF }
      );
      return { text: d?.lrc?.lyric || '', translation: d?.tlyric?.lyric || null };
    },
  },

  /* ---------------- 酷狗 ---------------- */
  kg: {
    name: '酷狗音乐',
    qualities: ['128k', '320k', 'flac'],
    hasLyrics: false,
    sections: ['recommendedSongs', 'hotSongs', 'newSongs', 'soaringSongs', 'randomSongs'],
    async search(q, page) {
      const d = await jget(
        `https://songsearch.kugou.com/song_search_v2?keyword=${encodeURIComponent(
          q
        )}&page=${page}&pagesize=${PAGE_SIZE}&platform=WebFilter&tag=em&filter=2&iscorrection=1&privilege_filter=0`,
        { headers: KG_REF }
      );
      const list = d?.data?.lists || [];
      const total = Number(d?.data?.total || 0);
      return {
        tracks: list.map((s) => ({
          id: kgId(s.FileHash, s.SongName, s.SingerName),
          title: clean(s.SongName),
          artist: clean(s.SingerName),
          album: clean(s.AlbumName),
          duration: s.Duration || null,
          artworkUrl: httpsUrl(s.Image),
          albumId: s.AlbumID ? `kg_${s.AlbumID}` : null,
        })),
        nextPage: page * PAGE_SIZE < total && list.length ? page + 1 : null,
      };
    },

    // 注意：酷狗「推荐歌单」列表源（m.kugou.com/plist/index）从 Cloudflare 出口 IP
    // 只会返回 {"fr":-2,"url":"...m.kugou.com/?fr=-2"} 这种跳转桩，拿不到真实数据，
    // 所以 kg 不声明 playlists 分区。但「榜单」接口（mobilecdn rank/song）是通的，
    // 因此 kg 的发现页走榜单，不走歌单。
    async playlistTracks(id, cursor) {
      const page = Math.max(1, parseInt(cursor || '1', 10) || 1);
      const d = await jget(
        `http://mobilecdnbj.kugou.com/api/v3/special/song?specialid=${id}&page=${page}&pagesize=${PAGE_SIZE}&version=8000&plat=0`,
        {},
        10000
      );
      const list = d?.data?.info || [];
      const total = Number(d?.data?.total || 0);
      return {
        tracks: list.map(kgPlaylistTrack),
        nextCursor: list.length && (page - 1) * PAGE_SIZE + list.length < total ? String(page + 1) : null,
      };
    },

    /**
     * 榜单类分区（酷狗官方榜）：
     *   hotSongs        → TOP500（500 首）
     *   newSongs        → 新歌榜（74534）
     *   soaringSongs    → 飙升榜（6666）
     *   recommendedSongs→ 网络热歌榜（82831）
     *   randomSongs     → TOP500 随机一页
     * rank/song 的 page 是 1 基页码，pagesize 固定 30。
     */
    async discoverSongs(section, cursor) {
      const KG_CHART = {
        hotSongs: 8888,
        newSongs: 74534,
        soaringSongs: 6666,
        recommendedSongs: 82831,
      };
      const rankid = KG_CHART[section] || KG_CHART.hotSongs;
      const begin =
        section === 'randomSongs' ? randomOffset(500) : Math.max(0, parseInt(cursor || '0', 10) || 0);
      const page = Math.floor(begin / PAGE_SIZE) + 1;
      const d = await jget(
        `http://mobilecdn.kugou.com/api/v3/rank/song?rankid=${rankid}&page=${page}&pagesize=${PAGE_SIZE}&version=8000&plat=0`,
        {},
        12000
      );
      const list = (d?.data?.info || []).map(kgRankTrack);
      const total = Number(d?.data?.total || 0);
      if (section === 'randomSongs') return { tracks: list, nextCursor: null };
      return {
        tracks: list,
        nextCursor: list.length && begin + list.length < total ? String(begin + list.length) : null,
      };
    },

    async stream(id, quality) {
      // ID 形如 kg_<hash>_<base64(歌名|歌手)>，后段用于跨平台回退
      const parts = String(id).split('_');
      const hash = parts[0];
      let info = null;
      const enc = parts.slice(1).join('_');
      if (enc) {
        try {
          const [title, artist] = unb64url(enc).split('|');
          info = { title, artist };
        } catch {}
      }

      // 1) 官方移动端接口：免费曲给 128k mp3 直链。Cloudflare 出口 IP 常被限流（errcode 1002），
      //    但在家庭宽带 / 未受限网络上可用，所以保留为首选。
      try {
        const d = await jget(
          `http://m.kugou.com/app/i/getSongInfo.php?cmd=playInfo&hash=${hash}`,
          { headers: { 'User-Agent': UA_MOBILE } },
          10000
        );
        if (d?.url) {
          return { url: d.url, quality: Number(d.bitRate) >= 320 ? '320k' : '128k' };
        }
      } catch {}
      // 2) 第三方中转（多数已停服，留作回退）
      try {
        const d = await jget(
          `https://yy.zddyr.top/lx/api/?source=kg&mainHash=${hash}&quality=${quality === 'flac' ? 'flac' : quality}`
        );
        if (d?.url) return d.url;
      } catch {}
      // 3) 跨平台回退：用曲目自身的「歌名+歌手」在网易云找同曲。ID 自解释，不依赖任何上游元数据接口。
      if (info) {
        const res = await crossResolveByInfo(info.title, info.artist, quality);
        if (res) return res;
      }
      throw new Error('酷狗解析失败（官方通道限流且跨平台回退无匹配）');
    },
  },

  /* ---------------- 酷我 ---------------- */
  kw: {
    name: '酷我音乐',
    qualities: ['128k', '320k', 'flac'],
    hasLyrics: false,
    sections: ['recommendedSongs', 'hotSongs', 'newSongs', 'soaringSongs', 'randomSongs', 'playlists'],
    async search(q, page) {
      const pn = page - 1;
      const r = await req(
        `http://search.kuwo.cn/r.s?all=${encodeURIComponent(
          q
        )}&ft=music&itemset=web_2013&client=kt&pn=${pn}&rn=${PAGE_SIZE}&rformat=json&encoding=utf8`
      );
      const d = looseParse(await r.text());
      const list = d?.abslist || [];
      const total = Number(d?.TOTAL || 0);
      return {
        tracks: list.map(kwTrack),
        nextPage: page * PAGE_SIZE < total && list.length ? page + 1 : null,
      };
    },

    /** 推荐歌单：酷我分类页热门歌单 */
    async discoverPlaylists(cursor) {
      const pn = Math.max(1, parseInt(cursor || '1', 10) || 1);
      const d = await jget(
        `http://wapi.kuwo.cn/api/pc/classify/playlist/getRcmPlayList?pn=${pn}&rn=${PAGE_SIZE}&order=hot&httpsStatus=1`,
        {},
        10000
      );
      const list = d?.data?.data || [];
      const total = Number(d?.data?.total || 0);
      return {
        playlists: list.map((p) => ({
          id: `kw_${p.id}`,
          title: clean(p.name),
          curator: clean(p.uname),
          description: p.info ? clean(p.info) : null,
          trackCount: p.total ? Number(p.total) : null,
          artworkUrl: httpsUrl(p.img),
        })),
        nextCursor: list.length && pn * PAGE_SIZE < total ? String(pn + 1) : null,
      };
    },

    /** 歌单曲目：pl.svc 按 pn 偏移翻页 */
    async playlistTracks(id, cursor) {
      const begin = Math.max(0, parseInt(cursor || '0', 10) || 0);
      const d = await jget(
        `http://nplserver.kuwo.cn/pl.svc?op=getlistinfo&pid=${id}&pn=${begin}&rn=${PAGE_SIZE}&encode=utf8&keyset=pl2012&identity=kuwo&pcmp4=1&vipver=1&show_copyright_off=1&newver=1`,
        {},
        10000
      );
      const list = d?.musiclist || [];
      const total = Number(d?.total || 0);
      return {
        tracks: list.map(kwTrack),
        nextCursor: list.length && begin + list.length < total ? String(begin + list.length) : null,
      };
    },

    /**
     * 榜单类分区：
     *   recommendedSongs（每日 30 首）→ 酷我热歌榜 bang 16，每天更新
     *   hotSongs（畅销榜）            → 酷我畅销榜 bang 145
     *   newSongs（今天听点新鲜的）    → 酷我新歌榜 bang 17
     *   soaringSongs（飙升榜）        → 酷我飙升榜 bang 93
     *   randomSongs                   → 热歌榜随机一页
     */
    async discoverSongs(section, cursor) {
      const BANG = { recommendedSongs: 16, hotSongs: 145, newSongs: 17, soaringSongs: 93 };
      const bangId = BANG[section] || BANG.recommendedSongs;

      // ksong.s 的 pn 是「0 基页码」不是条目偏移：pn=0 是第 1 页，pn=1 是第 2 页
      const begin =
        section === 'randomSongs' ? randomOffset(300) : Math.max(0, parseInt(cursor || '0', 10) || 0);
      const pn = Math.floor(begin / PAGE_SIZE);
      const d = await jget(
        `http://kbangserver.kuwo.cn/ksong.s?from=pc&fmt=json&pn=${pn}&rn=${PAGE_SIZE}&type=bang&data=content&id=${bangId}&show_copyright_off=0&pcmp4=1&isbang=1`,
        {},
        10000
      );
      const list = (d?.musiclist || []).map(kwTrack);
      const total = Number(d?.num || 0);
      if (section === 'randomSongs') return { tracks: list, nextCursor: null };
      return {
        tracks: list,
        nextCursor: list.length && begin + list.length < total ? String(begin + list.length) : null,
      };
    },

    async stream(id, quality) {
      // ID 形如 kw_<rid>_<base64(歌名|歌手)>；旧 ID 只有 rid，照样兼容
      const parts = String(id).split('_');
      const rid = parts[0];
      const enc = parts.slice(1).join('_');
      let info = null;
      if (enc) {
        try {
          const [title, artist] = unb64url(enc).split('|');
          info = { title, artist };
        } catch {}
      }
      const q = { '128k': '128k', '320k': '320k', flac: 'flac' }[quality] || '320k';
      // 酷我官方 anti.s 不依赖第三方中转，但只给 128k 官方源，作为稳定兜底
      let officialTried = false;
      const official = async () => {
        if (officialTried) return null;
        officialTried = true;
        try {
          const d = await jget(
            `https://antiserver.kuwo.cn/anti.s?type=convert_url3&rid=${rid}&format=mp3`,
            { headers: { Referer: 'https://www.kuwo.cn/' } },
            8000
          );
          // 如实标记 128k，避免把低码率当 320k/flac 报给 App
          if (d?.url) return { url: d.url, quality: '128k' };
        } catch {}
        return null;
      };
      // 要 128k 时官方源最快，直接用
      if (q === '128k') {
        const res = await official();
        if (res) return res;
      }
      // 1) yy 中转：有配额时同平台音质最准，失败时（429/503）走回退
      try {
        const d = await jget(`https://yy.zddyr.top/lx/api/?source=kw&rid=${rid}&quality=${q}`);
        if (d?.url) return await followFinal(d.url);
      } catch {}
      // 2) 跨平台回退：同名歌 → 网易云（GD 通道，不占 yy 配额）
      if (info) {
        const res = await crossResolveByInfo(info.title, info.artist, quality);
        if (res) return res;
      }
      // 3) 官方兜底
      const res = await official();
      if (res) return res;
      throw new Error('酷我解析失败');
    },
  },

  /* ---------------- QQ 音乐 ---------------- */
  tx: {
    name: 'QQ音乐',
    qualities: ['128k', '320k', 'flac'],
    hasLyrics: true,
    sections: ['recommendedSongs', 'hotSongs', 'newSongs', 'soaringSongs', 'randomSongs', 'playlists'],
    async search(q, page) {
      const mkPage = (tracks, total) => ({
        tracks,
        nextPage: page * PAGE_SIZE < total ? page + 1 : null,
      });

      // 主通道：新版搜索（字段 mid/title/singer）
      const primary = (async () => {
        const d = await jget(
          `https://c.y.qq.com/soso/fcgi-bin/client_search_cp?w=${encodeURIComponent(
            q
          )}&format=json&n=${PAGE_SIZE}&p=${page}&cr=1&new_json=1`,
          { headers: QQ_REF },
          15000
        );
        const song = d?.data?.song;
        return mkPage((song?.list || []).map(txTrack), Number(song?.totalnum || 0));
      })().catch(() => null);

      // 备用通道：老版搜索接口。字段不同（songmid/songname/albumname），但一直活着。
      const backup = async () => {
        const d = await jget(
          `https://c.y.qq.com/soso/fcgi-bin/search_for_qq_cp?w=${encodeURIComponent(
            q
          )}&format=json&n=${PAGE_SIZE}&p=${page}`,
          { headers: QQ_REF },
          15000
        );
        const song = d?.data?.song;
        const list = song?.list || [];
        return mkPage(
          list.map((s) => ({
            id: `tx_${s.songmid || s.mid}`,
            title: clean(s.songname || s.name),
            artist: (s.singer || []).map((a) => clean(a.name)).join(' / '),
            album: clean(s.albumname),
            duration: s.interval || null,
            artworkUrl: httpsUrl(
              s.albummid ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${s.albummid}.jpg` : null
            ),
            albumId: s.albummid ? `tx_${s.albummid}` : null,
          })),
          Number(song?.totalnum || 0)
        );
      };

      // QQ 接口从 Cloudflare 出口偶发极慢（实测 2.5s / 7s / 19s 都出现过）。
      // 主通道 3.5 秒没回来就同时开备用通道，谁先给出结果用谁。
      const early = await Promise.race([primary, sleep(3500).then(() => 'LATE')]);
      if (early && early !== 'LATE') return early;

      try {
        return await Promise.any(
          [primary, backup()].map((p) =>
            p.then((v) => {
              if (!v) throw new Error('empty');
              return v;
            })
          )
        );
      } catch {
        throw new Error('QQ 搜索通道全部超时');
      }
    },

    /** 推荐歌单：QQ 歌单广场（全部 × 最新） */
    async discoverPlaylists(cursor) {
      const sin = Math.max(0, parseInt(cursor || '0', 10) || 0);
      const ein = sin + PAGE_SIZE - 1;
      const d = await jget(
        `https://c.y.qq.com/splcloud/fcgi-bin/fcg_get_diss_by_tag.fcg?picmid=1&rnd=${Math.random()}&g_tk=5381&loginUin=0&hostUin=0&format=json&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0&categoryId=10000000&sortId=5&sin=${sin}&ein=${ein}`,
        { headers: QQ_REF },
        15000
      );
      const list = d?.data?.list || [];
      const sum = Number(d?.data?.sum || 0);
      return {
        playlists: list.map((p) => ({
          id: `tx_${p.dissid}`,
          title: clean(p.dissname),
          curator: clean(p.creator?.name),
          description: p.introduction ? clean(p.introduction) : null,
          trackCount: null,
          artworkUrl: httpsUrl(p.imgurl),
        })),
        nextCursor: list.length && sin + list.length < sum ? String(sin + list.length) : null,
      };
    },

    /**
     * 榜单类分区（QQ 巅峰榜）：
     *   hotSongs        → 巅峰榜·热歌（topid 26，300 首）
     *   newSongs        → 巅峰榜·新歌（topid 27，100 首）
     *   soaringSongs    → 飙升榜（topid 62，100 首）
     *   recommendedSongs→ 巅峰榜·流行指数（topid 4，100 首）
     *   randomSongs     → 热歌榜随机一页
     * 走老接口 fcg_v8_toplist_cp，字段是 songmid/songname/albummid（与搜索不同）。
     */
    async discoverSongs(section, cursor) {
      const TX_CHART = { hotSongs: 26, newSongs: 27, soaringSongs: 62, recommendedSongs: 4 };
      const topid = TX_CHART[section] || TX_CHART.hotSongs;
      const begin =
        section === 'randomSongs' ? randomOffset(300) : Math.max(0, parseInt(cursor || '0', 10) || 0);
      const d = await jget(
        `https://c.y.qq.com/v8/fcg-bin/fcg_v8_toplist_cp.fcg?topid=${topid}&format=json&page=detail&tpl=3&type=top&song_begin=${begin}&song_num=${PAGE_SIZE}`,
        { headers: QQ_REF },
        15000
      );
      const list = (d?.songlist || []).map((x) => txChartTrack(x.data));
      const total = Number(d?.total_song_num || 0);
      if (section === 'randomSongs') return { tracks: list, nextCursor: null };
      return {
        tracks: list,
        nextCursor: list.length && begin + list.length < total ? String(begin + list.length) : null,
      };
    },

    /** 歌单曲目：musicu 的 uniform_get_Dissinfo，按 song_begin 游标翻页 */
    async playlistTracks(id, cursor) {
      const begin = Math.max(0, parseInt(cursor || '0', 10) || 0);
      const d = await jget(
        'https://u.y.qq.com/cgi-bin/musicu.fcg',
        {
          method: 'POST',
          headers: { ...QQ_REF, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            comm: { ct: 24, cv: 0 },
            req_1: {
              module: 'music.srfDissInfo.aiDissInfo',
              method: 'uniform_get_Dissinfo',
              param: {
                disstid: Number(id),
                enc_host_uin: '',
                tag: 1,
                userinfo: 1,
                song_begin: begin,
                song_num: PAGE_SIZE,
              },
            },
          }),
        },
        15000
      );
      const data = d?.req_1?.data;
      if (!data || data.code !== 0) throw new Error('歌单不存在或已下架');
      const list = data.songlist || [];
      const total = Number(data.total_song_num || data.dirinfo?.songnum || 0);
      return {
        tracks: list.map(txTrack),
        nextCursor: list.length && begin + list.length < total ? String(begin + list.length) : null,
      };
    },

    async stream(id, quality) {
      // QQ 免费直链通道 c.wwwweb.top 已确认失效（410 / ECONNRESET），直接跨平台回退
      const fallback = await crossResolve(id, quality);
      if (fallback) return fallback;
      throw new Error('QQ 音乐暂无可用的完整音频（免费直链已被上游关闭）');
    },
    async lyrics(id) {
      const d = await jget(
        `https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=${id}&format=json&nobase64=1&g_tk=5381`,
        { headers: { ...QQ_REF, Referer: 'https://y.qq.com/portal/player.html' } }
      );
      return { text: d?.lyric || '', translation: d?.trans || null };
    },
  },

  /* ---------------- 咪咕 ---------------- */
  mg: {
    name: '咪咕音乐',
    qualities: ['128k', '320k', 'flac'],
    hasLyrics: true,
    sections: ['playlists'],
    async search(q, page) {
      const sw = encodeURIComponent(
        '{"song":1,"album":0,"singer":0,"tagSong":0,"mvSong":0,"bestShow":1,"songlist":0}'
      );
      const d = await jget(
        `https://app.c.nf.migu.cn/MIGUM2.0/v1.0/content/search_all.do?text=${encodeURIComponent(
          q
        )}&pageNo=${page}&pageSize=${PAGE_SIZE}&isCorrect=1&isCopyright=1&sort=1&searchSwitch=${sw}`
      );
      const list = d?.songResultData?.result || [];
      const total = Number(d?.songResultData?.totalCount || 0);
      return {
        tracks: list.map((s) => ({
          // 咪咕解析接口只认歌名，把歌名编进 ID 以便 stream 阶段复现
          id: `mg_${s.copyrightId}_${b64url(s.name)}`,
          title: clean(s.name),
          artist: (s.singers || []).map((a) => clean(a.name)).join(' / '),
          album: clean(s.albums?.[0]?.name),
          duration: null,
          artworkUrl: mgPic(s.imgItems?.[0]?.img || s.albumImgs?.[0]?.img),
          albumId: s.albums?.[0]?.id ? `mg_${s.albums[0].id}` : null,
        })),
        nextPage: page * PAGE_SIZE < total && list.length ? page + 1 : null,
      };
    },

    /**
     * 推荐歌单：咪咕歌单广场按标签取（30 条一页）。
     * 老接口 m.music.migu.cn/migu/remoting/* 从 Cloudflare 出口一律跳 SPA，
     * 新版 MIGUM3.0 模板接口可用；itemList 里混有广告位，按 actionUrl 过滤。
     */
    async discoverPlaylists(cursor) {
      const begin = Math.max(0, parseInt(cursor || '0', 10) || 0);
      const page = Math.floor(begin / PAGE_SIZE) + 1;
      const d = await jget(
        `https://app.c.nf.migu.cn/MIGUM3.0/v1.0/template/musiclistplaza-listbytag?templateVersion=1&tagId=1003449963&pageNumber=${page}`,
        { headers: MG_REF },
        12000
      );
      const raw = d?.data?.contentItemList?.itemList || [];
      const playlists = raw
        .filter((p) => String(p.actionUrl || '').includes('song-list-info'))
        .map((p) => {
          const m = String(p.actionUrl).match(/[?&]id=(\d+)/);
          if (!m) return null;
          return {
            id: `mg_${m[1]}`,
            title: clean(p.title),
            curator: '',
            description: p.subTitle ? clean(p.subTitle) : null,
            trackCount: null,
            artworkUrl: httpsUrl(p.imageUrl),
          };
        })
        .filter(Boolean);
      // cursor 保持「条目偏移」语义，内部换算成 1 基页码
      const hasNext = raw.length >= PAGE_SIZE && !!d?.data?.nextPageUrl;
      return {
        playlists,
        nextCursor: hasNext && playlists.length ? String(page * PAGE_SIZE) : null,
      };
    },

    /** 歌单曲目：曲目自带 copyrightId，ID 沿用 mg_<id>_<base64(歌名)>，直接走现有 stream */
    async playlistTracks(id, cursor) {
      const begin = Math.max(0, parseInt(cursor || '0', 10) || 0);
      const page = Math.floor(begin / PAGE_SIZE) + 1;
      const d = await jget(
        `https://app.c.nf.migu.cn/MIGUM3.0/resource/playlist/song/v2.0?pageNo=${page}&pageSize=${PAGE_SIZE}&playlistId=${id}`,
        { headers: MG_REF },
        12000
      );
      if (d?.code && d.code !== '000000') throw new Error('歌单不存在');
      const list = d?.data?.songList || [];
      const total = Number(d?.data?.totalCount || 0);
      return {
        tracks: list.map((s) => ({
          id: `mg_${s.copyrightId}_${b64url(s.songName)}`,
          title: clean(s.songName),
          artist: (s.singerList || []).map((a) => clean(a.name)).join(' / '),
          album: clean(s.album),
          duration: Number(s.duration) || null,
          artworkUrl: mgPic(s.img1 || s.img2 || s.img3),
          albumId: s.albumId ? `mg_${s.albumId}` : null,
        })),
        nextCursor: list.length && page * PAGE_SIZE < total ? String(page * PAGE_SIZE) : null,
      };
    },

    async stream(raw, quality) {
      // base64url 本身含 '_'，不能 split('_')，只切第一个分隔符
      const sep = String(raw).indexOf('_');
      const copyrightId = sep < 0 ? String(raw) : String(raw).slice(0, sep);
      const encName = sep < 0 ? '' : String(raw).slice(sep + 1);
      const name = encName ? unb64url(encName) : '';
      const br = { '128k': 'PQ', '320k': 'HQ', flac: 'SQ' }[quality] || 'HQ';
      // 必须带 copyrightId：同名歌曲很多（如「达尔文」原版 vs 进化版），
      // 只按歌名查会拿到别的版本，随后版权校验必然失败。
      const cid = copyrightId ? `&copyrightId=${encodeURIComponent(copyrightId)}` : '';
      const api = `https://oiapi.net/api/MiGu_Music?msg=${encodeURIComponent(name)}&br=${br}&n=1${cid}`;
      // 上游偶发「系统繁忙」(code -2)，重试一次再判定失败
      let d;
      for (let i = 0; i < 2; i++) {
        try {
          d = await jget(api, {}, 10000);
          if (d?.data?.url) break;
        } catch {}
        if (i === 0) await sleep(300);
      }
      const data = d?.data;
      if (!data?.url) throw new Error('咪咕解析失败');
      if (!copyrightId || !data.copyrightId || String(data.copyrightId) === String(copyrightId)) {
        return data.url;
      }
      // 版权 ID 不匹配时，只在歌名归一化后完全相同才放行：
      // 容忍「渡（电影《四渡》主题曲）」vs「渡」、大小写/空格差异；
      // 拒绝「达尔文」vs「达尔文 II (进化版)」这类实质不同的版本。
      const norm = (s) =>
        String(s || '')
          .toLowerCase()
          .replace(/[（(【\[].*?[)）】\]]/g, '')
          .replace(/[\s\-_'"·]/g, '');
      if (norm(name) && norm(name) === norm(data.song)) return data.url;
      throw new Error('咪咕解析失败或版权不匹配');
    },
    async lyrics(raw) {
      const sep = String(raw).indexOf('_');
      const copyrightId = sep < 0 ? String(raw) : String(raw).slice(0, sep);
      const encName = sep < 0 ? '' : String(raw).slice(sep + 1);
      const name = encName ? unb64url(encName) : '';
      const sw = encodeURIComponent('{"song":1,"album":0,"singer":0,"tagSong":0,"mvSong":0,"bestShow":0,"songlist":0}');
      const d = await jget(
        `https://app.c.nf.migu.cn/MIGUM2.0/v1.0/content/search_all.do?text=${encodeURIComponent(
          name
        )}&pageNo=1&pageSize=10&isCorrect=1&isCopyright=1&sort=1&searchSwitch=${sw}`
      );
      const hit = (d?.songResultData?.result || []).find(
        (s) => String(s.copyrightId) === String(copyrightId)
      );
      if (!hit?.lyricUrl) return { text: '' };
      const r = await req(hit.lyricUrl);
      return { text: await r.text() };
    },
  },
};

/** 跟随 302，拿到最终 CDN 直链（Mireo 要求音频地址直接支持 Range 206） */
async function followFinal(url) {
  try {
    const r = await req(url, { headers: { Range: 'bytes=0-1' } }, 8000);
    if ((r.status === 206 || r.status === 200) && r.url && r.url !== url) return r.url;
    if (r.status === 206 || r.status === 200) return url;
  } catch {}
  return url;
}

/** 用「歌名 + 歌手」到网易云找同曲并解析，返回 { url, quality } 如实回报实际音质 */
async function crossResolveByInfo(title, artist, quality) {
  const norm = baseTitle(title);
  if (!norm) return null;
  try {
    const wy = await PLATFORMS.wy.search(`${norm} ${artist || ''}`.trim(), 1);
    const list = wy.tracks || [];
    // 优先选歌名归一化后完全一致的版本，避免搜到「看花海」这类蹭关键词的曲
    const pick = list.find((t) => baseTitle(t.title) === norm) || list[0];
    if (pick) {
      const wyId = pick.id.slice(3);
      for (const q of QFALLBACK[quality] || ['320k']) {
        if (!['128k', '320k', 'flac'].includes(q)) continue;
        try {
          const res = await PLATFORMS.wy.stream(wyId, q);
          const url = typeof res === 'string' ? res : res?.url;
          if (typeof url === 'string' && /^https?:/.test(url)) {
            return { url, quality: typeof res === 'string' ? q : res.quality || q };
          }
        } catch {}
      }
    }
  } catch {}
  // 网易云整条链都挂时（GD 520 / yy 530 / meting 无资源），用酷我官方接口兜底。
  // 酷我搜索与 antiserver 在 Cloudflare 出口都实测可达，稳定给 128k 官方源。
  try {
    const kw = await PLATFORMS.kw.search(`${norm} ${artist || ''}`.trim(), 1);
    const list = kw.tracks || [];
    const pick = list.find((t) => baseTitle(t.title) === norm) || list[0];
    if (pick) {
      const rid = String(pick.id).replace(/^kw_/, '').split('_')[0];
      const d = await jget(
        `https://antiserver.kuwo.cn/anti.s?type=convert_url3&rid=${rid}&format=mp3`,
        { headers: { Referer: 'https://www.kuwo.cn/' } },
        10000
      );
      if (typeof d?.url === 'string' && /^https?:/.test(d.url)) {
        return { url: d.url, quality: '128k' };
      }
    }
  } catch {}
  return null;
}

/** QQ → 网易云 同名曲回退 */
async function crossResolve(songmid, quality) {
  try {
    const d = await jget(
      `https://c.y.qq.com/v8/fcg-bin/fcg_play_single_song.fcg?songmid=${songmid}&format=json&platform=yqq`,
      { headers: QQ_REF }
    );
    const info = d?.data?.[0];
    if (!info) return null;
    const title = clean(info.title || info.name);
    const singer = clean((info.singer || [])[0]?.name);
    // 保留 { url, quality }，让路由层如实回报回退后拿到的实际音质
    return await crossResolveByInfo(title, singer, quality);
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Manifest                                                            */
/* ------------------------------------------------------------------ */

function buildManifest(env) {
  const channels = Object.entries(PLATFORMS).map(([id, p]) => ({
    id,
    displayName: p.name,
    qualities: p.qualities,
    capabilities: {
      search: true,
      searchAlbums: false,
      searchArtists: false,
      searchPlaylists: false,
      lyrics: !!p.hasLyrics,
      chorus: false,
      discover: !!(p.sections && p.sections.length),
      charts: false,
      radio: false,
      writePlaylists: false,
      syncFavorites: false,
      scrobble: false,
    },
    ...(p.sections && p.sections.length ? { discoverySections: p.sections } : {}),
  }));

  const manifest = {
    protocolVersion: '1.0',
    service: {
      id: 'mireo-5in1',
      name: '五平台聚合音源',
      description: '网易云 / 酷狗 / 酷我 / QQ / 咪咕 五频道聚合，L1 + 歌词',
      homepage: 'https://github.com/weyhall/mireo-5in1-source',
    },
    channels,
  };
  if (env && env.API_KEY) manifest.auth = { methods: ['apiKey'] };
  return manifest;
}

/* ------------------------------------------------------------------ */
/* 路由                                                                */
/* ------------------------------------------------------------------ */

function parseTrackId(trackId) {
  const i = trackId.indexOf('_');
  if (i < 0) return null;
  return { platform: trackId.slice(0, i), raw: trackId.slice(i + 1) };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          ...CORS,
          'access-control-allow-methods': 'GET,POST,OPTIONS',
          'access-control-allow-headers': 'Content-Type, X-API-Key, Authorization',
        },
      });
    }

    if (request.method !== 'GET') return fail('method_not_allowed', '只支持 GET', 405);


    /* ---- manifest（永不鉴权，供客户端探测 auth 方式） ---- */
    if (path === '/v1/manifest') return json(buildManifest(env));

    /* ---- 以下全部需要鉴权（若配置了 API_KEY） ---- */
    if (env && env.API_KEY) {
      const key =
        request.headers.get('x-api-key') ||
        (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
      if (key !== env.API_KEY) return fail('unauthorized', '缺少或错误的 X-API-Key', 401);
    }

    let m = path.match(/^\/v1\/channels\/([^/]+)\/tracks\/search$/);
    if (m) {
      const ch = decodeURIComponent(m[1]);
      const p = PLATFORMS[ch];
      if (!p) return fail('not_found', `未知频道: ${ch}`, 404);
      const q = (url.searchParams.get('q') || '').trim();
      if (!q) return fail('invalid_query', '缺少查询参数 q', 400);
      const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10) || 1);
      try {
        const result = await p.search(q, page);
        return json(result);
      } catch (e) {
        return fail('upstream_error', `搜索失败: ${e.message}`, 502);
      }
    }

    m = path.match(/^\/v1\/channels\/([^/]+)\/tracks\/([^/]+)\/stream$/);
    if (m) {
      const ch = decodeURIComponent(m[1]);
      const p = PLATFORMS[ch];
      if (!p) return fail('not_found', `未知频道: ${ch}`, 404);

      const parsed = parseTrackId(decodeURIComponent(m[2]));
      if (!parsed || parsed.platform !== ch) return fail('not_found', '曲目 ID 无效', 404);

      const quality = url.searchParams.get('quality') || '320k';
      if (!p.qualities.includes(quality))
        return fail('invalid_quality', `不支持的音质: ${quality}`, 400);

      const chain = (QFALLBACK[quality] || [quality]).filter((q) => p.qualities.includes(q));
      const errors = [];
      for (const q of chain) {
        try {
          // 平台可以返回字符串，也可以返回 { url, quality } 来如实回报实际拿到的音质
          const res = await p.stream(parsed.raw, q);
          const streamUrl = typeof res === 'string' ? res : res?.url;
          if (streamUrl) {
            const actual = typeof res === 'string' ? q : res.quality || q;
            return json(streamDesc(streamUrl, actual));
          }
        } catch (e) {
          errors.push(`${q}: ${e.message}`);
        }
      }
      return fail('not_found', `解析失败 [${errors.join(' | ')}]`, 404);
    }

    m = path.match(/^\/v1\/channels\/([^/]+)\/tracks\/([^/]+)\/lyrics$/);
    if (m) {
      const ch = decodeURIComponent(m[1]);
      const p = PLATFORMS[ch];
      if (!p) return fail('not_found', `未知频道: ${ch}`, 404);
      if (!p.hasLyrics) return noContent();

      const parsed = parseTrackId(decodeURIComponent(m[2]));
      if (!parsed) return fail('not_found', '曲目 ID 无效', 404);

      try {
        const { text, translation } = await p.lyrics(parsed.raw);
        if (!text || !text.trim()) return noContent();
        const body = { text };
        if (translation && translation.trim()) body.translation = translation;
        return json(body);
      } catch {
        return noContent();
      }
    }

    /* ---- 发现页（推荐歌单） ---- */
    m = path.match(/^\/v1\/channels\/([^/]+)\/discover\/([^/]+)$/);
    if (m) {
      const ch = decodeURIComponent(m[1]);
      const p = PLATFORMS[ch];
      if (!p) return fail('not_found', `未知频道: ${ch}`, 404);

      const section = decodeURIComponent(m[2]);
      if (!p.sections || !p.sections.includes(section))
        return fail('not_found', `频道 ${ch} 未声明发现分区: ${section}`, 404);

      const cursor = url.searchParams.get('cursor') || null;

      if (section === 'playlists') {
        if (typeof p.discoverPlaylists !== 'function')
          return fail('not_found', '该频道不支持推荐歌单', 404);
        try {
          return json(await p.discoverPlaylists(cursor));
        } catch (e) {
          return fail('upstream_error', `获取推荐歌单失败: ${e.message}`, 502);
        }
      }

      // 歌曲类分区（每日30首 / 新歌 等），由频道的 discoverSongs 实现
      if (typeof p.discoverSongs === 'function') {
        try {
          return json(await p.discoverSongs(section, cursor));
        } catch (e) {
          return fail('upstream_error', `获取分区 ${section} 失败: ${e.message}`, 502);
        }
      }

      return fail('not_found', `未实现的发现分区: ${section}`, 404);
    }

    /* ---- 歌单曲目 ---- */
    m = path.match(/^\/v1\/channels\/([^/]+)\/playlists\/([^/]+)\/tracks$/);
    if (m) {
      const ch = decodeURIComponent(m[1]);
      const p = PLATFORMS[ch];
      if (!p) return fail('not_found', `未知频道: ${ch}`, 404);
      if (typeof p.playlistTracks !== 'function')
        return fail('not_found', '该频道不支持歌单', 404);

      const parsed = parseTrackId(decodeURIComponent(m[2]));
      if (!parsed || parsed.platform !== ch) return fail('not_found', '歌单 ID 无效', 404);

      try {
        const page = await p.playlistTracks(parsed.raw, url.searchParams.get('cursor') || null);
        return json(page);
      } catch (e) {
        return fail('not_found', `歌单读取失败: ${e.message}`, 404);
      }
    }

    return fail('not_found', `无此路由: ${path}`, 404);
  },
};
