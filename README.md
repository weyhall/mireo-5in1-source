# Mireo 五平台聚合音源

**开源仓库**：https://github.com/weyhall/mireo-5in1-source （MIT License，欢迎 issue / PR）

把 网易云 / 酷狗 / 酷我 / QQ音乐 / 咪咕 五个平台包成一个符合 **Mireo Open Source API v1** 的音源，跑在 Cloudflare Workers 上。Mireo 不执行任何客户端脚本，只认 HTTP 契约，所以洛雪那类 `.js` 音源永远导不进去——这个 Worker 就是给 Mireo 补上的那台「服务器」。

**本仓库只提供代码，不提供任何公共部署地址或现成配置文件。** 请部署到自己的 Cloudflare 账号，用自己的地址导入。作者在免费额度下的验证结果为契约自检 **46 项全 PASS / 0 FAIL**（五频道搜索/解析/Range、21 个发现分区）。

## 自己部署

前置条件：一个 Cloudflare 账号（Workers 免费额度每天 10 万次请求，个人用足够，不需要绑卡）。

```bash
git clone https://github.com/weyhall/mireo-5in1-source.git
cd mireo-5in1-source
npm i -g wrangler
wrangler login          # 浏览器授权一次
wrangler deploy
```

部署成功后终端会给出你的地址，形如：

```
https://<你的worker名>.<你的账户>.workers.dev
```

`wrangler.toml` 不用改，`worker.js` 是单文件 Worker。

## 生成自己的配置文件

仓库里有 `mireo-5in1.mireosource.example`，复制一份并改掉 `baseURL`：

```bash
cp mireo-5in1.mireosource.example mireo-5in1.mireosource
```

```json
{
  "schema": "mireo.source.v1",
  "name": "五平台聚合音源",
  "baseURL": "https://<你的worker名>.<你的账户>.workers.dev",
  "auth": { "type": "none" }
}
```

`mireo-5in1.mireosource` 已加入 `.gitignore`，只留在你自己机器上，不会进仓库。地址里不要带路径、查询参数或尾斜杠。

### 导入 Mireo

**方式 A：双击文件**
- macOS：双击 `.mireosource`，或拖进 Mireo 窗口
- iOS / iPadOS：存进「文件」App，长按 → 共享 → Mireo

**方式 B：深链**（在 iPhone / iPad / Mac 上点）

```
mireo://source/add?v=1&name=%E4%BA%94%E5%B9%B3%E5%8F%B0%E8%81%9A%E5%90%88%E9%9F%B3%E6%BA%90&baseURL=<你的地址需URL编码>&authType=none
```

把 `<你的地址需URL编码>` 换成你自己 `baseURL` 的 URL 编码形式（`/` → `%2F`，`:` → `%3A`）。如果加了 API Key，把 `authType=none` 改成 `authType=apiKey` 并追加 `&token=<你的密钥>`。

导入后 Mireo 里会出现 5 个音源频道。Manifest 会随 App 启动自动刷新，改版后不用重新导入，退出 Mireo 重开即可。

## 自检

部署完建议跑一次官方契约校验，确认没有改坏：

```bash
node check.mjs --base-url https://<你的地址>.workers.dev --auth-type none --query "周杰伦" --timeout 30000
```

`check.mjs` 是 Mireo 官方校验器，会检查 manifest、L1 搜索/解析/Range、L2 能力（歌词、发现分区、分页）、`.mireosource` schema 等。

### 加访问密钥（可选）

不设密钥时，任何拿到你地址的人都能使用。建议上一把锁：

```bash
npx wrangler secret put API_KEY     # 粘贴一串随机字符
```

然后把你的 `.mireosource` 改成：

```json
"auth": { "type": "apiKey", "token": "你刚设置的密钥" }
```

设置密钥后 manifest 会声明 `auth.methods: ["apiKey"]`，但 manifest 本身仍可匿名读取（Mireo 需要先探测认证方式）。

## 实测能力

| 频道 | ID | 搜索 | 128k | 320k | flac | 歌词 | 发现分区 |
|---|---|---|---|---|---|---|---|
| 网易云音乐 | `wy` | ✅ | ✅ | ✅ | ✅ | ✅ | 5 + 歌单 |
| 酷狗音乐 | `kg` | ✅ | ✅ | ✅ 经跨平台回退 | 降级 320k | — | 5 |
| 酷我音乐 | `kw` | ✅ | ✅ | ✅ | 降级 320k | — | 5 + 歌单 |
| QQ音乐 | `tx` | ✅ | ✅ | ✅ 经跨平台回退 | 降级 320k | ✅ | 5 + 歌单 |
| 咪咕音乐 | `mg` | ✅ | ✅ | ✅ | ✅ | ✅ | 歌单 |

上表是作者在 Cloudflare 免费额度下的实测结果。你的出口 IP 可能被某些上游限制，部署后请以自检结果为准。所有音频直链均返回 `HTTP 206 Partial Content`，可拖动进度条。

### 发现页分区

Mireo 的「发现」页按 `manifest.channels[].discoverySections` 渲染分区。网易云 / 酷狗 / 酷我 / QQ 各有 5 个榜单分区，咪咕只有推荐歌单：

| 频道 | 分区 | 内容 | 数据源 |
|---|---|---|---|
| `wy` | `recommendedSongs` | 原创榜（100） | 网易云歌单 `2884035` |
| `wy` | `hotSongs` | 热歌榜（200） | 网易云歌单 `3778678` |
| `wy` | `newSongs` | 新歌榜（100） | 网易云歌单 `3779629` |
| `wy` | `soaringSongs` | 飙升榜（100） | 网易云歌单 `19723756` |
| `wy` | `randomSongs` | 热歌榜随机 30 首 | 同上，随机起点 |
| `wy` | `playlists` | 推荐歌单 | 网易云歌单广场（全部 × 最热） |
| `kg` | `recommendedSongs` | 网络热歌榜 | 酷狗 `rankid=82831` |
| `kg` | `hotSongs` | TOP500 | 酷狗 `rankid=8888` |
| `kg` | `newSongs` | 新歌榜 | 酷狗 `rankid=74534` |
| `kg` | `soaringSongs` | 飙升榜 | 酷狗 `rankid=6666` |
| `kg` | `randomSongs` | TOP500 随机一页 | 随机页码 |
| `kw` | `recommendedSongs` | **每日 30 首**（热歌榜，300） | `kbangserver.kuwo.cn` bang 16 |
| `kw` | `hotSongs` | 畅销榜（100） | 同上，bang 145 |
| `kw` | `newSongs` | **今天听点新鲜的**（新歌榜，100） | 同上，bang 17 |
| `kw` | `soaringSongs` | 飙升榜（300） | 同上，bang 93 |
| `kw` | `randomSongs` | 热歌榜随机一页 | 随机页码 |
| `kw` | `playlists` | 推荐歌单 | `wapi.kuwo.cn/.../getRcmPlayList` |
| `tx` | `recommendedSongs` | 巅峰榜·流行指数（100） | QQ `topid=4` |
| `tx` | `hotSongs` | 巅峰榜·热歌（300） | QQ `topid=26` |
| `tx` | `newSongs` | 巅峰榜·新歌（100） | QQ `topid=27` |
| `tx` | `soaringSongs` | 飙升榜（100） | QQ `topid=62` |
| `tx` | `randomSongs` | 热歌榜随机一页 | 随机起点 |
| `tx` | `playlists` | 推荐歌单 | QQ 歌单广场（全部 × 最新） |
| `mg` | `playlists` | 推荐歌单 | 咪咕歌单广场「不知道听什么」标签（30/页） |

翻页统一用 `cursor`（条目偏移），`nextCursor` 为 `null` 表示到底。`randomSongs` 是单页，不提供翻页。

> **分区标题由 Mireo 客户端本地化决定，服务端改不了。** `DiscoverySection` 是固定枚举，没有自定义标题字段。所以「每日 30 首」在 App 里显示的是 Mireo 对 `recommendedSongs` 的默认文案，「今天听点新鲜的」显示的是 `newSongs` 的默认文案——内容按你要的取，标题改不了。

歌单点进去可看全部曲目（30 首一页），曲目可直接播放，同样走跨平台回退解析。

**咪咕只有推荐歌单，没有榜单分区：** 老接口 `m.music.migu.cn/migu/remoting/*` 从 Cloudflare 出口一律跳 SPA HTML，歌单详情/曲目报 `299996`。改用新版 `app.c.nf.migu.cn` 的 MIGUM3.0 模板接口后，歌单广场按标签取数正常、曲目自带 `copyrightId`，能直接走现有解析。咪咕没有可用的榜单接口，所以不开榜单分区。

酷狗的歌单**列表**源仍然不可用（从 Cloudflare 出口只返回跳转桩，`mobilecdn*.kugou.com/api/v3/special/list` 直接 `Access Deny`），但**榜单**源是通的，所以酷狗的发现页走榜单，不走歌单。

## 接口

```
GET /v1/manifest
GET /v1/channels/{wy|kg|kw|tx|mg}/tracks/search?q=关键词&page=1
GET /v1/channels/{ch}/tracks/{trackId}/stream?quality=320k
GET /v1/channels/{ch}/tracks/{trackId}/lyrics
GET /v1/channels/{ch}/discover/{section}?cursor=      # 发现分区（见上表）
GET /v1/channels/{wy|kw|tx|mg}/playlists/{playlistId}/tracks?cursor=   # 歌单曲目
```

`trackId` 形如 `wy_347230`、`kg_<hash>_<base64url(歌名|歌手)>`、`kw_<rid>_<base64url(歌名|歌手)>`、`mg_60054704965_<base64url(歌名)>`。酷狗、酷我和咪咕的 ID 编入了歌名，因为解析接口在 Cloudflare 出口不可靠，ID 必须自解释才能在 stream 阶段走跨平台回退；ID 是确定性的，可安全持久化。旧版只有 rid 的酷我 ID 仍然兼容。

## 架构要点（改代码前必读）

**1. 网易云解析链：GD → yy → meting 代理**
`yy.zddyr.top` 有每日 10000 次上限，2026-12 起更是域名级 ECONNRESET；`music-api.gdstudio.xyz` 从部分 Cloudflare 出口 IP 返回 520。`wy.stream()` 顺序：GD（真直链、音质准）→ yy → `api.injahow.cn/meting/?server=netease&type=url&id=`（CF 出口可达、返回支持 206 的音频流，但第三方代理音质不可控，保守标 128k）。网易云官方 weapi 需要登录 cookie，匿名返回 code 404，此路不通。

**2. 酷我 / QQ / 酷狗靠跨平台回退**
酷我解析链：官方 `antiserver.kuwo.cn/anti.s` → yy 中转 → 跨平回退。`anti.s` 只给 128k，但 Cloudflare 出口稳定可用，返回 `{ url, quality: '128k' }`，绝不虚标。

**跨平回退（`crossResolveByInfo()`）现在是两级**：先用 `baseTitle()` 去掉「(DJ 阿若版)」「(KTV版伴奏)」这类副标题，在网易云搜索结果里优先挑歌名归一化后完全一致的版本；网易云整条链失败后，**再用酷我搜索拿 rid、走 `anti.s` 拿 128k 官方源**。QQ 免费直链已关、酷狗官方接口 `m.kugou.com` 对 CF 出口返回 1002 限流、`wwwapi.kugou.com` 需要有效 cookie，两者都靠这条跨平回退恢复播放。代价是音质普遍降到 128k，且可能匹配到同名的其他版本。

**3. 酷我榜单的 `pn` 是 0 基页码**
`ksong.s` 的 `pn=0` 是第 1 页、`pn=1` 是第 2 页，不是条目偏移。对外统一用条目偏移当 cursor，内部换算 `pn = floor(cursor / 30)`。

**4. 酷狗榜单的 `page` 是 1 基页码**
`rank/song` 的 `page=1` 是第 1 页，内部换算 `page = floor(cursor / 30) + 1`。封面模板里的 `{size}` 要替换成具体尺寸，并统一转 https（iOS ATS 会拦 http 图片）。

**5. 咪咕的 trackId 编码了歌名**
`oiapi.net` 只认歌名不认 ID，ID 必须自解释才能在 stream 阶段复现。

**6. 所有音频 `requiresAuth: false`，直链统一转 HTTPS**
上游是第三方 CDN，Mireo 硬性规定不得向第三方域发送 Token。直链本身支持 206，所以不做同源代理，省 Workers 带宽。网易云 / 酷狗 / QQ 的解析接口常返回 `http://` 直链，iOS ATS 会直接拦掉，`streamDesc()` 统一转成 https（三家 CDN 均实测支持 HTTPS 206）。

**7. `hasLyrics` 和 `lyrics()` 不能同名**
能力开关叫 `hasLyrics`，解析方法叫 `lyrics()`。同名会被后者覆盖，esbuild 也会报 duplicate key。

**8. 歌单接口换了通道**
老接口 `fcg_ucc_getcdinfo_byids_cp.fcg` 现在返回 `check privacy error`，必须改用 `u.y.qq.com/cgi-bin/musicu.fcg` 的 `music.srfDissInfo.aiDissInfo / uniform_get_Dissinfo`（POST）。歌单广场用 `fcg_get_diss_by_tag.fcg`（`sin`/`ein` 做游标）。QQ 的歌单**搜索**接口（`client_search_cp?t=3`）已失效，所以 `searchPlaylists` 保持 `false`。

**9. QQ 搜索有双通道 + 对冲**
`client_search_cp`（新版，字段 `mid/title`）对部分 Cloudflare 出口 IP 会直接返回 HTTP 500 或极慢。现在是「对冲请求」：主通道 3.5 秒没回来就同时开 `search_for_qq_cp`（老版，字段 `songmid/songname/albumname`），谁先给出结果用谁，单次超时 15s。两个通道字段名不同，别混用。

**10. 咪咕歌单走 MIGUM3.0**
老接口 `m.music.migu.cn/migu/remoting/playlist_bycolumnid_tag` 从 Cloudflare 出口返回 SPA HTML；`app.c.nf.migu.cn/MIGUM3.0/v1.0/template/musiclistplaza-listbytag` 正常。`itemList` 混有广告位，按 `actionUrl` 含 `song-list-info` 过滤；封面是 `/data/oss/...` 相对路径，用 `mgPic()` 补图片域名。曲目接口 `MIGUM3.0/resource/playlist/song/v2.0` 返回的 `copyrightId` 与搜索接口一致，直接复用 `mg.stream()`。

**11. 咪咕解析带版权 ID + 歌名归一化兜底**
`oiapi.net` 的 `copyrightId` 参数不是硬过滤，同名歌仍可能返回别的版本。解析时传 `copyrightId` 优先精确匹配；ID 不一致时只放行歌名归一化后完全相同的版本——容忍「渡（电影《四渡》主题曲）」vs「渡」、大小写/空格差异，拒绝「达尔文」vs「达尔文 II (进化版)」这类实质不同的版本。上游偶发 `code -2 系统繁忙` 会重试一次。

## 已知限制

1. **酷我在 Cloudflare 出口常只能拿 128k**：跨平回退到网易云失败时，由官方 `anti.s` 兜底给 128k 官方源，能播但音质有限，`quality` 字段如实回报。`yy.zddyr.top` 域名失效（ECONNRESET）时同样走这条链。
2. **酷狗 / QQ 基本只能拿 128k**：官方直链对 Cloudflare 出口不可用，靠跨平回退到酷我官方接口出声。付费曲可能拿不到。
3. **网易云音质随机**：GD 通道可用时是真 320k/flac，走 meting 代理时音质不可控（标 128k）。**QQ / 酷狗可能匹配错版本**，同名不同版本很常见。
4. **`randomSongs` 每次刷新内容都变**，这是分区语义本身决定的。
5. **免费聚合接口随时会死或限流**。挂了改 `PLATFORMS.<频道>.search/stream` 里的 URL 即可，结构是分层的，换上游不动其他代码。`yy.zddyr.top` 未授权用户每天 10000 次上限，且 2026-12 起出现域名级 ECONNRESET（整个服务不可用）；`music-api.gdstudio.xyz` 从本地可用但从部分 Cloudflare 出口 IP 不通。建议部署后设 `API_KEY`（见上文），别把地址到处发。已确认死掉并从代码中移除的：`musicserver.haitangw.cc`（APP_UPGRADE_REQUIRED）、`103.79.184.97`（仅 HTTP）、Meting 公共实例、`c.wwwweb.top/music/url`（410 / ECONNRESET）。
6. **版权**。解析的是各平台版权内容，仅供个人自用研究。别公开分发、别商用。

## 本地调试

```bash
node server.mjs                 # http://127.0.0.1:8787
node test-all.mjs               # 五频道端到端自测
```

Mireo 接口规范见官方开发者文档：https://openapi.mmusic.vip/
