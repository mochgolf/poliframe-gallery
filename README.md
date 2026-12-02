# Poliframe Fine Art

用于胶片、大画幅和高像素摄影的本地数字装裱工作台。[本 fork 仓库](https://github.com/mochgolf/poliframe-gallery)基于 [Anton Reshetov 的 Poliframe](https://github.com/antonreshetov/poliframe) 开发，遵循 **AGPL-3.0-only**。这是 `1.1.0-alpha.1` 初始版本。

原版介绍和作者信息保留在 [README.upstream.md](README.upstream.md)。本分支从 upstream `a050ae6a919f0814b2852dbd4c5142a80a672c7d` 开始。请不要将 Fine Art 的问题提交给原版维护者。

## 第一版

- 单幅摄影作品，自由裁切、拖动与缩放、任意角度旋转、水平/垂直翻转、三分线；原始画幅及 135、617、6×6、6×9、4×5、5×7、8×10 预设。
- 毫米为文档单位，界面支持 mm / cm / in / px；11×14、16×20 英寸与 30×40、40×50 cm 页面预设。四边独立边距，下方加宽，纸边与卡纸覆盖量分别控制。
- 窗口卡纸、纸面排版、悬浮装裱；棉质哑光、钡地、RC 纸面预设，暖白/冷白/中性白/炭灰卡纸，黑色细金属框和木框。程序化表面以物理尺寸和固定随机种子定义。
- 展示、印刷与实体规划分别输出。印刷移除模拟框体、纸纹、投影和卡纸遮挡；规划输出毫米坐标 JSON。
- 独立手动摄影元数据、可选说明文字、固定分发的中英文字体；默认关闭标题，保持作品优先。
- 不改原图，80 步撤销重做、未保存提醒、便携工程、原图 SHA-256 校验、可取消的工作线程导出。
- 显式 ICC → D50 XYZ → 无界线性 RGB float32 → ICC 输出；Little CMS 由固定 WASM 包离线运行。预览与输出共用原生布局、字体和材料代码。
- RGB8 / RGB16 JPEG、PNG、TIFF、WebP 输入；JPEG8、PNG8/16、TIFF16 输出；sRGB / Display P3 ICC；每个输出附带 `.render.json`。

## 运行

Linux x64 已生成 AppImage 测试包。下载后赋予执行权限即可运行：

```sh
chmod +x poliframe-fine-art-1.1.0-alpha.1-linux-x86_64.AppImage
./poliframe-fine-art-1.1.0-alpha.1-linux-x86_64.AppImage
```

已实测打包后的 Linux 应用本体；尚未在其他 Linux 桌面验证 AppImage 的 FUSE 挂载与桌面集成。Windows/macOS 构建配置与验证工作流已保留，但没有在这些平台运行本版。

需要 **Node.js 24.14 或更新的 24.x / pnpm 10.29.2**。开发依赖首次安装需要联网；已打包应用的核心功能离线运行。

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm dev
```

也可使用 `npx --yes pnpm@10.29.2` 替代 `corepack pnpm`。

```sh
pnpm typecheck
pnpm test
pnpm build:app
pnpm build:linux
pnpm build:win
pnpm build:mac:local
```

平台包必须在适合的平台/构建环境中制作。此 alpha 没有签名或公证，也不会自动安装上游 Poliframe 的更新。开发模式与普通 Node CLI 使用源目录中的 `resources`；打包时这些资源随应用分发。

固定的 Noto CJK 字体以无损 Brotli 文件保存在 `vendor/fonts/`，避免直接提交较大的 OTF。`build:main`、`test`、`test:fine-art` 和 CI 会通过 Node 内置解压器自动离线还原到 `resources/fonts/`，严格核对原始 SHA-256；也可单独运行 `pnpm prepare:fonts`。生成的 OTF 不跟踪进 Git，字体字节、排版结果及 OFL 授权保持不变，无需下载字体或安装解压依赖。

## 无界面工作流

先执行 `pnpm build:main`。

```sh
node build/main/fine-art-cli.js init --output settings.json
node build/main/fine-art-cli.js inspect --input photograph.tiff
node build/main/fine-art-cli.js render --input photograph.tiff --settings settings.json --output framed.tiff
node build/main/fine-art-cli.js render --project work.pfart.json --output print.tiff --purpose print
node build/main/fine-art-cli.js plan --project work.pfart.json --output frame.plan.json
```

`settings.json` 是可手动编辑、可版本化的装裱参数。未嵌入 ICC 的输入默认拒绝；只有在明确知道应解释为 sRGB 时，使用界面的“假定 sRGB”或 CLI `--assume-srgb`。**指派配置文件不会纠正一个未知颜色空间。** 本版还不支持任意配置文件指派界面。

## 工程和可复现性

保存生成 `作品.pfart.json` 和相邻的 `作品.assets/` 文件夹。资源按 SHA-256 命名，包含原始图像的完整副本。分享或移动工程时应带上两者。重新打开时验证哈希；发现源被改写不会静默使用其他照片。工程中的元数据独立于原始 EXIF。

输出的 `.render.json` 包含文档参数、源/ICC/字体/WASM 哈希、引擎版本、尺寸、像素哈希以及最终文件哈希。固定版本与同一运行环境下验证确定性；不同平台/原生库版本的浮点和栅格化结果需要单独验证。文件记录不等同于显示器校准证明。

原照片的真实片边由默认完整裁切保留。选择严格 8×10 比例或设置超过纸边的卡纸覆盖量可能遮住真实片边，界面会提醒。第一版不进行自动去片边或伪造片齿。

## 当前边界

- 输入预算 160 MP / 2 GiB，输出预算 100 MP；这是拒绝过量分配的工程边界，不是对所有硬件的实时性能承诺。高分辨率处理使用临时磁盘，需留出数 GB 空间。桌面默认使用应用数据目录的 `FineArtCache`；可用 `POLIFRAME_SCRATCH_DIR` 指定有足够空间的磁盘目录。
- 只接受 RGB/RGBA 8/16-bit 单幅文件；尚未支持 RAW、CMYK、灰度 ICC、多页 TIFF、任意 HDR 输入或负片反相。
- 无曝光、曲线、透视和创意调色；请在摄影后期软件中处理后再装裱。
- 尚无打印机 ICC 软打样、设备链接/绝对色度意图、PDF/X 或裁切机文件。规划尺寸需由装裱师结合压口、厚度与工艺容差核定。
- 纸面与框体是克制的程序化视觉预设，并非指定品牌纸张的光谱或 BRDF 仿真。印刷不会烘焙这些展示效果。
- 固定字体及明确的 CJK fallback；暂不开放任意系统字体导入、多个独立文字块或复杂出版物排版。
- 单图工程；批量可通过 CLI 脚本调用同一渲染核心，尚未提供队列 UI 或 MCP。
- 大图预览优先与终稿一致；本版尚未完成源解码缓存与分块交互预览优化。

技术依据、管线说明与验证记录见 [FINE_ART_ARCHITECTURE.md](FINE_ART_ARCHITECTURE.md) 和 [FINE_ART_VALIDATION.md](FINE_ART_VALIDATION.md)。

## 授权与来源

本仓库及派生修改保持 AGPL-3.0-only；见 [LICENSE](LICENSE)。新增 Little CMS WASM 为 MIT，字体为 OFL；分发时保留各自版权、许可证与源码义务。新增和补全的字体授权位于 `resources/licenses/`，资产来源与哈希见 [THIRD_PARTY_FINE_ART.json](THIRD_PARTY_FINE_ART.json)。用户摄影作品不属于代码许可证，本仓库不包含用户原照或由它生成的成品。
