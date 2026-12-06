# 网页快照采集器（Web Snapshot Capture）

一个 Microsoft Edge / Chrome 扩展（Manifest V3）：点一下，把**当前页面上所有看得见的东西**保存成一个可以离线打开的快照，同时把页面上的原图下载到本地文件夹。

不限网站，不需要账号，不上传任何数据——所有内容只在你自己电脑上。

## 它能保存什么

| 内容 | 说明 |
| --- | --- |
| 可见文本与结构 | 按渲染后的 DOM 保存，`<script>`、事件属性、`<base>` 等一律剥离 |
| 样式 | 内联 `computedStyle`，跨域样式表自动 `fetch` 回退，离线打开不变形 |
| 图片 | `<img>`（含 `srcset`、懒加载 `data-src`）、CSS 背景图、`<canvas>` 转图，全部落成独立文件 |
| 视频 | 页面 `<video>` 的真实取流地址（含抖音这类用 MSE/blob 播放的站点），下载为 `videos/00N.mp4` |
| 表单状态 | 输入框的当前值、勾选状态、下拉选中项、多行文本 |
| 页面内弹窗 / 浮层 | 登录框、灯箱、公告层、toast 等，按 `role=dialog`、`aria-modal`、`dialog[open]`、class/id 关键词识别，结构化存入 `dialogs.json` |
| 视频 / iframe | 保留封面或占位块，避免离线打开时空白或报错 |
| 原件 | 改写前的原始 HTML（含脚本与远程引用），供后续分析 |

自动滚动预热懒加载（预算 45 秒），保证长页面里"滚下去才出现"的图和文字也能抓到。

## 安装

1. 打开 `edge://extensions/`（Chrome 用 `chrome://extensions/`）
2. 打开右下角「开发人员模式」
3. 点「加载解压缩的扩展」，选择本目录
4. 工具栏出现蓝色下载箭头图标即安装成功

快捷键：`Alt + Shift + S` 直接采集当前页。

## 使用

1. 打开要保存的网页
2. 点扩展图标 → 首次使用点「选择文件夹」，指定一个本地目录（例如 `K:\快照`）
   - 这是一次性授权，浏览器会记住这个目录，之后每次采集直接写入，不再弹窗
   - 注意：**采集过程中不要关闭这个弹窗**，写盘由弹窗页完成，关掉会中断
3. 点「开始采集」，等进度条走完

### 目录结构

```
<你选的根目录>/
└── example.com/
    └── 文章标题_a1b2c3d4/          # 标题清洗后 + URL 哈希前 8 位
        ├── README.txt              # 这一页存了什么、什么时候存的
        ├── manifest.json           # 累计轮次清单
        ├── _raw/
        │   ├── round-1.html        # 原件：未改写的原始 HTML
        │   └── round-2.html
        ├── round-1/
        │   ├── index.html          # 离线可打开的成品
        │   ├── data.json           # 文本、字段、链接、图片清单
        │   ├── dialogs.json        # 页面内弹窗的结构化记录
        │   ├── images/001.png …    # 原图
        │   └── videos/001.mp4 …    # 页面视频（如有）
        └── round-2/                # 内容变化后的新一轮
```

### 关于"重复采集"

每次采集会算一个内容指纹（正文前 5 万字 + 图片地址列表 + 弹窗文本）。

- **内容没变**：不落盘，只把 `checks` 次数 +1，避免滚动一下、刷新一下就往硬盘里塞一份重复数据
- **内容变了**（滚出了新内容、刷新后数据更新）：自动新建 `round-N`，历史轮次完整保留

## 权限说明

| 权限 | 用途 |
| --- | --- |
| `activeTab` | 只在你点击扩展时访问当前标签页 |
| `scripting` | 注入采集脚本 |
| `downloads` | 回退模式：未选择目录时走浏览器下载 |
| `storage` | 记录每个 URL 的采集轮次与指纹 |
| `offscreen` | MV3 后台无法创建 Blob URL，用离屏文档处理图片字节与预览 |
| `<all_urls>` | 支持任意网站；实际只在点击时读取当前页 |

扩展不包含任何远程请求、统计上报或第三方脚本。

## 开发与测试

```bash
# 语法检查
node --check background.js
node --check popup/popup.js

# ZIP 打包单测（store-only，自写实现，支持中文路径）
node test/zip.test.mjs

# 端到端：下载模式（29 项断言）
python test/e2e_test.py

# 端到端：File System Access 写盘链路（20 项断言，用 OPFS 顶替目录句柄）
python test/fsa_test.py
```

测试脚本自行拉起真实 Edge（`--load-extension`）+ CDP 直连扩展 service worker，不依赖 Playwright 的下载拦截。

## 已知限制

- 浏览器内部页（`edge://`、`chrome://`）、扩展商店、PDF 阅读器、受保护页面无法采集
- 需要登录的图片若受站点防盗链限制，可能下载失败（会在 `data.json` 里标记 failed）
- 视频靠页面的真实取流地址下载：MSE/blob 播放的站点靠扫描网络请求拿到地址，能下到完整文件；但 HLS/DASH 分片流只能取到单段，可能不完整
- 视频单文件上限 300MB；下载模式（未选目录）不带 Cookie，部分站点会 403
- 页面内弹窗按结构特征识别，个别用非标准 class 的自定义浮层可能漏掉
- 动态加载中、采集瞬间尚未渲染的内容不会被保存
- 写盘依赖弹窗保持打开；弹窗关闭会中断当前这一轮

## 附带的抖音取流脚本

`tools/douyin_video.py` 是开发时用的辅助脚本：用 CDP 打开真实 Edge 让页面自己拉流，再从 `performance` 里取真实地址、带 Cookie 下载完整 mp4。

```bash
python tools/douyin_video.py 7711323605631503635 --out 快照/douyin
python tools/douyin_video.py "https://www.douyin.com/jingxuan?modal_id=7713869127739264282"
```

仅用于备份自己有权保存的内容，请遵守站点条款与著作权规定。

## 许可

MIT
