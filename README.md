<div align="center">
  <img src="icons/icon128.png" width="112" height="112" alt="KumaDownloader">
  <h1>KumaDownloader</h1>
  <p>亚马逊商品页视频提取与下载 Chrome 扩展</p>
  <p>
    <img alt="Manifest V3" src="https://img.shields.io/badge/Manifest-V3-4285F4?style=flat-square">
    <img alt="Chrome 116+" src="https://img.shields.io/badge/Chrome-116%2B-34A853?style=flat-square&logo=googlechrome&logoColor=white">
    <img alt="Version" src="https://img.shields.io/badge/version-1.0.2-FF9900?style=flat-square">
    <img alt="No build step" src="https://img.shields.io/badge/build-none-6E7781?style=flat-square">
  </p>
</div>

KumaDownloader 是一个基于 Chrome Manifest V3 的浏览器扩展。打开亚马逊商品页后，它会自动查找该商品下的全部视频——卖家主图视频、Videos for this product、关联/达人视频、A+ 页面视频以及买家评论视频——并在页面右侧显示一枚透明熊悬浮卡片。点开后可以按封面与时长挑选视频，一键下载为本地 MP4。

所有转封装与合并都在本机完成，不上传任何视频或页面数据。

## 功能特性

| 能力 | 说明 |
|---|---|
| 自动检测 | 仅在亚马逊商品页运行，扫描到视频才显示悬浮卡片，无视频时不占页面空间 |
| 全来源聚合 | 主图视频、商品/达人视频、A+ 视频、买家评论视频统一去重合并到同一列表 |
| 封面与时长预览 | 卡片、内嵌 JSON、m3u8 播放列表、首帧截图四级补全，自动补齐缺失信息 |
| 1080p MP4 下载 | 直接下载 HLS 分片，本地用 mux.js 转封装为 MP4，不重新编码，画质无损 |
| 480p 直链下载 | 页面自带的低码率 MP4，直接保存，速度最快 |
| 下载设置 | 自定义保存子目录、每次询问保存位置、恢复默认 |
| 本地处理 | 合并逻辑运行在 offscreen 文档，文件通过 `chrome.downloads` 保存 |
| 样式隔离 | 悬浮窗使用 Shadow DOM 与 `popover` 置于顶层，不受页面样式或浮层影响 |

### 支持的视频来源

- **主图视频**：卖家上传的商品展示/安装视频，优先解析 1080p HLS 与 480p 直链
- **Videos for this product / 关联达人视频**：`va-related-videos-widget` 与旧版 `data-video-url` 卡片
- **A+ 页面视频**：图文详情中的视频模块
- **买家视频 / 评论视频**：评论卡片 DOM、隐藏域及动态加载的视频
- **兜底嗅探**：通过 `webRequest` 捕获播放器实际请求的 `.m3u8` / `.mp4` 地址，点开评论区视频弹窗后会自动追加

### 两种下载方式

- **下载 MP4（HLS 合并）**：解析 master / media 播放列表，按码率选择最高清晰度变体，并发下载分片，支持 AES-128 解密，TS 经 mux.js 转为 fMP4 后拼接为一个 MP4
- **480p 直链**：直接使用页面提供的 `default.jobtemplate.mp4.480.mp4` 地址
- 下载过程带进度条、阶段文案与取消按钮；同名文件自动加序号，不会覆盖已有文件

### 界面

- 右侧悬浮卡片：奶油底圆角卡片 + 透明熊 + 橙色「▶ N 个视频」胶囊
- 面板采用象牙白暖色主题，每条视频是一张白色圆角卡片
- 卡片左栏为 104×60 封面（左上角清晰度、右下角时长），中栏为来源标签与格式标签（`HLS 1080p` / `MP4 480p`），右栏为独立操作列（主按钮与次级直链按钮）
- 完成提示显示保存目录位置，完整文件名放在鼠标悬停提示中

## 下载设置

点击面板右上角齿轮打开设置：

| 设置项 | 默认值 | 说明 |
|---|---|---|
| 保存目录 | `Amazon视频` | 相对 Chrome 默认下载目录的子目录，支持多级（如 `Kuma/视频`）；留空保存到下载根目录；自动清洗非法字符与 `..` |
| 每次下载前询问保存位置 | 关闭 | 开启后每次保存都会弹出系统「另存为」对话框 |
| 恢复默认 | - | 一键恢复 `Amazon视频` 且不询问位置 |

设置保存在 `chrome.storage.local`，修改后下一次下载即时生效。默认保存路径：

```
下载目录/Amazon视频/ASIN_来源_标题_分辨率.mp4
```

例如：

```
下载/Amazon视频/B0DBQTC2P7_主图视频_Osmo Action 5 Pro First Use_1080p.mp4
```

## 安装

要求 Chrome 116 及以上（使用 Manifest V3、offscreen document 与 `chrome.offscreen.hasDocument`）。

### 从源码加载

```bash
git clone https://github.com/sh1gatsuuu/KumaDownloader.git
```

1. 打开 Chrome，地址栏输入 `chrome://extensions/`
2. 打开右上角「开发者模式」
3. 点击「加载已解压的扩展程序」，选择仓库根目录（包含 `manifest.json` 的目录）
4. 打开任意带视频的亚马逊商品页，等待 1~2 秒，页面右侧出现小熊卡片即可使用

也可以在仓库页面点击 `Code → Download ZIP`，解压后加载解压目录。项目为纯 JavaScript，无需构建或安装依赖。

## 使用方法

1. 打开亚马逊商品页（路径包含 `/dp/`、`/gp/product/` 等），等待右侧小熊卡片出现
2. 点击卡片展开视频列表；缺封面或时长的视频会在后台逐个补齐
3. 每条视频右侧可选择「下载 MP4」（1080p HLS 合并）或「480p 直链」
4. 点击右上角齿轮可修改保存目录或开启保存前询问
5. 下载完成后卡片内显示「已保存到 下载/<目录>」，鼠标悬停可看完整文件名

## 支持的站点

支持 22 个亚马逊站点：

`.com` · `.co.uk` · `.de` · `.fr` · `.it` · `.es` · `.ca` · `.co.jp` · `.com.mx` · `.com.au` · `.in` · `.com.br` · `.nl` · `.se` · `.pl` · `.com.tr` · `.ae` · `.sa` · `.sg` · `.eg` · `.com.be` · `.co.za`

相关域名的媒体请求（`media-amazon.com`、`images-amazon.com`、`cloudfront.net`）也在权限范围内，用于嗅探与下载视频。

## 权限说明

| 权限 | 用途 |
|---|---|
| `downloads` | 将合并后的 MP4 保存到本地下载目录 |
| `storage` | 保存下载设置（保存目录、是否询问位置） |
| `offscreen` | 在后台 offscreen 文档中解析 m3u8、下载分片并合并，Service Worker 无 DOM / Blob URL |
| `webRequest` | 只读监听媒体请求，捕获异步加载或评论区弹窗里的视频地址 |
| 站点权限 | 读取亚马逊商品页内容并在页面注入悬浮窗 |

扩展不收集账号信息，不发送统计或遥测请求；视频数据始终留在本机。

## 工作原理

```
亚马逊商品页
  ├─ 内嵌 JSON / DOM 卡片 / A+ 模块 ──> content/parser.js
  └─ webRequest 嗅探媒体请求 ─────────> background.js
                │
                ▼
        content/content.js（Shadow DOM 悬浮窗）
                │ AVD_DOWNLOAD
                ▼
        background.js（任务队列、下载设置、chrome.downloads 保存）
                │ AVD_JOB
                ▼
        offscreen.js + lib/hls.js
          ├─ 解析 master / media 播放列表，选择最高清晰度
          ├─ 并发下载分片，支持 AES-128 解密
          ├─ lib/mux.min.js 将 TS 分片转封装为 fMP4
          ├─ 回写 mvhd / tkhd / mdhd 的真实时长
          └─ 生成 Blob URL
                │ AVD_JOB_DONE
                ▼
        chrome.downloads.download → 下载目录/<保存目录>/<文件名>.mp4
```

### 实现要点

- **MP4 时长修复**：mux.js 生成的 fMP4 初始化段会把 `mvhd` / `tkhd` / `mdhd` 的 duration 写成 `0xFFFFFFFF`（未知），部分播放器会显示成几十小时且后续无法加载。`lib/hls.js` 会遍历所有 `moof → tfdt / trun` 计算真实结束时间并回写文件头
- **封面与时长补全**：依次尝试页面卡片就近提取、URL 邻近字段提取、m3u8 `EXTINF` 累加、隐藏 `<video>` 首帧 canvas 截图
- **去重与排序**：按视频 URL 归一化去重，来源优先级高于单条顺序；同一视频同时存在 HLS 与直链时分别保留
- **HE-AAC 回退**：无法转封装的变体会回退为原始 TS 分片拼接并保存为 `.ts`，VLC、PotPlayer、剪映、ffmpeg 均可打开

## 项目结构

```
KumaDownloader/
├── manifest.json          Manifest V3 清单
├── background.js          Service Worker：请求嗅探、任务调度、文件保存
├── offscreen.html         离屏文档页面
├── offscreen.js           离屏文档逻辑：调用 HLS 下载与合并、生成 Blob URL
├── content/
│   ├── parser.js          页面数据解析（纯函数，可单独测试）
│   └── content.js         内容脚本：页面扫描、悬浮窗 UI、下载交互、设置
├── lib/
│   ├── hls.js             m3u8 解析、分片并发下载、解密、MP4 合并与时长修复
│   ├── mux.min.js         mux.js 6.3.0（Apache-2.0）
│   └── mux.js.LICENSE.txt
└── icons/                 16 / 48 / 128 扩展图标
```

## 已知限制

- 仅对亚马逊商品页、评论页生效；非商品页不启动扫描
- 亚马逊部分商品页初始 HTML 不含视频地址，视频通过脚本异步加载，需要等待 1~2 秒或由 `webRequest` 嗅探补齐
- 部分买家评论视频只有点开评论弹窗播放后才会发起请求，此时列表会自动刷新
- 亚马逊只提供 480p 的 MP4 直链，1080p 必须下载 HLS 分片并在本地合并；5 分钟 1080p 视频约 46MB，实测下载加合并约 1 分钟
- HE-AAC 音频的变体无法转封装为 MP4 时会保存为 `.ts` 原流
- 大多数亚马逊视频没有可抓取的名称，列表因此不显示标题行，文件名中的标题部分由来源标签代替
- 扩展未发布到 Chrome 应用商店，可通过开发者模式加载

## 常见问题

**右侧没有出现小熊卡片？**

确认当前页面是商品页（URL 含 `/dp/` 或 `/gp/product/`），等待 1~2 秒；若商品确实没有视频则不会显示。切换变体后扩展会自动重新扫描。

**为什么只有 480p 可以直接下载？**

亚马逊对 1080p 只提供 HLS（m3u8 + 分片），不提供完整 MP4 直链。KumaDownloader 会在本地把分片转封装成 MP4，不重新编码。

**下载后的视频时长显示为几十小时？**

这是旧版合并逻辑未回写 MP4 文件头时长导致的，v1.0.1 已修复。请更新扩展后重新下载该视频。

**下载的文件保存在哪里？**

默认在系统「下载」目录下的 `Amazon视频` 子文件夹；可以在面板右上角齿轮中修改保存目录或开启保存前询问位置。

**是否需要联网上传视频？**

不需要。分片下载与合并都在本机完成，只有视频与封面本身从亚马逊 CDN 获取；没有自建服务器，也没有任何遥测。

## 更新日志

### v1.0.2

- 修复切换商品/站内锚点跳转后，旧的嗅探 URL 仍残留、页面收起面板丢失状态的问题
- 修复视频延迟出现时面板要等 3 秒才弹出的问题（改为立即重扫）
- 修复点击下载后立刻取消无效的问题
- 修复封面与时长探测完成后再次扫描会丢失、且重复请求的问题
- 修复中段视频直链被截断（`.mp4.480.mp4`）、HLS 清晰度被 480p 直链拉低、邻近字段串扰的问题
- HLS 下载支持 `EXT-X-BYTERANGE` 分片；TS 回退路径复用已下载分片，不再重复请求
- 修复 Windows 保留名/尾点目录导致保存失败（自动清洗并回退到下载根目录）
- 修复「另存为」取消被当成错误并重复重试的问题
- 修复损坏的设置值未回退默认值的问题
- 忽略 `#` 锚点变化，评论/详情跳转不再误触发面板休眠

### v1.0.1

- 面板改为象牙白暖色主题，条目改为白色圆角卡片
- 下载按钮移到条目右侧独立操作列，中栏新增格式与清晰度标签
- 新增下载设置：保存子目录、下载前询问保存位置、恢复默认
- 修复合并出的 MP4 文件头时长异常（显示几十小时、后续无法加载）
- 补齐封面与时长预览：页面卡片、内嵌字段、m3u8 `EXTINF`、视频首帧截图
- 悬浮胶囊改为透明熊奶油卡片，面板头部使用小熊头像
- 文件保存增加同名自动序号，避免覆盖

### v1.0.0

- 首个版本：商品页视频自动检测、主图/关联/A+/评论视频聚合、HLS 1080p 本地合并、480p 直链下载

## 第三方组件

- [mux.js](https://github.com/videojs/mux.js) 6.3.0，Apache-2.0，见 `lib/mux.js.LICENSE.txt`
